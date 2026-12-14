import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  createBackend: vi.fn(),
  downloadOfficialPluginZip: vi.fn(),
  getCapabilities: vi.fn(),
  getStatus: vi.fn(),
  inspectInstallCandidate: vi.fn(),
  installFromPath: vi.fn(),
  listAgents: vi.fn(),
  listOfficialAgentPlugins: vi.fn(),
  removePlugin: vi.fn(),
  reloadRegistry: vi.fn(),
  saveAgentProviderConfig: vi.fn(),
  shutdownRegistry: vi.fn(),
  updateAgent: vi.fn(),
  handlers: new Map<string, (...args: any[]) => any>(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: () => "C:\\temp\\hpp-test",
    getVersion: () => "0.0.2",
  },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      testState.handlers.set(channel, handler);
    }),
  },
}));

vi.mock("./agent-plugin-registry", () => ({
  getAgentPluginRegistry: () => ({
    createBackend: testState.createBackend,
    getCapabilities: testState.getCapabilities,
    getStatus: testState.getStatus,
    inspectInstallCandidate: testState.inspectInstallCandidate,
    installFromPath: testState.installFromPath,
    listAgents: testState.listAgents,
    removePlugin: testState.removePlugin,
    reload: testState.reloadRegistry,
    shutdown: testState.shutdownRegistry,
    updateAgent: testState.updateAgent,
    onSessionEvent: vi.fn(() => () => {}),
  }),
}));

vi.mock("./official-agent-plugins", () => ({
  downloadOfficialPluginZip: testState.downloadOfficialPluginZip,
  listOfficialAgentPlugins: testState.listOfficialAgentPlugins,
}));

vi.mock("./agent-config", () => ({
  activateAgentProviderConfig: vi.fn(),
  deleteAgentProviderConfig: vi.fn(),
  getAgentConfigStateForBackend: vi.fn(async () => ({})),
  getAgentModelVisibility: vi.fn(),
  getConfiguredAgentModels: vi.fn(async () => []),
  listAgentConfig: vi.fn(),
  reorderAgentProviderConfigs: vi.fn(),
  restoreNativeConfigSnapshots: vi.fn(),
  saveAgentProviderConfig: testState.saveAgentProviderConfig,
  setAgentBackendModelsVisible: vi.fn(),
  setActiveAgentProviderConfig: vi.fn(),
  shouldShowAgentBackendModels: vi.fn(),
}));

vi.mock("./agent-model-fetch", () => ({
  fetchProviderModels: vi.fn(),
}));

vi.mock("./agent-model-list", () => ({
  combineAgentModels: vi.fn((backendModels: unknown[]) => backendModels),
}));

import { AgentManager, registerAgentHandlers, shutdownAgentRuntime } from "./agent-manager";
import { HPP_AGENT_SYSTEM_PROMPT } from "./agent-runtime-policy";
import {
  clearAllPendingUIEvents,
  getPendingUIEvents,
  observePendingUIEvent,
} from "./pending-ui-events";

const originalHppDataDir = process.env.HPP_DATA_DIR;

beforeEach(() => {
  process.env.HPP_DATA_DIR = `C:\\temp\\hpp-agent-manager-tests-${process.pid}-missing`;
});

afterEach(() => {
  if (originalHppDataDir === undefined) delete process.env.HPP_DATA_DIR;
  else process.env.HPP_DATA_DIR = originalHppDataDir;
  clearAllPendingUIEvents();
});

function getHandler(channel: string) {
  const handler = testState.handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return handler;
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function createBackend(idle = true) {
  let sessionFilePath: string | null = null;
  return {
    setWindow: vi.fn(),
    init: vi.fn(async (
      _projectPath: string,
      existingSessionFilePath?: string,
      _options?: { hostSystemPrompt?: string },
    ) => {
      sessionFilePath = existingSessionFilePath || "native-session";
    }),
    isIdle: vi.fn(() => idle),
    sendMessage: vi.fn(),
    sendGuidance: vi.fn(),
    abort: vi.fn(),
    getModels: vi.fn(async () => []),
    setModel: vi.fn(),
    setThinkingLevel: vi.fn(),
    setCompactionConfig: vi.fn(),
    setSubagentConfig: vi.fn(),
    sendUIResponse: vi.fn(),
    dispose: vi.fn(async () => undefined),
    get sessionFilePath() {
      return sessionFilePath;
    },
  };
}

function createOfficialPlugin(id = "pi") {
  return {
    id,
    name: id === "pi" ? "Pi" : id,
    version: "1.2.2",
    minHppVersion: "0.0.2",
    compatible: true,
    runtime: "sdk" as const,
    order: 20,
    capabilities: {
      planMode: "prompt" as const,
      permissions: true,
      guidance: true,
      fork: true,
      actions: true,
      configuration: "none" as const,
      providerActivation: "none" as const,
    },
    zipFile: `${id}.zip`,
    downloadUrl: `https://example.test/${id}.zip`,
  };
}

describe("AgentManager runtime updates", () => {
  beforeEach(() => {
    testState.createBackend.mockReset();
    testState.getCapabilities.mockReset().mockResolvedValue({
      planMode: "prompt",
      permissions: true,
      guidance: false,
      fork: false,
      configuration: "none",
      providerActivation: "none",
    });
  });

  it("保存阈值保留备份里的其他设置，解析失败时保留原文件和已生效的值", async () => {
    const root = await mkdtemp(join(tmpdir(), "hpp-threshold-"));
    const dataDir = join(root, "hpp-data");
    const path = join(dataDir, "settings.json");
    const getPath = vi.spyOn(app, "getPath").mockReturnValue(root);
    const manager = new AgentManager();
    try {
      await mkdir(dataDir);
      await writeFile(`${path}.bak`, JSON.stringify({
        general: { planModeEnabled: true, contextCompactionThresholds: { "sample:large": 60 } },
      }));
      testState.createBackend.mockResolvedValueOnce(createBackend());
      await manager.createSession("s", "pi", root);
      const target = { sessionId: "s", model: { provider: "sample", id: "large" } };
      manager.rememberSessionModel("s", "sample", "large", 1_000_000);
      expect(manager.resolveSessionCompactionThreshold("s")).toBe(60);
      await manager.setCompactionThreshold(100, target);
      expect(JSON.parse(await readFile(path, "utf8")).general).toEqual({
        planModeEnabled: true, contextCompactionThresholds: { "sample:large": 100 },
      });
      await writeFile(path, '{"general":');
      await expect(manager.setCompactionThreshold(50, target)).rejects.toThrow("设置文件解析失败");
      expect(await readFile(path, "utf8")).toBe('{"general":');
      expect(manager.resolveSessionCompactionThreshold("s")).toBe(100);
      expect(manager.hasCustomCompactionThreshold("s")).toBe(true);
    } finally {
      getPath.mockRestore();
      await manager.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("仅对确认支持后台压缩的 Codex 会话采用 65%，关闭后移除默认值", async () => {
    const manager = new AgentManager();
    const compact = vi.fn(async () => {});
    const send = vi.fn();
    manager.setWindow({ webContents: { send } } as never);
    for (const native of [true, false]) {
      const id = native ? "modern" : "legacy";
      testState.createBackend.mockResolvedValueOnce({ ...createBackend(), compact, prefersNativeAutoCompaction: native, nativeCompactionMode: native ? "background" : undefined });
      await manager.createSession(id, "codex", "C:\\project");
      manager.setSessionContextWindow(id, 1_000_000, { provider: "private", id: "custom" });
      expect(manager.resolveSessionCompactionThreshold(id)).toBe(native ? 65 : 40);
      manager.observeSessionEvent(id, { type: "agent_start" });
      manager.observeSessionEvent(id, { type: "token_usage", contextTokens: 750_000 });
      manager.observeSessionEvent(id, { type: "backend_idle" });
      expect(compact).toHaveBeenCalledTimes(native ? 0 : 1);
    }
    expect(manager.getCompactionPolicies()).toEqual({
      modern: { mode: "background", defaultThreshold: 65 },
      legacy: { mode: "post-turn" },
    });
    await manager.removeSession("modern");
    expect(send).toHaveBeenLastCalledWith("agent:compactionPolicies", { legacy: { mode: "post-turn" } });
    await manager.shutdown();
  });

  it("CodeBuddy 保留原有的 85% 后台压缩余量，大窗口按 400K 推算", async () => {
    const manager = new AgentManager();
    testState.createBackend.mockResolvedValueOnce({
      ...createBackend(), compact: vi.fn(), nativeCompactionMode: "background",
    });
    await manager.createSession("cb", "codebuddy", "C:\\project");
    expect(manager.getCompactionPolicies().cb).toEqual({ mode: "background", maxDefaultThreshold: 85 });
    manager.rememberSessionModel("cb", "private", "small-test-model", 200_000);
    expect(manager.getCompactionSendOptions("cb").contextCompactionThreshold).toBe(85);
    manager.rememberSessionModel("cb", "private", "large-test-model", 1_000_000);
    expect(manager.getCompactionSendOptions("cb").contextCompactionThreshold).toBe(40);
    await manager.shutdown();
  });

  it("私有模型首个读数就按 400K 触发，重复选中保留窗口，切换模型清除窗口", async () => {
    const manager = new AgentManager();
    const compact = vi.fn(async () => {});
    testState.createBackend.mockResolvedValueOnce({ ...createBackend(), compact });
    await manager.createSession("private", "opencode", "C:\\project");
    const model = { provider: "private", id: "unknown-model-hpp" };
    manager.rememberSessionModel("private", model.provider, model.id);
    expect(manager.resolveSessionCompactionThreshold("private")).toBe(100);
    manager.observeSessionEvent("private", { type: "agent_start" });
    manager.observeSessionEvent("private", { type: "token_usage", contextTokens: 400_000, contextWindow: 1_000_000 });
    expect(manager.resolveSessionCompactionThreshold("private")).toBe(40);
    manager.observeSessionEvent("private", { type: "backend_idle" });
    expect(compact).toHaveBeenCalledOnce();
    manager.observeSessionEvent("private", { type: "model_changed", model });
    expect(manager.resolveSessionCompactionThreshold("private")).toBe(40);
    manager.observeSessionEvent("private", { type: "model_changed", model: { ...model, id: "another-private" } });
    expect(manager.resolveSessionCompactionThreshold("private")).toBe(100);
    await manager.shutdown();
  });

  it("拒绝用不同 Agent 复用已有 sessionId 的 backend", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    const manager = new AgentManager();

    await manager.createSession("same-session", "pi", "C:\\project");
    await expect(manager.createSession("same-session", "codex", "C:\\project"))
      .rejects.toThrow("已绑定 Agent pi");

    expect(testState.createBackend).toHaveBeenCalledTimes(1);
    expect(backend.init).toHaveBeenCalledTimes(1);
    await manager.shutdown();
  });

  it("会清理超时后晚到的 backend 创建结果", async () => {
    vi.useFakeTimers();
    try {
      const creation = createDeferred<ReturnType<typeof createBackend>>();
      const lateBackend = createBackend(true);
      testState.createBackend.mockReturnValueOnce(creation.promise);
      const manager = new AgentManager();

      const pending = manager.createSession("late-session", "pi", "C:\\project");
      const pendingExpectation = expect(pending).rejects.toThrow("Agent 会话初始化超时");
      await vi.advanceTimersByTimeAsync(90_000);
      await pendingExpectation;

      creation.resolve(lateBackend);
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();
      expect(lateBackend.dispose).toHaveBeenCalledTimes(1);
      await manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("suspends and restores idle sessions without closing them", async () => {
    const originalBackend = createBackend(true);
    const restoredBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(originalBackend)
      .mockResolvedValueOnce(restoredBackend);
    const manager = new AgentManager();

    await manager.createSession("session-1", "opencode", "C:\\project", "native-session-1");
    const suspension = await manager.suspendAgentSessionsForRuntimeUpdate("opencode");

    expect(suspension).toEqual({ success: true, sessionCount: 1 });
    expect(originalBackend.dispose).toHaveBeenCalledTimes(1);
    expect(manager.getAgentBySessionId("session-1")).toBeNull();

    const resumed = await manager.resumeAgentSessionsAfterRuntimeUpdate("opencode");

    expect(resumed.success).toBe(true);
    expect(resumed.reloadedSessionIds).toEqual(["session-1"]);
    expect(restoredBackend.init).toHaveBeenCalledWith("C:\\project", "native-session-1", {
      hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
    });
    expect(manager.getAgentBySessionId("session-1")).toBe(restoredBackend);
    await manager.shutdown();
  });

  it("supplies the host policy to guidance without trusting renderer options", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    testState.getCapabilities.mockResolvedValue({
      planMode: "native",
      permissions: true,
      guidance: true,
      fork: false,
      configuration: "none",
      providerActivation: "none",
    });
    const manager = new AgentManager();

    await manager.createSession("guidance-session", "pi", "C:\\project");
    await manager.sendGuidance("guidance-session", "继续检查", undefined, {
      displayMessage: "显示用文本",
      hostSystemPrompt: "untrusted renderer value",
    });

    expect(backend.sendGuidance).toHaveBeenCalledWith(
      "继续检查",
      undefined,
      expect.objectContaining({
        displayMessage: "显示用文本",
        hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
      }),
    );
    await manager.shutdown();
  });

  it("rejects updates while a session is running", async () => {
    const runningBackend = createBackend(false);
    testState.createBackend.mockResolvedValueOnce(runningBackend);
    const manager = new AgentManager();

    await manager.createSession("session-2", "custom-agent", "C:\\project");
    const suspension = await manager.suspendAgentSessionsForRuntimeUpdate("custom-agent");

    expect(suspension).toEqual({
      success: false,
      sessionCount: 1,
      error: "该 Agent 仍有会话正在运行，请等待任务结束后再更新。",
    });
    expect(runningBackend.dispose).not.toHaveBeenCalled();
    expect(manager.getAgentBySessionId("session-2")).toBe(runningBackend);
    await manager.shutdown();
  });

  it("blocks new sessions until an update with no existing sessions finishes", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    const manager = new AgentManager();

    await expect(manager.suspendAgentSessionsForRuntimeUpdate("opencode")).resolves.toEqual({
      success: true,
      sessionCount: 0,
    });
    await expect(
      manager.createSession("session-3", "opencode", "C:\\project")
    ).rejects.toThrow("opencode CLI 正在更新");

    await expect(manager.resumeAgentSessionsAfterRuntimeUpdate("opencode")).resolves.toMatchObject({
      success: true,
      reloadedSessionIds: [],
    });
    await expect(manager.createSession("session-3", "opencode", "C:\\project")).resolves.toBeUndefined();
    await manager.shutdown();
  });

  it("removes a session from the manager even when disposing it fails", async () => {
    const backend = createBackend(true);
    backend.dispose.mockRejectedValueOnce(new Error("dispose failed"));
    testState.createBackend.mockResolvedValueOnce(backend);
    const manager = new AgentManager();

    await manager.createSession("session-4", "codex", "C:\\project", "native-session-4");
    await expect(manager.removeSession("session-4")).rejects.toThrow("dispose failed");

    expect(manager.getAgentBySessionId("session-4")).toBeNull();
    expect(manager.getSessionAgentType("session-4")).toBeUndefined();
    expect(manager.getSessionFilePath("session-4")).toBeUndefined();
    expect(manager.hasAgentSessions("codex")).toBe(false);
    await manager.shutdown();
  });

  it("awaits old backend teardown without rolling back an initialized replacement", async () => {
    const originalBackend = createBackend(true);
    const replacementBackend = createBackend(true);
    const disposal = createDeferred();
    originalBackend.dispose.mockImplementationOnce(() => disposal.promise);
    testState.createBackend
      .mockResolvedValueOnce(originalBackend)
      .mockResolvedValueOnce(replacementBackend);
    const manager = new AgentManager();

    await manager.createSession("reload-session", "codex", "C:\\project", "native-reload");
    let settled = false;
    const reload = manager.reloadConfig("codex", "reload-session").finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(originalBackend.dispose).toHaveBeenCalledTimes(1));
    expect(manager.getAgentBySessionId("reload-session")).toBe(replacementBackend);
    expect(settled).toBe(false);

    disposal.reject(new Error("old backend dispose failed"));
    await expect(reload).resolves.toMatchObject({
      success: true,
      reloadedSessionIds: ["reload-session"],
    });
    expect(manager.getAgentBySessionId("reload-session")).toBe(replacementBackend);
    await manager.shutdown();
  });

  it("disposes a replacement backend whose initialization fails", async () => {
    const originalBackend = createBackend(true);
    const failedReplacement = createBackend(true);
    failedReplacement.init.mockRejectedValueOnce(new Error("replacement init failed"));
    testState.createBackend
      .mockResolvedValueOnce(originalBackend)
      .mockResolvedValueOnce(failedReplacement);
    const manager = new AgentManager();

    await manager.createSession("failed-reload", "codex", "C:\\project", "native-reload");
    await expect(manager.reloadConfig("codex", "failed-reload"))
      .rejects.toThrow("replacement init failed");

    expect(failedReplacement.dispose).toHaveBeenCalledTimes(1);
    expect(originalBackend.dispose).not.toHaveBeenCalled();
    expect(manager.getAgentBySessionId("failed-reload")).toBe(originalBackend);
    await manager.shutdown();
  });
});

describe("AgentManager plugin removal", () => {
  beforeEach(() => {
    testState.handlers.clear();
    testState.createBackend.mockReset();
    testState.getCapabilities.mockReset().mockResolvedValue({
      planMode: "prompt",
      permissions: true,
      guidance: false,
      fork: false,
      configuration: "none",
      providerActivation: "none",
    });
    testState.getStatus.mockReset().mockResolvedValue({ installed: true });
    testState.downloadOfficialPluginZip.mockReset().mockResolvedValue("C:\\temp\\pi.zip");
    testState.inspectInstallCandidate.mockReset().mockResolvedValue({ id: "codex" });
    testState.installFromPath.mockReset();
    testState.listAgents.mockReset().mockResolvedValue([]);
    testState.listOfficialAgentPlugins.mockReset().mockResolvedValue({
      success: true,
      plugins: [createOfficialPlugin()],
    });
    testState.removePlugin.mockReset().mockResolvedValue({ success: true, agents: [] });
    testState.reloadRegistry.mockReset().mockResolvedValue([]);
    testState.shutdownRegistry.mockReset();
    testState.updateAgent.mockReset();
    registerAgentHandlers(() => null);
  });

  afterEach(async () => {
    await shutdownAgentRuntime();
  });

  it("非 V2 的 Codex 按窗口下发绝对阈值，未得到窗口时保留回合结束兜底", async () => {
    const backend = { ...createBackend(), compact: vi.fn(), nativeCompactionMode: "token-limit" };
    testState.createBackend.mockResolvedValueOnce(backend);
    const id = "codex-token-limit";
    await getHandler("agent:createSession")({}, "codex", "C:\\project", id);
    await getHandler("agent:setModel")({}, "private", "unknown-model-hpp", id);
    await getHandler("agent:sendMessage")({}, "hello", undefined, id);
    expect(backend.sendMessage.mock.calls[0][2]).not.toHaveProperty("contextCompactionTokenLimit");
    await getHandler("agent:setModel")({}, "private", "unknown-model-hpp", id, 1_000_000);
    await getHandler("agent:sendMessage")({}, "hello again", undefined, id);
    expect(backend.sendMessage.mock.calls[1][2]).toMatchObject({
      contextCompactionThreshold: 40, contextCompactionTokenLimit: 400_000,
    });
  });

  it("后台会话首轮使用选中模型的窗口下发阈值，无需等待用量事件", async () => {
    const backend = createBackend();
    testState.createBackend.mockResolvedValueOnce(backend);
    const id = "background-threshold";
    await getHandler("agent:createSession")({}, "pi", "C:\\project", id);
    await getHandler("agent:setModel")({}, "private", "unknown-model-hpp", id, 1_000_000);
    await getHandler("agent:sendMessage")({}, "hello", undefined, id);
    expect(backend.sendMessage).toHaveBeenCalledWith("hello", undefined, expect.objectContaining({
      contextCompactionThreshold: 40,
      contextCompactionThresholdCustom: false,
    }));
  });

  it("applies the generic compaction config to active supporting backends", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "compaction-session");

    const config = {
      thinkingLevel: "low",
    };
    await expect(getHandler("agent:setCompactionConfig")({}, config)).resolves.toEqual({
      success: true,
      appliedSessionIds: ["compaction-session"],
    });
    // 归一化会补上缺省 enabled: true（存量配置缺省视为启用）。
    expect(backend.setCompactionConfig).toHaveBeenCalledWith({ ...config, enabled: true });
  });

  it("reports a save as successful with models when only the session reload fails", async () => {
    // 配置已落盘，但会话重载（重建 backend）失败：整次保存不能判失败，
    // 否则渲染端的自动保存会误报“保存失败”且不再刷新模型列表。
    testState.saveAgentProviderConfig.mockResolvedValueOnce({
      success: true,
      config: {
        activeProviderId: "custom-1",
        providers: [{
          providerId: "custom-1",
          displayName: "Custom",
          baseUrl: "https://custom.example/v1",
          apiKey: "key",
          authMode: "bearer",
          endpoint: "responses",
          models: [],
        }],
      },
    });
    const idleBackend = createBackend(true);
    const failingReplacement = createBackend(true);
    failingReplacement.init.mockRejectedValueOnce(new Error("replacement init failed"));
    testState.createBackend
      .mockResolvedValueOnce(idleBackend)
      .mockResolvedValueOnce(failingReplacement);

    await getHandler("agent:createSession")({}, "pi", "C:\\project", "save-reload-fail");
    const result = await getHandler("agentConfig:save")({}, "pi", {
      providerId: "custom-1",
      displayName: "Custom",
      baseUrl: "https://custom.example/v1",
      apiKey: "key",
      authMode: "bearer",
      endpoint: "responses",
      models: [],
    });

    expect(result.success).toBe(true);
    expect(result.config).toEqual(expect.objectContaining({ activeProviderId: "custom-1" }));
    expect(result.error).toContain("配置已保存到本地文件");
    expect(result.reloadedSessionIds).toEqual([]);
    expect(Array.isArray(result.models)).toBe(true);
  });

  it("applies scoped compaction only to sessions whose plugin declares support", async () => {
    const fullSupportBackend = createBackend(true);
    const modelOnlyBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(fullSupportBackend)
      .mockResolvedValueOnce(modelOnlyBackend);
    testState.getCapabilities.mockImplementation(async (agentId: string) => ({
      planMode: "native",
      permissions: true,
      guidance: false,
      fork: true,
      actions: true,
      configuration: "none",
      providerActivation: "none",
      compaction: agentId === "full-support"
        ? { thinkingLevel: true }
        : { thinkingLevel: false },
    }));
    await getHandler("agent:createSession")({}, "full-support", "C:\\project", "full-compaction-session");
    await getHandler("agent:createSession")({}, "model-only", "C:\\project", "model-only-compaction-session");

    const config = {
      thinkingLevel: "high",
    };
    await expect(getHandler("agent:setAgentCompactionConfig")({}, "full-support", config)).resolves.toEqual({
      success: true,
      appliedSessionIds: ["full-compaction-session"],
    });
    expect(fullSupportBackend.setCompactionConfig).toHaveBeenCalledWith({ ...config, enabled: true });
    expect(modelOnlyBackend.setCompactionConfig).not.toHaveBeenCalled();

    // 没声明思考等级能力的插件：思考等级强制跟随聊天。
    await expect(getHandler("agent:setAgentCompactionConfig")({}, "model-only", config)).resolves.toEqual({
      success: true,
      appliedSessionIds: ["model-only-compaction-session"],
    });
    expect(modelOnlyBackend.setCompactionConfig).toHaveBeenCalledWith({
      enabled: true,
      thinkingLevel: "inherit",
    });
  });

  it("rejects scoped compaction when the plugin does not declare the capability", async () => {
    testState.getCapabilities.mockResolvedValueOnce({
      planMode: "native",
      permissions: true,
      guidance: false,
      fork: true,
      actions: true,
      configuration: "none",
      providerActivation: "none",
      compaction: "none",
    });

    await expect(getHandler("agent:setAgentCompactionConfig")({}, "codex", {})).resolves.toEqual({
      success: false,
      error: "当前 Agent 未声明上下文压缩配置能力。",
      appliedSessionIds: [],
    });
  });

  it("hot-updates scoped subagent config only for sessions whose plugin declares support", async () => {
    const piBackend = createBackend(true);
    const otherBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(piBackend)
      .mockResolvedValueOnce(otherBackend);
    testState.getCapabilities.mockImplementation(async (agentId: string) => ({
      planMode: "prompt",
      permissions: true,
      guidance: false,
      fork: false,
      configuration: "none",
      providerActivation: "none",
      subagent: agentId === "pi"
        ? { configurable: true, modelSelection: "inherit-or-custom" }
        : "none",
    }));
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "subagent-session");
    await getHandler("agent:createSession")({}, "codex", "C:\\project", "codex-subagent-session");

    const config = {
      enabled: true,
      pool: [{ model: "provider/scout", tier: "fast" }],
    };
    await expect(getHandler("agent:setAgentSubagentConfig")({}, "pi", config)).resolves.toEqual({
      success: true,
      appliedSessionIds: ["subagent-session"],
    });
    // 热更新直接下发到运行中的会话，无需重载；未声明能力的 agent 不受影响。
    expect(piBackend.setSubagentConfig).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      poolEnabled: true,
      pool: [{ model: "provider/scout" }],
      backgroundEnabled: true,
      maxConcurrency: 4,
    }));
    expect(otherBackend.setSubagentConfig).not.toHaveBeenCalled();
  });

  it("rejects scoped subagent config when the plugin does not declare the capability", async () => {
    testState.getCapabilities.mockResolvedValueOnce({
      planMode: "prompt",
      permissions: true,
      guidance: false,
      fork: false,
      configuration: "none",
      providerActivation: "none",
    });

    await expect(getHandler("agent:setAgentSubagentConfig")({}, "pi", { enabled: true })).resolves.toEqual({
      success: false,
      error: "当前 Agent 未声明 SubAgent 配置能力。",
      appliedSessionIds: [],
    });
  });

  it("returns a UI response failure when the target session has no active agent", async () => {
    await expect(getHandler("agent:sendUIResponse")({}, {
      sessionId: "missing-session",
      id: "question-1",
      text: "answer",
    })).resolves.toEqual({
      success: false,
      error: "No active agent",
    });
  });

  it("awaits and propagates backend UI response failures", async () => {
    const backend = createBackend(true);
    backend.sendUIResponse.mockRejectedValueOnce(new Error("response transport failed"));
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "ui-session");
    observePendingUIEvent("ui-session", {
      type: "process_event",
      entryType: "question",
      requestId: "question-1",
      state: "running",
    });

    await expect(getHandler("agent:sendUIResponse")({}, {
      sessionId: "ui-session",
      id: "question-1",
      text: "answer",
    })).resolves.toEqual({
      success: false,
      error: "response transport failed",
    });
    expect(backend.sendUIResponse).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "ui-session",
      id: "question-1",
    }));
    expect(getPendingUIEvents("ui-session")).toHaveLength(1);
  });

  it("exposes pending UI snapshots, treats them as busy, and clears them after a successful answer", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "pending-ui-session");
    observePendingUIEvent("pending-ui-session", {
      type: "process_event",
      entryType: "question",
      requestId: "question-1",
      method: "permission/request",
      questions: [{ question: "Allow?" }],
      state: "running",
    });

    await expect(getHandler("agent:getPendingUIRequests")({}, "pending-ui-session"))
      .resolves.toEqual({
        revision: 1,
        requests: [expect.objectContaining({
          sessionId: "pending-ui-session",
          requestId: "question-1",
          method: "permission/request",
        })],
      });
    await expect(getHandler("agent:getSessionState")({}, "pending-ui-session"))
      .resolves.toEqual({ success: true, idle: false });

    await expect(getHandler("agent:sendUIResponse")({}, {
      sessionId: "pending-ui-session",
      id: "question-1",
      text: "yes",
    })).resolves.toEqual({ success: true, pendingUIRevision: 2 });

    await expect(getHandler("agent:getPendingUIRequests")({}, "pending-ui-session"))
      .resolves.toEqual({ revision: 2, requests: [] });
    await expect(getHandler("agent:getSessionState")({}, "pending-ui-session"))
      .resolves.toEqual({ success: true, idle: true });
  });

  it("clears stale pending UI residue so a finished session becomes idle again", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "stale-ui-session");
    observePendingUIEvent("stale-ui-session", {
      type: "process_event",
      entryType: "question",
      requestId: "question-1",
      method: "permission/request",
      state: "running",
    });

    // A freshly recorded question still blocks the session while the user
    // reads and answers it.
    await expect(getHandler("agent:getSessionState")({}, "stale-ui-session"))
      .resolves.toEqual({ success: true, idle: false });

    // Once the record ages past the stale threshold while the backend itself
    // is idle, a state query must drop the residue and report the session as
    // sendable instead of leaving every later send queued forever.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(60_001);
      await expect(getHandler("agent:getSessionState")({}, "stale-ui-session"))
        .resolves.toEqual({ success: true, idle: true });
    } finally {
      vi.useRealTimers();
    }
    expect(getPendingUIEvents("stale-ui-session")).toEqual([]);
  });

  it("publishes the cleared cache revision so an in-flight stale snapshot cannot revive an answer", async () => {
    const manager = new AgentManager();
    const backend = createBackend(false);
    testState.createBackend.mockResolvedValueOnce(backend);
    const send = vi.fn();
    manager.setWindow({ webContents: { send } } as never);
    await manager.createSession("revision-session", "pi", "C:\\project");
    observePendingUIEvent("revision-session", {
      type: "ask_user_question",
      id: "question-1",
    });

    await expect(manager.sendUIResponse({
      sessionId: "revision-session",
      id: "question-1",
      text: "yes",
    })).resolves.toBe(2);

    expect(send).toHaveBeenCalledWith("agent:event", {
      type: "pending_ui_cache_revision",
      sessionId: "revision-session",
      pendingUIRevision: 2,
    });
    await manager.shutdown();
  });

  it("clears pending UI snapshots after aborting or removing a session", async () => {
    const abortedBackend = createBackend(false);
    const removedBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(abortedBackend)
      .mockResolvedValueOnce(removedBackend);
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "abort-pending-session");
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "remove-pending-session");
    observePendingUIEvent("abort-pending-session", {
      type: "ask_user_question", id: "abort-question",
    });
    observePendingUIEvent("remove-pending-session", {
      type: "ask_user_question", id: "remove-question",
    });

    await expect(getHandler("agent:abort")({}, "abort-pending-session"))
      .resolves.toEqual({ success: true });
    await expect(getHandler("agent:removeSession")({}, "remove-pending-session"))
      .resolves.toEqual({ success: true });

    expect(getPendingUIEvents("abort-pending-session")).toEqual([]);
    expect(getPendingUIEvents("remove-pending-session")).toEqual([]);
  });

  it("refreshes backend idle state for session-state reconciliation", async () => {
    const refreshIdle = vi.fn(async () => true);
    const backend = { ...createBackend(false), refreshIdle };
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "pi", "C:\project", "refresh-idle-session");

    await expect(getHandler("agent:getSessionState")({}, "refresh-idle-session")).resolves.toEqual({
      success: true,
      idle: true,
    });
    expect(refreshIdle).toHaveBeenCalledTimes(1);
  });

  it("does not keep an idle session busy after a forced stream terminal closes its pending UI", async () => {
    testState.createBackend.mockResolvedValueOnce(createBackend(true));
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "forced-terminal-session");
    observePendingUIEvent("forced-terminal-session", {
      type: "ask_user_question",
      id: "stale-question",
    });

    await expect(getHandler("agent:getSessionState")({}, "forced-terminal-session"))
      .resolves.toEqual({ success: true, idle: false });

    observePendingUIEvent("forced-terminal-session", {
      type: "stream_end",
      force: true,
    });

    await expect(getHandler("agent:getSessionState")({}, "forced-terminal-session"))
      .resolves.toEqual({ success: true, idle: true });
  });

  it("marks a cached session state stale when the live idle refresh fails", async () => {
    const refreshIdle = vi.fn(async () => {
      throw new Error("idle query failed");
    });
    const backend = { ...createBackend(false), refreshIdle };
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "pi", "C:\\project", "stale-idle-session");

    await expect(getHandler("agent:getSessionState")({}, "stale-idle-session")).resolves.toEqual({
      success: true,
      idle: false,
      stale: true,
      error: "idle query failed",
    });
  });

  it("bounds a hanging idle refresh and returns the guarded cache as stale", async () => {
    vi.useFakeTimers();
    try {
      const refreshIdle = vi.fn(() => new Promise<boolean>(() => undefined));
      const backend = { ...createBackend(false), refreshIdle };
      testState.createBackend.mockResolvedValueOnce(backend);
      await getHandler("agent:createSession")({}, "pi", "C:\\project", "hanging-idle-session");

      const statePromise = getHandler("agent:getSessionState")({}, "hanging-idle-session");
      await vi.advanceTimersByTimeAsync(3_000);

      await expect(statePromise).resolves.toEqual({
        success: true,
        idle: false,
        stale: true,
        error: "Agent idle refresh timed out",
      });
      expect(refreshIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates an official plugin by suspending and restoring idle sessions", async () => {
    const idleBackend = createBackend(true);
    const restoredBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(idleBackend)
      .mockResolvedValueOnce(restoredBackend);
    testState.installFromPath.mockResolvedValueOnce({ success: true, agents: [], replaced: true });

    await getHandler("agent:createSession")({}, "pi", "C:\\project", "idle-pi-session", "pi-session.json");
    await expect(getHandler("agentPlugin:installOfficial")({}, "pi")).resolves.toMatchObject({
      success: true,
      replaced: true,
      detachedSessionIds: [],
    });

    expect(idleBackend.dispose).toHaveBeenCalledTimes(1);
    expect(testState.installFromPath).toHaveBeenCalledWith("C:\\temp\\pi.zip", {
      expectedAgentId: "pi",
      canReplace: expect.any(Function),
    });
    expect(restoredBackend.init).toHaveBeenCalledWith("C:\\project", "pi-session.json", {
      hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
    });
    expect(await getHandler("agent:getSessionState")({}, "idle-pi-session")).toMatchObject({
      success: true,
      idle: true,
    });
  });

  it("updates a local plugin by suspending and restoring an idle session", async () => {
    const idleBackend = createBackend(true);
    const restoredBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(idleBackend)
      .mockResolvedValueOnce(restoredBackend);
    testState.inspectInstallCandidate.mockResolvedValueOnce({ id: "pi" });
    testState.installFromPath.mockResolvedValueOnce({ success: true, agents: [], replaced: true });

    await getHandler("agent:createSession")({}, "pi", "C:\\project", "local-idle-pi", "pi-session.json");
    await expect(getHandler("agentPlugin:installFromPath")({}, "C:\\plugin\\pi")).resolves.toMatchObject({
      success: true,
      replaced: true,
      detachedSessionIds: [],
    });

    expect(idleBackend.dispose).toHaveBeenCalledTimes(1);
    expect(testState.installFromPath).toHaveBeenCalledWith("C:\\plugin\\pi", {
      expectedAgentId: "pi",
      canReplace: expect.any(Function),
    });
    expect(restoredBackend.init).toHaveBeenCalledWith("C:\\project", "pi-session.json", {
      hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
    });
  });

  it("blocks an official plugin update only while a session is actually running", async () => {
    const runningBackend = createBackend(false);
    testState.createBackend.mockResolvedValueOnce(runningBackend);

    await getHandler("agent:createSession")({}, "pi", "C:\\project", "running-pi-session");
    await expect(getHandler("agentPlugin:installOfficial")({}, "pi")).resolves.toMatchObject({
      success: false,
      error: "该 Agent 仍有会话正在运行，请等待任务结束后再安装或更新插件。",
    });

    expect(runningBackend.dispose).not.toHaveBeenCalled();
    expect(testState.downloadOfficialPluginZip).not.toHaveBeenCalled();
    expect(testState.installFromPath).not.toHaveBeenCalled();
  });

  it("disposes an idle session and allows plugin removal", async () => {
    const idleBackend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(idleBackend);

    await expect(
      getHandler("agent:createSession")({}, "codex", "C:\\project", "idle-session", "native-idle")
    ).resolves.toMatchObject({ success: true });
    const result = await getHandler("agentPlugin:remove")({}, "codex", false);

    expect(result).toMatchObject({
      success: true,
      detachedSessionIds: ["idle-session"],
    });
    expect(idleBackend.dispose).toHaveBeenCalledTimes(1);
    expect(testState.removePlugin).toHaveBeenCalledWith("codex", false);
    expect(idleBackend.dispose.mock.invocationCallOrder[0])
      .toBeLessThan(testState.removePlugin.mock.invocationCallOrder[0]);
    expect(await getHandler("agent:getSessionState")({}, "idle-session")).toEqual({
      success: false,
      idle: true,
      error: "No active agent",
    });
  });

  it("keeps Plan mode independent from the selected permission mode", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);

    await getHandler("agent:createSession")({}, "codex", "C:\\project", "permission-session");
    await expect(getHandler("agent:sendMessage")(
      {},
      "inspect the project",
      undefined,
      "permission-session",
      { planModeEnabled: true, permissionMode: "ask", clientMessageId: "client-1" },
    )).resolves.toMatchObject({ success: true });

    expect(backend.sendMessage).toHaveBeenCalledWith(
      expect.stringMatching(/当前回合已启用计划模式[\s\S]*inspect the project/),
      undefined,
      expect.objectContaining({
        planModeEnabled: false,
        permissionMode: "ask",
        clientMessageId: "client-1",
        displayMessage: "inspect the project",
        hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
      }),
    );
  });

  it("uses Pi's built-in native Plan mode even with an older prompt-mode plugin manifest", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);

    await getHandler("agent:createSession")({}, "pi", "C:\\project", "pi-native-plan");
    testState.getCapabilities.mockResolvedValueOnce({
      planMode: "prompt",
      permissions: true,
      guidance: true,
      fork: true,
      actions: true,
      configuration: "none",
      providerActivation: "none",
    });
    await expect(getHandler("agent:sendMessage")(
      {},
      "inspect the project",
      undefined,
      "pi-native-plan",
      { planModeEnabled: true, permissionMode: "auto" },
    )).resolves.toMatchObject({ success: true });

    expect(backend.sendMessage).toHaveBeenCalledWith(
      "inspect the project",
      undefined,
      expect.objectContaining({
        planModeEnabled: true,
        permissionMode: "auto",
        displayMessage: "inspect the project",
        hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
      }),
    );
    expect(backend.sendMessage.mock.calls[0]?.[0]).not.toContain("<plan_mode>");
  });

  it("does not claim to enforce permissions for plugins without an approval hook", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "third-party", "C:\\project", "unprotected-session");
    testState.getCapabilities.mockResolvedValueOnce({
      planMode: "prompt",
      permissions: false,
      guidance: false,
      fork: false,
      actions: false,
      configuration: "none",
      providerActivation: "none",
    });

    await getHandler("agent:sendMessage")(
      {},
      "run",
      undefined,
      "unprotected-session",
      { permissionMode: "ask" },
    );

    expect(backend.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining("run"),
      undefined,
      expect.objectContaining({
        permissionMode: "full-access",
        displayMessage: "run",
        hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
      }),
    );
  });

  it("blocks plugin removal only while a session is truly running", async () => {
    const runningBackend = createBackend(false);
    testState.createBackend.mockResolvedValueOnce(runningBackend);

    await getHandler("agent:createSession")({}, "codex", "C:\\project", "running-session");
    const result = await getHandler("agentPlugin:remove")({}, "codex", false);

    expect(result).toMatchObject({
      success: false,
      error: "该 Agent 仍有会话正在运行，请等待任务结束后再卸载插件。",
    });
    expect(runningBackend.dispose).not.toHaveBeenCalled();
    expect(testState.removePlugin).not.toHaveBeenCalled();
    expect(await getHandler("agent:getSessionState")({}, "running-session")).toEqual({
      success: true,
      idle: false,
    });
  });

  it("restores an idle session when plugin removal fails", async () => {
    const interruptedBackend = createBackend(true);
    const restoredBackend = createBackend(true);
    testState.createBackend
      .mockResolvedValueOnce(interruptedBackend)
      .mockResolvedValueOnce(restoredBackend);
    testState.removePlugin.mockResolvedValueOnce({
      success: false,
      error: "remove failed",
      agents: [],
    });

    await getHandler("agent:createSession")(
      {}, "codex", "C:\\project", "interrupted-session", "native-interrupted"
    );
    const result = await getHandler("agentPlugin:remove")({}, "codex", false);

    expect(result).toMatchObject({ success: false, error: "remove failed" });
    expect(interruptedBackend.dispose).toHaveBeenCalledTimes(1);
    expect(restoredBackend.init).toHaveBeenCalledWith("C:\\project", "native-interrupted", {
      hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
    });
    expect(await getHandler("agent:getSessionState")({}, "interrupted-session")).toEqual({
      success: true,
      idle: true,
    });
  });

  it("aborts removal and restores already-disposed peers when one idle session cannot close", async () => {
    const disposableBackend = createBackend(true);
    const failingBackend = createBackend(true);
    const restoredBackend = createBackend(true);
    failingBackend.dispose.mockRejectedValue(new Error("dispose failed"));
    testState.createBackend
      .mockResolvedValueOnce(disposableBackend)
      .mockResolvedValueOnce(failingBackend)
      .mockResolvedValueOnce(restoredBackend);

    await getHandler("agent:createSession")({}, "codex", "C:\\first", "first-session", "native-first");
    await getHandler("agent:createSession")({}, "codex", "C:\\second", "second-session", "native-second");
    const result = await getHandler("agentPlugin:remove")({}, "codex", false);

    expect(result).toMatchObject({
      success: false,
      error: "无法关闭 Agent 空闲会话：dispose failed",
    });
    expect(testState.removePlugin).not.toHaveBeenCalled();
    expect(restoredBackend.init).toHaveBeenCalledWith("C:\\first", "native-first", {
      hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
    });
    expect(await getHandler("agent:getSessionState")({}, "first-session")).toEqual({
      success: true,
      idle: true,
    });
    expect(await getHandler("agent:getSessionState")({}, "second-session")).toEqual({
      success: true,
      idle: true,
    });
  });

  it("reports detached sessions and disposes a replacement backend when restoration init fails", async () => {
    const originalBackend = createBackend(true);
    const failedReplacement = createBackend(true);
    failedReplacement.init.mockRejectedValueOnce(new Error("restore init failed"));
    testState.createBackend
      .mockResolvedValueOnce(originalBackend)
      .mockResolvedValueOnce(failedReplacement);
    testState.removePlugin.mockResolvedValueOnce({
      success: false,
      error: "remove failed",
      agents: [],
    });

    await getHandler("agent:createSession")(
      {}, "codex", "C:\\project", "restore-failure", "native-restore"
    );
    const result = await getHandler("agentPlugin:remove")({}, "codex", true);

    expect(result).toMatchObject({
      success: false,
      error: "remove failed；会话恢复失败：restore init failed",
      detachedSessionIds: ["restore-failure"],
    });
    expect(failedReplacement.dispose).toHaveBeenCalledTimes(1);
    expect(await getHandler("agent:getSessionState")({}, "restore-failure")).toMatchObject({
      success: false,
      error: "No active agent",
    });
  });

  it("blocks plugin removal while a session is still initializing", async () => {
    const backend = createBackend(true);
    const initialization = createDeferred();
    backend.init.mockImplementationOnce(() => initialization.promise);
    testState.createBackend.mockResolvedValueOnce(backend);

    const creating = getHandler("agent:createSession")(
      {}, "codex", "C:\\project", "initializing-session"
    );
    await vi.waitFor(() => expect(backend.init).toHaveBeenCalledTimes(1));

    await expect(getHandler("agentPlugin:remove")({}, "codex", false)).resolves.toMatchObject({
      success: false,
      error: "该 Agent 仍有会话正在初始化，请等待初始化完成后再卸载插件。",
    });
    expect(testState.removePlugin).not.toHaveBeenCalled();
    await expect(getHandler("agent:removeSession")({}, "initializing-session"))
      .rejects.toThrow("Agent 会话正在初始化，请稍后关闭。");

    initialization.resolve();
    await expect(creating).resolves.toMatchObject({ success: true });
  });

  it("serializes plugin installation behind an in-progress removal", async () => {
    const backend = createBackend(true);
    const disposal = createDeferred();
    backend.dispose.mockImplementationOnce(() => disposal.promise);
    testState.createBackend.mockResolvedValueOnce(backend);
    testState.installFromPath.mockResolvedValueOnce({ success: true, agents: [] });

    await getHandler("agent:createSession")({}, "codex", "C:\\project", "queued-removal");
    const removing = getHandler("agentPlugin:remove")({}, "codex", false);
    await vi.waitFor(() => expect(backend.dispose).toHaveBeenCalledTimes(1));

    const installing = getHandler("agentPlugin:installFromPath")({}, "C:\\plugin.zip");
    await Promise.resolve();
    expect(testState.installFromPath).not.toHaveBeenCalled();

    disposal.resolve();
    await expect(removing).resolves.toMatchObject({ success: true });
    await expect(installing).resolves.toMatchObject({ success: true });
    expect(testState.installFromPath).toHaveBeenCalledTimes(1);
  });

  it("hides a backend from sends while the session is being disposed", async () => {
    const backend = createBackend(true);
    const disposal = createDeferred();
    backend.dispose.mockImplementationOnce(() => disposal.promise);
    testState.createBackend.mockResolvedValueOnce(backend);

    await getHandler("agent:createSession")({}, "codex", "C:\\project", "closing-session");
    const closing = getHandler("agent:removeSession")({}, "closing-session");
    await vi.waitFor(() => expect(backend.dispose).toHaveBeenCalledTimes(1));

    await expect(
      getHandler("agent:sendMessage")({}, "hello", undefined, "closing-session")
    ).resolves.toMatchObject({ success: false, error: "No active agent" });
    expect(backend.sendMessage).not.toHaveBeenCalled();

    disposal.resolve();
    await expect(closing).resolves.toMatchObject({ success: true });
  });

  it("revalidates the backend after an awaited capability check before sending", async () => {
    const backend = createBackend(true);
    const capabilities = createDeferred<{
      planMode: "prompt";
      guidance: boolean;
      fork: boolean;
      configuration: "none";
      providerActivation: "none";
    }>();
    const disposal = createDeferred();
    backend.dispose.mockImplementationOnce(() => disposal.promise);
    testState.createBackend.mockResolvedValueOnce(backend);

    await getHandler("agent:createSession")({}, "codex", "C:\\project", "send-race");
    testState.getCapabilities.mockClear();
    testState.getCapabilities.mockReturnValueOnce(capabilities.promise);
    const sending = getHandler("agent:sendMessage")(
      {}, "hello", undefined, "send-race", { planModeEnabled: true }
    );
    await vi.waitFor(() => expect(testState.getCapabilities).toHaveBeenCalledTimes(1));

    const closing = getHandler("agent:removeSession")({}, "send-race");
    await vi.waitFor(() => expect(backend.dispose).toHaveBeenCalledTimes(1));
    capabilities.resolve({
      planMode: "prompt",
      guidance: false,
      fork: false,
      configuration: "none",
      providerActivation: "none",
    });

    await expect(sending).resolves.toMatchObject({ success: false, error: "No active agent" });
    expect(backend.sendMessage).not.toHaveBeenCalled();
    disposal.resolve();
    await closing;
  });

  it("blocks new sessions while a local plugin installation is mutating the catalog", async () => {
    const installation = createDeferred<{ success: true; agents: never[] }>();
    testState.installFromPath.mockReturnValueOnce(installation.promise);

    const installing = getHandler("agentPlugin:installFromPath")({}, "C:\\plugin.zip");
    await vi.waitFor(() => expect(testState.installFromPath).toHaveBeenCalledTimes(1));

    await expect(
      getHandler("agent:createSession")({}, "codex", "C:\\project", "install-race")
    ).resolves.toMatchObject({
      success: false,
      error: "Agent 插件正在安装或刷新，请等待操作完成。",
    });
    expect(testState.createBackend).not.toHaveBeenCalled();

    installation.resolve({ success: true, agents: [] });
    await expect(installing).resolves.toMatchObject({ success: true });
  });

  it("does not reload the plugin registry while sessions are open", async () => {
    const backend = createBackend(true);
    testState.createBackend.mockResolvedValueOnce(backend);
    await getHandler("agent:createSession")({}, "codex", "C:\\project", "reload-guard");

    await expect(getHandler("agentPlugin:reload")({})).resolves.toMatchObject({
      success: false,
      error: "仍有 Agent 会话处于打开或初始化状态，请先关闭后再刷新插件。",
    });
    expect(testState.reloadRegistry).not.toHaveBeenCalled();
  });

  it("coalesces concurrent session creation instead of failing the retry instantly", async () => {
    // 慢后端初始化期间，渲染层的重复触发会各自撞上「正在初始化」：谁都没拿到结果，
    // 重试全部瞬间失败且刷屏。并发调用必须
    // 等同一次尝试，而不是各自报错。
    const init = createDeferred<void>();
    const backend = createBackend(true);
    backend.init.mockReturnValueOnce(init.promise);
    testState.createBackend.mockResolvedValueOnce(backend);

    const first = getHandler("agent:createSession")({}, "pi", "C:\\project", "slow-session");
    const retry = getHandler("agent:createSession")({}, "pi", "C:\\project", "slow-session");
    let retrySettled = false;
    void retry.then(() => { retrySettled = true; }, () => { retrySettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(testState.createBackend).toHaveBeenCalledTimes(1);
    expect(retrySettled).toBe(false);

    init.resolve();
    await expect(first).resolves.toMatchObject({ success: true });
    await expect(retry).resolves.toMatchObject({ success: true });
    expect(backend.init).toHaveBeenCalledTimes(1);
  });
});
