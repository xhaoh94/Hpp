import { describe, expect, it } from "vitest";
import { resolvePiCompactionReserveTokens } from "./compaction-threshold.mjs";

/**
 * Pi 的自动压缩按绝对值 reserveTokens 判定（`contextTokens > window - reserve`），
 * 与 Hpp 的百分比阈值不是同一套口径。这里锁住换算和边界：
 * 100% 必须能真正关掉阈值触发，窗口变化时必须按新窗口重算。
 */
describe("pi 原生压缩阈值换算", () => {
  it("按当前窗口把百分比换算成剩余 token", () => {
    expect(resolvePiCompactionReserveTokens(1_000_000, 65)).toBe(350_000);
    expect(resolvePiCompactionReserveTokens(200_000, 65)).toBe(70_000);
    expect(resolvePiCompactionReserveTokens(1_000_000, 40)).toBe(600_000);
    // 400K 窗口默认：400K / 1M = 40%，剩余 60%。
    expect(resolvePiCompactionReserveTokens(500_000, 80)).toBe(100_000);
  });

  it("100% 换算成 0，只保留溢出自救", () => {
    expect(resolvePiCompactionReserveTokens(1_000_000, 100)).toBe(0);
    expect(resolvePiCompactionReserveTokens(200_000, 100)).toBe(0);
  });

  it("越界百分比会被 clamp，不会写出非法 reserve", () => {
    expect(resolvePiCompactionReserveTokens(200_000, 0)).toBe(199_999);
    expect(resolvePiCompactionReserveTokens(200_000, 150)).toBe(0);
    expect(resolvePiCompactionReserveTokens(200_000, -20)).toBe(199_999);
  });

  it("窗口或阈值不可用时返回 null，让调用方保留现状", () => {
    expect(resolvePiCompactionReserveTokens(0, 50)).toBeNull();
    expect(resolvePiCompactionReserveTokens(undefined, 50)).toBeNull();
    expect(resolvePiCompactionReserveTokens(200_000, undefined)).toBeNull();
    expect(resolvePiCompactionReserveTokens(200_000, null)).toBeNull();
    expect(resolvePiCompactionReserveTokens(200_000, "")).toBeNull();
    expect(resolvePiCompactionReserveTokens(200_000, Number.NaN)).toBeNull();
  });
});
