import { describe, expect, it } from "vitest";
import type { Project, ProjectSession } from "@/stores/project-store";
import {
  DEFAULT_STALE_PROJECT_HOURS,
  MAX_STALE_PROJECT_HOURS,
  MIN_STALE_PROJECT_HOURS,
  filterVisibleProjects,
  getProjectLastActivityAt,
  isProjectStale,
  normalizeStaleProjectHours,
  readProjectVisibilitySettings,
} from "./project-visibility";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-06-10T12:00:00.000Z");

const makeSession = (overrides: Partial<ProjectSession> = {}): ProjectSession => ({
  id: "session-1",
  agentId: "agent-1",
  agentSessionId: "agent-session-1",
  title: "Session",
  createdAt: new Date(NOW - 72 * HOUR).toISOString(),
  lastActiveAt: new Date(NOW - 72 * HOUR).toISOString(),
  ...overrides,
});

const makeProject = (overrides: Partial<Project> = {}): Project => ({
  id: "project-1",
  name: "Project",
  path: "/work/project-1",
  createdAt: new Date(NOW - 96 * HOUR).toISOString(),
  agents: [],
  sessions: [],
  ...overrides,
});

describe("项目隐藏阈值", () => {
  it("缺省和非法值回落到 48 小时，合法值收敛到 1 小时至一年", () => {
    expect(normalizeStaleProjectHours(undefined)).toBe(DEFAULT_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours(null)).toBe(DEFAULT_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours("")).toBe(DEFAULT_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours("abc")).toBe(DEFAULT_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours(Number.NaN)).toBe(DEFAULT_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours("72")).toBe(72);
    expect(normalizeStaleProjectHours(0)).toBe(MIN_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours(-5)).toBe(MIN_STALE_PROJECT_HOURS);
    expect(normalizeStaleProjectHours(12.4)).toBe(12);
    expect(normalizeStaleProjectHours(MAX_STALE_PROJECT_HOURS + 1)).toBe(MAX_STALE_PROJECT_HOURS);
  });

  it("从设置文件的 general 段读取，只有显式 true 才开启", () => {
    expect(readProjectVisibilitySettings(undefined)).toEqual({
      hideStaleProjects: false,
      staleProjectFilterHours: DEFAULT_STALE_PROJECT_HOURS,
    });
    expect(readProjectVisibilitySettings({ general: { hideStaleProjects: true, staleProjectFilterHours: "36" } }))
      .toEqual({ hideStaleProjects: true, staleProjectFilterHours: 36 });
    expect(readProjectVisibilitySettings({ general: { hideStaleProjects: "yes" } }).hideStaleProjects).toBe(false);
  });
});

describe("项目最近活动时间", () => {
  it("取创建时间与所有会话活动时间中的最大值", () => {
    const project = makeProject({
      sessions: [
        makeSession({ id: "a", lastActiveAt: new Date(NOW - 60 * HOUR).toISOString() }),
        makeSession({ id: "b", lastActiveAt: new Date(NOW - 2 * HOUR).toISOString() }),
      ],
    });
    expect(getProjectLastActivityAt(project)).toBe(NOW - 2 * HOUR);
  });

  it("没有会话时使用项目创建时间，无法解析时返回 NaN", () => {
    expect(getProjectLastActivityAt(makeProject())).toBe(NOW - 96 * HOUR);
    expect(getProjectLastActivityAt(makeProject({ createdAt: "not-a-date" }))).toBeNaN();
  });

  it("忽略损坏的会话时间，并在会话时间为空时回落到会话创建时间", () => {
    const project = makeProject({
      sessions: [
        makeSession({ id: "broken", lastActiveAt: "nope" }),
        makeSession({ id: "fallback", lastActiveAt: "", createdAt: new Date(NOW - 3 * HOUR).toISOString() }),
      ],
    });
    expect(getProjectLastActivityAt(project)).toBe(NOW - 3 * HOUR);
  });
});

describe("项目是否超过阈值没有会话", () => {
  it("严格超过阈值才算隐藏", () => {
    const baseline = makeProject({
      createdAt: new Date(NOW - 200 * HOUR).toISOString(),
      sessions: [makeSession({ lastActiveAt: new Date(NOW - 48 * HOUR).toISOString() })],
    });
    expect(isProjectStale(baseline, 48, NOW)).toBe(false);
    expect(isProjectStale(baseline, 48, NOW + 1)).toBe(true);
    expect(isProjectStale(baseline, 48, NOW + HOUR)).toBe(true);
  });

  it("时间无法解析时保守地不隐藏", () => {
    expect(isProjectStale(makeProject({ createdAt: "bad" }), 48, NOW)).toBe(false);
  });
});

describe("侧栏项目过滤", () => {
  it("开关关闭时原样返回，不做任何过滤", () => {
    const projects = [makeProject()];
    const result = filterVisibleProjects(projects, { hideStale: false, hours: 48, now: NOW });
    expect(result.visibleProjects).toBe(projects);
    expect(result.hiddenProjects).toEqual([]);
  });

  it("只把超过阈值的项目放进隐藏列表，数据本身保持不变", () => {
    const stale = makeProject({
      id: "stale",
      sessions: [makeSession({ lastActiveAt: new Date(NOW - 50 * HOUR).toISOString() })],
    });
    const fresh = makeProject({
      id: "fresh",
      sessions: [makeSession({ lastActiveAt: new Date(NOW - 10 * HOUR).toISOString() })],
    });
    const result = filterVisibleProjects([stale, fresh], { hideStale: true, hours: 48, now: NOW });

    expect(result.visibleProjects.map((project) => project.id)).toEqual(["fresh"]);
    expect(result.hiddenProjects.map((project) => project.id)).toEqual(["stale"]);
    expect(stale.sessions).toHaveLength(1);
  });

  it("内置工作区或当前项目即使很久没有会话也必须保留", () => {
    const defaultWorkspace = makeProject({ id: "default-workspace" });
    const active = makeProject({ id: "active" });
    const other = makeProject({ id: "other" });
    const result = filterVisibleProjects([defaultWorkspace, active, other], {
      hideStale: true,
      hours: 1,
      now: NOW,
      keepProjectIds: new Set(["default-workspace", "active"]),
    });

    expect(result.visibleProjects.map((project) => project.id)).toEqual(["default-workspace", "active"]);
    expect(result.hiddenProjects.map((project) => project.id)).toEqual(["other"]);
  });
});
