/**
 * 智能压缩阈值：上下文用量到达该百分比时，自动压缩一次上下文。
 * 存百分比而不是绝对 token，一套配置就能适配不同模型的上下文窗口（300K / 1M 各自换算）。
 *
 * 阈值按「渠道 + 模型」分别保存：不同模型的窗口大小、计费与压缩代价差别很大，
 * 一个全局百分比会让某个模型在很低的用量就被压掉。键为 `provider:id`，
 * 与模型选择器、思考档位缓存的口径一致。
 *
 * 支持原生压缩的会话在后端处理，其余会话由 Hpp 在回合结束时判定。
 */

export const CONTEXT_THRESHOLD_MIN = 10;
/**
 * 上限 100%：滑块拉到最右就是「不按阈值自动压缩」，也是回退值。
 */
export const CONTEXT_THRESHOLD_MAX = 100;
/** 没有窗口信息时的兜底默认：100%（不自动压缩）。 */
export const DEFAULT_CONTEXT_COMPACTION_THRESHOLD = CONTEXT_THRESHOLD_MAX;
/**
 * 大窗口模型的默认压缩点（绝对 token）。
 *
 * 窗口越大，同一个百分比对应的绝对上下文越长，模型更容易在真正需要压缩前
 * 就已经很贵/很慢。默认按 400K token 换算成滑块百分比：1M 窗口默认 40%、
 * 500K 默认 80%；不超过 400K 的窗口仍保持 100%（不自动压缩）。
 * 用户显式保存过的阈值始终优先，不受这里影响。
 */
export const DEFAULT_CONTEXT_COMPACTION_TOKEN_LIMIT = 400_000;
/**
 * Codex 原生后台压缩的默认阈值。Codex 0.163+ 的
 * `features.async_compaction` 未指定百分比时就是 65%，Hpp 未显式保存过阈值时
 * 跟随它，而不是套用 400K 的通用默认。
 */
export const CODEX_DEFAULT_CONTEXT_COMPACTION_PERCENT = 65;
/** CodeBuddy 必须留出单次输出的空间才有机会在后台压缩。 */
export const CODEBUDDY_DEFAULT_CONTEXT_COMPACTION_PERCENT = 85;

/** token-limit 渠道使用原生同步压缩，但需要已知模型窗口才能下发。 */
export type NativeCompactionMode = "background" | "inline" | "token-limit";
export type ContextCompactionMode = "background" | "inline" | "post-turn" | "unsupported";
export interface SessionCompactionPolicy {
  mode: NativeCompactionMode | "post-turn" | "unsupported";
  defaultThreshold?: number;
  /** 只限制按窗口推算的默认值，用户显式设置仍可调到 100%。 */
  maxDefaultThreshold?: number;
}
export type SessionCompactionPolicies = Record<string, SessionCompactionPolicy>;

export function resolveCompactionMode(
  policy: SessionCompactionPolicy | undefined, contextWindow?: number,
): ContextCompactionMode | undefined {
  if (policy?.mode !== "token-limit") return policy?.mode;
  return contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? "inline" : "post-turn";
}

export function describeCompactionMode(mode: ContextCompactionMode | undefined, percent: number): string {
  if (mode === "unsupported") return "当前后端未提供压缩能力";
  if (percent >= CONTEXT_THRESHOLD_MAX) return "不提前压缩，后端仍可在窗口不足时压缩";
  switch (mode) {
    case "background": return "原生后台压缩 · 窗口余量不足时仍需等待";
    case "inline": return "原生回合内压缩 · 可能短暂停顿";
    case "post-turn": return "Hpp 在回合结束后压缩";
    default: return "会话就绪后确定压缩方式";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** settings.general 里按「渠道 + 模型」保存阈值的字段名。 */
export const CONTEXT_COMPACTION_THRESHOLDS_KEY = "contextCompactionThresholds";

/** 阈值的作用域：哪个渠道（provider）下的哪个模型。 */
export interface ContextCompactionThresholdModel {
  provider: string;
  id: string;
}

/**
 * 阈值条目的键：`provider:id`。
 * 渠道或模型缺失时返回 null —— 没有作用域的阈值不能写，否则会退化成全局设置。
 */
export function contextCompactionThresholdKey(
  model: ContextCompactionThresholdModel | null | undefined,
): string | null {
  const provider = typeof model?.provider === "string" ? model.provider.trim() : "";
  const id = typeof model?.id === "string" ? model.id.trim() : "";
  if (!provider || !id) return null;
  return `${provider}:${id}`;
}

/**
 * 归一化阈值：取整并 clamp 到 [10, 100]。
 * 非法值（缺失、非数字、NaN）一律退回默认值 100% —— 宁可不压，也不要在
 * 用户没配过的时候擅自压掉上下文。想提前压就把滑块往左拖。
 */
export function normalizeContextCompactionThreshold(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_CONTEXT_COMPACTION_THRESHOLD;
  }
  return Math.round(Math.min(CONTEXT_THRESHOLD_MAX, Math.max(CONTEXT_THRESHOLD_MIN, value)));
}

/**
 * 归一化「渠道 + 模型 → 阈值」映射：丢掉非法条目，其余 clamp 到允许区间。
 * 读到脏数据（手改 settings.json）时不至于让某个模型退回默认值。
 */
export function normalizeContextCompactionThresholdMap(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const result: Record<string, number> = {};
  for (const [key, percent] of Object.entries(value)) {
    const trimmed = key.trim();
    // 键是 `provider:id`：两段都必须非空。只判断 includes(":") 会放过
    // `:gpt-5` / `relay:` 这类脏键——它们永远匹配不到任何模型。
    // 模型 id 本身可以带冒号，所以只校验第一段和剩下的部分。
    const separator = trimmed.indexOf(":");
    if (separator <= 0 || separator === trimmed.length - 1) continue;
    if (typeof percent !== "number" || !Number.isFinite(percent)) continue;
    result[trimmed] = Math.round(
      Math.min(CONTEXT_THRESHOLD_MAX, Math.max(CONTEXT_THRESHOLD_MIN, percent)),
    );
  }
  return result;
}

/**
 * 默认阈值：大窗口按 400K token 换算成百分比，未超过 400K（或窗口未知）时 100%。
 * 仅用于「用户从未保存过这个模型」的情况。
 */
export function defaultContextCompactionThreshold(
  contextWindow?: number | null,
  policy?: SessionCompactionPolicy,
): number {
  if (Number.isFinite(policy?.defaultThreshold)) {
    return normalizeContextCompactionThreshold(policy?.defaultThreshold);
  }
  const cap = normalizeContextCompactionThreshold(policy?.maxDefaultThreshold);
  if (
    typeof contextWindow !== "number"
    || !Number.isFinite(contextWindow)
    || contextWindow <= DEFAULT_CONTEXT_COMPACTION_TOKEN_LIMIT
  ) {
    return cap;
  }
  return Math.min(cap, normalizeContextCompactionThreshold(
    (DEFAULT_CONTEXT_COMPACTION_TOKEN_LIMIT / contextWindow) * 100,
  ));
}

/**
 * 取某个模型的阈值：只认「渠道 + 模型」这一条；没有就按窗口算默认值。
 * 同一渠道 + 同一模型在不同 Agent 下共用一条 —— 阈值是用户对这个模型的经验值。
 */
export function resolveContextCompactionThreshold(
  thresholds: Record<string, number> | null | undefined,
  model: ContextCompactionThresholdModel | null | undefined,
  contextWindow?: number | null,
  policy?: SessionCompactionPolicy,
): number {
  const key = contextCompactionThresholdKey(model);
  const scoped = key ? thresholds?.[key] : undefined;
  if (typeof scoped === "number" && Number.isFinite(scoped)) {
    return normalizeContextCompactionThreshold(scoped);
  }
  return defaultContextCompactionThreshold(contextWindow, policy);
}

/**
 * 用量是否已到达阈值。
 * @param ratio 当前用量比例（usedTokens / contextWindow，0-1 区间）
 * @param thresholdPercent 阈值百分比（如 80 表示 80%）
 */
export function isContextThresholdReached(ratio: number, thresholdPercent: number): boolean {
  if (!Number.isFinite(ratio) || ratio < 0) return false;
  // 浮点除法常给出 79.99999999999999 这类值，留一点容差避免刚好卡在阈值上不触发。
  return ratio * 100 >= normalizeContextCompactionThreshold(thresholdPercent) - 1e-6;
}
