import type { Project } from "@/stores/project-store";

/** 默认把超过 48 小时没有会话的项目隐藏。 */
export const DEFAULT_STALE_PROJECT_HOURS = 48;
export const MIN_STALE_PROJECT_HOURS = 1;
export const MAX_STALE_PROJECT_HOURS = 24 * 365;

const HOUR_IN_MS = 60 * 60 * 1000;

const asRecord = (value: unknown): Record<string, unknown> => (
  !!value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
);

/** 把设置值收敛到合法小时数；缺失、空串或非法值回到默认的 48 小时。 */
export const normalizeStaleProjectHours = (value: unknown): number => {
  if (
    value === null
    || value === undefined
    || (typeof value === "string" && value.trim() === "")
  ) {
    return DEFAULT_STALE_PROJECT_HOURS;
  }
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_STALE_PROJECT_HOURS;
  return Math.min(MAX_STALE_PROJECT_HOURS, Math.max(MIN_STALE_PROJECT_HOURS, Math.round(numeric)));
};

/** 从 settings.json 的 general 段读取项目过滤配置。 */
export const readProjectVisibilitySettings = (settingsData: unknown): {
  hideStaleProjects: boolean;
  staleProjectFilterHours: number;
} => {
  const general = asRecord(asRecord(settingsData).general);
  return {
    hideStaleProjects: general.hideStaleProjects === true,
    staleProjectFilterHours: normalizeStaleProjectHours(general.staleProjectFilterHours),
  };
};

/** 项目最近一次活动时间；没有会话时回落到项目创建时间。 */
export const getProjectLastActivityAt = (
  project: Pick<Project, "createdAt" | "sessions">,
): number => {
  let latest = Number.NaN;
  const consider = (value?: string) => {
    const timestamp = Date.parse(value || "");
    if (!Number.isFinite(timestamp)) return;
    if (!Number.isFinite(latest) || timestamp > latest) latest = timestamp;
  };
  consider(project.createdAt);
  for (const session of project.sessions) {
    consider(session.lastActiveAt || session.createdAt);
  }
  return latest;
};

/** 项目是否已超过指定小时数没有任何会话活动（时间无法解析时保守地不隐藏）。 */
export const isProjectStale = (
  project: Pick<Project, "createdAt" | "sessions">,
  hours: number,
  now = Date.now(),
): boolean => {
  const lastActivityAt = getProjectLastActivityAt(project);
  if (!Number.isFinite(lastActivityAt)) return false;
  return now - lastActivityAt > normalizeStaleProjectHours(hours) * HOUR_IN_MS;
};

export interface ProjectVisibilityOptions {
  hideStale?: boolean;
  hours?: number;
  now?: number;
  /** 无论多久没有活动都必须显示的项目（内置工作区、当前活动项目等）。 */
  keepProjectIds?: ReadonlySet<string>;
}

export interface ProjectVisibilityResult {
  visibleProjects: Project[];
  hiddenProjects: Project[];
}

/**
 * 只计算侧栏可见性，不修改项目数据：开关关闭或隐藏的项目回到可见列表时，
 * 项目和其中的会话仍然原样保留。
 */
export const filterVisibleProjects = (
  projects: Project[],
  options: ProjectVisibilityOptions = {},
): ProjectVisibilityResult => {
  if (!options.hideStale) {
    return { visibleProjects: projects, hiddenProjects: [] };
  }
  const hours = normalizeStaleProjectHours(options.hours);
  const now = options.now ?? Date.now();
  const keep = options.keepProjectIds;
  const visibleProjects: Project[] = [];
  const hiddenProjects: Project[] = [];
  for (const project of projects) {
    if (keep?.has(project.id) || !isProjectStale(project, hours, now)) {
      visibleProjects.push(project);
    } else {
      hiddenProjects.push(project);
    }
  }
  return { visibleProjects, hiddenProjects };
};
