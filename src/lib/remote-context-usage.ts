import type { RemoteContextUsage } from "@shared/remote-protocol";
import { isSameModel } from "@shared/models";
import type { SessionContextUsage } from "@/stores/chat-store";

type ModelIdentity = { provider: string; id: string } | null | undefined;

/**
 * 把桌面的精确读数转成远端可下发的形状。
 *
 * - 没有读数 → null（宿主支持该字段，但当前暂时没有数据，例如刚压缩完）。
 * - 读数属于另一个模型 → 清空旧读数，窗口由当前模型提供。
 */
export function toRemoteContextUsage(
  usage: SessionContextUsage | null | undefined,
  model: ModelIdentity,
): RemoteContextUsage | null {
  if (!usage || (usage.model && model && !isSameModel(usage.model, model))) return null;
  const usedTokens = usage.usedTokens;
  const contextWindow = usage.contextWindow;
  const remainingTokens = contextWindow && usedTokens !== undefined
    ? Math.max(0, contextWindow - usedTokens)
    : undefined;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(contextWindow && usedTokens !== undefined
      ? { usageRatio: Math.min(1, usedTokens / contextWindow) }
      : {}),
    ...(usage.source ? { source: usage.source } : {}),
    ...(Number.isFinite(usage.updatedAt) ? { updatedAt: usage.updatedAt } : {}),
  };
}
