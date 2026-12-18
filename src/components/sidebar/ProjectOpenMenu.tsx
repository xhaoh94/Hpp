import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, FolderOpen, SquareTerminal } from "lucide-react";
import { showFloatingToastMessage } from "@/lib/floating-toast";
import "./FileTree.css";

type InstalledEditor = { id: string; label: string; cliPath: string };

type OpenMenuState = {
  x: number;
  y: number;
  targets: InstalledEditor[];
  icons: Record<string, string>;
};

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

interface ProjectOpenMenuProps {
  /** 当前项目目录。 */
  projectPath: string;
  /** 触发按钮样式；默认使用资源管理器顶部图标按钮。 */
  triggerClassName?: string;
  /** 触发按钮图标尺寸。 */
  iconSize?: number;
}

/**
 * 项目卡片上的「从外部打开」入口。
 *
 * 菜单同时提供编辑器列表和「在终端打开」；终端始终可用，
 * 所以没检测到编辑器时菜单也不会消失。
 */
export function ProjectOpenMenu({
  projectPath,
  triggerClassName = "file-tree-header-btn",
  iconSize = 14,
}: ProjectOpenMenuProps) {
  const [menu, setMenu] = useState<OpenMenuState | null>(null);

  const openMenu = useCallback(async (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = rect.left;
    const y = rect.bottom + 4;
    const targets = await window.electronAPI.listInstalledEditors().catch(() => []);
    // 先把菜单弹出来（图标先用 SVG 兜底），图标异步补齐，不阻塞菜单出现。
    setMenu({ x, y, targets, icons: {} });
    if (targets.length === 0) return;
    void Promise.all(targets.map(async (target) => {
      const result = await window.electronAPI.getEditorIcon(target.id).catch(() => ({ iconDataUrl: null }));
      return [target.id, result.iconDataUrl || ""] as const;
    })).then((entries) => {
      // 只更新仍然开着的这个菜单，避免用户已关闭后又回填。
      setMenu((prev) => prev && prev.x === x && prev.y === y
        ? { ...prev, icons: Object.fromEntries(entries) }
        : prev);
    });
  }, []);

  const openInEditor = useCallback(async (editorId: string) => {
    setMenu(null);
    if (!projectPath) return;
    const result = await window.electronAPI.openProjectInEditor(projectPath, editorId).catch(() => ({
      success: false,
      error: "打开编辑器失败",
    }));
    if (!result.success) showFloatingToastMessage(result.error || "无法在编辑器中打开项目", "error");
  }, [projectPath]);

  const openInTerminal = useCallback(async () => {
    setMenu(null);
    if (!projectPath) return;
    const result = await window.electronAPI.openProjectInTerminal(projectPath).catch(() => ({
      success: false,
      error: "打开终端失败",
    }));
    if (!result.success) showFloatingToastMessage(result.error || "无法在终端中打开项目", "error");
  }, [projectPath]);

  const openInExplorer = useCallback(async () => {
    setMenu(null);
    if (!projectPath) return;
    const result = await window.electronAPI.revealPath(projectPath).catch(() => ({
      success: false,
      error: "打开资源管理器失败",
    }));
    if (!result.success) showFloatingToastMessage(result.error || "无法在资源管理器中打开项目", "error");
  }, [projectPath]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  return (
    <>
      <button
        type="button"
        className={triggerClassName}
        onClick={(event) => {
          event.stopPropagation();
          void openMenu(event);
        }}
        title="从外部打开"
        aria-label="从外部打开"
        aria-haspopup="menu"
        aria-expanded={!!menu}
      >
        <ExternalLink size={iconSize} strokeWidth={1.9} />
      </button>
      {menu && createPortal(
        <div
          className="editor-app-menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 220),
            top: Math.min(
              menu.y,
              Math.max(8, window.innerHeight - 44 - (menu.targets.length + 2) * 40),
            ),
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {menu.targets.map((target) => (
            <button
              key={target.id}
              type="button"
              onClick={() => void openInEditor(target.id)}
            >
              <EditorAppIcon editorId={target.id} iconDataUrl={menu.icons[target.id]} />
              <span>{target.label}</span>
            </button>
          ))}
          {menu.targets.length > 0 && <div className="editor-app-menu-separator" />}
          <button type="button" onClick={() => void openInExplorer()}>
            <FolderOpen className="editor-app-icon" size={20} strokeWidth={1.8} aria-hidden="true" />
            <span>在资源管理器打开</span>
          </button>
          <button type="button" onClick={() => void openInTerminal()}>
            <SquareTerminal className="editor-app-icon" size={20} strokeWidth={1.8} aria-hidden="true" />
            <span>在终端打开</span>
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}