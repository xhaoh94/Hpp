import type { SessionCompactionPolicies } from "@shared/context-compaction-threshold";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cacheContextCompactionThresholds,
  resolveSessionThreshold,
  saveContextCompactionThreshold,
  subscribeCompactionPolicies,
  useCompactionThresholdStore,
} from "./context-compaction-threshold";

const model = { id: "big", provider: "sample" };
const resolveFor = (id: string) =>
  resolveSessionThreshold(useCompactionThresholdStore.getState(), id, model, 1_000_000);

describe("渲染层会话压缩阈值", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useCompactionThresholdStore.setState({ thresholds: {}, policies: {} });
  });

  it("后端就绪事件优先于迟到的旧快照，能力移除后恢复按窗口推算", async () => {
    let publish!: (values: SessionCompactionPolicies) => void;
    const unsubscribe = vi.fn();
    vi.stubGlobal("window", { electronAPI: {
      onCompactionPolicies: (callback: typeof publish) => {
        publish = callback;
        return unsubscribe;
      },
      agentGetCompactionPolicies: async () => ({ old: { mode: "background", defaultThreshold: 65 } }),
    } });
    const dispose = subscribeCompactionPolicies();
    publish({ modern: { mode: "background", defaultThreshold: 65 } });
    await Promise.resolve();
    expect(resolveFor("modern")).toBe(65);
    expect(resolveFor("old")).toBe(40);
    publish({});
    expect(resolveFor("modern")).toBe(40);
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("显式保存的 100% 在同模型会话间共享，迟到的旧设置不能覆盖它", async () => {
    useCompactionThresholdStore.setState({ policies: { modern: { mode: "background", defaultThreshold: 65 } } });
    vi.stubGlobal("window", { electronAPI: { agentSetCompactionThreshold: async () => ({ success: true }) } });
    await saveContextCompactionThreshold(model, 100, { sessionId: "modern" });
    cacheContextCompactionThresholds({ contextCompactionThresholds: { "sample:big": 60 } });
    expect(resolveFor("modern")).toBe(100);
    expect(resolveFor("old")).toBe(100);
  });

  it("保存失败不发布新值", async () => {
    vi.stubGlobal("window", { electronAPI: {
      agentSetCompactionThreshold: async () => ({ success: false, error: "写入失败" }),
    } });
    await expect(saveContextCompactionThreshold(model, 70)).rejects.toThrow("写入失败");
    expect(resolveFor("old")).toBe(40);
  });
});
