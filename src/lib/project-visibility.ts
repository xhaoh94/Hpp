import type { Project } from "@/stores/project-store";

const asRecord = (value: unknown): Record<string, unknown> => (
  !!value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
);

/** 去重、去空白并丢弃非法值，保持用户隐藏的先后顺序。 */
export const normalizeHiddenProjectIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
};

/** 从 settings.json 的 general 段读取临时隐藏的项目 id。 */
export const readHiddenProjectIds = (settingsData: unknown): string[] => {
  const general = asRecord(asRecord(settingsData).general);
  return normalizeHiddenProjectIds(general.hiddenProjectIds);
};

/**
 * 只计算侧栏可见性，不修改项目数据：恢复隐藏时项目和其中的会话仍然原样保留。
 * 不存在的 id 会被忽略，不会影响按钮上显示的数量。
 */
export const filterVisibleProjects = (
  projects: Project[],
  hiddenProjectIds: readonly string[],
): { visibleProjects: Project[]; hiddenProjects: Project[] } => {
  if (hiddenProjectIds.length === 0) {
    return { visibleProjects: projects, hiddenProjects: [] };
  }
  const hidden = new Set(hiddenProjectIds);
  const visibleProjects: Project[] = [];
  const hiddenProjects: Project[] = [];
  for (const project of projects) {
    if (hidden.has(project.id)) hiddenProjects.push(project);
    else visibleProjects.push(project);
  }
  return { visibleProjects, hiddenProjects };
};
