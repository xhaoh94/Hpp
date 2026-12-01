import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Windows 已知目录的兜底。
 *
 * 这些环境变量在正常系统上都有值，兜底只防极端环境（精简系统、被清空
 * environment 的启动器）。集中在这里，避免 `C:\Windows` / `C:\Program Files`
 * 这类字面量在探测代码里各写一份。
 */
export const getWindowsSystemRoot = () => process.env.SystemRoot || "C:\\Windows";

export const getWindowsProgramFiles = () => process.env.ProgramFiles || "C:\\Program Files";

export const getWindowsProgramFilesX86 = () =>
  process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

export const getWindowsLocalAppData = () =>
  process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");