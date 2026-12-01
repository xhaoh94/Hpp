import { app } from "electron";
import { join } from "node:path";

import { HPP_DATA_DIR_NAME } from "./user-data-dir";

/**
 * 主进程唯一的业务数据目录口径：`<userData>/hpp-data`。
 *
 * 刻意不读 `HPP_DATA_DIR`：该变量允许被外部注入，而插件宿主是用
 * `meta.dataDir` 启动的。两者一旦分叉，就会出现 settings/会话「写 A 读 B」，
 * 而且完全静默（见 agent-manager.ts 里 getSettingsJsonPath 的注释）。
 * 插件宿主子进程侧用 `resolvePluginDataDir`，它只认宿主注入的
 * `context.dataDir` / `HPP_DATA_DIR`，不会退回 cwd。
 *
 * 必须惰性调用：dev 模式会在模块 import 之后才把 userData 换成
 * `<userData>/dev`（见 main.ts），模块级常量会固化成正式版目录。
 */
export function getHppDataDir(): string {
  return join(app.getPath("userData"), HPP_DATA_DIR_NAME);
}