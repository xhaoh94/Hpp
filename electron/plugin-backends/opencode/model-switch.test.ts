import { describe, expect, it, vi } from "vitest";
import { OpenCodeAgent } from "./backend";
import { getOpenCodeProtocol } from "./protocol";

interface OpenCodeInternals {
  process: unknown;
  projectPath: string;
  protocol: ReturnType<typeof getOpenCodeProtocol>;
  currentModelId: string | null;
  currentProviderId: string | null;
  compactionConfig: { enabled: boolean; thinkingLevel: string };
  activeCompactionSignature: string;
  syncedModelKey: string | null;
  runtimeConfigPath: string | null;
  sessionId: string;
  compactionMode?: "background" | "inline";
  thresholdPercent?: number;
  startSSEListener: () => Promise<void>;
  eventSource: { destroy: () => void };
  finishTurn: () => void;
  httpPost: () => Promise<unknown>;
  httpSend: (method: string, paths: string | string[], data?: unknown) => Promise<unknown>;
  init: (...args: unknown[]) => Promise<void>;
  getModels: () => Promise<unknown[]>;
}

function makeAgent(protocolId: "v1" | "v2") {
  const agent = new OpenCodeAgent();
  const internals = agent as unknown as OpenCodeInternals;
  // 有进程且 idle 才会进入「压缩配置需要跟随模型」的重载分支。
  internals.process = {};
  internals.projectPath = "C:/Project/Hpp";
  internals.protocol = getOpenCodeProtocol(protocolId);
  internals.currentProviderId = "old";
  internals.currentModelId = "old-model";
  internals.compactionConfig = { enabled: true, thinkingLevel: "low" };
  internals.activeCompactionSignature = "stale";
  internals.syncedModelKey = "old:old-model:";
  // 为 null 时 writeRuntimeConfig 直接返回，测试不碰磁盘。
  internals.runtimeConfigPath = null;
  internals.httpSend = vi.fn(async () => undefined);
  internals.init = vi.fn(async () => undefined);
  internals.getModels = vi.fn(async () => []);
  return { agent, internals };
}

describe("OpenCode model switch", () => {
  it("在首条输入前重载，阈值不变不重载，运行中不能重载", async () => {
    const { agent, internals } = makeAgent("v2");
    internals.compactionMode = "background";
    internals.sessionId = "existing-session";
    internals.startSSEListener = vi.fn(async () => {
      internals.eventSource = { destroy: vi.fn() };
    });
    internals.httpPost = vi.fn(async () => ({ data: { id: "test" } }));
    const send = (percent: number) => agent.sendMessage("hello", undefined, { contextCompactionThreshold: percent });
    await send(40);
    expect(internals.thresholdPercent).toBe(40);
    expect(internals.httpSend).toHaveBeenCalledWith("POST", "/api/location/reload");
    expect(vi.mocked(internals.httpSend).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(internals.startSSEListener).mock.invocationCallOrder[0]);
    await expect(send(60)).rejects.toThrow("SESSION_BUSY");
    internals.finishTurn();
    await send(40);
    internals.finishTurn();
    await send(100);
    internals.finishTurn();
    expect(internals.thresholdPercent).toBe(100);
    expect(vi.mocked(internals.httpSend).mock.calls.filter(([, path]) => path === "/api/location/reload")).toHaveLength(2);
    expect(agent.sessionFilePath).toBe("existing-session");
    expect(internals.init).not.toHaveBeenCalled();
  });

  it("重载期间拦住并发发送，用户停止后即使重载完成也不提交消息", async () => {
    const { agent, internals } = makeAgent("v2");
    internals.compactionMode = "background";
    internals.sessionId = "existing-session";
    let finishReload!: () => void;
    const pending = new Promise<void>((resolve) => { finishReload = resolve; });
    internals.httpSend = vi.fn(() => pending);
    internals.httpPost = vi.fn();
    internals.startSSEListener = vi.fn();
    const send = () => agent.sendMessage("hello", undefined, { contextCompactionThreshold: 40 });
    const first = send();
    expect(agent.isIdle()).toBe(false);
    await expect(send()).rejects.toThrow("SESSION_BUSY");
    await agent.abort();
    finishReload();
    await first;
    expect(internals.startSSEListener).not.toHaveBeenCalled();
    expect(internals.httpPost).not.toHaveBeenCalled();
    expect(agent.isIdle()).toBe(true);
    expect(agent.sessionFilePath).toBe("existing-session");
  });

  it("重载和恢复同时失败时不发送本轮，保留旧阈值供重试", async () => {
    const { agent, internals } = makeAgent("v2");
    internals.compactionMode = "background";
    internals.thresholdPercent = 40;
    internals.sessionId = "existing-session";
    internals.httpSend = vi.fn().mockRejectedValue(new Error("reload failed"));
    internals.init = vi.fn(async () => {
      internals.sessionId = "";
      throw new Error("restore failed");
    });
    internals.httpPost = vi.fn();
    await expect(agent.sendMessage("hello", undefined, { contextCompactionThreshold: 70 })).rejects.toThrow("restore failed");
    expect(internals.init).toHaveBeenCalledWith("C:/Project/Hpp", "existing-session", expect.anything());
    expect(internals.thresholdPercent).toBe(40);
    expect(agent.sessionFilePath).toBe("existing-session");
    expect(internals.httpPost).not.toHaveBeenCalled();
  });

  it("reloads V2 configuration in place instead of restarting the server", async () => {
    const { agent, internals } = makeAgent("v2");

    await agent.setModel("new", "new-model");

    expect(internals.httpSend).toHaveBeenCalledWith("POST", "/api/location/reload");
    expect(internals.init).not.toHaveBeenCalled();
    // reload 重建 location 后，会话级 model/agent/instructions 必须重新下发。
    expect(internals.syncedModelKey).toBeNull();
    // 签名要跟上新模型，否则下一次 init 还会误判成「配置变了」再次重启。
    expect(internals.activeCompactionSignature).toContain("new-model");
  });

  it("falls back to a runtime restart when the reload endpoint is unavailable", async () => {
    const { agent, internals } = makeAgent("v2");
    internals.httpSend = vi.fn(async () => {
      throw new Error("OpenCode POST /api/location/reload failed (404)");
    });

    await agent.setModel("new", "new-model");

    expect(internals.init).toHaveBeenCalledTimes(1);
    expect(internals.init).toHaveBeenCalledWith("C:/Project/Hpp", undefined, expect.objectContaining({
      compaction: { enabled: true, thinkingLevel: "low" },
    }));
  });

  it("reloads V2 configuration when the compaction thinking level changes", async () => {
    const { agent, internals } = makeAgent("v2");

    await agent.setCompactionConfig({ enabled: true, thinkingLevel: "high" });

    expect(internals.httpSend).toHaveBeenCalledWith("POST", "/api/location/reload");
    expect(internals.init).not.toHaveBeenCalled();
    expect(internals.activeCompactionSignature).toContain("\"thinkingLevel\":\"high\"");
  });

  it("keeps restarting for V1, which has no reload endpoint", async () => {
    const { agent, internals } = makeAgent("v1");

    await agent.setModel("new", "new-model");

    expect(internals.httpSend).not.toHaveBeenCalled();
    expect(internals.init).toHaveBeenCalledTimes(1);
  });
});
