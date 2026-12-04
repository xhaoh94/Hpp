import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";

import { buildGitPatchForHunks, parseGitPatch } from "../../shared/git-hunks";
import type {
  GitActionResult,
  GitBlameLine,
  GitBlameResult,
  GitBranch,
  GitBranchListResult,
  GitCloneResult,
  GitCommitDiffResult,
  GitCommitResult,
  GitConflictFileResult,
  GitDiffResult,
  GitFileChange,
  GitLogEntry,
  GitLogResult,
  GitConflictChoice,
  GitOperation,
  GitPushResult,
  GitRebaseAction,
  GitRebasePlanResult,
  GitRebaseStep,
  GitRepoProbeResult,
  GitStashFilesResult,
  GitStashListResult,
  GitStatus,
  GitWorktreeEntry,
  GitWorktreeListResult,
} from "../../shared/git-types";

const GIT_TIMEOUT_MS = 30_000;
// 慢网络下百兆仓库可能要几十分钟；低速检测会在连接真正卡死时提前失败，
// 这里的超时只防 git 因其他原因挂死，别设得太短让用户永远克隆不成功。
const GIT_CLONE_TIMEOUT_MS = 60 * 60_000;
const BLAME_LINE_LIMIT = 20_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

const REBASE_ACTIONS: GitRebaseAction[] = ["pick", "reword", "edit", "squash", "fixup", "drop"];

/** 传给 git 执行的 shell 片段里一律用正斜杠：sh 会把反斜杠当转义符。 */
const toPosixPath = (value: string) => value.replace(/\\/g, "/");

type GitResult = { stdout: string; stderr: string; code: number };

type GitRunOptions = { env?: Record<string, string>; timeoutMs?: number };

function errorMessage(error: unknown) {
  const stderr = (error as { stderr?: string | Buffer } | null)?.stderr;
  const detail = stderr ? String(stderr).trim() : "";
  if (detail) return detail.split(/\r?\n/).slice(0, 5).join("\n");
  return error instanceof Error ? error.message : String(error);
}

/**
 * Node 的超时只会结束直接子进程：git clone 退出后，它拉起的 git-remote-https /
 * index-pack 仍会继续下载，占着目标目录，清理时连文件都删不掉。
 * Windows 用 taskkill /T 结束整棵树，其他平台用 SIGKILL。
 */
function killGitTree(child: ReturnType<typeof execFile>) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // 打包后的 Electron 不一定能靠 PATH 找到 taskkill，用系统目录的绝对路径。
    const taskkill = process.env.SystemRoot ? join(process.env.SystemRoot, "System32", "taskkill.exe") : "taskkill";
    // taskkill 失败时至少结束直接子进程，别让 Promise 永远挂着。
    execFile(taskkill, ["/pid", String(child.pid), "/T", "/F"], () => child.kill());
    return;
  }
  child.kill("SIGKILL");
}

function runGitResult(cwd: string, args: string[], options: GitRunOptions = {}): Promise<GitResult> {
  const timeout = options.timeoutMs ?? GIT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(
      "git",
      args,
      {
        cwd,
        maxBuffer: GIT_MAX_BUFFER,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", ...options.env },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout || ""), stderr: String(stderr || ""), code: 0 });
          return;
        }
        const failure = error as {
          code?: number | string;
          killed?: boolean;
          signal?: string;
        };
        // 自己杀的树可能拿到退出码 1，先报超时，否则会被当成普通 git 失败。
        if (timedOut) {
          resolve({ stdout: "", stderr: `git 命令超时（${Math.round(timeout / 1000)} 秒）`, code: -1 });
          return;
        }
        if (typeof failure.code === "number") {
          resolve({ stdout: String(stdout || ""), stderr: String(stderr || ""), code: failure.code });
          return;
        }
        if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ stdout: "", stderr: `git 输出过大（超过 ${Math.round(GIT_MAX_BUFFER / 1024 / 1024)}MB）`, code: -1 });
          return;
        }
        if (failure.killed || failure.signal) {
          resolve({ stdout: "", stderr: `git 命令超时（${Math.round(timeout / 1000)} 秒）`, code: -1 });
          return;
        }
        reject(error);
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      killGitTree(child);
    }, timeout);
    child.on("close", () => clearTimeout(timer));
  });
}

async function runGit(cwd: string, args: string[]) {
  const result = await runGitResult(cwd, args);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} 退出码 ${result.code}`);
  }
  return result.stdout.trim();
}

/**
 * 不加 trim 的版本：`--porcelain -z` 里工作区改动的状态码是 " M"，
 * trim 会把前导空格吃掉，路径就少一个字符（" M README.md" → "EADME.md"）。
 */
async function runGitRaw(cwd: string, args: string[]) {
  const result = await runGitResult(cwd, args);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} 退出码 ${result.code}`);
  }
  return result.stdout;
}

const safePath = (value: unknown) => {
  if (typeof value !== "string") throw new Error("文件路径无效。");
  // Git 在 POSIX 上会把反斜杠当普通文件名字符（测试临时目录可能真的叫 C:\\temp...）；
  // 只有 Windows 才需要把路径分隔符统一成斜杠。
  const normalized = (process.platform === "win32" ? value.replace(/\\/g, "/") : value).replace(/^\.\/+/, "").trim();
  if (!normalized || normalized.startsWith("/") || isAbsolute(normalized)) throw new Error("文件路径必须是仓库相对路径。");
  if (normalized.split("/").some((part) => part === ".." || part === "")) throw new Error("文件路径不能跳出仓库。");
  return normalized;
};

const safePaths = (value: unknown) => {
  if (!Array.isArray(value) || value.length === 0) throw new Error("没有选择文件。");
  return [...new Set(value.map(safePath))];
};

const parseStatus = (output: string): GitFileChange[] => {
  const parts = output.split("\0");
  const files: GitFileChange[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const filePath = entry.slice(3);
    // porcelain -z 对 rename/copy 追加一个原始路径条目。
    if (code[0] === "R" || code[0] === "C") index += 1;
    const untracked = code === "??";
    const conflicted = code.includes("U") || code === "AA" || code === "DD";
    files.push({
      path: filePath,
      status: code,
      staged: !untracked && code[0] !== " ",
      unstaged: !untracked && code[1] !== " ",
      untracked,
      ...(conflicted ? { conflicted } : {}),
    });
  }
  return files;
};

/**
 * 解析 `status --porcelain --branch` 的 `##` 头：
 *   `main...origin/main [ahead 1, behind 2]` / `master` / `HEAD (no branch)`。
 * --branch 让分支与追踪信息跟着 porcelain 一起返回，省掉三条独立 git 命令。
 */
const parseStatusBranch = (header: string) => {
  const detached = !header || /^HEAD \(.*no branch.*\)$/i.test(header);
  const sep = header.indexOf("...");
  const branchPart = sep >= 0 ? header.slice(0, sep) : header;
  const rest = sep >= 0 ? header.slice(sep + 3) : "";
  // upstream 后面可能跟 ` [ahead 1, behind 2]`，按第一个空格切开。
  const bracket = rest.indexOf(" [");
  const upstreamPart = bracket >= 0 ? rest.slice(0, bracket) : rest;
  const counts = bracket >= 0 ? rest.slice(bracket + 2).replace(/\]$/, "") : "";
  const ahead = /ahead (\d+)/.exec(counts)?.[1];
  const behind = /behind (\d+)/.exec(counts)?.[1];
  return {
    branch: branchPart,
    upstream: upstreamPart || undefined,
    ahead: Number(ahead) || 0,
    behind: Number(behind) || 0,
    detached,
  };
};

/** 从 clone 地址推目录名：foo/bar.git → bar，git@host:foo/bar.git → bar。 */
export function repoNameFromCloneUrl(url: string): string {
  const cleaned = url.trim().replace(/[/\\]+$/, "").replace(/\.git$/i, "");
  const base = cleaned.split(/[/\\:]/).filter(Boolean).pop() || "";
  const safe = base.replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-").replace(/^\.+/, "");
  return safe || "repo";
}

/**
 * clone 失败后 git 不保证清理目标目录：超时被 kill 时它来不及收尾，checkout 失败时
 * 它还会特意保留已下载的仓库。留着残骸会让用户重试时撞上「目标目录已存在且非空」，
 * 只能手动删目录。这里把本次 clone 写进去的东西撤掉，返回清理失败的说明（成功为空串）。
 */
export function cleanupFailedClone(destination: string, preexisting: boolean): string {
  try {
    if (preexisting) {
      // 目录不是 clone 建的，别整个删掉，只清空它写进去的内容。
      for (const entry of readdirSync(destination)) {
        rmSync(join(destination, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } else {
      // Windows 上 git 子进程退出后句柄可能短暂未释放，rmSync 会按 retryDelay 重试。
      rmSync(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    return "";
  } catch (error) {
    return errorMessage(error);
  }
}

/** 只接受 URL 形式或已存在的本地目录，避免把任意参数塞给 git clone。 */
const isCloneSource = (url: string) => {
  if (!url || url.startsWith("-")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return true;
  if (/^[\w.-]+@[\w.-]+:/.test(url)) return true;
  return existsSync(url);
};

/** repoRoot 缓存：一次工作台刷新里 39 处调用不必各起一个 rev-parse 进程。 */
const REPO_ROOT_TTL_MS = 10_000;
const repoRootCache = new Map<string, { root: string; at: number }>();

export class GitService {
  /** 正在克隆的目标目录；同一目录重复点击时直接拦住，避免两个 git 进程抢同一个目录。 */
  private readonly cloning = new Set<string>();

  async repoRoot(target: string): Promise<string> {
    const path = resolve(target);
    if (!existsSync(path)) throw new Error(`目录不存在：${path}`);
    const key = path.toLowerCase().replace(/\\/g, "/");
    const cached = repoRootCache.get(key);
    // 目录还在且缓存新鲜才复用；工作区被删重建 / 换仓库时下次会重算。
    if (cached && Date.now() - cached.at < REPO_ROOT_TTL_MS && existsSync(cached.root)) return cached.root;
    const root = resolve(await runGit(path, ["rev-parse", "--show-toplevel"]));
    repoRootCache.set(key, { root, at: Date.now() });
    return root;
  }

  /** 只查指定文件的状态：比整套 status 少一个 branch 头和 upstream 计数，扫描范围也限在 pathspec。 */
  private async filesStatus(root: string, paths: string[]): Promise<GitFileChange[]> {
    if (paths.length === 0) return [];
    const raw = await runGitRaw(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths]);
    return parseStatus(raw);
  }

  private async fileStatus(root: string, path: string): Promise<GitFileChange | undefined> {
    return (await this.filesStatus(root, [path]))[0];
  }

  /** 给「项目卡片是否显示 Git 入口」和仓库页签用，不跑 status。 */
  async probeRepo(target: unknown): Promise<GitRepoProbeResult> {
    const path = typeof target === "string" ? target.trim() : "";
    if (!path) return { success: false, isRepo: false, error: "缺少项目路径。" };
    if (!existsSync(path)) return { success: true, isRepo: false };
    try {
      const root = await this.repoRoot(path);
      const branch = await runGitResult(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
      const name = branch.code === 0 ? branch.stdout.trim() : "";
      return { success: true, isRepo: true, repoRoot: root, ...(name ? { branch: name } : {}) };
    } catch {
      return { success: true, isRepo: false };
    }
  }

  async clone(url: unknown, parentDir: unknown, name: unknown): Promise<GitCloneResult> {
    let destination = "";
    let cloningKey = "";
    // 只有真正开跑 clone 之后才允许清理，避免校验阶段抛错时误删用户已有目录。
    let cleanup: (() => string) | null = null;
    const failure = (message: string) => {
      const note = cleanup?.() ?? "";
      cleanup = null;
      return {
        success: false,
        error: `${message}${note ? `\n克隆留下的残留目录未能自动清理（${note}），请手动删除 ${destination} 后重试。` : ""}`,
      };
    };
    try {
      const source = typeof url === "string" ? url.trim() : "";
      if (!isCloneSource(source)) throw new Error("Git 地址无效：支持 https:// / ssh:// / git@host:repo，或已存在的本地仓库目录。");
      const base = resolve(typeof parentDir === "string" && parentDir.trim() ? parentDir.trim() : homedir());
      const requested = typeof name === "string" && name.trim() ? name.trim() : "";
      const folder = (requested || repoNameFromCloneUrl(source)).replace(/[\\/:*?"<>|]+/g, "-");
      if (!folder || folder === "." || folder === "..") throw new Error("目录名无效。");
      destination = join(base, folder);
      const preexisting = existsSync(destination);
      if (preexisting && readdirSync(destination).length > 0) {
        throw new Error(`目标目录已存在且非空：${destination}。如果是上次克隆失败留下的残留目录，请删除它后重试。`);
      }
      cloningKey = destination.toLowerCase();
      if (this.cloning.has(cloningKey)) throw new Error(`该目录正在克隆中，请等待当前克隆完成：${destination}`);
      this.cloning.add(cloningKey);
      mkdirSync(base, { recursive: true });
      cleanup = () => cleanupFailedClone(destination, preexisting);

      const result = await runGitResult(base, ["clone", "--progress", "--", source, destination], {
        timeoutMs: GIT_CLONE_TIMEOUT_MS,
        // 慢但持续的下载别误杀；连接真正卡死时两分钟就失败，不必等满超时。
        env: { GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "120" },
      });
      if (result.code !== 0) {
        const detail = result.stderr.trim().split(/\r?\n/).slice(-6).join("\n") || `git clone 退出码 ${result.code}`;
        return failure(`克隆失败：${detail}`);
      }
      cleanup = null;
      return { success: true, path: destination, output: result.stderr.trim() };
    } catch (error) {
      return failure(errorMessage(error));
    } finally {
      if (cloningKey) this.cloning.delete(cloningKey);
    }
  }

  async status(target: string): Promise<GitStatus> {
    try {
      const root = await this.repoRoot(target);
      // --branch 把分支、upstream、ahead/behind 一次带进 porcelain 流，
      // 原来要 symbolic-ref + rev-parse @{u} + rev-list 三条命令，现在一条都不多。
      const raw = await runGitRaw(root, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"]);
      const parts = raw.split("\0");
      const header = parts[0]?.startsWith("## ") ? parts[0].slice(3) : "";
      const { branch: parsedBranch, upstream, ahead, behind, detached } = parseStatusBranch(header);
      // files 解析要跳过开头的 ## 行。
      const files = parseStatus(parts.slice(parts[0]?.startsWith("## ") ? 1 : 0).join("\0"));

      const operation = await this.operation(root);
      // 变基期间 HEAD 分离，这里还原成真实分支名，否则界面会显示成 (detached) <hash>
      let branch = parsedBranch;
      if (detached) {
        // --branch 的 detached 头是 `HEAD (no branch)`，补一次短 hash 保持原有展示。
        if (operation === "rebase") {
          branch = (await this.rebaseBranchName(root)) ?? branch;
        } else {
          const hash = await runGit(root, ["rev-parse", "--short", "HEAD"]).catch(() => "");
          branch = `(detached) ${hash || "HEAD"}`;
        }
      }
      return {
        success: true,
        repoRoot: root,
        branch,
        upstream,
        ahead,
        behind,
        clean: files.length === 0,
        files,
        operation,
        conflicted: files.some((file) => file.conflicted),
      };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async diff(target: string, filePath: unknown, staged: unknown): Promise<GitDiffResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      const file = await this.fileStatus(root, path);
      if (file?.untracked) {
        const result = await runGitResult(root, ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", process.platform === "win32" ? "NUL" : "/dev/null", path]);
        return { success: true, patch: result.stdout, untracked: true };
      }
      // 用户的 color.ui=always 会让 patch 带 ANSI，后续 git apply 直接失败。
      const args = ["diff", "--no-ext-diff", "--no-color", "--unified=3"];
      if (staged === true) args.push("--cached");
      args.push("--", path);
      const result = await runGitResult(root, args);
      if (result.code !== 0 && !result.stdout) throw new Error(result.stderr.trim() || "读取 diff 失败。");
      return {
        success: true,
        patch: result.stdout,
        binary: /^Binary files /m.test(result.stdout),
      };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async stageHunks(target: string, filePath: unknown, indexes: unknown, direction: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      const unstage = direction === "unstage";
      const diff = await this.diff(target, path, unstage);
      if (!diff.success) throw new Error(diff.error || "读取 diff 失败。");
      const parsed = parseGitPatch(diff.patch || "");
      if (parsed.hunks.length === 0) throw new Error("这个文件没有可按块操作的 diff。");
      const selected = Array.isArray(indexes) ? indexes.map((value) => Number(value)) : [];
      const patch = buildGitPatchForHunks(parsed, selected);
      if (!patch) throw new Error("选择的 hunk 无效。");
      const temporary = join(tmpdir(), `hpp-git-hunk-${randomUUID()}.patch`);
      writeFileSync(temporary, patch, "utf8");
      try {
        await runGit(root, ["apply", "--cached", ...(unstage ? ["--reverse"] : []), "--whitespace=nowarn", temporary]);
      } finally {
        rmSync(temporary, { force: true });
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async stage(target: string, paths: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const files = safePaths(paths);
      await runGit(root, ["add", "--", ...files]);
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async unstage(target: string, paths: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const files = safePaths(paths);
      const result = await runGitResult(root, ["reset", "-q", "HEAD", "--", ...files]);
      if (result.code !== 0) {
        // 空仓库还没有 HEAD
        await runGit(root, ["rm", "--cached", "-r", "--", ...files]);
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async discardHunks(target: string, filePath: unknown, indexes: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      const diff = await this.diff(target, path, false);
      if (!diff.success) throw new Error(diff.error || "读取 diff 失败。");
      const parsed = parseGitPatch(diff.patch || "");
      const selected = Array.isArray(indexes) ? indexes.map((value) => Number(value)) : [];
      const patch = buildGitPatchForHunks(parsed, selected);
      if (!patch) throw new Error("选择的 hunk 无效。");
      const temporary = join(tmpdir(), `hpp-git-discard-${randomUUID()}.patch`);
      writeFileSync(temporary, patch, "utf8");
      try {
        await runGit(root, ["apply", "--reverse", "--whitespace=nowarn", temporary]);
      } finally {
        rmSync(temporary, { force: true });
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 只丢工作区改动，索引保持原样（调用方只传「工作区」的路径）。 */
  async discard(target: string, paths: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const files = safePaths(paths);
      const fileChanges = await this.filesStatus(root, files);
      for (const path of files) {
        const file = fileChanges.find((item) => item.path === path);
        if (file?.untracked) {
          const absolute = resolve(root, path);
          const relativePath = relative(root, absolute);
          if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
            throw new Error(`拒绝删除仓库外路径：${path}`);
          }
          rmSync(absolute, { recursive: true, force: true });
          continue;
        }
        // 不带 --staged：这里只还原成索引里的版本，已加入待提交的内容不能被顺手抹掉。
        await runGit(root, ["restore", "--worktree", "--", path]);
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 从磁盘删掉文件（不是 git 还原）。只允许变更列表里的路径。 */
  async deleteFiles(target: string, paths: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const files = safePaths(paths);
      const fileChanges = await this.filesStatus(root, files);
      for (const path of files) {
        if (!fileChanges.some((item) => item.path === path)) throw new Error(`文件不在变更列表里：${path}`);
        const absolute = resolve(root, path);
        const relativePath = relative(root, absolute);
        if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
          throw new Error(`拒绝删除仓库外路径：${path}`);
        }
        if (existsSync(absolute)) rmSync(absolute, { recursive: true, force: true });
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async commit(target: string, message: unknown, amend: unknown): Promise<GitCommitResult> {
    try {
      const root = await this.repoRoot(target);
      const text = typeof message === "string" ? message.trim() : "";
      if (!text) return { success: false, error: "提交信息不能为空。" };
      const staged = await runGitResult(root, ["diff", "--cached", "--quiet"]);
      if (staged.code === 0 && amend !== true) return { success: false, error: "没有已加入待提交的改动。" };
      const args = ["commit", "-m", text];
      if (amend === true) args.push("--amend");
      await runGit(root, args);
      const commit = await runGit(root, ["rev-parse", "--short", "HEAD"]).catch(() => "");
      return { success: true, commit, output: text };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async stashCreate(target: string, message: unknown, paths?: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const text = typeof message === "string" && message.trim() ? message.trim() : "Hpp: 临时储藏";
      // 给了路径就只储藏这些路径（-- 之后是 pathspec，避免把别的改动一起卷走）。
      const pathList = Array.isArray(paths)
        ? paths.filter((item): item is string => typeof item === "string" && !!item.trim())
        : [];
      const output = await runGit(root, [
        "stash", "push", "-u", "-m", text,
        ...(pathList.length > 0 ? ["--", ...pathList] : []),
      ]);
      if (/No local changes/i.test(output)) {
        return { success: false, error: pathList.length > 0 ? "这些路径没有可储藏的改动。" : "没有可储藏的改动。" };
      }
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async stashList(target: string): Promise<GitStashListResult> {
    try {
      const root = await this.repoRoot(target);
      const output = await runGit(root, ["stash", "list", "--format=%gd%x09%s"]);
      const stashes = output.split(/\r?\n/).filter(Boolean).map((line) => {
        const [ref, ...rest] = line.split("\t");
        const subject = rest.join("\t");
        // git 会自己加前缀：`-m` 的是 "On main: 说明"，不带说明的是 "WIP on main: <hash> <subject>"。
        const onMatch = subject.match(/^On ([^:]+): (.*)$/);
        if (onMatch) return { ref, branch: onMatch[1], message: onMatch[2] };
        const wipMatch = subject.match(/^WIP on ([^:]+): [0-9a-f]+ (.*)$/);
        if (wipMatch) return { ref, branch: wipMatch[1], message: wipMatch[2] };
        return { ref, message: subject };
      });
      return { success: true, stashes };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 应用储藏。drop=false 用 apply（保留储藏）；overwrite=true 先丢弃这些文件在当前工作区的改动。 */
  async stashPop(target: string, ref: unknown, options?: { overwrite?: boolean; drop?: boolean }): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const stashRef = typeof ref === "string" && /^stash@\{\d+\}$/.test(ref) ? ref : undefined;
      const drop = options?.drop !== false;
      if (options?.overwrite) {
        const listing = await runGitResult(root, ["stash", "show", "--name-only", "--include-untracked", ...(stashRef ? [stashRef] : [])]);
        const files = listing.code === 0
          ? listing.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
          : [];
        if (files.length) {
          // 未跟踪的同名文件会让 apply 直接报 already exists，先清掉；已跟踪的丢弃本地改动。
          const others = await runGitResult(root, ["ls-files", "--others", "--", ...files]);
          const untracked = others.code === 0
            ? others.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
            : [];
          if (untracked.length) await runGit(root, ["clean", "-f", "--", ...untracked]);
          const tracked = files.filter((file) => !untracked.includes(file));
          if (tracked.length) await runGit(root, ["checkout", "--", ...tracked]);
        }
      }
      const verb = drop ? "pop" : "apply";
      const result = await runGitResult(root, ["stash", verb, ...(stashRef ? [stashRef] : [])]);
      if (result.code !== 0) {
        // 冲突提示可能落在 stderr 或 stdout，合并起来，渲染层才能判断是不是冲突。
        const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
        return { success: false, error: detail || `git stash ${verb} 退出码 ${result.code}` };
      }
      return { success: true, output: result.stdout.trim() };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async stashDrop(target: string, ref: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const stashRef = typeof ref === "string" && /^stash@\{\d+\}$/.test(ref) ? ref : undefined;
      if (!stashRef) throw new Error("stash 引用无效。");
      const output = await runGit(root, ["stash", "drop", stashRef]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async stashFiles(target: string, ref: unknown): Promise<GitStashFilesResult> {
    try {
      const root = await this.repoRoot(target);
      const stashRef = typeof ref === "string" && /^stash@\{\d+\}$/.test(ref) ? ref : undefined;
      if (!stashRef) throw new Error("stash 引用无效。");
      // 不带 --include-untracked 时，-u 存进去的新文件不会出现在列表里。
      const output = await runGit(root, ["stash", "show", "--name-status", "--include-untracked", stashRef]);
      const files = output.split(/\r?\n/).filter(Boolean).map((line) => {
        const [status, ...rest] = line.split("\t");
        return { status: status.trim(), path: rest.join("\t").trim() };
      }).filter((file) => !!file.path);
      return { success: true, files };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 变基时 HEAD 是分离的，从 rebase 的 head-name 还原正在变基的分支。 */
  private async rebaseBranchName(root: string): Promise<string | null> {
    for (const name of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
      try {
        const path = await runGit(root, ["rev-parse", "--git-path", name]);
        const absolute = resolve(root, path);
        if (!existsSync(absolute)) continue;
        const ref = readFileSync(absolute, "utf8").trim();
        const short = ref.replace(/^refs\/heads\//, "");
        if (short) return short;
      } catch {
        // 读不到就保留 detached 显示
      }
    }
    return null;
  }

  private async operation(root: string): Promise<GitOperation> {
    // 原来每个候选状态各跑一次 `git rev-parse --git-path`（最多 5 个进程）只为 existsSync。
    // git dir 一次拿到，剩下纯文件判断；worktree 下 --absolute-git-dir 也指向正确目录。
    let gitDir = "";
    try {
      gitDir = await runGit(root, ["rev-parse", "--absolute-git-dir"]);
    } catch {
      gitDir = join(root, ".git");
    }
    const has = (name: string) => existsSync(resolve(gitDir, name));
    if (has("rebase-merge") || has("rebase-apply")) return "rebase";
    if (has("MERGE_HEAD")) return "merge";
    if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
    if (has("REVERT_HEAD")) return "revert";
    return "none";
  }

  async resolveConflict(target: string, filePath: unknown, choice: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      const file = await this.fileStatus(root, path);
      if (!file?.conflicted) throw new Error("该文件当前没有冲突。");
      const action = choice === "ours" || choice === "theirs" || choice === "mark" ? choice : null;
      if (!action) throw new Error("未知的冲突处理方式。");
      if (action !== "mark") {
        await runGit(root, ["checkout", action === "ours" ? "--ours" : "--theirs", "--", path]);
      }
      await runGit(root, ["add", "--", path]);
      return { success: true, output: action === "mark" ? "已标记为解决" : `已使用${action === "ours" ? "当前" : "对方"}版本` };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async continueOperation(target: string): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const status = await this.status(target);
      if (!status.operation || status.operation === "none") throw new Error("当前没有进行中的合并或 rebase。");
      if (status.conflicted) throw new Error("还有未解决的冲突文件。");
      const command = status.operation === "merge" ? "merge"
        : status.operation === "rebase" ? "rebase"
          : status.operation === "cherry-pick" ? "cherry-pick" : "revert";
      const output = await runGit(root, [command, "--continue"]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async abortOperation(target: string): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const status = await this.status(target);
      if (!status.operation || status.operation === "none") throw new Error("当前没有进行中的合并或 rebase。");
      const command = status.operation === "merge" ? "merge"
        : status.operation === "rebase" ? "rebase"
          : status.operation === "cherry-pick" ? "cherry-pick" : "revert";
      const output = await runGit(root, [command, "--abort"]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async branches(target: string): Promise<GitBranchListResult> {
    try {
      const root = await this.repoRoot(target);
      const output = await runGit(root, ["for-each-ref", "--format=%(refname:short)%00%(HEAD)%00%(upstream:short)", "refs/heads"]);
      const branches: GitBranch[] = output.split(/\r?\n/).filter(Boolean).map((line) => {
        const [name, head, upstream] = line.split("\0");
        return { name, current: head === "*", ...(upstream ? { upstream } : {}) };
      });
      return { success: true, branches };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async createBranch(target: string, name: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const branch = await this.validBranchName(root, name);
      await runGit(root, ["branch", "--", branch]);
      return { success: true, output: `已创建 ${branch}` };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async switchBranch(target: string, name: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const branch = await this.validBranchName(root, name);
      const output = await runGit(root, ["switch", branch]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async deleteBranch(target: string, name: unknown, force = false): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const branch = await this.validBranchName(root, name);
      // -d 只删已合并分支；stash 残留、已废弃的功能分支会被 Git 拒绝。
      // force 走 -D，由 UI 在明确确认后才传，避免误删未合并的正常工作。
      const output = await runGit(root, ["branch", force ? "-D" : "-d", "--", branch]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async log(target: string, limit = 50): Promise<GitLogResult> {
    try {
      const root = await this.repoRoot(target);
      const count = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 200);
      const output = await runGit(root, ["log", `--max-count=${count}`, "--date=iso-strict", "--pretty=format:%H%x00%h%x00%an%x00%ad%x00%s"]);
      const entries: GitLogEntry[] = output.split(/\r?\n/).filter(Boolean).map((line) => {
        const [hash, shortHash, author, date, subject] = line.split("\0");
        return { hash, shortHash, author, date, subject };
      });
      return { success: true, entries };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /**
   * 工作区还有改动时，普通 stash pop 会拒绝合并。这里先把储藏涉及的路径加入 index，
   * 再用 --3way 把储藏的 patch 打进来，冲突标记留在工作区由冲突编辑器处理。
   */
  async stashMerge(target: string, ref: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const stashRef = typeof ref === "string" && /^stash@\{\d+\}$/.test(ref) ? ref : undefined;
      if (!stashRef) throw new Error("stash 引用无效。");
      const listed = await runGit(root, ["stash", "show", "--name-only", "--include-untracked", stashRef]);
      const paths = [...new Set(listed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
      if (paths.length > 0) await runGit(root, ["add", "-A", "--", ...paths]);
      const patch = await runGitRaw(root, ["stash", "show", "-p", "--binary", "--include-untracked", stashRef]);
      const dir = mkdtempSync(join(tmpdir(), "hpp-stash-"));
      try {
        const patchFile = join(dir, "stash.patch");
        writeFileSync(patchFile, patch);
        const applied = await runGitResult(root, ["apply", "--3way", patchFile]);
        const detail = [applied.stdout, applied.stderr].filter(Boolean).join("\n").trim();
        if (applied.code !== 0 && !/conflict/i.test(detail)) {
          throw new Error(detail || `git apply --3way 退出码 ${applied.code}`);
        }
        return {
          success: true,
          output: /conflict/i.test(detail)
            ? `已应用 ${stashRef}，部分文件有冲突，需要解决后加入待提交。\n${detail}`
            : `已合并 ${stashRef} 的改动${detail ? `\n${detail}` : ""}`,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 把路径写进 .gitignore；已经被跟踪的路径写进去不会生效，直接报错。 */
  async ignorePath(target: string, path: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const rel = safePath(path);
      const tracked = await runGitResult(root, ["ls-files", "--", rel]);
      if (tracked.code === 0 && tracked.stdout.trim()) {
        return {
          success: false,
          error: `${rel} 已经被 Git 跟踪，写进 .gitignore 不会生效；需要先从版本库移除（git rm --cached）再忽略。`,
        };
      }
      const file = join(root, ".gitignore");
      const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
      const lines = existing.split(/\r?\n/).map((line) => line.trim());
      if (lines.some((line) => line === rel || line === `/${rel}` || line === `${rel}/`)) {
        return { success: false, error: `${rel} 已经在 .gitignore 里了。` };
      }
      writeFileSync(file, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${rel}\n`, "utf8");
      return { success: true, output: `已忽略 ${rel}` };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /**
   * 把已跟踪的路径从版本库移除（`git rm --cached`），**本地文件保留**。
   *
   * .gitignore 只对「未跟踪」的路径生效：已经提交过的目录写进去是空操作，
   * 所以必须先移除再忽略。移除会把「删除」放进待提交区，提交后才真正
   * 从版本库消失——这也是 Git 本身对这个操作的语义，不做任何额外处理。
   */
  async untrackPath(target: string, path: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const rel = safePath(path);
      const tracked = await runGitResult(root, ["ls-files", "--", rel]);
      if (tracked.code !== 0) throw new Error(tracked.stderr.trim() || "读取 Git 跟踪状态失败。");
      if (!tracked.stdout.trim()) {
        return { success: false, error: `${rel} 没有被 Git 跟踪，直接「忽略」即可，不需要从版本库移除。` };
      }
      // -r：目录需要递归；对单个文件无副作用。--cached：工作区文件原样保留。
      await runGit(root, ["rm", "-r", "--cached", "--", rel]);
      return { success: true, output: `已把 ${rel} 从版本库移除（本地文件保留），提交后生效` };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 单个文件 / 目录的提交历史。 */
  async fileHistory(target: string, path: unknown, limit?: unknown): Promise<GitLogResult> {
    try {
      const root = await this.repoRoot(target);
      const rel = safePath(path);
      const count = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 200);
      const output = await runGit(root, [
        "log",
        `--max-count=${count}`,
        "--date=short",
        "--pretty=format:%H%x00%h%x00%an%x00%ad%x00%s",
        "--",
        rel,
      ]);
      const entries: GitLogEntry[] = output.split(/\r?\n/).filter(Boolean).map((line) => {
        const [hash, shortHash, author, date, subject] = line.split("\0");
        return { hash, shortHash, author, date, subject };
      });
      return { success: true, entries };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 逐行追溯：`--line-porcelain` 每行都带完整元数据，解析比 --porcelain 简单。 */
  async blame(target: string, filePath: unknown): Promise<GitBlameResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      const result = await runGitResult(root, ["blame", "--line-porcelain", "--", path]);
      if (result.code !== 0 && !result.stdout) {
        throw new Error(result.stderr.trim() || "读取追溯信息失败。");
      }
      const lines: GitBlameLine[] = [];
      let current: { hash: string; author: string; time: number; summary: string } | null = null;
      for (const raw of result.stdout.split(/\r?\n/)) {
        if (/^\^?[0-9a-f]{40} \d+ \d+/.test(raw)) {
          current = { hash: raw.split(" ")[0].replace(/^\^/, ""), author: "", time: 0, summary: "" };
          continue;
        }
        if (!current) continue;
        if (raw.startsWith("\t")) {
          lines.push({ ...current, text: raw.slice(1) });
          current = null;
          if (lines.length >= BLAME_LINE_LIMIT) break;
          continue;
        }
        if (raw.startsWith("author ")) current.author = raw.slice(7);
        else if (raw.startsWith("author-time ")) current.time = Number(raw.slice(12)) || 0;
        else if (raw.startsWith("summary ")) current.summary = raw.slice(8);
      }
      if (lines.length === 0) throw new Error(result.stderr.trim() || "没有可追溯的内容（可能是二进制文件或未跟踪文件）。");
      return { success: true, path, lines, ...(lines.length >= BLAME_LINE_LIMIT ? { truncated: true } : {}) };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async showCommit(target: string, hash: unknown): Promise<GitCommitDiffResult> {
    try {
      const root = await this.repoRoot(target);
      const commit = typeof hash === "string" ? hash.trim() : "";
      if (!/^[0-9a-f]{4,40}$/i.test(commit)) throw new Error("提交哈希无效。");
      const patch = await runGit(root, ["show", "--no-ext-diff", "--no-color", "--patch", "--format=fuller", commit]);
      return { success: true, patch };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async fetch(target: string): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const output = await runGit(root, ["fetch", "--prune"]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async pull(target: string): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const output = await runGit(root, ["pull", "--ff-only"]);
      return { success: true, output };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /** 拉取并把手上的提交重放到远程之上；冲突时会停在 rebase 状态。 */
  async pullRebase(target: string): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const output = await runGit(root, ["pull", "--rebase"]);
      return { success: true, output };
    } catch (error) {
      const status = await this.status(target);
      return {
        success: false,
        error: `拉取并变基未完成：${errorMessage(error)}`,
        ...(status.operation !== "none" ? { conflict: !!status.conflicted } : {}),
      };
    }
  }

  async push(target: string): Promise<GitPushResult> {
    let root = "";
    try {
      root = await this.repoRoot(target);
      const head = await runGitResult(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
      const branch = head.stdout.trim();
      if (head.code !== 0 || !branch) throw new Error("当前处于分离 HEAD 状态，先切到分支再推送。");

      const upstream = await runGitResult(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      if (upstream.code === 0 && upstream.stdout.trim()) {
        const output = await runGit(root, ["push"]);
        return { success: true, output, upstream: upstream.stdout.trim() };
      }

      // 第一次推送：git push 单独跑会直接失败，必须带上 --set-upstream。
      const remotes = (await runGit(root, ["remote"])).split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      if (remotes.length === 0) throw new Error("仓库没有配置远程（git remote 为空），无法推送。");
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      const output = await runGit(root, ["push", "--set-upstream", remote, branch]);
      return {
        success: true,
        output: output || `已推送 ${branch}，upstream 设为 ${remote}/${branch}`,
        upstream: `${remote}/${branch}`,
      };
    } catch (error) {
      return { success: false, error: await this.describePushFailure(root, error) };
    }
  }

  /**
   * 非快进被拒时 git 自己的 hint 只说 "behind"（落后），分叉场景会误导人。
   * 按实际 ahead/behind 换成能照着做的提示，原始 stderr 附在后面。
   */
  private async describePushFailure(root: string, error: unknown): Promise<string> {
    const raw = errorMessage(error);
    if (!root || !/non-fast-forward|fetch first/i.test(raw)) return raw;
    try {
      const upstreamRef = await runGitResult(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      const upstream = upstreamRef.stdout.trim();
      if (!upstream) return raw;
      // 左数是 HEAD 独有（领先），右数是 upstream 独有（落后）。
      const counts = await runGit(root, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`]);
      const [ahead = 0, behind = 0] = counts.trim().split(/\s+/).map((value) => Number(value) || 0);
      if (ahead > 0 && behind > 0) {
        return `推送被拒绝：本地分支和 ${upstream} 已分叉（领先 ${ahead} 个提交，落后 ${behind} 个），不是单纯落后。\n先拉取（合并或变基）把远程提交合进来，再推送。\n\n${raw}`;
      }
      if (behind > 0) {
        return `推送被拒绝：${upstream} 有 ${behind} 个本地没有的提交。\n先拉取再推送。\n\n${raw}`;
      }
      return `推送被拒绝：${upstream} 已不是本地提交历史的前缀（可能被强制推送过）。\n先拉取确认远程状态，再决定是否覆盖。\n\n${raw}`;
    } catch {
      return raw;
    }
  }

  async merge(target: string, branchName: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const branch = await this.validBranchName(root, branchName);
      const output = await runGit(root, ["merge", "--no-ff", branch, "-m", `Merge ${branch}`]);
      return { success: true, output };
    } catch (error) {
      const status = await this.status(target);
      return {
        success: false,
        error: `合并未完成：${errorMessage(error)}`,
        ...(status.operation === "merge" ? { conflict: !!status.conflicted } : {}),
      };
    }
  }

  async rebase(target: string, branchName: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const branch = await this.validBranchName(root, branchName);
      const output = await runGit(root, ["rebase", branch]);
      return { success: true, output };
    } catch (error) {
      const status = await this.status(target);
      return {
        success: false,
        error: `rebase 未完成：${errorMessage(error)}`,
        ...(status.operation === "rebase" ? { conflict: !!status.conflicted } : {}),
      };
    }
  }

  /** base..HEAD，按时间正序：交互式变基的待办列表就用这个顺序。 */
  async rebasePlan(target: string, base: unknown): Promise<GitRebasePlanResult> {
    try {
      const root = await this.repoRoot(target);
      const commit = await this.validRevision(root, base);
      const output = await runGit(root, ["log", "--reverse", "--date=iso-strict", "--pretty=format:%H%x00%h%x00%an%x00%ad%x00%s", `${commit}..HEAD`]);
      const commits: GitLogEntry[] = output.split(/\r?\n/).filter(Boolean).map((line) => {
        const [hash, shortHash, author, date, subject] = line.split("\0");
        return { hash, shortHash, author, date, subject };
      });
      return { success: true, base: commit, commits };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  /**
   * todo 由调用方给，这里只负责写进临时文件再让 git 读走：
   * GIT_SEQUENCE_EDITOR 用 `cp` 覆盖 git 给的 todo 路径（Git for Windows 自带 sh + cp）。
   * reword 不用 `reword` 动作（它要交互式编辑器），改成 pick + `exec git commit --amend -F`。
   */
  async interactiveRebase(target: string, base: unknown, steps: unknown): Promise<GitActionResult> {
    let temp: string | null = null;
    try {
      const root = await this.repoRoot(target);
      const commit = await this.validRevision(root, base);
      const plan = await this.rebasePlan(target, commit);
      if (!plan.success) throw new Error(plan.error || "读取变基范围失败。");
      const ordered = this.normalizeRebaseSteps(plan.commits || [], steps);

      temp = mkdtempSync(join(tmpdir(), "hpp-git-rebase-"));
      const todo: string[] = [];
      ordered.forEach((step, index) => {
        if (step.action === "reword") {
          const messageFile = join(temp as string, `message-${index}.txt`);
          writeFileSync(messageFile, step.message || "", "utf8");
          todo.push(`pick ${step.hash}`, `exec git commit --amend -F "${toPosixPath(messageFile)}"`);
          return;
        }
        todo.push(`${step.action} ${step.hash}`);
      });
      const todoFile = join(temp, "todo");
      writeFileSync(todoFile, `${todo.join("\n")}\n`, "utf8");

      const result = await runGitResult(root, ["rebase", "-i", "--no-autosquash", "--empty=drop", commit], {
        env: { GIT_SEQUENCE_EDITOR: `cp "${toPosixPath(todoFile)}"` },
      });
      const output = `${result.stderr}\n${result.stdout}`.trim();
      const status = await this.status(target);
      if (result.code !== 0) {
        return {
          success: false,
          error: `交互式变基未完成：${output.split(/\r?\n/).filter(Boolean).slice(-5).join("\n") || `退出码 ${result.code}`}`,
          ...(status.operation === "rebase" ? { conflict: !!status.conflicted } : {}),
        };
      }
      if (status.operation === "rebase") {
        return { success: true, output: "已停在 edit 的提交上，改完后点「继续」。" };
      }
      return { success: true, output: output || "变基完成" };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  }

  /** 读三方内容：工作区文件（带标记）+ 索引里的 1/2/3 阶段。 */
  async conflictFile(target: string, filePath: unknown): Promise<GitConflictFileResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      const file = await this.fileStatus(root, path);
      if (!file?.conflicted) throw new Error("该文件当前没有冲突。");
      const stages = await this.conflictStages(root, path);
      const absolute = resolve(root, path);
      if (!existsSync(absolute)) return { success: true, path, content: "", missing: true, binary: stages.binary, stages: stages.text };
      const buffer = readFileSync(absolute);
      const binary = stages.binary || buffer.includes(0);
      return {
        success: true,
        path,
        content: binary ? "" : buffer.toString("utf8"),
        binary,
        stages: stages.text,
      };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async writeConflictFile(target: string, filePath: unknown, content: unknown, stage: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const path = safePath(filePath);
      if (typeof content !== "string") throw new Error("内容无效。");
      if (content.length > GIT_MAX_BUFFER) throw new Error("内容过大，无法写入。");
      const file = await this.fileStatus(root, path);
      if (!file?.conflicted) throw new Error("该文件当前没有冲突。");
      const absolute = resolve(root, path);
      const relativePath = relative(root, absolute);
      if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
        throw new Error(`拒绝写入仓库外路径：${path}`);
      }
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content, "utf8");
      if (stage === true) await runGit(root, ["add", "--", path]);
      return { success: true, output: stage === true ? "已写入并标记为解决" : "已保存" };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  private async conflictStages(root: string, path: string) {
    const output = await runGitRaw(root, ["ls-files", "-u", "-z", "--", path]);
    const hashes = new Map<number, string>();
    for (const entry of output.split("\0")) {
      const [meta] = entry.split("\t");
      const parts = meta ? meta.split(" ") : [];
      if (parts.length < 3) continue;
      const stage = Number(parts[2]);
      if (stage === 1 || stage === 2 || stage === 3) hashes.set(stage, parts[1]);
    }
    const text: { base?: string; ours?: string; theirs?: string } = {};
    let binary = false;
    const read = async (stage: number, key: "base" | "ours" | "theirs") => {
      const hash = hashes.get(stage);
      if (!hash) return;
      const blob = await runGitResult(root, ["cat-file", "blob", hash]);
      if (blob.stdout.includes("\u0000")) {
        binary = true;
        return;
      }
      text[key] = blob.stdout;
    };
    await read(1, "base");
    await read(2, "ours");
    await read(3, "theirs");
    return { text, binary };
  }

  private normalizeRebaseSteps(plan: GitLogEntry[], steps: unknown): GitRebaseStep[] {
    if (plan.length === 0) throw new Error("所选提交之后没有提交，无法交互式变基。");
    if (!Array.isArray(steps) || steps.length !== plan.length) throw new Error("变基步骤与提交数量不一致。");
    const byHash = new Map(plan.map((entry) => [entry.hash, entry]));
    const seen = new Set<string>();
    const ordered: GitRebaseStep[] = [];
    for (const raw of steps) {
      const step = (raw || {}) as { hash?: unknown; action?: unknown; message?: unknown };
      const hash = typeof step.hash === "string" ? step.hash.trim() : "";
      const entry = byHash.get(hash);
      if (!entry) throw new Error(`提交不在变基范围内：${hash || "(空)"}`);
      if (seen.has(hash)) throw new Error(`提交重复：${entry.shortHash}`);
      seen.add(hash);
      const action = REBASE_ACTIONS.find((item) => item === step.action);
      if (!action) throw new Error(`未知的变基动作：${String(step.action)}`);
      const message = typeof step.message === "string" ? step.message.trim() : "";
      if (action === "reword" && !message) throw new Error(`reword 需要填写新的提交信息：${entry.shortHash}`);
      ordered.push({ hash, action, ...(message ? { message } : {}) });
    }
    if (seen.size !== plan.length) throw new Error("变基步骤必须覆盖范围内的全部提交。");
    if (ordered[0].action === "squash" || ordered[0].action === "fixup") throw new Error("第一个提交不能是 squash / fixup。");
    return ordered;
  }

  private async validRevision(root: string, value: unknown): Promise<string> {
    const revision = typeof value === "string" ? value.trim() : "";
    if (!revision || revision.startsWith("-") || /[\r\n]/.test(revision)) throw new Error("提交引用无效。");
    const result = await runGitResult(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
    if (result.code !== 0 || !result.stdout.trim()) throw new Error(`找不到提交：${revision}`);
    return result.stdout.trim();
  }

  async worktrees(target: string): Promise<GitWorktreeListResult> {
    try {
      const root = await this.repoRoot(target);
      const output = await runGit(root, ["worktree", "list", "--porcelain"]);
      const entries: GitWorktreeEntry[] = [];
      let current: GitWorktreeEntry | null = null;
      const push = () => { if (current) entries.push(current); current = null; };
      for (const line of output.split(/\r?\n/)) {
        if (!line) { push(); continue; }
        if (line.startsWith("worktree ")) {
          push();
          current = { path: line.slice("worktree ".length), current: resolve(line.slice("worktree ".length)) === resolve(root) };
        } else if (current && line.startsWith("HEAD ")) current.head = line.slice(5);
        else if (current && line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "");
        else if (current && line === "detached") current.detached = true;
        else if (current && line === "bare") current.bare = true;
      }
      push();
      return { success: true, worktrees: entries };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  async removeWorktree(target: string, worktreePath: unknown): Promise<GitActionResult> {
    try {
      const root = await this.repoRoot(target);
      const path = typeof worktreePath === "string" ? resolve(worktreePath) : "";
      if (!path) throw new Error("缺少 worktree 路径。");
      if (path === resolve(root)) throw new Error("不能删除主工作区。");
      await runGit(root, ["worktree", "remove", "--force", path]);
      return { success: true, output: "worktree 已删除。" };
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  }

  private async validBranchName(root: string, value: unknown): Promise<string> {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || name.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(name)) throw new Error("分支名无效。");
    const checked = await runGit(root, ["check-ref-format", "--branch", name]);
    return checked.trim() || name;
  }
}

export const gitService = new GitService();
