/** 「更多 Agent」菜单与按钮、视口边距。 */
const MENU_GAP = 5;
const VIEWPORT_EDGE = 8;

export interface AgentMenuAnchor {
  left: number;
  top: number;
  bottom: number;
}

export interface AgentMenuSize {
  width: number;
  height: number;
}

/**
 * 计算「更多 Agent」菜单的 fixed 定位。
 *
 * 默认贴在按钮下方；底部卡片剩余空间不够时翻到按钮上方，
 * 上下都放不下就贴住视口底边（菜单自身 max-height 滚动兜底）。
 * 水平方向同样夹在视口内，避免窄窗口下右侧被裁掉。
 */
export function resolveAgentMenuPosition(
  anchor: AgentMenuAnchor,
  menu: AgentMenuSize,
  viewport: { width: number; height: number },
): { left: number; top: number } {
  let top = anchor.bottom + MENU_GAP;
  if (menu.height > 0 && top + menu.height > viewport.height - VIEWPORT_EDGE) {
    const above = anchor.top - MENU_GAP - menu.height;
    top = above >= VIEWPORT_EDGE
      ? above
      : Math.max(VIEWPORT_EDGE, viewport.height - menu.height - VIEWPORT_EDGE);
  }
  const left = Math.min(
    Math.max(VIEWPORT_EDGE, anchor.left),
    Math.max(VIEWPORT_EDGE, viewport.width - menu.width - VIEWPORT_EDGE),
  );
  return { left, top };
}
