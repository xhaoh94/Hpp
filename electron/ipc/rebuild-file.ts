import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  extractChangePatch,
  extractHunkPatch,
  parsePatchHunks,
} from "../../shared/patch-split";
import type {
  PrepareReviewUndoRequest,
  ReviewUndoFileState,
  ReviewUndoFileStatus,
  ReviewUndoLoadResult,
  ReviewUndoResult,
  ReviewUndoSourceFile,
  ReviewUndoState,
  ReviewUndoTarget,
} from "../../shared/review-undo";
import type { ReviewBaselineReader } from "../plugin-runtime/baseline-store";
import {
  defaultRunGitApply,
  getFailureDetail,
  type RunGitApply,
} from "./reverse-apply-patches";

// 推导逻辑变化时必须 +1：prepareLocked 命中旧缓存会直接返回结果，不重算。
// v3：撤销改为只信任工具执行前的字节快照，不再从补丁反向推导。
const MANIFEST_VERSION = 3;
const MAX_REVIEW_FILES = 500;
const MAX_PATCH_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f\d]{64}$/;

type Snapshot = {
  exists: boolean;
  content: Buffer | null;
  hash: string;
  mode: number;
};

type StoredSnapshot = {
  exists: boolean;
  hash: string;
  mode: number;
  file?: string;
};

type ManifestFile = {
  sourceFile: string;
  relativePath: string;
  status?: string;
  statusExplicit?: boolean;
  supported: boolean;
  error?: string;
  baseline?: StoredSnapshot;
  expected?: StoredSnapshot;
};

type PendingFile = {
  fileIndex: number;
  before: StoredSnapshot;
  after: StoredSnapshot;
};

type PendingOperation = {
  id: string;
  targetVersion: number;
  snapshotDir: string;
  files: PendingFile[];
};

type ReviewManifest = {
  schemaVersion: number;
  transactionId: string;
  reviewId: string;
  sourceHash: string;
  projectPath: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  files: ManifestFile[];
  pending?: PendingOperation;
};

type ReviewUndoServiceOptions = {
  stateRoot: string;
  backupRoot: string;
  /** 修改前内容快照库；缺失时所有文件都会被判定为不可撤销。 */
  baselines?: ReviewBaselineReader;
  runGitApply?: RunGitApply;
};

const hashBytes = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

const snapshotHash = (exists: boolean, content: Buffer | null, mode: number) => {
  const hash = createHash("sha256");
  hash.update(exists ? "file\0" : "missing\0");
  hash.update(String(mode));
  hash.update("\0");
  if (content) hash.update(content);
  return hash.digest("hex");
};

const toStoredSnapshot = (snapshot: Snapshot, file?: string): StoredSnapshot => ({
  exists: snapshot.exists,
  hash: snapshot.hash,
  mode: snapshot.mode,
  ...(file ? { file } : {}),
});

const normalizeSlashes = (value: string) => value.replace(/\\/g, "/");

const formatGitPatchPath = (value: string) =>
  /[\s"\\]/.test(value) ? JSON.stringify(value) : value;

const isPathInside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const normalizeStatus = (value?: string): ReviewUndoFileStatus => {
  if (value === "added" || value === "created") return "added";
  if (value === "deleted") return "deleted";
  return "modified";
};

const countPatchChanges = (patch: string) => ({
  additions: parsePatchHunks(patch).reduce(
    (sum, hunk) => sum + hunk.rows.filter((row) => row.type === "add").length,
    0,
  ),
  deletions: parsePatchHunks(patch).reduce(
    (sum, hunk) => sum + hunk.rows.filter((row) => row.type === "del").length,
    0,
  ),
});

const writeFileDurably = (filePath: string, content: Buffer | string) => {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  const fd = openSync(filePath, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const writeJsonAtomic = (filePath: string, value: unknown) => {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileDurably(tempPath, `${JSON.stringify(value, null, 2)}\n`);
  try {
    renameSync(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
};

const readSnapshot = (filePath: string): Snapshot => {
  if (!existsSync(filePath)) {
    return {
      exists: false,
      content: null,
      mode: 0,
      hash: snapshotHash(false, null, 0),
    };
  }
  const info = lstatSync(filePath);
  if (info.isSymbolicLink()) throw new Error("符号链接文件不支持审核撤销");
  if (!info.isFile()) throw new Error("目标路径不是普通文件");
  if (info.size > MAX_FILE_BYTES) throw new Error("文件过大，无法创建安全撤销快照");
  const content = readFileSync(filePath);
  if (content.includes(0)) throw new Error("二进制文件不支持审核撤销");
  const mode = info.mode & 0o777;
  return {
    exists: true,
    content,
    mode,
    hash: snapshotHash(true, content, mode),
  };
};

const storedSnapshotContent = (stateDir: string, stored: StoredSnapshot): Snapshot => {
  if (!stored.exists) {
    return {
      exists: false,
      content: null,
      mode: 0,
      hash: snapshotHash(false, null, 0),
    };
  }
  if (!stored.file) throw new Error("撤销快照缺少内容文件");
  const content = readFileSync(join(stateDir, stored.file));
  const hash = snapshotHash(true, content, stored.mode);
  if (hash !== stored.hash) throw new Error("撤销快照校验失败");
  return { exists: true, content, mode: stored.mode, hash };
};

const materializeSnapshot = (root: string, relativePath: string, snapshot: Snapshot) => {
  const target = join(root, relativePath);
  if (!snapshot.exists) {
    rmSync(target, { force: true });
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, snapshot.content as Buffer);
  try {
    chmodSync(target, snapshot.mode);
  } catch {
    // Windows may not expose every POSIX mode bit. Content safety does not depend on chmod.
  }
};

const readMaterializedSnapshot = (root: string, relativePath: string): Snapshot => {
  const snapshot = readSnapshot(join(root, relativePath));
  return snapshot;
};

const missingSnapshot = (): Snapshot => ({
  exists: false,
  content: null,
  mode: 0,
  hash: snapshotHash(false, null, 0),
});

const generateCanonicalPatch = (
  relativePath: string,
  baseline: Snapshot,
  current: Snapshot,
) => {
  // 内容相同即视为无差异。mode 在 Windows 上并不可靠（chmod 不保证返回
  // 与 POSIX 位一致），不能让它把「已完全撤销」误判成「无法生成差异」。
  if (baseline.hash === current.hash || snapshotContentEquals(baseline, current)) return "";
  const root = mkdtempSync(join(tmpdir(), "hpp-review-diff-"));
  try {
    const oldRoot = join(root, "old");
    const newRoot = join(root, "new");
    materializeSnapshot(oldRoot, relativePath, baseline);
    materializeSnapshot(newRoot, relativePath, current);
    const oldPath = baseline.exists ? normalizeSlashes(join("old", relativePath)) : "/dev/null";
    const newPath = current.exists ? normalizeSlashes(join("new", relativePath)) : "/dev/null";
    const result = spawnSync(
      "git",
      [
        "-c",
        "core.autocrlf=false",
        "diff",
        "--no-index",
        "--no-ext-diff",
        "--no-color",
        "--binary",
        "--",
        oldPath,
        newPath,
      ],
      {
        cwd: root,
        encoding: "utf-8",
        shell: false,
        windowsHide: true,
        maxBuffer: MAX_PATCH_BYTES,
      },
    );
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      const detail = result.error?.message || String(result.stderr || "Git diff failed").trim();
      throw new Error(detail || "Git diff failed");
    }
    // git diff 的 stdout 对 CRLF 文件以 "\r\n" 结尾，\r 属于最后一行内容，
    // trimEnd 会剥掉它。只去尾随换行符本身。
    const generated = String(result.stdout || "").replace(/\n+$/, "");
    const lines = generated.split("\n");
    const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
    const safeRelativePath = normalizeSlashes(relativePath);
    const metadata = !baseline.exists && current.exists
      ? [`new file mode ${current.mode === 0o755 ? "100755" : "100644"}`]
      : baseline.exists && !current.exists
        ? [`deleted file mode ${baseline.mode === 0o755 ? "100755" : "100644"}`]
        : [];
    const body = firstHunk >= 0 ? lines.slice(firstHunk) : [];
    if (body.length === 0 && metadata.length === 0) {
      throw new Error(
        `无法生成文本内容差异（${relativePath}：baseline=${baseline.exists ? "exists" : "missing"}，current=${current.exists ? "exists" : "missing"}）`,
      );
    }
    return [
      `diff --git ${formatGitPatchPath(`a/${safeRelativePath}`)} ${formatGitPatchPath(`b/${safeRelativePath}`)}`,
      ...metadata,
      `--- ${baseline.exists ? formatGitPatchPath(`a/${safeRelativePath}`) : "/dev/null"}`,
      `+++ ${current.exists ? formatGitPatchPath(`b/${safeRelativePath}`) : "/dev/null"}`,
      ...body,
    ].join("\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const applyPatchToSnapshot = (
  relativePath: string,
  snapshot: Snapshot,
  patch: string,
  reverse: boolean,
  runGitApply: RunGitApply,
) => {
  const worktree = mkdtempSync(join(tmpdir(), "hpp-review-apply-"));
  try {
    materializeSnapshot(worktree, relativePath, snapshot);
    const result = runGitApply(worktree, patch, reverse);
    if (result.error || result.status !== 0) {
      throw new Error(getFailureDetail(result));
    }
    const next = readMaterializedSnapshot(worktree, relativePath);
    if (next.exists) {
      const mode = snapshot.exists ? snapshot.mode : next.mode;
      return {
        ...next,
        mode,
        hash: snapshotHash(true, next.content, mode),
      };
    }
    return next;
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
};

const snapshotEquals = (left: Snapshot, right: Snapshot) => left.hash === right.hash;

const snapshotContentEquals = (left: Snapshot, right: Snapshot) =>
  !!left.content && !!right.content && hashBytes(left.content) === hashBytes(right.content);

const writeSnapshotAtomic = (
  filePath: string,
  snapshot: Snapshot,
  expectedCurrentHash?: string,
) => {
  mkdirSync(dirname(filePath), { recursive: true });
  if (!snapshot.exists) {
    if (!existsSync(filePath)) {
      if (expectedCurrentHash && readSnapshot(filePath).hash !== expectedCurrentHash) {
        throw new Error("文件在最终提交前被外部修改");
      }
      return;
    }
    if (expectedCurrentHash && readSnapshot(filePath).hash !== expectedCurrentHash) {
      throw new Error("文件在最终提交前被外部修改");
    }
    const tombstone = join(dirname(filePath), `.${randomUUID()}.hpp-delete`);
    renameSync(filePath, tombstone);
    try {
      if (expectedCurrentHash && readSnapshot(tombstone).hash !== expectedCurrentHash) {
        renameSync(tombstone, filePath);
        throw new Error("文件在最终提交前被外部修改");
      }
    } catch (error) {
      if (existsSync(tombstone) && !existsSync(filePath)) renameSync(tombstone, filePath);
      throw error;
    }
    rmSync(tombstone, { force: true });
    return;
  }
  const tempPath = join(dirname(filePath), `.${randomUUID()}.hpp-write`);
  writeFileDurably(tempPath, snapshot.content as Buffer);
  try {
    try {
      chmodSync(tempPath, snapshot.mode);
    } catch {
      // See materializeSnapshot: chmod is best-effort on Windows.
    }
    if (expectedCurrentHash && readSnapshot(filePath).hash !== expectedCurrentHash) {
      throw new Error("文件在最终提交前被外部修改");
    }
    renameSync(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
};

export class ReviewUndoService {
  private readonly stateRoot: string;
  private readonly backupRoot: string;
  private readonly baselines?: ReviewBaselineReader;
  private readonly runGitApply: RunGitApply;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: ReviewUndoServiceOptions) {
    this.stateRoot = options.stateRoot;
    this.backupRoot = options.backupRoot;
    this.baselines = options.baselines;
    this.runGitApply = options.runGitApply || defaultRunGitApply;
  }

  load(request: PrepareReviewUndoRequest): Promise<ReviewUndoLoadResult> {
    let projectPath: string;
    let transactionId: string;
    try {
      ({ projectPath, transactionId } = this.validatePrepareRequest(request));
      void projectPath;
    } catch (error) {
      return Promise.resolve({ success: false, error: this.errorMessage(error) });
    }
    return this.enqueue(transactionId, () => {
      try {
        const stateDir = join(this.stateRoot, transactionId);
        if (!existsSync(join(stateDir, "manifest.json"))) {
          return { success: true, state: null };
        }
        const manifest = this.loadManifest(transactionId);
        this.recoverPending(stateDir, manifest);
        return { success: true, state: this.buildState(stateDir, manifest) };
      } catch (error) {
        return { success: false, error: this.errorMessage(error) };
      }
    });
  }

  prepare(request: PrepareReviewUndoRequest): Promise<ReviewUndoResult> {
    let projectPath: string;
    let transactionId: string;
    let sourceHash: string;
    try {
      ({ projectPath, transactionId, sourceHash } = this.validatePrepareRequest(request));
    } catch (error) {
      return Promise.resolve({ success: false, error: this.errorMessage(error) });
    }
    return this.enqueue(transactionId, () => {
      try {
        return this.prepareLocked(request, projectPath, transactionId, sourceHash);
      } catch (error) {
        return { success: false, error: this.errorMessage(error) };
      }
    });
  }

  apply(
    transactionId: string,
    expectedVersion: number,
    target: ReviewUndoTarget,
  ): Promise<ReviewUndoResult> {
    if (!/^[a-f\d]{64}$/.test(transactionId)) {
      return Promise.resolve({ success: false, error: "Invalid review transaction" });
    }
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return Promise.resolve({ success: false, error: "Invalid review version" });
    }
    return this.enqueue(transactionId, () => {
      try {
        return this.applyLocked(transactionId, expectedVersion, target);
      } catch (error) {
        return { success: false, error: this.errorMessage(error) };
      }
    });
  }

  private enqueue<T>(key: string, action: () => T): Promise<T> {
    const previous = this.queues.get(key) || Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const queued = previous.catch(() => undefined).then(() => gate);
    this.queues.set(key, queued);
    return previous
      .catch(() => undefined)
      .then(action)
      .finally(() => {
        release();
        if (this.queues.get(key) === queued) this.queues.delete(key);
      });
  }

  private validatePrepareRequest(request: PrepareReviewUndoRequest) {
    if (!request || typeof request !== "object") throw new Error("Invalid review request");
    if (typeof request.reviewId !== "string" || !request.reviewId.trim() || request.reviewId.length > 2048) {
      throw new Error("Invalid review id");
    }
    if (typeof request.projectPath !== "string" || !request.projectPath.trim()) {
      throw new Error("Invalid project path");
    }
    if (!Array.isArray(request.files) || request.files.length === 0 || request.files.length > MAX_REVIEW_FILES) {
      throw new Error("Invalid review files");
    }
    const projectPath = realpathSync(resolve(request.projectPath));
    if (!statSync(projectPath).isDirectory()) throw new Error("Project path is not a directory");
    const sourceJson = JSON.stringify(request.files);
    if (Buffer.byteLength(sourceJson, "utf8") > MAX_PATCH_BYTES) throw new Error("Review patch data is too large");
    const sourceHash = hashBytes(sourceJson);
    const transactionId = hashBytes(`${projectPath}\0${request.reviewId}\0${sourceHash}`);
    return { projectPath, sourceHash, transactionId };
  }

  private prepareLocked(
    request: PrepareReviewUndoRequest,
    projectPath: string,
    transactionId: string,
    sourceHash: string,
  ): ReviewUndoResult {
    this.removeStaleTemporaryState(transactionId);
    mkdirSync(this.stateRoot, { recursive: true });
    mkdirSync(this.backupRoot, { recursive: true });
    const stateDir = join(this.stateRoot, transactionId);
    const cached = this.readUsableManifest(transactionId);
    if (cached) {
      this.recoverPending(stateDir, cached);
      return { success: true, state: this.buildState(stateDir, cached) };
    }
    // 无缓存、版本过期或已损坏：丢弃旧目录后重新推导
    if (existsSync(stateDir)) rmSync(stateDir, { recursive: true, force: true });

    const tempStateDir = `${stateDir}.${process.pid}.${randomUUID()}.tmp`;
    rmSync(tempStateDir, { recursive: true, force: true });
    mkdirSync(join(tempStateDir, "baseline"), { recursive: true });
    try {
      const grouped = this.groupSourceFiles(request.files, projectPath);
      const files = grouped.map((source, index) => this.prepareFile(
        tempStateDir,
        projectPath,
        source,
        index,
      ));
      this.markRenamePairs(tempStateDir, projectPath, files);
      const now = Date.now();
      const manifest: ReviewManifest = {
        schemaVersion: MANIFEST_VERSION,
        transactionId,
        reviewId: request.reviewId,
        sourceHash,
        projectPath,
        version: 0,
        createdAt: now,
        updatedAt: now,
        files,
      };
      writeJsonAtomic(join(tempStateDir, "manifest.json"), manifest);
      if (existsSync(stateDir)) rmSync(stateDir, { recursive: true, force: true });
      renameSync(tempStateDir, stateDir);
      return { success: true, state: this.buildState(stateDir, manifest) };
    } finally {
      rmSync(tempStateDir, { recursive: true, force: true });
    }
  }

  private removeStaleTemporaryState(transactionId: string) {
    if (!existsSync(this.stateRoot)) return;
    const prefix = `${transactionId}.`;
    for (const entry of readdirSync(this.stateRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(prefix) && entry.name.endsWith(".tmp")) {
        rmSync(join(this.stateRoot, entry.name), { recursive: true, force: true });
      }
    }
  }

  private groupSourceFiles(files: ReviewUndoSourceFile[], projectPath: string) {
    const grouped = new Map<string, ReviewUndoSourceFile & { relativePath: string }>();
    for (const source of files) {
      if (!source || typeof source.file !== "string" || !source.file.trim()) continue;
      // 允许文件（甚至父目录）已不存在：新整理的 diff 清单会把「被写入过但
      // 随后被删除」的源码文件带进来，不能因为一个文件缺失就让整次准备失败。
      const resolved = this.resolveTarget(projectPath, source.file, true);
      const key = process.platform === "win32" ? resolved.relativePath.toLowerCase() : resolved.relativePath;
      const existing = grouped.get(key);
      const patches = Array.isArray(source.patches)
        ? source.patches.filter((patch): patch is string => typeof patch === "string" && !!patch.trim())
        : [];
      if (existing) {
        for (const patch of patches) {
          if (!existing.patches.includes(patch)) existing.patches.push(patch);
        }
        if (source.status) existing.status = source.status;
        if (source.statusExplicit) existing.statusExplicit = true;
        if (source.baselineRef) existing.baselineRef = source.baselineRef;
      } else {
        grouped.set(key, {
          file: source.file,
          patches: [...new Set(patches)],
          status: source.status,
          statusExplicit: source.statusExplicit === true,
          ...(source.baselineRef ? { baselineRef: source.baselineRef } : {}),
          relativePath: resolved.relativePath,
        });
      }
    }
    if (grouped.size === 0) throw new Error("No review files");
    return [...grouped.values()];
  }

  private prepareFile(
    stateDir: string,
    projectPath: string,
    source: ReviewUndoSourceFile & { relativePath: string },
    index: number,
  ): ManifestFile {
    const base: ManifestFile = {
      sourceFile: source.file,
      relativePath: source.relativePath,
      status: source.status,
      statusExplicit: source.statusExplicit,
      supported: false,
    };
    try {
      // 撤销只信任工具执行前抓到的字节快照。provider 补丁可能过期、被截断，
      // 或者上下文与当前磁盘不一致；从它反向推导「修改前内容」是过去
      // 「无法安全撤销」的主要来源，这里不再使用 patches。
      const ref = source.baselineRef;
      if (!ref) {
        throw new Error("该文件没有可信的修改前快照");
      }
      if (
        (ref.before !== null && !SHA256_PATTERN.test(ref.before))
        || (ref.after !== null && !SHA256_PATTERN.test(ref.after))
      ) {
        throw new Error("修改前快照标识无效");
      }

      const target = this.resolveTarget(projectPath, source.relativePath, true);
      const current = readSnapshot(target.filePath);
      const currentDigest = current.exists ? hashBytes(current.content as Buffer) : null;
      // after 是本轮结束时磁盘内容的指纹。不一致说明该轮之后文件又被修改过，
      // 此时撤销会把后续改动一并回退，必须拒绝。
      if (currentDigest !== ref.after) {
        // 例外：文件已经回到本轮起点（同一轮内改了又改回）。这时没有净改动，
        // 残留的 diff 卡片不应让撤销报「之后又被修改」。
        const backAtBaseline = (() => {
          if (ref.before === null) return !current.exists;
          if (!current.exists || !this.baselines) return false;
          try {
            return hashBytes(this.baselines.get(ref.before)) === currentDigest;
          } catch {
            return false;
          }
        })();
        if (!backAtBaseline) {
          throw new Error("文件在此次审核之后又被修改（可能来自格式化或脚本），已停止撤销");
        }
        const baselineFile = current.exists ? `baseline/${index}.bin` : undefined;
        if (baselineFile && current.content) {
          writeFileDurably(join(stateDir, baselineFile), current.content);
        }
        return {
          ...base,
          supported: true,
          baseline: toStoredSnapshot(current, baselineFile),
          expected: toStoredSnapshot(current),
        };
      }

      let baseline: Snapshot;
      if (ref.before === null) {
        baseline = missingSnapshot();
      } else {
        if (!this.baselines) throw new Error("撤销快照存储不可用");
        const content = this.baselines.get(ref.before);
        // 快照里记录了修改前的权限位；删除文件后 current 不存在，不能再用
        // current.mode 兜底，否则可执行文件会以 0644 恢复。
        const refMode = typeof ref.beforeMode === "number"
          && Number.isInteger(ref.beforeMode)
          && ref.beforeMode >= 0
          && ref.beforeMode <= 0o777
          ? ref.beforeMode
          : undefined;
        const mode = refMode ?? (current.exists ? current.mode : 0o644);
        baseline = {
          exists: true,
          content,
          mode,
          hash: snapshotHash(true, content, mode),
        };
      }
      // 内容没有变化（只有 mode 之类元数据差异）时不生成空补丁，
      // 直接让基线等于当前快照，buildState 会显示为「已撤销」。
      if (baseline.exists && current.exists && snapshotContentEquals(baseline, current)) {
        baseline = current;
      }

      const baselineFile = baseline.exists ? `baseline/${index}.bin` : undefined;
      if (baselineFile) writeFileDurably(join(stateDir, baselineFile), baseline.content as Buffer);
      return {
        ...base,
        supported: true,
        baseline: toStoredSnapshot(baseline, baselineFile),
        expected: toStoredSnapshot(current),
      };
    } catch (error) {
      return { ...base, error: this.errorMessage(error) };
    }
  }

  /**
   * 工具把 a 重命名为 b 时，b 在快照里表现为「原本不存在的新增文件」。
   * 单独撤销 b 只会删除它，而 a 已经被移走——内容就丢了。这里把内容相同的
   * added/deleted 配对识别出来，禁用新增文件的单独撤销（保守但不会丢数据）。
   */
  private markRenamePairs(stateDir: string, projectPath: string, files: ManifestFile[]) {
    const deleted = files.filter((file) =>
      file.supported && file.baseline?.exists === true && file.expected?.exists === false
    );
    if (deleted.length === 0) return;
    const deletedByHash = new Map<string, ManifestFile>();
    for (const file of deleted) {
      try {
        const snapshot = storedSnapshotContent(stateDir, file.baseline as StoredSnapshot);
        if (snapshot.content) deletedByHash.set(hashBytes(snapshot.content), file);
      } catch {
        // 基线不可读时无法判断，保持原有判定。
      }
    }
    if (deletedByHash.size === 0) return;
    for (const file of files) {
      if (!file.supported || !file.baseline || file.baseline.exists || file.expected?.exists !== true) {
        continue;
      }
      try {
        const target = this.resolveTarget(projectPath, file.relativePath, true);
        const current = readSnapshot(target.filePath);
        if (!current.exists || !current.content) continue;
        const match = deletedByHash.get(hashBytes(current.content as Buffer));
        if (!match) continue;
        file.supported = false;
        file.error = `检测到与 ${match.sourceFile} 的重命名关系，无法单独撤销，避免内容丢失`;
      } catch {
        // 读不到当前内容时保持原有判定。
      }
    }
  }

  private buildState(stateDir: string, manifest: ReviewManifest): ReviewUndoState {
    const files: ReviewUndoFileState[] = manifest.files.map((file) => {
      if (!file.supported || !file.baseline || !file.expected) {
        return {
          file: file.sourceFile,
          status: normalizeStatus(file.status),
          patch: "",
          additions: 0,
          deletions: 0,
          hunkCount: 0,
          undoable: false,
          reverted: false,
          error: file.error || "当前文件无法安全撤销",
        };
      }
      const target = this.resolveTarget(manifest.projectPath, file.relativePath, true);
      const current = readSnapshot(target.filePath);
      if (current.hash !== file.expected.hash) {
        throw new Error(`${file.relativePath} 在审核撤销之外发生了修改，已停止操作以避免覆盖`);
      }
      const baseline = storedSnapshotContent(stateDir, file.baseline);
      const patch = generateCanonicalPatch(file.relativePath, baseline, current);
      const counts = countPatchChanges(patch);
      const reverted = snapshotEquals(baseline, current) || snapshotContentEquals(baseline, current);
      const status: ReviewUndoFileStatus = !baseline.exists && current.exists
        ? "added"
        : baseline.exists && !current.exists
          ? "deleted"
          : "modified";
      return {
        file: file.sourceFile,
        status,
        patch,
        additions: counts.additions,
        deletions: counts.deletions,
        hunkCount: parsePatchHunks(patch).length,
        undoable: !reverted,
        reverted,
      };
    });
    const unsupported = files.find((file) => !!file.error);
    const allReverted = files.length > 0 && files.every((file) => file.reverted);
    const canUndoAll = !unsupported && files.some((file) => file.undoable);
    const undoAllReason = unsupported
      ? `无法撤销全部修改：${unsupported.file}：${unsupported.error}`
      : allReverted
        ? "已撤销全部修改"
        : canUndoAll
          ? undefined
          : "没有可撤销的修改";
    return {
      transactionId: manifest.transactionId,
      version: manifest.version,
      files,
      canUndoAll,
      allReverted,
      undoAllReason,
    };
  }

  private applyLocked(
    transactionId: string,
    expectedVersion: number,
    target: ReviewUndoTarget,
  ): ReviewUndoResult {
    const stateDir = join(this.stateRoot, transactionId);
    const manifest = this.loadManifest(transactionId);
    this.recoverPending(stateDir, manifest);
    if (manifest.version !== expectedVersion) {
      return {
        success: false,
        stale: true,
        error: "审核状态已更新，请根据最新内容重试",
      };
    }
    const currentState = this.buildState(stateDir, manifest);
    const targetIndexes = this.resolveTargetIndexes(manifest, currentState, target);
    const changes = targetIndexes.map(({ fileIndex, hunkIndex, changeIndex }) => {
      const file = manifest.files[fileIndex];
      const baseline = storedSnapshotContent(stateDir, file.baseline as StoredSnapshot);
      const targetPath = this.resolveTarget(manifest.projectPath, file.relativePath, true).filePath;
      const before = readSnapshot(targetPath);
      let after = baseline;
      if (hunkIndex !== undefined) {
        const patch = generateCanonicalPatch(file.relativePath, baseline, before);
        const hunkPatch = changeIndex === undefined
          ? extractHunkPatch(patch, hunkIndex)
          : extractChangePatch(patch, hunkIndex, changeIndex);
        if (!hunkPatch) throw new Error("目标修改段已不存在，请刷新审核内容");
        try {
          after = applyPatchToSnapshot(
            file.relativePath,
            before,
            hunkPatch,
            true,
            this.runGitApply,
          );
        } catch (error) {
          throw new Error(`无法撤销该修改段：${this.errorMessage(error)}`);
        }
        if (after.exists && !before.exists && baseline.exists) {
          after = {
            ...after,
            mode: baseline.mode,
            hash: snapshotHash(true, after.content, baseline.mode),
          };
        }
      }
      return { fileIndex, file, targetPath, before, after };
    }).filter((change) => change.before.hash !== change.after.hash);
    if (changes.length === 0) return { success: false, error: "目标修改已撤销" };

    const operationId = `${Date.now()}-${randomUUID()}`;
    const pendingDirName = `pending-${operationId}`;
    const pendingDir = join(stateDir, pendingDirName);
    const backupPath = join(this.backupRoot, transactionId, operationId);
    mkdirSync(pendingDir, { recursive: true });
    mkdirSync(backupPath, { recursive: true });

    const pendingFiles: PendingFile[] = [];
    try {
      for (const change of changes) {
        const afterFile = change.after.exists ? `${pendingDirName}/${change.fileIndex}.bin` : undefined;
        if (afterFile) writeFileDurably(join(stateDir, afterFile), change.after.content as Buffer);
        if (change.before.exists) {
          writeFileDurably(
            join(backupPath, change.file.relativePath),
            change.before.content as Buffer,
          );
        } else {
          writeFileDurably(join(backupPath, `${change.file.relativePath}.missing`), "missing\n");
        }
        pendingFiles.push({
          fileIndex: change.fileIndex,
          before: toStoredSnapshot(change.before),
          after: toStoredSnapshot(change.after, afterFile),
        });
      }
    } catch (error) {
      rmSync(pendingDir, { recursive: true, force: true });
      rmSync(backupPath, { recursive: true, force: true });
      throw new Error(`创建撤销备份失败：${this.errorMessage(error)}`);
    }

    manifest.pending = {
      id: operationId,
      targetVersion: manifest.version + 1,
      snapshotDir: pendingDirName,
      files: pendingFiles,
    };
    manifest.updatedAt = Date.now();
    this.saveManifest(stateDir, manifest);

    const written: typeof changes = [];
    try {
      for (const change of changes) {
        this.assertCurrentSnapshot(manifest.projectPath, change.file.relativePath, change.before);
        writeSnapshotAtomic(change.targetPath, change.after, change.before.hash);
        const actual = readSnapshot(change.targetPath);
        if (!snapshotEquals(actual, change.after)) {
          // 内容一致但 mode 不同：Windows 的 chmod 不保证返回与 POSIX 位一致。
          // 以磁盘实际快照为准，保证后续写回校验与 manifest 的 hash 自洽。
          if (!snapshotContentEquals(actual, change.after)) {
            throw new Error(`${change.file.relativePath} 写回校验失败`);
          }
          change.after = actual;
        }
        written.push(change);
      }
    } catch (error) {
      let rollbackError: unknown;
      try {
        for (let index = written.length - 1; index >= 0; index -= 1) {
          const current = readSnapshot(written[index].targetPath);
          if (current.hash !== written[index].after.hash) {
            throw new Error(`${written[index].file.relativePath} 在自动恢复前被外部修改`);
          }
          writeSnapshotAtomic(
            written[index].targetPath,
            written[index].before,
            written[index].after.hash,
          );
        }
        delete manifest.pending;
        manifest.updatedAt = Date.now();
        this.saveManifest(stateDir, manifest);
        rmSync(pendingDir, { recursive: true, force: true });
      } catch (rollbackFailure) {
        rollbackError = rollbackFailure;
      }
      if (rollbackError) {
        throw new Error(
          `撤销写回失败且自动恢复未完成：${this.errorMessage(error)}；${this.errorMessage(rollbackError)}`,
        );
      }
      throw error;
    }

    for (const change of changes) {
      manifest.files[change.fileIndex].expected = toStoredSnapshot(change.after);
    }
    manifest.version += 1;
    manifest.updatedAt = Date.now();
    delete manifest.pending;
    this.saveManifest(stateDir, manifest);
    rmSync(pendingDir, { recursive: true, force: true });
    return {
      success: true,
      state: this.buildState(stateDir, manifest),
      backupPath,
    };
  }

  private resolveTargetIndexes(
    manifest: ReviewManifest,
    state: ReviewUndoState,
    target: ReviewUndoTarget,
  ): Array<{ fileIndex: number; hunkIndex?: number; changeIndex?: number }> {
    if (!target || typeof target !== "object") throw new Error("Invalid undo target");
    if (target.kind === "all") {
      if (!state.canUndoAll) throw new Error(state.undoAllReason || "无法撤销全部修改");
      return manifest.files.flatMap((file, fileIndex) =>
        file.supported && state.files[fileIndex]?.undoable ? [{ fileIndex }] : []
      );
    }
    if (typeof target.file !== "string" || !target.file) throw new Error("Invalid undo file");
    const fileIndex = manifest.files.findIndex((file) => file.sourceFile === target.file);
    if (fileIndex < 0) throw new Error("审核文件不存在");
    const fileState = state.files[fileIndex];
    if (!manifest.files[fileIndex].supported || !fileState.undoable) {
      throw new Error(fileState.error || "该文件没有可撤销的修改");
    }
    if (target.kind === "file") return [{ fileIndex }];
    if (target.kind !== "hunk" || !Number.isInteger(target.hunkIndex)) {
      throw new Error("Invalid undo hunk");
    }
    if (target.hunkIndex < 0 || target.hunkIndex >= fileState.hunkCount) {
      throw new Error("目标修改段已不存在，请刷新审核内容");
    }
    if (target.changeIndex !== undefined
      && (!Number.isInteger(target.changeIndex) || target.changeIndex < 0)
    ) {
      throw new Error("Invalid undo change");
    }
    return [{
      fileIndex,
      hunkIndex: target.hunkIndex,
      ...(target.changeIndex !== undefined ? { changeIndex: target.changeIndex } : {}),
    }];
  }

  private recoverPending(stateDir: string, manifest: ReviewManifest) {
    const pending = manifest.pending;
    if (!pending) return;
    for (const entry of pending.files) {
      const file = manifest.files[entry.fileIndex];
      if (!file?.supported) throw new Error("待恢复撤销事务引用了无效文件");
      const target = this.resolveTarget(manifest.projectPath, file.relativePath, true);
      const current = readSnapshot(target.filePath);
      if (current.hash === entry.after.hash) continue;
      const after = storedSnapshotContent(stateDir, entry.after);
      // mode 在 Windows 上不可靠：内容已经写回成功但 hash（含 mode）不一致时，
      // 应视为已完成，而不是判成「外部修改」把事务永久卡死。
      if (snapshotContentEquals(current, after)) continue;
      if (current.hash !== entry.before.hash) {
        throw new Error(`${file.relativePath} 在撤销事务恢复期间被外部修改，已停止自动恢复`);
      }
      writeSnapshotAtomic(target.filePath, after, entry.before.hash);
    }
    for (const entry of pending.files) {
      // 以磁盘实际状态为准：写回时 chmod 在 Windows 上可能与预期 mode 不同，
      // 继续沿用计划快照的 hash 会让下一次 buildState 误判为外部修改。
      const file = manifest.files[entry.fileIndex];
      const target = this.resolveTarget(manifest.projectPath, file.relativePath, true);
      const actual = readSnapshot(target.filePath);
      manifest.files[entry.fileIndex].expected = {
        exists: actual.exists,
        hash: actual.hash,
        mode: actual.mode,
      };
    }
    manifest.version = pending.targetVersion;
    manifest.updatedAt = Date.now();
    delete manifest.pending;
    this.saveManifest(stateDir, manifest);
    rmSync(join(stateDir, pending.snapshotDir), { recursive: true, force: true });
  }

  private assertCurrentSnapshot(projectPath: string, relativePath: string, expected: Snapshot) {
    const target = this.resolveTarget(projectPath, relativePath, true);
    const current = readSnapshot(target.filePath);
    if (current.hash !== expected.hash) {
      throw new Error(`${relativePath} 在撤销期间被外部修改，已中止`);
    }
  }

  private resolveTarget(projectPath: string, rawFile: string, allowMissing: boolean) {
    if (typeof rawFile !== "string" || !rawFile.trim() || /[\0\r\n\t]/.test(rawFile)) {
      throw new Error("Invalid file path");
    }
    const requested = isAbsolute(rawFile) ? resolve(rawFile) : resolve(projectPath, rawFile);
    if (!isPathInside(projectPath, requested) || requested === projectPath) {
      throw new Error("File is outside the project directory");
    }
    const relativePath = normalizeSlashes(relative(projectPath, requested));
    if (relativePath.split("/").some((part) => part.toLowerCase() === ".git")) {
      throw new Error("Git metadata files cannot be changed through review undo");
    }

    const parts = relativePath.split("/").filter(Boolean);
    let cursor = projectPath;
    for (let index = 0; index < parts.length - 1; index += 1) {
      cursor = join(cursor, parts[index]);
      if (!existsSync(cursor)) {
        if (!allowMissing) throw new Error("Target parent directory does not exist");
        break;
      }
      const info = lstatSync(cursor);
      if (info.isSymbolicLink()) throw new Error("符号链接路径不支持审核撤销");
      if (!info.isDirectory()) throw new Error("目标文件父路径不是目录");
      if (!isPathInside(projectPath, realpathSync(cursor))) {
        throw new Error("File is outside the project directory");
      }
    }
    if (existsSync(requested)) {
      const info = lstatSync(requested);
      if (info.isSymbolicLink()) throw new Error("符号链接文件不支持审核撤销");
      if (!info.isFile()) throw new Error("目标路径不是普通文件");
      if (!isPathInside(projectPath, realpathSync(requested))) {
        throw new Error("File is outside the project directory");
      }
    } else if (!allowMissing && !existsSync(dirname(requested))) {
      throw new Error("Target path does not exist");
    }
    return { filePath: requested, relativePath: parts.join(sep) };
  }

  /** 缓存不可用（无文件、版本过期、损坏、项目路径变化）时返回 null，让调用方重新推导。 */
  private readUsableManifest(transactionId: string): ReviewManifest | null {
    try {
      return this.loadManifest(transactionId);
    } catch {
      return null;
    }
  }

  private loadManifest(transactionId: string): ReviewManifest {
    const manifestPath = join(this.stateRoot, transactionId, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReviewManifest;
    if (
      manifest.schemaVersion !== MANIFEST_VERSION
      || manifest.transactionId !== transactionId
      || !Array.isArray(manifest.files)
    ) {
      throw new Error("审核撤销状态文件无效");
    }
    const canonicalProject = realpathSync(manifest.projectPath);
    if (canonicalProject !== manifest.projectPath) throw new Error("审核项目路径已变化");
    return manifest;
  }

  private saveManifest(stateDir: string, manifest: ReviewManifest) {
    writeJsonAtomic(join(stateDir, "manifest.json"), manifest);
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
