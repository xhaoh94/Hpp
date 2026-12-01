import { describe, expect, it } from "vitest";
import {
  THINKING_LEVELS,
  formatContextTokenAmount,
  formatContextUsageDetail,
  getOrderedModelProviders,
  groupModelsByProvider,
  includeCurrentModel,
  isSameModel,
  getModelThinkingLevels,
  normalizeModelThinkingLevel,
  getEffectiveThinkingLevelMode,
  getThinkingToggleLevel,
  isModelThinkingLevelSelectable,
  resolveContextUsagePrecision,
  toContextUsagePrecision,
} from "./models";

const models = [
  { id: "a", name: "A", provider: "one", reasoning: true },
  { id: "b", name: "B", provider: "two", reasoning: true },
  { id: "c", name: "C", provider: "one", reasoning: false },
];

describe("shared model rules", () => {
  it("compares and groups provider-qualified model ids", () => {
    expect(isSameModel(models[0], { id: "a", provider: "one" })).toBe(true);
    expect(groupModelsByProvider(models).get("one")?.map((model) => model.id)).toEqual(["a", "c"]);
  });

  it("honors provider order and includes a missing current model", () => {
    expect(getOrderedModelProviders(models, ["two", "one"])).toEqual(["two", "one"]);
    expect(includeCurrentModel(models, { id: "d", name: "D", provider: "three", reasoning: true })[0].id).toBe("d");
  });

  it("keeps one canonical thinking-level catalog", () => {
    expect(THINKING_LEVELS.map((level) => level.id)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
  });

  it("uses only model-specific thinking levels and does not invent missing capabilities", () => {
    const claudeModel = {
      ...models[0],
      supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
    };
    expect(getModelThinkingLevels(claudeModel).map((level) => level.id))
      .toEqual(["off", "low", "medium", "high", "xhigh"]);
    expect(normalizeModelThinkingLevel("minimal", claudeModel)).toBe("medium");
    expect(normalizeModelThinkingLevel("off", { ...models[0], supportedThinkingLevels: ["high"] })).toBe("off");
    expect(getModelThinkingLevels(models[0])).toEqual([]);
  });

  it("preserves native order, normalizes protocol aliases, and keeps future levels", () => {
    const model = {
      ...models[0],
      supportedThinkingLevels: ["none", "low", "max", "ultra", "low"],
    };
    expect(getModelThinkingLevels(model)).toEqual([
      { id: "off", label: THINKING_LEVELS[0].label },
      { id: "low", label: THINKING_LEVELS[2].label },
      { id: "max", label: THINKING_LEVELS[6].label },
      { id: "ultra", label: THINKING_LEVELS[7].label },
    ]);
    expect(normalizeModelThinkingLevel("none", model)).toBe("off");
    expect(normalizeModelThinkingLevel("max", model)).toBe("max");
  });

  it("derives effective thinking level mode from backend mode or supported levels", () => {
    // 非 reasoning 模型 → undefined
    expect(getEffectiveThinkingLevelMode({ ...models[0], reasoning: false })).toBeUndefined();
    // 后端已设 thinkingLevelMode → 直接使用
    expect(getEffectiveThinkingLevelMode({ ...models[0], thinkingLevelMode: "levels" })).toBe("levels");
    expect(getEffectiveThinkingLevelMode({ ...models[0], thinkingLevelMode: "toggle" })).toBe("toggle");
    // 非 pi 后端未产出 mode：按自定义等级数量推导
    // 0 档 → toggle（思考开关）
    expect(getEffectiveThinkingLevelMode(models[0])).toBe("toggle");
    // 1 档 → toggle
    expect(getEffectiveThinkingLevelMode({ ...models[0], supportedThinkingLevels: ["medium"] })).toBe("toggle");
    // >1 档 → levels
    expect(getEffectiveThinkingLevelMode({
      ...models[0],
      supportedThinkingLevels: ["low", "medium", "high"],
    })).toBe("levels");
    // off 不计入有效档位：off+medium → toggle
    expect(getEffectiveThinkingLevelMode({
      ...models[0],
      supportedThinkingLevels: ["off", "medium"],
    })).toBe("toggle");
    // null/undefined → undefined
    expect(getEffectiveThinkingLevelMode(null)).toBeUndefined();
    expect(getEffectiveThinkingLevelMode(undefined)).toBeUndefined();
  });

  it("selects the correct enabled level for a thinking toggle", () => {
    expect(getThinkingToggleLevel({ supportedThinkingLevels: ["high"] })).toBe("high");
    expect(getThinkingToggleLevel({ supportedThinkingLevels: ["off", "minimal", "low", "medium", "high"] })).toBe("medium");
    expect(getThinkingToggleLevel({ supportedThinkingLevels: [] })).toBe("medium");
    expect(getThinkingToggleLevel(null)).toBe("medium");
  });

  it("keeps the thinking toggle usable when the model only declares one level", () => {
    // 只选一档的自定义模型：off 不在列表里，但必须仍能关成 off（开=该档）。
    const single = { ...models[0], supportedThinkingLevels: ["high"], thinkingLevelMode: "toggle" as const };
    expect(getEffectiveThinkingLevelMode(single)).toBe("toggle");
    expect(getThinkingToggleLevel(single)).toBe("high");
    expect(normalizeModelThinkingLevel("off", single)).toBe("off");
    expect(isModelThinkingLevelSelectable(single, "off")).toBe(true);
    expect(isModelThinkingLevelSelectable(single, "high")).toBe(true);

    // 「关闭 + 极高」：非 off 档位只有一个 → 仍为开关，不能用下拉。
    const withOff = { ...models[0], supportedThinkingLevels: ["off", "xhigh"], thinkingLevelMode: "toggle" as const };
    expect(getEffectiveThinkingLevelMode(withOff)).toBe("toggle");
    expect(getThinkingToggleLevel(withOff)).toBe("xhigh");
    expect(normalizeModelThinkingLevel("off", withOff)).toBe("off");
    expect(isModelThinkingLevelSelectable(withOff, "xhigh")).toBe(true);

    // 声明里只有 off（后端未上报可选档位）时也不能变成“只能关”：开走默认 medium。
    const onlyOff = { ...models[0], supportedThinkingLevels: ["off"], thinkingLevelMode: "toggle" as const };
    expect(getThinkingToggleLevel(onlyOff)).toBe("medium");
    expect(normalizeModelThinkingLevel("medium", onlyOff)).toBe("medium");
    expect(isModelThinkingLevelSelectable(onlyOff, "medium")).toBe(true);
  });

  it("formats context usage like '53.4% · 160.3K / 300.0K 上下文已使用'", () => {
    expect(formatContextUsageDetail({ contextWindow: 300000, usedTokens: 160300 }))
      .toBe("53.4% · 160.3K / 300.0K 上下文已使用");
  });

  it("marks estimated context usage and degrades gracefully without values", () => {
    expect(formatContextUsageDetail({ contextWindow: 128000, usedTokens: 64000, precision: "estimated" }))
      .toBe("50.0% · 64.0K / 128.0K 上下文已使用（估算）");
    // 只有窗口：显示窗口，并如实说明用量未知。
    expect(formatContextUsageDetail({ contextWindow: 128000 })).toBe("128.0K 上下文窗口");
    expect(formatContextUsageDetail({ contextWindow: 128000, precision: "estimated" })).toBe("128.0K 上下文窗口（估算）");
    expect(formatContextUsageDetail({})).toBe("当前模型未提供上下文窗口");
    expect(formatContextUsageDetail({ contextWindow: 0 })).toBe("当前模型未提供上下文窗口");
  });

  it("labels official and exact usage differently so neither is read as a measurement", () => {
    expect(formatContextUsageDetail({ contextWindow: 300000, usedTokens: 160300, precision: "exact" }))
      .toBe("53.4% · 160.3K / 300.0K 上下文已使用");
    expect(formatContextUsageDetail({ contextWindow: 300000, usedTokens: 160300, precision: "official" }))
      .toBe("53.4% · 160.3K / 300.0K 上下文已使用（后端上报）");
  });

  it("resolves the three-level precision from the event, falling back for legacy events", () => {
    expect(resolveContextUsagePrecision({ contextPrecision: "official" })).toBe("official");
    expect(resolveContextUsagePrecision({ contextPrecision: "exact" })).toBe("exact");
    // 未声明精度时按旧的 contextEstimated 约定回落：false 即精确。
    expect(resolveContextUsagePrecision({ contextEstimated: false })).toBe("exact");
    expect(resolveContextUsagePrecision({ contextEstimated: true })).toBe("estimated");
    expect(resolveContextUsagePrecision({})).toBe("estimated");
    // 未知取值不能被当成精确值透传。
    expect(toContextUsagePrecision("provider")).toBeUndefined();
    expect(toContextUsagePrecision(undefined)).toBeUndefined();
    expect(toContextUsagePrecision("exact")).toBe("exact");
  });

  it("formats context token amounts with one decimal and K/M suffixes", () => {
    expect(formatContextTokenAmount(999)).toBe("999");
    expect(formatContextTokenAmount(160300)).toBe("160.3K");
    expect(formatContextTokenAmount(300000)).toBe("300.0K");
    expect(formatContextTokenAmount(1_500_000)).toBe("1.5M");
    expect(formatContextTokenAmount(Number.NaN)).toBe("0");
  });

  it("validates toggle values even when off/default are not declared levels", () => {
    const singleLevel = { ...models[0], supportedThinkingLevels: ["high"] };
    expect(isModelThinkingLevelSelectable(singleLevel, "high")).toBe(true);
    expect(isModelThinkingLevelSelectable(singleLevel, "off")).toBe(true);
    expect(isModelThinkingLevelSelectable(singleLevel, "medium")).toBe(false);
    expect(isModelThinkingLevelSelectable(models[0], "medium")).toBe(true);
    expect(isModelThinkingLevelSelectable(models[0], "off")).toBe(true);
    expect(isModelThinkingLevelSelectable({ ...models[0], reasoning: false }, "off")).toBe(false);
  });
});
