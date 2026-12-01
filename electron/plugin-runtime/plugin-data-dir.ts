/**
 * 插件宿主子进程的数据目录解析。
 *
 * 宿主启动时会同时注入 `HPP_DATA_DIR`，并通过 `meta.dataDir` 传给 backend
 * 的 `context.dataDir`；两者同源，都是主进程的 `<userData>/hpp-data`。
 *
 * 这里只接受这两个来源：都没有说明宿主装配错误，直接报错。不能退回
 * `process.cwd()`——那会把 SDK runtime / worktree 静默写进用户当前打开的
 * 项目目录，而且和主进程的 settings/会话目录分叉。
 *
 * 注意：本文件会被 esbuild 打进 ESM 形式的 `plugin-backend-*.mjs`，
 * 不能 import electron。
 */
export function resolvePluginDataDir(contextDataDir?: string | null): string {
  const fromContext = String(contextDataDir || "").trim();
  if (fromContext) return fromContext;
  const fromEnv = String(process.env.HPP_DATA_DIR || "").trim();
  if (fromEnv) return fromEnv;
  throw new Error(
    "插件宿主未提供数据目录：context.dataDir 与 HPP_DATA_DIR 均为空。",
  );
}