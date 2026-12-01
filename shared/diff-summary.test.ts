import { describe, expect, it } from "vitest";
import { buildDiffSummary, collectProcessDiffs } from "./diff-summary";

describe("shared diff summary", () => {
  it("normalizes project paths, deduplicates patches, and merges file totals", () => {
    const patch = "--- a/src/a.ts\n+++ b/src/a.ts\n-old\n+new";
    const summary = buildDiffSummary([
      { file: "C:\\repo\\src\\a.ts", patch, additions: 1, deletions: 1 },
      { file: "C:/repo/src/a.ts", patch, additions: 1, deletions: 1 },
    ], "C:/repo");
    expect(summary.files).toEqual([{ file: "src/a.ts", patches: [patch], additions: 1, deletions: 1 }]);
    expect(summary.reversiblePatches).toEqual([patch]);
  });

  it("keeps reversible patches in chronological order even when file summaries are sorted", () => {
    const secondFileFirst = "--- a/src/z.ts\n+++ b/src/z.ts\n-old-z\n+new-z";
    const firstFileSecond = "--- a/src/a.ts\n+++ b/src/a.ts\n-old-a\n+new-a";
    const summary = buildDiffSummary([
      { file: "src/z.ts", patch: secondFileFirst },
      { file: "src/a.ts", patch: firstFileSecond },
      { file: "src/z.ts", patch: secondFileFirst },
    ]);
    expect(summary.files.map((file) => file.file)).toEqual(["src/a.ts", "src/z.ts"]);
    expect(summary.reversiblePatches).toEqual([secondFileFirst, firstFileSecond]);
  });

  it("collects process file changes once by change key", () => {
    const result = collectProcessDiffs({ entries: [{
      id: "edit",
      files: [
        { file: "src/a.ts", action: "edited", additions: 2, changeKey: "a" },
        { file: "src/a.ts", action: "edited", additions: 2, changeKey: "a" },
      ],
    }] });
    expect(result).toEqual([{ file: "src/a.ts", patch: "", additions: 2, deletions: 0, status: "modified", action: "edited" }]);
  });

  it("does not let an inferred status overwrite an explicit lifecycle status", () => {
    const summary = buildDiffSummary([
      { file: "src/new.ts", status: "added", statusExplicit: true },
      { file: "src/new.ts", patch: "--- a/src/new.ts\\n+++ b/src/new.ts\\n@@ -0,0 +1 @@\\n+created", status: "modified" },
    ]);
    expect(summary.files).toEqual([expect.objectContaining({ file: "src/new.ts", status: "added" })]);
  });

  it("keeps an explicitly deleted empty file visible", () => {
    expect(buildDiffSummary([
      { file: "src/removed.ts", additions: 0, deletions: 0, status: "deleted", statusExplicit: true },
    ]).files).toEqual([expect.objectContaining({ file: "src/removed.ts", status: "deleted" })]);
  });

  it("does not render empty file-change cards", () => {
    expect(buildDiffSummary([
      { file: "src/unchanged.ts", additions: 0, deletions: 0, status: "modified" },
    ]).files).toEqual([]);
  });

  it("shows newly added files even without incremental counts", () => {
    const summary = buildDiffSummary([
      { file: "src/new.ts", status: "added" },
      { file: "C:/repo/src/another-new.ts", status: "added" },
    ], "C:/repo");
    expect(summary.files.map((file) => file.file)).toEqual(["src/another-new.ts", "src/new.ts"]);
    expect(summary.files.every((file) => file.status === "added")).toBe(true);
  });

  it("keeps created/added process files even without a patch", () => {
    const result = collectProcessDiffs({ entries: [{
      id: "create",
      files: [
        { file: "src/new.ts", action: "created", changeKey: "c" },
        { file: "src/other-new.ts", action: "new", changeKey: "n" },
      ],
    }] });
    expect(result).toEqual([
      { file: "src/new.ts", patch: "", additions: 0, deletions: 0, status: "added", action: "created" },
      { file: "src/other-new.ts", patch: "", additions: 0, deletions: 0, status: "added", action: "new" },
    ]);
  });

  it("keeps a written source file visible even without a patch", () => {
    // 源码文件被写入工具触碰、但拿不到修改前内容时，不能让它在 diff 面板
    // 和产物清单里同时消失。这里保留文件行，由 UI 提示无法生成差异。
    const summary = buildDiffSummary([
      { file: "src/new.ts", action: "written", additions: 0, deletions: 0, status: "modified" },
    ]);
    expect(summary.files).toEqual([{
      file: "src/new.ts",
      patches: [],
      additions: 0,
      deletions: 0,
      status: "modified",
    }]);
  });

  it("keeps a written file whose action was stripped into a changed marker", () => {
    // tool_end 事件会把 action/patch 剥离，只留下 changed 标记；它仍然
    // 是「这个文件被写过」的证据，不能因此从 diff 面板消失。
    const result = collectProcessDiffs({ entries: [{
      id: "tool-end",
      files: [{ file: "src/a.ts", changed: true }],
    }] });
    expect(result).toEqual([{
      file: "src/a.ts",
      patch: "",
      additions: 0,
      deletions: 0,
      status: "modified",
      changed: true,
    }]);
    expect(buildDiffSummary(result).files.map((file) => file.file)).toEqual(["src/a.ts"]);
  });

  it("does not turn a written artifact into a diff entry", () => {
    // 交付物（pdf 等）由产物清单负责，即使没有 patch 也不该占 diff 面板。
    expect(buildDiffSummary([
      { file: "report.pdf", action: "written", additions: 0, deletions: 0, status: "modified" },
    ]).files).toEqual([]);
  });

  it("drops read and path-only entries that carry no change", () => {
    const result = collectProcessDiffs({ entries: [{
      id: "read",
      files: [
        { file: "src/read.ts", action: "read" },
        { file: "src/path-only.ts" },
        { file: "src/listed.ts", action: "listed" },
      ],
    }] });
    expect(result).toEqual([]);
  });
});
