import { app } from "electron";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const LINUX_AUTOSTART_FILE = "hpp.desktop";

/** Linux 的 XDG autostart 文件路径（用户级）。 */
export function getLinuxAutostartPath(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = String(env.XDG_CONFIG_HOME || "").trim() || join(homedir(), ".config");
  return join(configHome, "autostart", LINUX_AUTOSTART_FILE);
}

/** .desktop 的 Exec 字段转义：空格要加引号，引号/反斜杠/$/反引号要转义。 */
function quoteDesktopExec(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** 生成 Linux 登录自启的 .desktop 内容。单独导出便于测试。 */
export function buildLinuxAutostartEntry(execPath: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Hpp",
    "Comment=Start Hpp when you log in",
    `Exec=${quoteDesktopExec(execPath)}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

/**
 * 应用 / 取消开机启动。
 *
 * macOS / Windows 走 Electron 的登录项；Linux 没有对应 API，写 XDG autostart
 * 的 `.desktop` 文件。AppImage 运行时 `process.execPath` 指向临时挂载目录，
 * 必须优先用 `APPIMAGE` 环境变量里的真实路径。
 *
 * 开发模式不碰系统登录项：否则会把 Electron 开发可执行文件注册成开机项。
 * 设置本身照常保存，打包后自然生效。
 */
export function applyLaunchAtLogin(enabled: boolean): { success: boolean; error?: string } {
  if (!app.isPackaged) return { success: true };
  try {
    if (process.platform === "linux") {
      const target = getLinuxAutostartPath();
      if (!enabled) {
        rmSync(target, { force: true });
        return { success: true };
      }
      mkdirSync(dirname(target), { recursive: true });
      const execPath = String(process.env.APPIMAGE || "").trim() || process.execPath;
      writeFileSync(target, buildLinuxAutostartEntry(execPath), "utf8");
      return { success: true };
    }
    app.setLoginItemSettings({ openAtLogin: enabled });
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}