import { readdir } from "fs/promises";
import { join } from "path";

/** 这些目录几乎不可能包含用户想打开的产物，始终跳过。 */
const NEVER_ENTER_DIRS = new Set(["node_modules", ".git", ".vs", "library"]);
/**
 * 构建/缓存目录可能非常大，但不能一刀切跳过：Tauri 的产物在
 * `src-tauri/target/release/`，Electron 在 `dist/`，都不是项目根。
 * 只有模型写的路径本身包含同名段时才进入，兼顾正确性和遍历成本。
 */
const EXPENSIVE_DIRS = new Set(["target", "build", "dist", "out", "bin", "obj"]);

export type FindProjectFileOptions = {
  /** 最多访问多少个目录项，防止超大 target 目录拖死主进程。 */
  maxVisited?: number;
  /** 最多搜索多少毫秒。 */
  timeBudgetMs?: number;
};

/**
 * 在项目树中按路径后缀查找文件。
 *
 * 聊天里的路径是模型写的文字，常见偏差是漏掉一层目录：
 * - Tauri：`target/release/app.exe` → `src-tauri/target/release/app.exe`
 * - monorepo：`src/index.ts` → `apps/desktop/src/index.ts`
 *
 * 直接 stat 失败后调用这里。遍历时优先进入与目标路径段同名的目录
 * （target / release …），并把 node_modules 等目录排除在外。
 */
export async function findProjectFileInTree(
  projectRoot: string,
  relativePath: string,
  options: FindProjectFileOptions = {},
): Promise<string | null> {
  const root = projectRoot.trim().replace(/[\\/]+$/, "");
  const target = relativePath
    .trim()
    .replace(/(?::\d+){1,2}$/, "")
    .replace(/[\\/]+$/, "")
    .replace(/^[.][\\/]/, "")
    .replace(/\\/g, "/")
    .toLowerCase();
  if (!root || !target || target.includes("..") || target.startsWith("/")) return null;

  const targetSegments = new Set(target.split("/").filter(Boolean));
  const maxVisited = options.maxVisited ?? 20_000;
  const deadline = Date.now() + (options.timeBudgetMs ?? 3000);
  let visited = 0;
  let found: string | null = null;

  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (found || depth > 12 || visited > maxVisited || Date.now() > deadline) return !!found;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    // 命中目标路径段的目录优先进入，避免在 target/debug/incremental 这类
    // 大目录里先耗尽时间预算，才轮到 target/release。
    const ordered = [...entries].sort((a, b) => {
      const aPreferred = targetSegments.has(a.name.toLowerCase()) ? 0 : 1;
      const bPreferred = targetSegments.has(b.name.toLowerCase()) ? 0 : 1;
      return aPreferred - bPreferred;
    });
    for (const entry of ordered) {
      if (found || visited > maxVisited || Date.now() > deadline) break;
      visited += 1;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (NEVER_ENTER_DIRS.has(lower)) continue;
        if (EXPENSIVE_DIRS.has(lower) && !targetSegments.has(lower)) continue;
        if (await walk(fullPath, depth + 1)) return true;
        continue;
      }
      const normalized = fullPath.replace(/\\/g, "/").toLowerCase();
      if (normalized === target || normalized.endsWith(`/${target}`)) {
        found = fullPath;
        return true;
      }
    }
    return !!found;
  };

  await walk(root, 0);
  return found;
}