import { ipcMain, dialog, BrowserWindow, shell, app, nativeImage } from "electron";
import { readdir, readFile, access, stat, open, writeFile, mkdir } from "fs/promises";
import { writeTextFile } from "./write-text-file";
import { basename, dirname, extname, join } from "path";
import { createHash } from "crypto";
import { homedir } from "os";
import { commandExists } from "../utils/command-utils";
import { listInstalledEditors, resolveEditorAppPath, runCli } from "../editor-bridge/installers";
import { findDesktopIconPath } from "../editor-bridge/desktop-icon";
import { ReviewUndoService } from "./rebuild-file";
import { ReviewBaselineStore } from "../plugin-runtime/baseline-store";
import type {
  PrepareReviewUndoRequest,
  ReviewUndoTarget,
} from "../../shared/review-undo";
import { isFileEntryExcluded, normalizeFileFilters } from "../../shared/file-filters";
import { collectProjectFileIndex } from "./project-file-indexer";
import { startFileWatch, stopFileWatch } from "./file-watchers";
import { getHppDataDir } from "../utils/hpp-data-dir";

const SEARCH_RESULT_LIMIT = 50;
const MAX_IMAGE_PREVIEW_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024; // 10 MB — files larger than this are not loaded as text
const MAX_HTML_PREVIEW_BYTES = 5 * 1024 * 1024; // 本地运行的代码块大小上限
const IMAGE_MIME_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

interface FileEntry {
  name: string;
  path: string;
  type: "file" | "folder";
  children?: FileEntry[];
}

interface PathAttachmentInfo {
  name: string;
  path: string;
  kind: "file" | "folder";
}

const getPathAttachmentInfo = async (targetPath: string): Promise<PathAttachmentInfo> => {
  const info = await stat(targetPath);
  if (!info.isFile() && !info.isDirectory()) {
    throw new Error("Path is not a file or folder");
  }
  return {
    name: basename(targetPath) || targetPath,
    path: targetPath,
    kind: info.isDirectory() ? "folder" : "file",
  };
};

function getImageMimeType(filePath: string) {
  return IMAGE_MIME_TYPES[extname(filePath).toLowerCase()] || "";
}

export function registerFileHandlers() {
  // 必须与插件宿主进程的 meta.dataDir 完全同源（getHppDataDir = userData/hpp-data）。
  // 不能读 HPP_DATA_DIR：该变量允许被外部注入，而宿主进程会用 meta.dataDir
  // 覆盖它，两者一旦分叉，所有撤销都会报「修改前快照已失效」。
  const baselineStore = ReviewBaselineStore.fromDataDir(getHppDataDir());
  const reviewUndoService = new ReviewUndoService({
    stateRoot: join(app.getPath("userData"), "review-undo"),
    backupRoot: join(app.getPath("userData"), "undo-backups"),
    baselines: baselineStore ?? undefined,
  });
  if (baselineStore) {
    try {
      // 历史消息里的 diff 引用生命周期远长于一次会话；prepare 之后基线已
      // 复制进撤销事务目录，这里的清理只影响「尚未建立事务」的引用。
      baselineStore.prune(30 * 24 * 60 * 60 * 1000);
    } catch {
      // 清理失败不影响功能，下次启动再试。
    }
  }

  ipcMain.handle("fs:watchPath", (event, targetPath: string, recursive = false) => {
    return startFileWatch(event.sender, targetPath, recursive === true);
  });

  ipcMain.handle("fs:unwatchPath", (event, targetPath: string, recursive = false) => {
    return stopFileWatch(event.sender, targetPath, recursive === true);
  });

  ipcMain.handle("fs:showItemInFolder", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return { success: false, error: "Path is required" };
    }
    try {
      await stat(targetPath);
      // Electron delegates this to the native shell (SHOpenFolderAndSelectItems
      // on Windows), which opens the file manager and selects the target atomically.
      shell.showItemInFolder(targetPath);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // 用系统默认程序打开单个文件（HTML/SVG 会在默认浏览器里渲染效果）。
  ipcMain.handle("fs:openPath", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return { success: false, error: "Path is required" };
    }
    try {
      const info = await stat(targetPath).catch(() => null);
      if (!info?.isFile()) return { success: false, error: "文件不存在" };
      const error = await shell.openPath(targetPath);
      return error ? { success: false, error } : { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // 轻量探测已安装编辑器（不拉扩展版本），给「外部打开」菜单用，避免点按钮发卡。
  ipcMain.handle("editor:listInstalled", () => listInstalledEditors());

  // 取编辑器应用的真实图标（跟系统「打开方式」菜单里显示的一致）。
  // 从 exe/.app 提取，拿不到时返回 null 让渲染层退回内置占位图标。
  ipcMain.handle("fs:getEditorIcon", async (_event, editorId: string) => {
    try {
      // Linux 下 /usr/bin/code 是脚本，getFileIcon 只会拿到通用文件图标；
      // 先走 .desktop 的 Icon= 字段找应用图标（Wayland/X11 都能用）。
      if (process.platform === "linux") {
        const desktopIcon = findDesktopIconPath(editorId);
        if (desktopIcon) {
          const image = nativeImage.createFromPath(desktopIcon);
          if (!image.isEmpty()) return { iconDataUrl: image.toDataURL() };
        }
      }
      const appPath = resolveEditorAppPath(editorId);
      if (!appPath) return { iconDataUrl: null };
      const icon = await app.getFileIcon(appPath, { size: "small" });
      return { iconDataUrl: icon.isEmpty() ? null : icon.toDataURL() };
    } catch {
      return { iconDataUrl: null };
    }
  });

  // 「用指定外部编辑器打开项目」：editorId 对应 editor-bridge 的目标 id，
  // cliPath 从 editorBridgeListTargets 拿（已探测好的绝对路径），这里直接用它打开目录。
  ipcMain.handle("fs:openProjectInEditor", async (_event, targetPath: string, editorId: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return { success: false, error: "项目路径不能为空" };
    }
    if (typeof editorId !== "string" || !editorId.trim()) {
      return { success: false, error: "未指定编辑器" };
    }
    try {
      const info = await stat(targetPath).catch(() => null);
      if (!info?.isDirectory()) return { success: false, error: "项目目录不存在" };
      // 用轻量探测（跟菜单同一套），既避免慢的扩展版本查询，也覆盖 Zed。
      const targets = await listInstalledEditors();
      const target = targets.find((item) => item.id === editorId);
      if (!target?.cliPath) {
        return { success: false, error: `${target?.label || editorId} 的命令行工具不可用` };
      }
      // 用 installers 里验证过的 runCli：Windows 的 code.cmd 走 exec 逐段引用，
      // 避免手动拼 cmd 包装把路径二次引用引坏（见 open-editor.source.test.ts）。
      await runCli(target.cliPath, [targetPath], 15000);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // 「打开到本地文件夹目录」：目录用资源管理器打开自身，文件则打开所在文件夹并选中；
  // 路径不存在时退化为打开父目录，让用户至少落到正确的位置。
  ipcMain.handle("fs:revealPath", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return { success: false, error: "Path is required" };
    }
    try {
      const info = await stat(targetPath).catch(() => null);
      if (info?.isDirectory()) {
        const error = await shell.openPath(targetPath);
        return error ? { success: false, error } : { success: true };
      }
      if (info) {
        shell.showItemInFolder(targetPath);
        return { success: true };
      }
      shell.showItemInFolder(dirname(targetPath));
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // 运行聊天里的 HTML/SVG 代码块：落盘到临时目录后用默认浏览器打开，
  // 让用户本地直接看效果。内容寻址命名，同一段代码重复运行会覆盖同一文件。
  ipcMain.handle("fs:runHtmlPreview", async (_event, request: { code?: unknown; language?: unknown }) => {
    const code = typeof request?.code === "string" ? request.code : "";
    const language = typeof request?.language === "string" ? request.language : "";
    if (!code.trim()) return { success: false, error: "Code is required" };
    if (code.length > MAX_HTML_PREVIEW_BYTES) {
      return { success: false, error: `代码超过 ${Math.round(MAX_HTML_PREVIEW_BYTES / 1024 / 1024)}MB，无法本地运行` };
    }
    const extension = language.toLowerCase() === "svg" ? ".svg" : ".html";
    const hash = createHash("sha1").update(code).digest("hex").slice(0, 16);
    const previewDir = join(app.getPath("temp"), "hpp-run");
    const previewPath = join(previewDir, `${hash}${extension}`);
    try {
      await mkdir(previewDir, { recursive: true });
      await writeFile(previewPath, code, "utf8");
      const error = await shell.openPath(previewPath);
      if (error) return { success: false, error };
      return { success: true, path: previewPath };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("fs:readDirectory", async (_event, dirPath: string, rawFilters?: unknown) => {
    if (typeof dirPath !== "string" || !dirPath.trim()) return [];
    try {
      const filters = normalizeFileFilters(rawFilters);
      const entries = await readdir(dirPath, { withFileTypes: true });
      const result: FileEntry[] = [];

      for (const entry of entries) {
        const type = entry.isDirectory() ? "folder" : "file";
        if (isFileEntryExcluded({ name: entry.name, type }, filters)) continue;

        const fullPath = join(dirPath, entry.name);
        const entryData: FileEntry = {
          name: entry.name,
          path: fullPath,
          type,
        };

        if (entry.isDirectory()) {
          entryData.children = []; // Lazy load on expand
        }

        result.push(entryData);
      }

      // Sort: folders first, then files
      result.sort((a, b) => {
        if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      return result;
    } catch (err) {
      return [];
    }
  });

  ipcMain.handle("fs:indexProjectFiles", async (_event, dirPath: string, rawFilters?: unknown) => {
    if (typeof dirPath !== "string" || !dirPath.trim()) return [];
    return collectProjectFileIndex(dirPath, rawFilters);
  });

  ipcMain.handle("fs:readFile", async (_event, filePath: string) => {
    if (typeof filePath !== "string" || !filePath.trim()) {
      return { success: false, error: "Invalid file path" };
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        return { success: false, error: "Path is not a file" };
      }

      // For large files: only probe 8 KB for binary detection.
      // If it's text, reject — loading multi-MB strings causes UI freezes.
      if (info.size > MAX_TEXT_FILE_BYTES) {
        const fd = await open(filePath, "r");
        try {
          const probe = Buffer.alloc(8192);
          const { bytesRead } = await fd.read(probe, 0, 8192, 0);
          if (probe.subarray(0, bytesRead).includes(0)) {
            return { success: true, binary: true };
          }
        } finally {
          await fd.close();
        }
        const sizeMB = (info.size / 1024 / 1024).toFixed(1);
        return { success: false, error: `文件过大（${sizeMB} MB），无法在预览中显示` };
      }

      // For files within size limit: read fully as Buffer, then check binary.
      const buffer = await readFile(filePath);
      const sample = buffer.subarray(0, Math.min(8192, buffer.length));
      if (sample.includes(0)) {
        return { success: true, binary: true };
      }
      return { success: true, content: buffer.toString("utf-8") };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("fs:writeFile", async (_event, filePath: string, content: string) => {
    return writeTextFile(filePath, content);
  });

  ipcMain.handle("fs:readFileDataUrl", async (_event, filePath: string) => {
    if (typeof filePath !== "string" || !filePath.trim()) {
      return { success: false, error: "Invalid file path" };
    }
    const mimeType = getImageMimeType(filePath);
    if (!mimeType) {
      return { success: false, error: "Unsupported image file type" };
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return { success: false, error: "Path is not a file" };
      if (info.size > MAX_IMAGE_PREVIEW_BYTES) {
        return { success: false, error: "Image is too large to preview (maximum 25 MiB)" };
      }
      const content = await readFile(filePath);
      return { success: true, dataUrl: `data:${mimeType};base64,${content.toString("base64")}` };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("fs:statPath", async (_event, filePath: string) => {
    if (typeof filePath !== "string" || !filePath.trim()) {
      return { success: false, error: "Invalid file path" };
    }
    try {
      return { success: true, attachment: await getPathAttachmentInfo(filePath) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("fs:fileExists", async (_event, filePath: string) => {
    if (typeof filePath !== "string" || !filePath.trim()) return false;
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  });

  // 模型在聊天里写的相对路径常以代码根（而非仓库根）为基准，直接解析会缺失
  // 中间目录（如 Unity 的 `Unity/Assets/`）。直接命中失败时按路径后缀在项目树里
  // 找第一个匹配文件，避免「找不到文件」误报。
  ipcMain.handle("fs:findProjectFile", async (_event, relativePath: string, projectPath: string) => {
    const root = (typeof projectPath === "string" ? projectPath.trim() : "").replace(/[\\/]+$/, "");
    const raw = typeof relativePath === "string" ? relativePath.trim() : "";
    if (!root || !raw) return null;
    const target = raw
      .replace(/(?::\d+){1,2}$/, "")
      .replace(/[\\/]+$/, "")
      .replace(/^[.][\\/]/, "")
      .replace(/\\/g, "/")
      .toLowerCase();
    if (!target || target.includes("..") || target.startsWith("/")) return null;

    const skipDirs = new Set(["node_modules", ".git", "library", "obj", "bin", ".vs", "dist", "out", "target", "build"]);
    const maxDepth = 12;
    const visited = new Set<string>();
    let found: string | null = null;

    async function walk(dir: string, depth: number): Promise<boolean> {
      if (found || depth > maxDepth) return !!found;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (found) break;
        const fullPath = join(dir, entry.name);
        const key = fullPath.toLowerCase();
        if (visited.has(key)) continue;
        visited.add(key);
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name.toLowerCase())) continue;
          if (await walk(fullPath, depth + 1)) return true;
        } else {
          const normalized = fullPath.replace(/\\/g, "/").toLowerCase();
          if (normalized.endsWith(`/${target}`) || normalized === target) {
            found = fullPath;
            return true;
          }
        }
      }
      return !!found;
    }

    await walk(root, 0);
    return found;
  });

  ipcMain.handle(
    "fs:loadReviewUndo",
    (_event, request: PrepareReviewUndoRequest) => reviewUndoService.load(request),
  );

  ipcMain.handle(
    "fs:prepareReviewUndo",
    (_event, request: PrepareReviewUndoRequest) => reviewUndoService.prepare(request),
  );

  ipcMain.handle(
    "fs:applyReviewUndo",
    (
      _event,
      transactionId: string,
      expectedVersion: number,
      target: ReviewUndoTarget,
    ) => reviewUndoService.apply(transactionId, expectedVersion, target),
  );

  ipcMain.handle(
    "fs:searchFiles",
    async (_event, dirPath: string, query: string, rawFilters?: unknown) => {
      const results: FileEntry[] = [];
      const maxDepth = 5;
      if (typeof dirPath !== "string" || !dirPath.trim()) return results;
      const normalizedQuery = typeof query === "string" ? query.trim().toLowerCase() : "";
      if (!normalizedQuery) return results;
      const filters = normalizeFileFilters(rawFilters);

      async function walk(dir: string, depth: number) {
        if (results.length >= SEARCH_RESULT_LIMIT) return;
        if (depth > maxDepth) return;
        try {
          const entries = await readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (results.length >= SEARCH_RESULT_LIMIT) return;
            const type = entry.isDirectory() ? "folder" : "file";
            if (isFileEntryExcluded({ name: entry.name, type }, filters)) continue;

            const fullPath = join(dir, entry.name);

            if (entry.name.toLowerCase().includes(normalizedQuery)) {
              results.push({
                name: entry.name,
                path: fullPath,
                type,
              });
            }

            if (entry.isDirectory()) {
              await walk(fullPath, depth + 1);
            }
          }
        } catch {
          // Skip inaccessible directories
        }
      }

      await walk(dirPath, 0);
      return results;
    }
  );

  ipcMain.handle("fs:openDirectory", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win!, {
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, path: "" };
    }
    return { canceled: false, path: result.filePaths[0] };
  });

  // 把一段文本存成用户选定的文件（聊天里的「另存为 txt」）。
  // 文本只来自渲染进程的剪贴板内容，不走任意路径写入，因此不需要额外授权。
  ipcMain.handle(
    "fs:saveTextFile",
    async (event, content: unknown, suggestedName: unknown) => {
      if (typeof content !== "string") {
        return { canceled: true, success: false, error: "INVALID_CONTENT" };
      }
      const win = BrowserWindow.fromWebContents(event.sender);
      const defaultName = typeof suggestedName === "string" && suggestedName.trim()
        ? suggestedName.trim()
        : "pasted-text.txt";
      try {
        const result = await dialog.showSaveDialog(win!, {
          defaultPath: defaultName,
          filters: [{ name: "Text", extensions: ["txt"] }],
        });
        if (result.canceled || !result.filePath) return { canceled: true, success: true };
        const written = await writeTextFile(result.filePath, content);
        return written.success
          ? { canceled: false, success: true, path: result.filePath }
          : { canceled: false, success: false, error: written.error };
      } catch (error) {
        return {
          canceled: false,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle("fs:openAttachmentFolder", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win!, {
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    try {
      return { canceled: false, attachment: await getPathAttachmentInfo(result.filePaths[0]) };
    } catch (err: unknown) {
      return { canceled: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("fs:getHomeDir", () => {
    return homedir();
  });

  // 默认工作区目录要能自动补建，否则路径指向不存在的目录时 agent 起进程直接 ENOENT。
  ipcMain.handle("fs:ensureDirectory", async (_event, dirPath: string) => {
    if (typeof dirPath !== "string" || !dirPath.trim()) {
      return { success: false, error: "INVALID_PATH" };
    }
    try {
      await mkdir(dirPath, { recursive: true });
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("fs:isCommandAvailable", (_event, command: string) => {
    if (typeof command !== "string" || !/^[\w@./:-]+$/.test(command)) return false;
    try {
      return commandExists(command, { excludeNodeModules: true });
    } catch {
      return false;
    }
  });
}
