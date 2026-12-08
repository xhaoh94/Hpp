/**
 * 文件系统错误文案。
 *
 * Node 的 `ENOENT: no such file or directory, stat 'C:\...'` 直接弹给用户既
 * 看不懂也定位不到操作意图；所有面向渲染层的文件 IPC 都经过这里，统一换成
 * 带路径的中文提示。路径只是展示用途，不会在这里做任何解析或拼接。
 */
export function formatFsError(error: unknown, targetPath?: string): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const suffix = targetPath ? `：${targetPath}` : "";
  switch (code) {
    case "ENOENT":
      return `路径不存在${suffix}`;
    case "EACCES":
    case "EPERM":
      return `没有访问权限${suffix}`;
    case "EBUSY":
      return `文件正被其他程序占用${suffix}`;
    case "ENOTDIR":
      return `路径中有一段不是文件夹${suffix}`;
    case "EISDIR":
      return `这是一个文件夹，无法按文件处理${suffix}`;
    case "ENOSPC":
      return `磁盘空间不足${suffix}`;
    case "ENAMETOOLONG":
      return `路径过长${suffix}`;
    default: {
      const message = error instanceof Error ? error.message : String(error);
      return targetPath ? `${message}（${targetPath}）` : message;
    }
  }
}