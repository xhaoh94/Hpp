import { describe, expect, it } from "vitest";
import { resolveAgentMenuPosition } from "./agent-menu-position";

const viewport = { width: 1280, height: 720 };

describe("更多 Agent 菜单定位", () => {
  it("空间足够时贴在按钮下方", () => {
    expect(resolveAgentMenuPosition(
      { left: 24, top: 100, bottom: 128 },
      { width: 168, height: 120 },
      viewport,
    )).toEqual({ left: 24, top: 133 });
  });

  it("底部卡片下方放不下时翻到按钮上方", () => {
    expect(resolveAgentMenuPosition(
      { left: 24, top: 640, bottom: 668 },
      { width: 168, height: 180 },
      viewport,
    )).toEqual({ left: 24, top: 640 - 5 - 180 });
  });

  it("上下都放不下时贴住视口底边，交给菜单内部滚动", () => {
    const result = resolveAgentMenuPosition(
      { left: 24, top: 300, bottom: 328 },
      { width: 168, height: 900 },
      viewport,
    );
    expect(result.top).toBe(8);
  });

  it("靠近右侧时把菜单夹回视口内", () => {
    expect(resolveAgentMenuPosition(
      { left: 1200, top: 100, bottom: 128 },
      { width: 168, height: 120 },
      viewport,
    ).left).toBe(1280 - 168 - 8);
  });

  it("菜单尚未渲染（高度为 0）时先按下方摆放", () => {
    expect(resolveAgentMenuPosition(
      { left: 24, top: 680, bottom: 708 },
      { width: 168, height: 0 },
      viewport,
    )).toEqual({ left: 24, top: 713 });
  });
});
