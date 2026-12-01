import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  PrepareReviewUndoRequest,
  ReviewUndoState,
} from "../../shared/review-undo";
import {
  hashBaselineContent,
  ReviewBaselineStore,
} from "../plugin-runtime/baseline-store";
import {
  ToolFileDiffFallback,
  type ComputedFileDiff,
} from "../plugin-runtime/turn-file-diff";
import { ReviewUndoService } from "./rebuild-file";

const tempDirs: string[] = [];

const createRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), "hpp-review-undo-test-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Hpp Test"], { cwd: dir });
  return dir;
};

const createService = (root?: string) => {
  const serviceRoot = root || mkdtempSync(join(tmpdir(), "hpp-review-state-test-"));
  if (!root) tempDirs.push(serviceRoot);
  const store = new ReviewBaselineStore(join(serviceRoot, "baselines"));
  return {
    root: serviceRoot,
    store,
    service: new ReviewUndoService({
      stateRoot: join(serviceRoot, "state"),
      backupRoot: join(serviceRoot, "backups"),
      baselines: store,
    }),
  };
};

const commit = (dir: string, message: string) => {
  execFileSync("git", ["add", "--all"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
};

const diff = (dir: string, ...args: string[]) => execFileSync(
  "git",
  ["diff", "--no-ext-diff", ...args],
  { cwd: dir, encoding: "utf8" },
);

const writeLines = (file: string, lines: string[]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`);
};

const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

const startTracking = (store: ReviewBaselineStore, dir: string, files: string[]) => {
  const fallback = new ToolFileDiffFallback(store);
  for (const file of files) {
    fallback.onToolStart(dir, { toolKind: "write_file", filePath: file });
  }
  return fallback;
};

const resolveTracked = (
  fallback: ToolFileDiffFallback,
  dir: string,
  files: string[],
): ComputedFileDiff[] => files
  .map((filePath) => fallback.resolve(dir, { toolKind: "write_file", filePath }))
  .filter((value): value is ComputedFileDiff => !!value);

/** 模拟真实链路：tool_start 抓快照 → 编辑 → tool_end 自算 diff 并落盘快照。 */
const track = (
  store: ReviewBaselineStore,
  dir: string,
  files: string[],
  edit: () => void,
) => {
  const fallback = startTracking(store, dir, files);
  edit();
  return resolveTracked(fallback, dir, files);
};

const sources = (diffs: ComputedFileDiff[]): PrepareReviewUndoRequest["files"] =>
  diffs.map((computed) => ({
    file: computed.file,
    patches: [computed.patch],
    status: computed.status,
    statusExplicit: computed.statusExplicit,
    ...(computed.baselineRef ? { baselineRef: computed.baselineRef } : {}),
  }));

const prepare = async (
  service: ReviewUndoService,
  projectPath: string,
  files: PrepareReviewUndoRequest["files"],
  reviewId = "message-1",
): Promise<ReviewUndoState> => {
  const result = await service.prepare({ reviewId, projectPath, files });
  if (!result.success) throw new Error(result.error);
  return result.state;
};

const apply = async (
  service: ReviewUndoService,
  state: ReviewUndoState,
  target: Parameters<ReviewUndoService["apply"]>[2],
) => service.apply(state.transactionId, state.version, target);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ReviewUndoService", () => {
  it("undoes independent final hunks and restores state after remount", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { root, store, service } = createService();
    const file = join(dir, "a.txt");
    const base = Array.from({ length: 20 }, (_, index) => `line${index + 1}`);
    writeLines(file, base);
    commit(dir, "base");

    const edited = [...base];
    edited[0] = "line1-A";
    edited[19] = "line20-B";
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, edited));
    const files = sources(diffs);

    const initial = await prepare(service, dir, files);
    expect(initial.files[0]).toMatchObject({ hunkCount: 2, undoable: true });

    const first = await apply(service, initial, { kind: "hunk", file: "a.txt", hunkIndex: 0 });
    expect(first.success).toBe(true);
    if (!first.success) return;
    const afterFirst = [...base];
    afterFirst[19] = "line20-B";
    expect(read(file)).toBe(`${afterFirst.join("\n")}\n`);
    expect(first.state.files[0]).toMatchObject({ hunkCount: 1, additions: 1, deletions: 1 });

    const remountedService = new ReviewUndoService({
      stateRoot: join(root, "state"),
      backupRoot: join(root, "backups"),
      baselines: store,
    });
    const remounted = await prepare(remountedService, dir, files);
    expect(remounted.version).toBe(1);
    expect(remounted.files[0]).toMatchObject({ hunkCount: 1, undoable: true });

    const second = await apply(service, remounted, { kind: "hunk", file: "a.txt", hunkIndex: 0 });
    expect(second.success).toBe(true);
    expect(read(file)).toBe(`${base.join("\n")}\n`);
  });

  it("keeps the latest snapshot when a file is edited repeatedly in one turn", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    const base = Array.from({ length: 20 }, (_, index) => `line${index + 1}`);
    writeLines(file, base);
    commit(dir, "base");

    const fallback = startTracking(store, dir, ["a.txt"]);
    const firstEdit = [...base];
    firstEdit[0] = "line1-A";
    writeLines(file, firstEdit);
    resolveTracked(fallback, dir, ["a.txt"]);

    const finalEdit = [...firstEdit];
    finalEdit[19] = "line20-B";
    writeLines(file, finalEdit);
    const diffs = resolveTracked(fallback, dir, ["a.txt"]);
    expect(diffs).toHaveLength(1);

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0].hunkCount).toBe(2);

    const result = await apply(service, state, { kind: "file", file: "a.txt" });
    expect(result.success).toBe(true);
    expect(read(file)).toBe(`${base.join("\n")}\n`);
  });

  it("collapses dependent edits to the same line into one undoable final hunk", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old", "keep"]);
    commit(dir, "base");

    const fallback = startTracking(store, dir, ["a.txt"]);
    writeLines(file, ["mid", "keep"]);
    resolveTracked(fallback, dir, ["a.txt"]);
    writeLines(file, ["new", "keep"]);
    const diffs = resolveTracked(fallback, dir, ["a.txt"]);

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0]).toMatchObject({ hunkCount: 1, additions: 1, deletions: 1 });

    const result = await apply(service, state, { kind: "hunk", file: "a.txt", hunkIndex: 0 });
    expect(result.success).toBe(true);
    expect(read(file)).toBe("old\nkeep\n");
  });

  it("ignores unparsable provider patch content when a snapshot exists", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "db.sql");
    writeLines(file, ["select 1;", "-- 旧注释", "select 2;"]);
    commit(dir, "base");

    const edited = ["select 1;", "-- 新注释", "select 2;"];
    const diffs = track(store, dir, ["db.sql"], () => writeLines(file, edited));
    expect(diffs).toHaveLength(1);
    const computed = diffs[0];
    expect(computed.baselineRef).toBeTruthy();

    // 用户截图里的故障补丁：正文里删除的 SQL 注释被误当作文件头。
    // 撤销不再解析补丁，所以无论补丁长什么样都能正确回退。
    const hostilePatch = [
      "diff --git a/db.sql b/db.sql",
      "--- a/db.sql",
      "+++ b/db.sql",
      "@@ -1,3 +1,3 @@",
      " select 1;",
      "--- 旧注释",
      "+-- 新注释",
      " select 2;",
    ].join("\n");

    const state = await prepare(service, dir, [{
      file: "db.sql",
      patches: [hostilePatch],
      status: "modified",
      ...(computed.baselineRef ? { baselineRef: computed.baselineRef } : {}),
    }]);
    expect(state.files[0].undoable).toBe(true);

    const result = await apply(service, state, { kind: "file", file: "db.sql" });
    expect(result.success).toBe(true);
    expect(read(file)).toBe("select 1;\n-- 旧注释\nselect 2;\n");
  });

  it("ignores multi-file and rename patches when each file has its own snapshot", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    writeLines(join(dir, "a.txt"), ["a"]);
    writeLines(join(dir, "b.txt"), ["b"]);
    commit(dir, "base");

    const fallback = startTracking(store, dir, ["a.txt", "b.txt"]);
    writeLines(join(dir, "a.txt"), ["a-edit"]);
    writeLines(join(dir, "b.txt"), ["b-edit"]);
    const diffs = resolveTracked(fallback, dir, ["a.txt", "b.txt"]);
    expect(diffs).toHaveLength(2);

    const combinedPatch = diff(dir);
    const state = await prepare(service, dir, diffs.map((computed) => ({
      file: computed.file,
      patches: [combinedPatch],
      status: computed.status,
      statusExplicit: computed.statusExplicit,
      ...(computed.baselineRef ? { baselineRef: computed.baselineRef } : {}),
    })));
    expect(state.files.every((fileState) => fileState.undoable)).toBe(true);

    const result = await apply(service, state, { kind: "all" });
    expect(result.success).toBe(true);
    expect(read(join(dir, "a.txt"))).toBe("a\n");
    expect(read(join(dir, "b.txt"))).toBe("b\n");
  });

  it("loads only an existing persisted transaction", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["new"]));
    const request = {
      reviewId: "persisted-load",
      projectPath: dir,
      files: sources(diffs),
    };

    expect(await service.load(request)).toEqual({ success: true, state: null });
    const prepared = await service.prepare(request);
    expect(prepared.success).toBe(true);
    const loaded = await service.load(request);
    expect(loaded.success).toBe(true);
    if (!loaded.success) return;
    expect(loaded.state?.transactionId).toBe(prepared.success ? prepared.state.transactionId : "");
  });

  it("supports paths containing spaces and non-ASCII characters", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const relativePath = "目录/a space 中文.txt";
    const file = join(dir, relativePath);
    writeLines(file, ["old", "keep"]);
    commit(dir, "base");
    const diffs = track(store, dir, [relativePath], () => writeLines(file, ["new", "keep"]));

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0]).toMatchObject({ undoable: true, hunkCount: 1 });
    const result = await apply(service, state, {
      kind: "hunk",
      file: relativePath,
      hunkIndex: 0,
    });
    expect(result.success).toBe(true);
    expect(read(file)).toBe("old\nkeep\n");
  });

  it("serializes concurrent requests and rejects the stale version", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    const base = Array.from({ length: 20 }, (_, index) => `line${index + 1}`);
    writeLines(file, base);
    commit(dir, "base");
    const edited = [...base];
    edited[0] = "line1-A";
    edited[19] = "line20-B";
    const state = await prepare(service, dir, sources(
      track(store, dir, ["a.txt"], () => writeLines(file, edited)),
    ));

    const [first, second] = await Promise.all([
      apply(service, state, { kind: "hunk", file: "a.txt", hunkIndex: 0 }),
      apply(service, state, { kind: "hunk", file: "a.txt", hunkIndex: 1 }),
    ]);
    expect(first.success).toBe(true);
    expect(second).toMatchObject({ success: false, stale: true });
    const expected = [...base];
    expected[19] = "line20-B";
    expect(read(file)).toBe(`${expected.join("\n")}\n`);
  });

  it("undoes a single change point inside a merged hunk", { timeout: 30000 }, async () => {
    // 复刻用户实测场景：三处单行修改间距 4 行，git 用 3 行上下文把
    // 它们合并成一个 hunk；撤销按钮按修改点渲染，必须能只回退其中一处。
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "test.txt");
    const base = Array.from({ length: 20 }, (_, index) => `第${String(index + 1).padStart(2, "0")}行：原始`);
    writeLines(file, base);
    commit(dir, "base");
    const edited = [...base];
    edited[2] = "第03行：改动一";
    edited[7] = "第08行：改动二";
    edited[12] = "第13行：改动三";
    const diffs = track(store, dir, ["test.txt"], () => writeLines(file, edited));

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0].hunkCount).toBe(1); // 三个修改点被合并成一个 hunk

    // 三个修改点各自可撤销，且只影响自己那一行。
    const undoSecond = await apply(service, state, {
      kind: "hunk", file: "test.txt", hunkIndex: 0, changeIndex: 1,
    });
    expect(undoSecond.success).toBe(true);
    if (!undoSecond.success) return;
    expect(read(file).split("\n")).toEqual([
      ...base.slice(0, 2),
      "第03行：改动一",
      ...base.slice(3, 7),
      "第08行：原始",
      ...base.slice(8, 12),
      "第13行：改动三",
      ...base.slice(13),
      "",
    ]);

    // 撤销第一个修改点后，其余修改点序号前移但内容保持可定位。
    const undoFirst = await apply(service, undoSecond.state, {
      kind: "hunk", file: "test.txt", hunkIndex: 0, changeIndex: 0,
    });
    expect(undoFirst.success).toBe(true);
    if (!undoFirst.success) return;
    expect(read(file)).toContain("第03行：原始");
    expect(read(file)).toContain("第13行：改动三");

    // 越界的修改点序号报错而不是误伤其他行。
    const outOfRange = await apply(service, undoFirst.state, {
      kind: "hunk", file: "test.txt", hunkIndex: 0, changeIndex: 5,
    });
    expect(outOfRange.success).toBe(false);
    expect(read(file)).toContain("第13行：改动三");
  });

  it("unifies partial, file, and all undo in one transaction", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    const baseA = Array.from({ length: 20 }, (_, index) => `a${index + 1}`);
    const baseB = ["b1", "b2"];
    writeLines(a, baseA);
    writeLines(b, baseB);
    commit(dir, "base");
    const editedA = [...baseA];
    editedA[0] = "a1-edit";
    editedA[19] = "a20-edit";

    const fallback = startTracking(store, dir, ["a.txt", "b.txt"]);
    writeLines(a, editedA);
    writeLines(b, ["b1-edit", "b2"]);
    const diffs = resolveTracked(fallback, dir, ["a.txt", "b.txt"]);
    const state = await prepare(service, dir, sources(diffs));

    const partial = await apply(service, state, { kind: "hunk", file: "a.txt", hunkIndex: 0 });
    expect(partial.success).toBe(true);
    if (!partial.success) return;

    const all = await apply(service, partial.state, { kind: "all" });
    expect(all.success).toBe(true);
    if (!all.success) return;
    expect(all.state.allReverted).toBe(true);
    expect(read(a)).toBe(`${baseA.join("\n")}\n`);
    expect(read(b)).toBe(`${baseB.join("\n")}\n`);
  });

  it("preserves an external edit made after preparation", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old", "keep"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["agent", "keep"]));
    const state = await prepare(service, dir, sources(diffs));

    writeLines(file, ["external", "keep"]);
    const result = await apply(service, state, { kind: "file", file: "a.txt" });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain("审核撤销之外");
    expect(read(file)).toBe("external\nkeep\n");
  });

  it("refuses to undo a turn that has been modified by a later turn", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old", "keep"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["agent", "keep"]));

    // 后续轮次又改了同一个文件：本轮撤销若执行会连带回退后续改动。
    writeLines(file, ["later", "keep"]);
    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0].undoable).toBe(false);
    expect(state.files[0].error).toContain("之后又被修改");
    expect(read(file)).toBe("later\nkeep\n");
  });

  it("treats a file restored to the turn baseline as already reverted", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old", "keep"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["agent", "keep"]));

    // 同一轮里改了又改回：消息里的 diff 卡片可能残留，但已经没有净改动。
    writeLines(file, ["old", "keep"]);
    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0]).toMatchObject({ reverted: true, undoable: false });
    expect(state.files[0].error).toBeUndefined();
    expect(state.canUndoAll).toBe(false);
    expect(read(file)).toBe("old\nkeep\n");
  });

  it("refuses to undo when the snapshot object is unavailable", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { root, store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["new"]));
    const beforeSha = diffs[0].baselineRef?.before;
    expect(beforeSha).toBeTruthy();
    if (!beforeSha) return;

    rmSync(join(root, "baselines", "objects", beforeSha.slice(0, 2), beforeSha), { force: true });

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0].undoable).toBe(false);
    expect(state.files[0].error).toContain("已失效");
    expect(read(file)).toBe("new\n");
  });

  it("refuses to undo files without a baseline snapshot", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old"]);
    commit(dir, "base");
    writeLines(file, ["new"]);

    const state = await prepare(service, dir, [{
      file: "a.txt",
      patches: [diff(dir)],
      status: "modified",
    }]);
    expect(state.files[0].undoable).toBe(false);
    expect(state.files[0].error).toContain("没有可信的修改前快照");
    expect(state.canUndoAll).toBe(false);
    expect(read(file)).toBe("new\n");
  });

  it("backs up the pre-operation content before an atomic write", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old", "keep"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["new", "keep"]));
    const state = await prepare(service, dir, sources(diffs));

    const result = await apply(service, state, { kind: "file", file: "a.txt" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.backupPath).toBeTruthy();
    expect(read(join(result.backupPath as string, "a.txt"))).toBe("new\nkeep\n");
    expect(read(file)).toBe("old\nkeep\n");
  });

  it("handles added, deleted, and empty added files", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const deleted = join(dir, "deleted.txt");
    writeLines(deleted, ["restore me"]);
    commit(dir, "base");

    const added = join(dir, "added.txt");
    const empty = join(dir, "empty.txt");

    const fallback = startTracking(store, dir, ["added.txt", "deleted.txt", "empty.txt"]);
    writeLines(added, ["remove me"]);
    rmSync(deleted);
    writeFileSync(empty, "");
    const diffs = resolveTracked(fallback, dir, ["added.txt", "deleted.txt", "empty.txt"]);
    expect(diffs).toHaveLength(3);

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files.every((fileState) => !fileState.error)).toBe(true);

    const result = await apply(service, state, { kind: "all" });
    expect(result.success).toBe(true);
    expect(existsSync(added)).toBe(false);
    expect(existsSync(empty)).toBe(false);
    expect(read(deleted)).toBe("restore me\n");
  });

  it("refuses to undo an added file that is actually a rename target", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const oldFile = join(dir, "a.txt");
    writeLines(oldFile, ["keep me"]);
    commit(dir, "base");

    const fallback = startTracking(store, dir, ["a.txt", "b.txt"]);
    renameSync(oldFile, join(dir, "b.txt"));
    const diffs = resolveTracked(fallback, dir, ["a.txt", "b.txt"]);
    expect(diffs).toHaveLength(2);

    const state = await prepare(service, dir, sources(diffs));
    const removed = state.files.find((file) => file.file.endsWith("a.txt"));
    const added = state.files.find((file) => file.file.endsWith("b.txt"));
    // 只撤销 renamed-to 文件会删除它，而 renamed-from 已经被工具移走，
    // 内容会彻底丢失。新增文件必须被拒绝，原文件的删除仍可撤销。
    expect(removed?.undoable).toBe(true);
    expect(added?.undoable).toBe(false);
    expect(added?.error).toContain("重命名");
    expect(state.canUndoAll).toBe(false);
    expect(read(join(dir, "b.txt"))).toBe("keep me\n");
    expect(existsSync(oldFile)).toBe(false);
  });

  it("refuses to undo targets outside the project", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const outside = createRepo();
    const { store, service } = createService();
    const outsideFile = join(outside, "outside.txt");
    writeLines(outsideFile, ["changed"]);
    const beforeSha = store.put(Buffer.from("old\n"));

    const result = await service.prepare({
      reviewId: "outside",
      projectPath: dir,
      files: [{
        file: outsideFile,
        patches: [],
        baselineRef: {
          before: beforeSha,
          after: hashBaselineContent(Buffer.from("changed\n")),
        },
      }],
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain("outside the project");
    expect(read(outsideFile)).toBe("changed\n");
  });

  it("restores CRLF bytes edited four times in one turn (user regression)", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { store, service } = createService();
    const file = join(dir, "test.txt");
    const base = ["第一行", "第二行", "第三行", "第四行原始", "第五行", "第六行", "第七行"];
    const raw = (lines: string[]) => `${lines.join("\r\n")}\r\n`;
    writeFileSync(file, raw(base), "utf8");
    commit(dir, "base");

    const fallback = startTracking(store, dir, ["test.txt"]);
    const current = [...base];
    for (let round = 1; round <= 4; round++) {
      current[3] = `第四行第${round}次修改`;
      if (round === 4) current[5] = "第六行附带修改";
      writeFileSync(file, raw(current), "utf8");
      resolveTracked(fallback, dir, ["test.txt"]);
    }
    const diffs = resolveTracked(fallback, dir, ["test.txt"]);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].baselineRef).toBeTruthy();

    const state = await prepare(service, dir, sources(diffs));
    expect(state.files[0].undoable).toBe(true);

    const result = await apply(service, state, { kind: "file", file: "test.txt" });
    expect(result.success).toBe(true);
    // 逐字节断言（readFileSync 原样读，不经 read() 的 CRLF 归一化）
    expect(readFileSync(file, "utf8")).toBe(raw(base));
  });

  it("keeps snapshots readable after the service is recreated", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { root, store } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["old"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["new"]));
    const request = { reviewId: "restart", projectPath: dir, files: sources(diffs) };

    // 新进程（新 service 实例）只靠磁盘上的快照引用就能准备与撤销。
    const restarted = new ReviewUndoService({
      stateRoot: join(root, "state"),
      backupRoot: join(root, "backups"),
      baselines: new ReviewBaselineStore(join(root, "baselines")),
    });
    const state = await prepare(restarted, dir, request.files, request.reviewId);
    expect(state.files[0].undoable).toBe(true);

    const result = await apply(restarted, state, { kind: "file", file: "a.txt" });
    expect(result.success).toBe(true);
    expect(read(file)).toBe("old\n");
  });

  it("discards a cached transaction produced by an older derivation", { timeout: 30000 }, async () => {
    const dir = createRepo();
    const { root, store, service } = createService();
    const file = join(dir, "a.txt");
    writeLines(file, ["base"]);
    commit(dir, "base");
    const diffs = track(store, dir, ["a.txt"], () => writeLines(file, ["base", "added"]));
    const files = sources(diffs);

    const first = await prepare(service, dir, files);
    expect(first.files[0].undoable).toBe(true);

    // 把落盘的 manifest 退回旧版本号，模拟「推导逻辑升级前算出来的缓存」
    const manifestPath = join(root, "state", first.transactionId, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.schemaVersion = 2;
    manifest.files[0] = {
      sourceFile: join(dir, "a.txt"),
      relativePath: "a.txt",
      status: "modified",
      statusExplicit: false,
      supported: false,
      error: "旧版本留下的一次失败",
    };
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    // 同一个 reviewId + 同一组快照引用 => 同一个 transactionId，命中同一份缓存
    const second = await prepare(service, dir, files);
    expect(second.transactionId).toBe(first.transactionId);
    expect(second.files[0].error).toBeUndefined();
    expect(second.files[0].undoable).toBe(true);
  });

  it("rescans instead of trusting a cache written by an older derivation", async () => {
    const projectPath = mkdtempSync(join(tmpdir(), "hpp-review-proj-"));
    tempDirs.push(projectPath);
    writeFileSync(join(projectPath, "a.txt"), "base\n", "utf8");
    const { root, service } = createService();
    const request = {
      reviewId: "older-derivation",
      projectPath,
      files: [{ file: "a.txt", patches: [] }],
    };

    const first = await service.prepare(request);
    expect(first.success).toBe(true);
    if (!first.success) return;
    expect(first.state.files[0].error).toContain("没有可信的修改前快照");

    // 退回旧版本号，并塞一个本次推导不可能产出的错误文案
    const manifestPath = join(root, "state", first.state.transactionId, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.schemaVersion = 2;
    manifest.files[0].error = "旧版本留下的失败";
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    // 同一 reviewId + 同一组 files => 同一 transactionId，必然命中同一份缓存
    const second = await service.prepare(request);
    expect(second.success).toBe(true);
    if (!second.success) return;
    expect(second.state.transactionId).toBe(first.state.transactionId);
    expect(second.state.files[0].error).toContain("没有可信的修改前快照");
  });
});