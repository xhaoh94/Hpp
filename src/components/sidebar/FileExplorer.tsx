import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  memo,
  useRef,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useAppStore, type FileRevealRequest } from "@/stores/app-store";
import { useProjectStore } from "@/stores/project-store";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat-store";
import { LazyFilePreview } from "@/components/shared/LazyFilePreview";
import { useFileFilters } from "@/hooks/useFileFilters";
import { isFileTreePathWithin, isSameFileTreePath } from "@/lib/file-tree-paths";
import { writePathAttachmentDragData } from "@/lib/path-attachments";
import { scheduleAbortableTask } from "@/lib/abortable-task-scheduler";
import { invalidateProjectFileIndex, queryProjectFileIndex } from "@/lib/project-file-index";
import { replaceEmojiWithImages } from "@/lib/emoji";
import { showFloatingToastMessage } from "@/lib/floating-toast";
import { showAppAlert } from "@/lib/app-dialog";
import { getFileFilterKey, isFileEntryExcluded, type FileFilterConfig } from "@shared/file-filters";
import type { FileEntry } from "@/types";
import {
  ChevronDown,
  ChevronRight,
  Clipboard,
  Copy,
  CopyMinus,
  ExternalLink,
  FolderOpen,
  MessageCirclePlus,
  RefreshCw,
} from "lucide-react";
import "./FileTree.css";

const FilePreview = LazyFilePreview;
const FILE_EXPLORER_SEARCH_DEBOUNCE_MS = 100;

type InstalledEditor = { id: string; label: string; cliPath: string };

/**
 * 系统「打开方式」菜单风格的应用图标：优先显示从 exe 提取的真实图标，
 * 拿不到时退回按编辑器 id 配色的占位 SVG。
 */
function EditorAppIcon({ editorId, iconDataUrl }: { editorId: string; iconDataUrl?: string }) {
  if (iconDataUrl) {
    return <img className="editor-app-icon" src={iconDataUrl} alt="" aria-hidden="true" />;
  }
  const palette: Record<string, { bg: string; fg: string }> = {
    vscode: { bg: "#007ACC", fg: "#FFFFFF" },
    vscodium: { bg: "#3AA9D4", fg: "#FFFFFF" },
    cursor: { bg: "#1E1E1E", fg: "#FFFFFF" },
    zed: { bg: "#7C6CF0", fg: "#FFFFFF" },
  };
  const color = palette[editorId] || { bg: "#5B6472", fg: "#FFFFFF" };
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="5" fill={color.bg} />
      <path
        d="M9.2 7.4 5.8 12l3.4 4.6M14.8 7.4 18.2 12l-3.4 4.6M13.2 6.6l-2.4 10.8"
        fill="none"
        stroke={color.fg}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface FileTreeCommand {
  requestId: number;
  scopeKey: string;
  mode: "collapse" | "refresh";
  handledPaths: Set<string>;
}

interface FileExplorerContextMenu {
  entries: FileEntry[];
  x: number;
  y: number;
}

const getRelativeFilePath = (path: string, projectPath: string) => {
  const normalizedPath = path.replace(/\\/g, "/");
  const normalizedProjectPath = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const comparePath = normalizedPath.toLowerCase();
  const compareProjectPath = normalizedProjectPath.toLowerCase();
  return comparePath.startsWith(`${compareProjectPath}/`)
    ? normalizedPath.slice(normalizedProjectPath.length + 1)
    : normalizedPath;
};

function getFileIcon(name: string): { icon: string; color: string } {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  
  // Special filenames
  if (name === 'package.json') return { icon: '📦', color: '#cb3837' };
  if (name === 'tsconfig.json') return { icon: '⚙️', color: '#3178c6' };
  if (name === '.gitignore') return { icon: '🔧', color: '#f05032' };
  if (name === 'README.md') return { icon: '📖', color: '#083fa1' };
  
  // Extensions
  switch (ext) {
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return { icon: '📄', color: '#f7df1e' };
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return { icon: '📘', color: '#3178c6' };
    case 'json':
      return { icon: '📋', color: '#5b5b5b' };
    case 'css':
    case 'scss':
    case 'less':
      return { icon: '🎨', color: '#264de4' };
    case 'html':
    case 'htm':
      return { icon: '🌐', color: '#e34c26' };
    case 'md':
    case 'mdx':
      return { icon: '📝', color: '#083fa1' };
    case 'py':
      return { icon: '🐍', color: '#3776ab' };
    case 'rs':
      return { icon: '🦀', color: '#dea584' };
    case 'go':
      return { icon: '🔷', color: '#00add8' };
    case 'java':
      return { icon: '☕', color: '#ed8b00' };
    case 'vue':
      return { icon: '💚', color: '#42b883' };
    case 'svelte':
      return { icon: '🔥', color: '#ff3e00' };
    case 'yaml':
    case 'yml':
      return { icon: '⚙️', color: '#cb171e' };
    case 'toml':
      return { icon: '⚙️', color: '#9c4121' };
    case 'xml':
      return { icon: '📰', color: '#0060ac' };
    case 'svg':
      return { icon: '🖼️', color: '#ffb13b' };
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
      return { icon: '🖼️', color: '#a855f7' };
    case 'sh':
    case 'bash':
    case 'zsh':
      return { icon: '🖥️', color: '#89e051' };
    case 'sql':
      return { icon: '🗄️', color: '#336791' };
    case 'env':
      return { icon: '🔐', color: '#ecd53f' };
    case 'lock':
      return { icon: '🔒', color: '#888' };
    case 'txt':
      return { icon: '📄', color: '#888' };
    default:
      return { icon: '📄', color: '#6D8098' };
  }
}

const FileTreeItem = memo(function FileTreeItem({
  entry,
  depth,
  filters,
  filterKey,
  revealRequest,
  treeCommand,
  onClaimRevealCenter,
  onFileClick,
  onContextMenu,
  selectedPaths,
  onSelect,
  siblingEntries,
}: {
  entry: FileEntry;
  depth: number;
  filters: FileFilterConfig;
  filterKey: string;
  revealRequest: FileRevealRequest | null;
  treeCommand: FileTreeCommand | null;
  onClaimRevealCenter: (requestId: number) => boolean;
  onFileClick: (path: string) => void;
  onContextMenu: (entry: FileEntry, event: MouseEvent<HTMLDivElement>) => void;
  selectedPaths: Set<string>;
  onSelect: (entry: FileEntry, event: MouseEvent<HTMLDivElement>, siblings: FileEntry[]) => void;
  siblingEntries: FileEntry[];
}) {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<FileEntry[]>([]);
  const childrenLoadedRef = useRef(false);
  const childrenLoadingRef = useRef(false);
  const rowRef = useRef<HTMLDivElement>(null);

  const loadChildren = useCallback(async (force = false) => {
    if (entry.type !== "folder" || (!force && childrenLoadedRef.current) || childrenLoadingRef.current) return;
    childrenLoadingRef.current = true;
    try {
      const loaded = await window.electronAPI.readDirectory(entry.path, filters);
      setChildren(loaded);
      childrenLoadedRef.current = true;
    } finally {
      childrenLoadingRef.current = false;
    }
  }, [entry.path, entry.type, filters]);

  const handleToggle = useCallback(() => {
    if (entry.type !== "folder") {
      onFileClick(entry.path);
      return;
    }

    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (nextExpanded) void loadChildren();
  }, [entry.path, entry.type, expanded, loadChildren, onFileClick]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    handleToggle();
  }, [handleToggle]);

  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    onSelect(entry, event, siblingEntries);
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey) handleToggle();
  }, [entry, handleToggle, onSelect, siblingEntries]);

  const revealPath = revealRequest?.path || "";
  const shouldRevealFolder = entry.type === "folder"
    && !!revealRequest
    && isFileTreePathWithin(revealPath, entry.path);

  useEffect(() => {
    if (!shouldRevealFolder) return;
    setExpanded(true);
    void loadChildren();
  }, [loadChildren, revealRequest?.requestId, shouldRevealFolder]);

  useEffect(() => {
    if (entry.type !== "folder" || !treeCommand || treeCommand.handledPaths.has(entry.path)) return;
    treeCommand.handledPaths.add(entry.path);
    if (treeCommand.mode === "collapse") {
      setExpanded(false);
      return;
    }
    // 即使目录当前收起，也要标记子项缓存失效；下次展开时才能看到
    // 监听期间新增或删除的文件。
    childrenLoadedRef.current = false;
    if (expanded) void loadChildren(true);
  }, [entry.path, entry.type, expanded, loadChildren, treeCommand]);

  const handleDragStart = useCallback((event: DragEvent<HTMLDivElement>) => {
    writePathAttachmentDragData(event.dataTransfer, {
      name: entry.name,
      path: entry.path,
      kind: entry.type,
    });
  }, [entry]);

  const isHighlighted = !!revealRequest && isSameFileTreePath(revealPath, entry.path);
  const fileInfo = entry.type === 'file' ? getFileIcon(entry.name) : null;

  useEffect(() => {
    const revealRequestId = revealRequest?.requestId;
    if (!isHighlighted || revealRequestId === undefined) return;
    const frame = requestAnimationFrame(() => {
      if (!rowRef.current || !onClaimRevealCenter(revealRequestId)) return;
      rowRef.current.scrollIntoView({ block: "center", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [isHighlighted, onClaimRevealCenter, revealRequest?.requestId]);

  return (
    <div>
      <div
        ref={rowRef}
        draggable
        onDragStart={handleDragStart}
        onClick={handleClick}
        onContextMenu={(event) => onContextMenu(entry, event)}
        onKeyDown={handleKeyDown}
        role="button"
        tabIndex={0}
        className={`file-tree-item ${entry.type === 'file' ? 'is-file' : 'is-folder'} ${expanded ? 'expanded' : ''} ${isHighlighted ? 'highlighted' : ''} ${selectedPaths.has(entry.path) ? 'selected' : ''}`}
        data-expanded={entry.type === "folder" ? String(expanded) : undefined}
        aria-expanded={entry.type === "folder" ? expanded : undefined}
        style={{ paddingLeft: `${depth * 16 + 8}px` }}
      >
        <span className="file-tree-disclosure" aria-hidden="true">
          {entry.type === "folder" && (
            expanded
              ? <ChevronDown size={14} strokeWidth={2.4} />
              : <ChevronRight size={14} strokeWidth={2.4} />
          )}
        </span>
        {entry.type === "file" && (
          <span
            className="file-icon file-icon-emoji"
            style={{ color: fileInfo?.color }}
            aria-hidden="true"
          >
            <span dangerouslySetInnerHTML={{ __html: replaceEmojiWithImages(fileInfo?.icon || '📄') }} />
          </span>
        )}
        <span className="file-name">{entry.name}</span>
      </div>
      {children.length > 0 && (
        <div className="file-tree-children" hidden={!expanded}>
          {children.map((child) => (
            <FileTreeItem
              key={`${filterKey}:${child.path}`}
              entry={child}
              depth={depth + 1}
              filters={filters}
              filterKey={filterKey}
              revealRequest={revealRequest}
              treeCommand={treeCommand}
              onClaimRevealCenter={onClaimRevealCenter}
              onFileClick={onFileClick}
              onContextMenu={onContextMenu}
              selectedPaths={selectedPaths}
              onSelect={onSelect}
              siblingEntries={children}
            />
          ))}
        </div>
      )}
    </div>
  );
});

export function FileExplorer() {
  const [search, setSearch] = useState("");
  const [rootEntries, setRootEntries] = useState<FileEntry[]>([]);
  const [searchResults, setSearchResults] = useState<FileEntry[]>([]);
  const [previewFile, setPreviewFile] = useState<string | null>(null);
  const [treeCommand, setTreeCommand] = useState<FileTreeCommand | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [contextMenu, setContextMenu] = useState<FileExplorerContextMenu | null>(null);
  const [editorMenu, setEditorMenu] = useState<{
    x: number;
    y: number;
    targets: InstalledEditor[];
    icons: Record<string, string>;
  } | null>(null);
  const [selectedEntries, setSelectedEntries] = useState<Map<string, FileEntry>>(() => new Map());
  const [selectionAnchorPath, setSelectionAnchorPath] = useState<string | null>(null);
  const rootRequestRef = useRef(0);
  const searchRequestRef = useRef(0);
  const centeredRevealRequestIdRef = useRef<number | null>(null);
  const treeContentRef = useRef<HTMLDivElement>(null);
  const handleRefreshRef = useRef<() => void>(() => undefined);
  const { projects, activeProjectId, activeSessionId } = useProjectStore(useShallow((state) => ({
    projects: state.projects,
    activeProjectId: state.activeProjectId,
    activeSessionId: state.activeSessionId,
  })));
  const sidebarTab = useAppStore((state) => state.sidebarTab);
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const revealRequest = useAppStore((state) => state.fileRevealRequest);
  const filters = useFileFilters();
  const filterKey = getFileFilterKey(filters);
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeSession = activeProject?.sessions.find((session) => session.id === activeSessionId);
  const activeWorkspacePath = activeSession?.workspace?.rootPath || activeProject?.path || "";
  const explorerVisible = sidebarTab === "files" && !sidebarCollapsed;
  const treeScopeKey = `${activeWorkspacePath}:${filterKey}`;
  const activeTreeCommand = treeCommand?.scopeKey === treeScopeKey ? treeCommand : null;

  const handleFileClick = useCallback((path: string) => {
    setPreviewFile(path);
  }, []);

  const handleSelect = useCallback((entry: FileEntry, event: MouseEvent<HTMLDivElement>, siblings: FileEntry[]) => {
    if (!event.shiftKey || !selectionAnchorPath) setSelectionAnchorPath(entry.path);
    setSelectedEntries((current) => {
      const isToggle = event.ctrlKey || event.metaKey;
      if (event.shiftKey && selectionAnchorPath) {
        const start = siblings.findIndex((item) => item.path === selectionAnchorPath);
        const end = siblings.findIndex((item) => item.path === entry.path);
        if (start >= 0 && end >= 0) {
          const range = siblings.slice(Math.min(start, end), Math.max(start, end) + 1);
          return new Map(range.map((item) => [item.path, item]));
        }
      }
      if (!isToggle) {
        return new Map([[entry.path, entry]]);
      }
      const next = new Map(current);
      if (next.has(entry.path)) next.delete(entry.path);
      else next.set(entry.path, entry);
      return next;
    });
  }, [selectionAnchorPath]);

  const handleContextMenu = useCallback((entry: FileEntry, event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const entries = selectedEntries.has(entry.path) ? [...selectedEntries.values()] : [entry];
    if (!selectedEntries.has(entry.path)) setSelectedEntries(new Map([[entry.path, entry]]));
    setContextMenu({ entries, x: event.clientX, y: event.clientY });
  }, [selectedEntries]);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const copyPath = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showFloatingToastMessage(value.includes("\n") ? "已复制多个路径" : "已复制路径");
    } catch {
      showAppAlert("复制失败");
    } finally {
      closeContextMenu();
    }
  }, [closeContextMenu]);

  const copyName = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showFloatingToastMessage(value.includes("\n") ? "已复制多个名字" : "已复制名字");
    } catch {
      showAppAlert("复制失败");
    } finally {
      closeContextMenu();
    }
  }, [closeContextMenu]);

  const addToChat = useCallback(async (entries: FileEntry[]) => {
    const sessionId = useProjectStore.getState().activeSessionId;
    if (!sessionId) {
      showAppAlert("请先选择一个会话再添加到聊天");
      closeContextMenu();
      return;
    }
    let addedCount = 0;
    for (const entry of entries) {
      const result = await window.electronAPI.statPath(entry.path);
      if (!result.success || !result.attachment) {
        showAppAlert(result.error || `无法添加资源：${entry.name}`);
        continue;
      }
      useChatStore.getState().addPendingPathAttachment({ id: crypto.randomUUID(), ...result.attachment }, sessionId);
      addedCount += 1;
    }
    if (addedCount > 0) showFloatingToastMessage(addedCount === 1 ? "已添加到聊天" : `已添加 ${addedCount} 个资源到聊天`);
    closeContextMenu();
  }, [closeContextMenu]);

  const openInExplorer = useCallback(async (entries: FileEntry[]) => {
    let fellBackToParent = false;
    for (const entry of entries) {
      const result = await window.electronAPI.showItemInFolder(entry.path);
      if (!result.success) showAppAlert(result.error || `无法打开：${entry.name}`);
      else if (result.fellBackToParent) fellBackToParent = true;
    }
    if (fellBackToParent) showFloatingToastMessage("文件已不存在，已打开所在文件夹");
    closeContextMenu();
  }, [closeContextMenu]);

  const openEditorMenu = useCallback(async (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = rect.left;
    const y = rect.bottom + 4;
    const targets = await window.electronAPI.listInstalledEditors().catch(() => []);
    if (targets.length === 0) {
      showAppAlert("没有检测到已安装的编辑器（VSCode / VSCodium / Cursor / Zed 等）。");
      return;
    }
    // 先把菜单弹出来（图标先用 SVG 兜底），图标异步补齐，不阻塞菜单出现。
    setEditorMenu({ x, y, targets, icons: {} });
    void Promise.all(targets.map(async (target) => {
      const result = await window.electronAPI.getEditorIcon(target.id).catch(() => ({ iconDataUrl: null }));
      return [target.id, result.iconDataUrl || ""] as const;
    })).then((entries) => {
      // 只更新仍然开着的这个菜单，避免用户已关闭后又回填。
      setEditorMenu((prev) => prev && prev.x === x && prev.y === y
        ? { ...prev, icons: Object.fromEntries(entries) }
        : prev);
    });
  }, []);

  const openProjectInEditor = useCallback(async (editorId: string) => {
    setEditorMenu(null);
    if (!activeWorkspacePath) return;
    const result = await window.electronAPI.openProjectInEditor(activeWorkspacePath, editorId).catch(() => ({
      success: false,
      error: "打开编辑器失败",
    }));
    if (!result.success) showAppAlert(result.error || "无法在编辑器中打开项目");
  }, [activeWorkspacePath]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => closeContextMenu();
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", close);
    };
  }, [closeContextMenu, contextMenu]);

  useEffect(() => {
    if (!editorMenu) return;
    const close = () => setEditorMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", close);
    };
  }, [editorMenu]);

  const claimRevealCenter = useCallback((requestId: number) => {
    if (centeredRevealRequestIdRef.current === requestId) return false;
    centeredRevealRequestIdRef.current = requestId;
    return true;
  }, []);

  const collapseAllFolders = useCallback(() => {
    setSearch("");
    setTreeCommand((current) => ({
      requestId: (current?.requestId || 0) + 1,
      scopeKey: treeScopeKey,
      mode: "collapse",
      handledPaths: new Set<string>(),
    }));
  }, [treeScopeKey]);

  const loadRootEntries = useCallback(async () => {
    const projectPath = activeWorkspacePath;
    const requestId = rootRequestRef.current + 1;
    rootRequestRef.current = requestId;
    if (!projectPath) {
      setRootEntries([]);
      return;
    }
    const entries = await window.electronAPI.readDirectory(projectPath, filters);
    if (rootRequestRef.current === requestId) setRootEntries(entries);
  }, [activeWorkspacePath, filterKey, filters]);

  useEffect(() => {
    void loadRootEntries();
    return () => {
      rootRequestRef.current += 1;
    };
  }, [loadRootEntries]);

  const handleRefresh = useCallback(() => {
    const nextRequestId = (treeCommand?.requestId || 0) + 1;
    setTreeCommand({
      requestId: nextRequestId,
      scopeKey: treeScopeKey,
      mode: "refresh",
      handledPaths: new Set<string>(),
    });
    setRefreshVersion((current) => current + 1);
    if (activeWorkspacePath) invalidateProjectFileIndex(activeWorkspacePath, filters);
    void loadRootEntries();
  }, [activeWorkspacePath, filters, loadRootEntries, treeCommand?.requestId, treeScopeKey]);
  handleRefreshRef.current = handleRefresh;

  // 资源管理器只在当前可见时监听项目目录；切换到其它侧边栏或收起侧边栏后立即停止监听。
  // fs.watch 的事件做短暂合并，避免编辑器/外部工具一次保存触发多次整树刷新。
  useEffect(() => {
    const projectPath = activeWorkspacePath;
    if (!explorerVisible || !projectPath) return;

    let disposed = false;
    let refreshTimer: number | null = null;
    let fallbackTimer: number | null = null;

    const scheduleRefresh = () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (!disposed) handleRefreshRef.current();
      }, 180);
    };

    const startFallbackPolling = () => {
      if (disposed || fallbackTimer !== null) return;
      fallbackTimer = window.setInterval(() => {
        if (!disposed) handleRefreshRef.current();
      }, 2000);
    };

    const unsubscribe = window.electronAPI.onFileSystemChange((change) => {
      if (isFileTreePathWithin(change.path, projectPath)) scheduleRefresh();
    });

    // 显示资源管理器时先补一次全量刷新，覆盖其隐藏期间发生的新增/删除。
    handleRefreshRef.current();
    void window.electronAPI.watchPath(projectPath, true).then((result) => {
      if (disposed) {
        if (result.success) void window.electronAPI.unwatchPath(projectPath, true);
        return;
      }
      if (!result.success) startFallbackPolling();
    }).catch(() => {
      startFallbackPolling();
    });

    return () => {
      disposed = true;
      unsubscribe();
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      if (fallbackTimer !== null) window.clearInterval(fallbackTimer);
      void window.electronAPI.unwatchPath(projectPath, true);
    };
  }, [activeWorkspacePath, explorerVisible, filterKey]);

  useEffect(() => {
    if (revealRequest) setSearch("");
  }, [revealRequest?.requestId]);

  useEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.preview) {
      setPreviewFile(revealRequest.path);
    } else {
      setPreviewFile(null);
    }
  }, [revealRequest?.requestId]);

  useEffect(() => {
    if (!search.trim() || !activeProject) {
      searchRequestRef.current += 1;
      setSearchResults([]);
      return;
    }
    const requestId = searchRequestRef.current + 1;
    searchRequestRef.current = requestId;
    const scheduledSearch = scheduleAbortableTask((signal) => {
      void queryProjectFileIndex({
        projectPath: activeWorkspacePath,
        filters,
        query: search,
        signal,
      }).then((results) => {
        if (searchRequestRef.current !== requestId || signal.aborted) return;
        setSearchResults(results.map((item): FileEntry => ({
          name: item.name,
          path: item.path,
          type: item.isDirectory ? "folder" : "file",
          ...(item.isDirectory ? { children: [] } : {}),
        })));
      }).catch(() => {
        if (searchRequestRef.current === requestId && !signal.aborted) setSearchResults([]);
      });
    }, FILE_EXPLORER_SEARCH_DEBOUNCE_MS);
    return scheduledSearch.cancel;
  }, [search, activeWorkspacePath, filterKey, filters, refreshVersion]);

  const displayEntries = useMemo(
    () => (search.trim() ? searchResults : rootEntries)
      .filter((entry) => !isFileEntryExcluded(entry, filters)),
    [filters, rootEntries, search, searchResults],
  );
  const selectedPaths = useMemo(
    () => new Set(selectedEntries.keys()),
    [selectedEntries],
  );
  const activeRevealRequest = search.trim() ? null : revealRequest;
  const displayEntriesRef = useRef(displayEntries);
  displayEntriesRef.current = displayEntries;
  const getTreeScrollElement = useCallback(() => treeContentRef.current, []);
  const getTreeItemKey = useCallback(
    (index: number) => displayEntriesRef.current[index]?.path || index,
    [],
  );
  const treeVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: displayEntries.length,
    getScrollElement: getTreeScrollElement,
    estimateSize: () => 28,
    getItemKey: getTreeItemKey,
    overscan: 12,
  });

  return (
    <div className="file-tree">
      <div className="file-tree-header">
        <span>资源管理器</span>
        {activeProject && (
          <div className="file-tree-header-actions">
            <button
              type="button"
              onClick={(event) => void openEditorMenu(event)}
              className="file-tree-header-btn"
              title="在编辑器中打开项目"
              aria-label="在编辑器中打开项目"
            >
              <ExternalLink size={14} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              onClick={collapseAllFolders}
              className="file-tree-header-btn"
              title="收起全部目录"
              aria-label="收起全部目录"
            >
              <CopyMinus size={14} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              onClick={handleRefresh}
              className="file-tree-header-btn"
              title="刷新"
              aria-label="刷新资源管理器"
            >
              <RefreshCw size={14} strokeWidth={2} />
            </button>
          </div>
        )}
      </div>

      <div className="file-tree-search">
        <svg className="file-tree-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="11" cy="11" r="8" stroke="currentColor" strokeWidth="2" />
          <path d="M21 21L16.65 16.65" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索文件..."
          className="file-tree-search-input"
        />
        {search && (
          <button onClick={() => setSearch("")} className="file-tree-search-clear">×</button>
        )}
      </div>

      <div ref={treeContentRef} className="file-tree-content overlay-scroll">
        {!activeProject ? (
          <p className="placeholder-text">请先选择一个项目</p>
        ) : displayEntries.length === 0 ? (
          <p className="placeholder-text">{search ? "无匹配结果" : "空目录"}</p>
        ) : (
          <div
            className="file-tree-virtual-content"
            style={{ height: `${treeVirtualizer.getTotalSize()}px`, position: "relative" }}
          >
            {treeVirtualizer.getVirtualItems().map((virtualRow) => {
              const entry = displayEntries[virtualRow.index];
              if (!entry) return null;
              return (
                <div
                  key={virtualRow.key}
                  ref={treeVirtualizer.measureElement}
                  data-index={virtualRow.index}
                  className="file-tree-virtual-row"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <FileTreeItem
                    entry={entry}
                    depth={0}
                    filters={filters}
                    filterKey={filterKey}
                    revealRequest={activeRevealRequest}
                    treeCommand={activeTreeCommand}
                    onClaimRevealCenter={claimRevealCenter}
                    onFileClick={handleFileClick}
                    onContextMenu={handleContextMenu}
                    selectedPaths={selectedPaths}
                    onSelect={handleSelect}
                    siblingEntries={displayEntries}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      <FilePreview filePath={previewFile} onClose={() => setPreviewFile(null)} />
      {contextMenu && createPortal(
        <div
          className="file-tree-context-menu"
          style={{ left: Math.min(contextMenu.x, window.innerWidth - 210), top: Math.min(contextMenu.y, window.innerHeight - 200) }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" onClick={() => void openInExplorer(contextMenu.entries)}><FolderOpen size={15} />在资源管理器打开</button>
          <button type="button" onClick={() => void addToChat(contextMenu.entries)}><MessageCirclePlus size={15} />添加到聊天</button>
          <button type="button" onClick={() => void copyPath(contextMenu.entries.map((entry) => entry.path).join("\n"))}><Clipboard size={15} />复制路径</button>
          <button type="button" onClick={() => void copyPath(contextMenu.entries.map((entry) => getRelativeFilePath(entry.path, activeWorkspacePath)).join("\n"))}><Clipboard size={15} />复制相对路径</button>
          <button type="button" onClick={() => void copyName(contextMenu.entries.map((entry) => entry.name).join("\n"))}><Copy size={15} />复制名字</button>
        </div>,
        document.body,
      )}
      {editorMenu && createPortal(
        <div
          className="editor-app-menu"
          style={{
            left: Math.min(editorMenu.x, window.innerWidth - 220),
            top: Math.min(editorMenu.y, window.innerHeight - 44 - editorMenu.targets.length * 40),
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {editorMenu.targets.map((target) => (
            <button
              key={target.id}
              type="button"
              onClick={() => void openProjectInEditor(target.id)}
            >
              <EditorAppIcon editorId={target.id} iconDataUrl={editorMenu.icons[target.id]} />
              <span>{target.label}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
