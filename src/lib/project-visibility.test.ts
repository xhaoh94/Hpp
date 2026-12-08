import { describe, expect, it } from "vitest";
import type { Project } from "@/stores/project-store";
import {
  filterVisibleProjects,
  normalizeHiddenProjectIds,
  readHiddenProjectIds,
} from "./project-visibility";

const makeProject = (overrides: Partial<Project> = {}): Project => ({
  id: "project-1",
  name: "Project",
  path: "/work/project-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  agents: [],
  sessions: [],
  ...overrides,
});

describe("临时隐藏的项目 id", () => {
  it("去重、去空白并忽略非字符串值", () => {
    expect(normalizeHiddenProjectIds(["a", " a ", "b", "", 3, null, "b"])).toEqual(["a", "b"]);
    expect(normalizeHiddenProjectIds("a")).toEqual([]);
    expect(normalizeHiddenProjectIds(undefined)).toEqual([]);
  });

  it("从设置文件的 general 段读取隐藏列表", () => {
    expect(readHiddenProjectIds({ general: { hiddenProjectIds: ["a", "b"] } })).toEqual(["a", "b"]);
    expect(readHiddenProjectIds({ general: { hiddenProjectIds: "a" } })).toEqual([]);
    expect(readHiddenProjectIds(undefined)).toEqual([]);
  });
});

describe("侧栏项目过滤", () => {
  it("没有隐藏项目时原样返回", () => {
    const projects = [makeProject()];
    const result = filterVisibleProjects(projects, []);
    expect(result.visibleProjects).toBe(projects);
    expect(result.hiddenProjects).toEqual([]);
  });

  it("只把指定 id 的项目放进隐藏列表，数据本身保持不变", () => {
    const hidden = makeProject({ id: "hidden", sessions: [] });
    const visible = makeProject({ id: "visible" });
    const result = filterVisibleProjects([hidden, visible], ["hidden", "missing"]);

    expect(result.visibleProjects.map((project) => project.id)).toEqual(["visible"]);
    expect(result.hiddenProjects.map((project) => project.id)).toEqual(["hidden"]);
    expect(hidden.sessions).toEqual([]);
  });
});
