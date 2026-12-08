import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf-8");

describe("web 端展开内容点击折叠", () => {
  it("忽略复制按钮、代码块与正在选择的文本", () => {
    expect(source).toContain("CONTENT_CLICK_IGNORE_SELECTOR");
    for (const selector of ['"button"', '"a"', '".md-code-block"', '"[role=\'button\']"']) {
      expect(source).toContain(selector);
    }
    expect(source).toContain("selection.isCollapsed");
  });

  it("处理条目、子代理与处理过程三处折叠块都接入", () => {
    expect(source.match(/useCollapseOnContentClick<HTMLDetailsElement>\(\)/g)).toHaveLength(3);
    expect(source.match(/onClick=\{handleContentClick\}/g)).toHaveLength(3);
  });

  it("嵌套条目优先折叠离点击最近的一层", () => {
    expect(source).toContain('const nested = target.closest("details")');
    expect(source).toContain("if (nested && nested !== details) return;");
  });
});
