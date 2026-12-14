import { create } from "zustand";
import {
  CONTEXT_COMPACTION_THRESHOLDS_KEY,
  contextCompactionThresholdKey,
  normalizeContextCompactionThreshold,
  normalizeContextCompactionThresholdMap,
  resolveContextCompactionThreshold,
  type ContextCompactionThresholdModel,
  type SessionCompactionPolicies,
} from "@shared/context-compaction-threshold";

type ThresholdState = {
  // 用户值按渠道和模型共享，原生默认只对已就绪的具体会话有效。
  thresholds: Record<string, number>;
  policies: SessionCompactionPolicies;
};

export const useCompactionThresholdStore = create<ThresholdState>(() => ({
  thresholds: {},
  policies: {},
}));

export function resolveSessionThreshold(
  state: ThresholdState,
  sessionId: string | null | undefined,
  model: ContextCompactionThresholdModel | null | undefined,
  contextWindow?: number,
): number {
  return resolveContextCompactionThreshold(
    state.thresholds, model, contextWindow, sessionId ? state.policies[sessionId] : undefined,
  );
}

/** 先订阅再取快照，避免重载后的首次查询覆盖刚刚就绪的后端。 */
export function subscribeCompactionPolicies() {
  // 开发期仅热更新渲染层时，旧 preload 还没有这组接口。
  if (!window.electronAPI.onCompactionPolicies || !window.electronAPI.agentGetCompactionPolicies) {
    return () => {};
  }
  let stale = false;
  const unsubscribe = window.electronAPI.onCompactionPolicies((policies) => {
    stale = true;
    useCompactionThresholdStore.setState({ policies });
  });
  void window.electronAPI.agentGetCompactionPolicies().then((policies) => {
    if (!stale) useCompactionThresholdStore.setState({ policies });
  }).catch(() => undefined);
  return () => {
    stale = true;
    unsubscribe();
  };
}

/** 读盘期间可能已有新值落地，已保存的键优先。 */
export function cacheContextCompactionThresholds(general: Record<string, unknown>) {
  const loaded = normalizeContextCompactionThresholdMap(general[CONTEXT_COMPACTION_THRESHOLDS_KEY]);
  useCompactionThresholdStore.setState(({ thresholds }) => ({ thresholds: { ...loaded, ...thresholds } }));
}

/**
 * 写某个模型的阈值：交给主进程完成「读改写 + 落盘」。
 *
 * 渲染层原来自己 loadData → 改 → saveData，整份 settings 的读改写不在同一条
 * 队列里，和别的设置并发保存时会互相覆盖（拖阈值正好是高频写）。主进程写盘
 * 用的是与设置页共用的 `settings` 写队列，写完整条链路才返回。
 */
export async function saveContextCompactionThreshold(
  model: ContextCompactionThresholdModel | null | undefined,
  percent: number,
  options: { sessionId?: string | null } = {},
): Promise<void> {
  const normalized = normalizeContextCompactionThreshold(percent);
  const key = contextCompactionThresholdKey(model);
  if (!key || !model) throw new Error("缺少渠道与模型，无法保存压缩阈值。");
  const result = await window.electronAPI.agentSetCompactionThreshold?.(normalized, {
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    model: { provider: model.provider, id: model.id },
  });
  if (!result?.success) throw new Error(result?.error || "保存压缩阈值失败");
  useCompactionThresholdStore.setState(({ thresholds }) => ({
    thresholds: { ...thresholds, [key]: normalized },
  }));
}
