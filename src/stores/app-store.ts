import { create } from "zustand";
import {
  DEFAULT_STALE_PROJECT_HOURS,
  normalizeStaleProjectHours,
} from "@/lib/project-visibility";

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
  /** 是否在侧栏隐藏超过阈值没有会话的项目（仅过滤展示，不删除数据）。 */
  hideStaleProjects: boolean;
  staleProjectFilterHours: number;
  fileRevealRequest: FileRevealRequest | null;
  setSidebarTab: (tab: SidebarTab) => void;
  setHideStaleProjects: (hidden: boolean) => void;
  setStaleProjectFilterHours: (hours: number) => void;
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
  hideStaleProjects: false,
  staleProjectFilterHours: DEFAULT_STALE_PROJECT_HOURS,
  fileRevealRequest: null,
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  setHideStaleProjects: (hidden) => set({ hideStaleProjects: hidden }),
  setStaleProjectFilterHours: (hours) =>
    set({ staleProjectFilterHours: normalizeStaleProjectHours(hours) }),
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
