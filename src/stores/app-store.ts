import { create } from "zustand";
import { normalizeHiddenProjectIds } from "@/lib/project-visibility";

export type SidebarTab = "projects" | "files" | "settings";

export const DEFAULT_SIDEBAR_WIDTH = 250;
export const MIN_SIDEBAR_WIDTH = 180;

export interface FileRevealRequest {
  path: string;
  requestId: number;
  preview: boolean;
}

export interface FileRevealOptions {
  preview?: boolean;
}

interface AppState {
  sidebarTab: SidebarTab;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  showAddProject: boolean;
  /** 被用户临时隐藏的项目 id（仅过滤展示，不删除数据）。 */
  hiddenProjectIds: string[];
  fileRevealRequest: FileRevealRequest | null;
  setSidebarTab: (tab: SidebarTab) => void;
  setHiddenProjectIds: (ids: string[]) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  triggerAddProject: () => void;
  clearAddProject: () => void;
  revealFile: (path: string, options?: FileRevealOptions) => void;
}

export const useAppStore = create<AppState>((set) => ({
  sidebarTab: "projects",
  sidebarCollapsed: false,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  showAddProject: false,
  hiddenProjectIds: [],
  fileRevealRequest: null,
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  setHiddenProjectIds: (ids) => set({ hiddenProjectIds: normalizeHiddenProjectIds(ids) }),
  setSidebarWidth: (width) => set({ sidebarWidth: Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)) }),
  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  triggerAddProject: () => set({ sidebarTab: "projects", showAddProject: true }),
  clearAddProject: () => set({ showAddProject: false }),
  revealFile: (path, options = {}) => set((state) => ({
    sidebarTab: "files",
    sidebarCollapsed: false,
    fileRevealRequest: {
      path,
      requestId: (state.fileRevealRequest?.requestId || 0) + 1,
      preview: options.preview === true,
    },
  })),
}));
