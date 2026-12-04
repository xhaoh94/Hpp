import { describe, expect, it } from "vitest";
import {
  formatTokenCacheRate,
  formatTokenUsageModelLabel,
  getTokenCacheRate,
  summarizeTokenUsage,
  UNKNOWN_TOKEN_MODEL,
} from "./token-usage-stats";

describe("token usage stats", () => {
  it("sums input, output and cached input across assistant turns", () => {
    const summary = summarizeTokenUsage([
      {
        role: "assistant",
        modelProvider: "openai",
        modelId: "gpt-5",
        modelLabel: "GPT-5",
        tokenUsage: { input: 1000, output: 100, cacheInput: 400 },
      },
      {
        role: "assistant",
        modelProvider: "openai",
        modelId: "gpt-5",
        modelLabel: "GPT-5",
        tokenUsage: { input: 500, output: 50, cacheInput: 100 },
      },
      { role: "user", tokenUsage: { input: 9999, output: 9999 } },
    ]);

    expect(summary.messageCount).toBe(2);
    expect(summary.totals).toEqual({
      input: 1500,
      output: 150,
      cachedInput: 500,
      total: 1650,
    });
    expect(getTokenCacheRate(summary.totals)).toBeCloseTo(1 / 3);
    expect(formatTokenCacheRate(getTokenCacheRate(summary.totals))).toBe("33.3%");
  });

  it("groups by model id and merges the same model across channels", () => {
    const summary = summarizeTokenUsage([
      {
        role: "assistant",
        modelProvider: "channel-a",
        modelId: "model-x",
        tokenUsage: { input: 100, output: 10, cacheInput: 20 },
      },
      {
        role: "assistant",
        modelProvider: "channel-a",
        modelId: "model-x",
        tokenUsage: { input: 50, output: 5, cacheInput: 10 },
      },
      {
        role: "assistant",
        modelProvider: "channel-a",
        modelId: "model-y",
        tokenUsage: { input: 300, output: 30, cacheInput: 0 },
      },
      {
        role: "assistant",
        modelProvider: "channel-b",
        modelId: "model-x",
        tokenUsage: { input: 900, output: 90, cacheInput: 450 },
      },
    ]);

    // 同名模型跨渠道合并：model-x 在 channel-a / channel-b 合成一行。
    expect(summary.byModel.map((group) => group.name)).toEqual(["model-x", "model-y"]);
    expect(summary.byModel[0]).toMatchObject({
      input: 1050,
      output: 105,
      cachedInput: 480,
      messageCount: 3,
      // 合并后渠道要保留下来，按首次出现顺序拼接。
      providers: ["channel-a", "channel-b"],
      labels: [],
    });
    expect(summary.byModel[1]).toMatchObject({ name: "model-y", input: 300 });
  });

  it("单行展示渠道名/模型名", () => {
    expect(formatTokenUsageModelLabel({ name: "model-x", providers: ["channel-a"] }))
      .toBe("channel-a/model-x");
    expect(formatTokenUsageModelLabel({ name: "model-x", providers: ["channel-a", "channel-b"] }))
      .toBe("channel-a · channel-b/model-x");
    expect(formatTokenUsageModelLabel({ name: "Claude Sonnet", providers: [] }))
      .toBe("Claude Sonnet");
    // 渠道为空串时不拼出开头的斜杠。
    expect(formatTokenUsageModelLabel({ name: "model-x", providers: [" "] }))
      .toBe("model-x");
  });

  it("falls back to the model label for legacy messages without provider or model id", () => {
    const summary = summarizeTokenUsage([
      {
        role: "assistant",
        modelLabel: "Claude Sonnet",
        tokenUsage: { input: 200, output: 20, cacheInput: 50 },
      },
    ]);

    expect(summary.byModel).toEqual([
      expect.objectContaining({
        name: "Claude Sonnet",
        providers: [],
        labels: [],
        inferred: true,
        input: 200,
      }),
    ]);
    expect(UNKNOWN_TOKEN_MODEL).toBe("未记录模型");
  });

  it("returns an empty summary without token usage", () => {
    const summary = summarizeTokenUsage([
      { role: "assistant" },
      { role: "assistant", tokenUsage: { input: 0, output: 0 } },
    ]);

    expect(summary.totals).toEqual({ input: 0, output: 0, cachedInput: 0, total: 0 });
    expect(summary.messageCount).toBe(0);
    expect(summary.byModel).toEqual([]);
    expect(getTokenCacheRate(summary.totals)).toBeUndefined();
    expect(formatTokenCacheRate(undefined)).toBe("—");
  });

  it("clamps cached input to the reported input total", () => {
    const summary = summarizeTokenUsage([
      {
        role: "assistant",
        modelProvider: "channel",
        modelId: "model",
        tokenUsage: { input: 100, output: 10, cacheInput: 300 },
      },
    ]);
    expect(summary.totals.cachedInput).toBe(100);
    expect(getTokenCacheRate(summary.totals)).toBe(1);
  });

  it("把子 Agent 的用量并进统计，并按它实际用的模型分组", () => {
    const summary = summarizeTokenUsage([
      {
        role: "assistant",
        modelProvider: "main-chan",
        modelId: "main-model",
        tokenUsage: { input: 1000, output: 100, cacheInput: 0 },
        process: {
          startedAt: 1,
          entries: [{
            id: "call-1",
            type: "tool",
            title: "subagent",
            timestamp: 1,
            subagents: [
              { id: "s1", model: "other/cheap", usage: { inputTokens: 300, outputTokens: 30, cacheReadTokens: 150 } },
            ],
          }],
        },
      },
    ]);

    // 子 Agent 换了模型就该出现一行自己的记录，而不是凭空消失。
    expect(summary.byModel.map((group) => group.name)).toEqual(["main-model", "cheap"]);
    expect(summary.byModel[1]).toMatchObject({ input: 300, output: 30, cachedInput: 150, providers: ["other"] });
    expect(summary.totals.total).toBe(1100 + 330);
    expect(summary.subagentTotals.total).toBe(330);
    expect(summary.subagentCount).toBe(1);
    // 子 Agent 不是「回合」，不能把回合数冲高。
    expect(summary.messageCount).toBe(1);
  });

  it("同一个子任务反复入账时只取最后一份累计值", () => {
    // subagent 的 usage 是累计值，会随进度反复写进过程条目；直接求和多算好几倍。
    const summary = summarizeTokenUsage([
      {
        role: "assistant",
        modelId: "main-model",
        tokenUsage: { input: 10, output: 1 },
        process: {
          startedAt: 1,
          entries: [{
            id: "call-1",
            type: "tool",
            title: "subagent",
            timestamp: 1,
            subagents: [{ id: "s1", model: "other/cheap", usage: { inputTokens: 100, outputTokens: 10 } }],
          }],
        },
      },
      {
        role: "assistant",
        modelId: "main-model",
        tokenUsage: { input: 10, output: 1 },
        process: {
          startedAt: 1,
          entries: [{
            id: "call-1",
            type: "tool",
            title: "subagent",
            timestamp: 2,
            subagents: [{ id: "s1", model: "other/cheap", usage: { inputTokens: 300, outputTokens: 30 } }],
          }],
        },
      },
    ]);

    expect(summary.subagentTotals.total).toBe(330);
    expect(summary.subagentCount).toBe(1);
  });
});
