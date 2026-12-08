import { stat } from "fs/promises";
import { dirname, resolve } from "path";

export type FileManagerShell = {
  showItemInFolder: (targetPath: string) => void;
  openPath: (targetPath: string) => Promise<string>;
};

export type RevealTargetResult = { success: boolean; error?: string; fellBackToParent?: boolean };

const shellErrorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * 在系统文件管理器里定位一个路径。
 *
 * 聊天产物、文件树缓存里的路径经常在构建/清理之后失效（典型是
 * `target/release/xxx.exe` 被下一次构建替换掉）。这时不要直接报
 * `ENOENT`：只要父目录还在，就打开父目录，让用户至少落到正确位置。
 */
export async function revealTargetInFileManager(
  targetPath: string,
  shell: FileManagerShell,
): Promise<RevealTargetResult> {
  const target = resolve(targetPath);
  const info = await stat(target).catch(() => null);
  if (info?.isDirectory()) {
    const error = await shell.openPath(target).catch(shellErrorMessage);
    return error ? { success: false, error: `无法打开文件夹：${error}` } : { success: true };
  }
  if (info) {
    shell.showItemInFolder(target);
    return { success: true };
  }

  const parent = dirname(target);
  const parentInfo = parent !== target ? await stat(parent).catch(() => null) : null;
  if (parentInfo?.isDirectory()) {
    const error = await shell.openPath(parent).catch(shellErrorMessage);
    if (!error) return { success: true, fellBackToParent: true };
    return { success: false, error: `无法打开所在文件夹：${error}（${parent}）` };
  }
  return { success: false, error: `路径不存在：${target}` };
}