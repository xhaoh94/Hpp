import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingUIResponse } from "@/components/layout/agentEventTypes";
import { useChatStore, type SessionContextUsage } from "@/stores/chat-store";
import { useProjectStore, type ProjectSession } from "@/stores/project-store";
import { SessionCommandCoordinator } from "./session-command-coordinator";
import { useCompactionThresholdStore } from "./context-compaction-threshold";
import {
  abortRemoteSession,
  executeRemoteSessionCommand,
  type RemoteCommandContext,
} from "./remote-session-commands";

const createContext = (success: boolean) => {
  const abortSession = vi.fn(async () => success);
  const clearPendingInteraction = vi.fn();
  const getPendingInteraction = vi.fn((_sessionId: string): PendingUIResponse => null);
  const context: RemoteCommandContext = {
    getPendingInteraction,
    abortSession,
    clearPendingInteraction,
  };
  return { abortSession, clearPendingInteraction, getPendingInteraction, context };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("remote session abort", () => {
  it("uses the shared manual-abort coordinator and clears the interaction", async () => {
    const { abortSession, clearPendingInteraction, context } = createContext(true);

    await expect(abortRemoteSession("session-1", context)).resolves.toEqual({ success: true });
    expect(abortSession).toHaveBeenCalledWith("session-1");
    expect(clearPendingInteraction).toHaveBeenCalledWith("session-1");
  });

  it("keeps the interaction when the abort coordinator reports failure", async () => {
    const { clearPendingInteraction, context } = createContext(false);

    await expect(abortRemoteSession("session-1", context)).rejects.toThrow("ABORT_FAILED");
    expect(clearPendingInteraction).not.toHaveBeenCalled();
  });
});

describe("remote interaction response", () => {
  it("reads and clears only the interaction belonging to the requested session", async () => {
    const interactionA = {
      sessionId: "A",
      requestId: "request-A",
      method: "question",
      questions: [],
    };
    const interactionB = {
      sessionId: "B",
      requestId: "request-B",
      method: "question",
      questions: [],
    };
    const interactions: Record<string, typeof interactionA> = { A: interactionA, B: interactionB };
    const clearPendingInteraction = vi.fn((sessionId: string) => {
      delete interactions[sessionId];
    });
    const getPendingInteraction = vi.fn((sessionId: string): PendingUIResponse => interactions[sessionId] || null);
    const onInteractionResponsePrepared = vi.fn();
    const onInteractionResponseAccepted = vi.fn();
    const onInteractionResponseFailed = vi.fn();
    const respondToInteraction = vi.spyOn(SessionCommandCoordinator, "respondToInteraction")
      .mockImplementation(async (input, context) => {
        expect(input.sessionId).toBe("B");
        expect(context.getPendingInteraction?.(input.sessionId)).toBe(interactionB);
        expect(context.onResponsePrepared).toBe(onInteractionResponsePrepared);
        expect(context.onResponseAccepted).toBe(onInteractionResponseAccepted);
        expect(context.onResponseFailed).toBe(onInteractionResponseFailed);
        context.clearPendingInteraction(input.sessionId);
        return { cancelled: false };
      });

    await expect(executeRemoteSessionCommand({
      commandId: "command-1",
      name: "interaction.respond",
      payload: { sessionId: "B", text: "answer B" },
    }, {
      getPendingInteraction,
      clearPendingInteraction,
      abortSession: vi.fn(async () => true),
      onInteractionResponsePrepared,
      onInteractionResponseAccepted,
      onInteractionResponseFailed,
    })).resolves.toEqual({ cancelled: false });

    expect(getPendingInteraction).toHaveBeenCalledTimes(1);
    expect(getPendingInteraction).toHaveBeenCalledWith("B");
    expect(respondToInteraction).toHaveBeenCalledTimes(1);
    expect(clearPendingInteraction).toHaveBeenCalledWith("B");
    expect(interactions).toEqual({ A: interactionA });
  });
});

describe("remote session close", () => {
  const loadPage = vi.fn();
  const purgeSessionData = vi.fn(async () => ({ success: true }));
  const createProjectSession = (id: string): ProjectSession => ({
    id,
    agentId: "codex",
    agentSessionId: id,
    title: "会话",
    createdAt: "2026-07-22T00:00:00.000Z",
    lastActiveAt: "2026-07-22T00:00:00.000Z",
  });

  const setProjects = () => {
    useProjectStore.setState({
      projects: [{
        id: "project",
        name: "Project",
        path: "C:\\project",
        createdAt: "2026-07-22T00:00:00.000Z",
        agents: ["codex"],
        sessions: [createProjectSession("empty-session"), createProjectSession("busy-session")],
      }],
      activeProjectId: "project",
      activeSessionId: null,
      agentStatuses: {},
      initializedSessionIds: new Set<string>(),
    });
  };

  const remainingSessionIds = () =>
    useProjectStore.getState().projects[0].sessions.map((session) => session.id);

  const closeCommand = (sessionId: string) => ({
    commandId: "command-close",
    name: "session.close" as const,
    payload: { sessionId },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    loadPage.mockReset();
    purgeSessionData.mockClear();
    setProjects();
    useChatStore.setState({ messages: [], sessionMessages: {}, activeSessionId: null });
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: {
        loadSessionMessagesPage: loadPage,
        purgeSessionData,
        loadData: vi.fn(async () => null),
      },
    });
    vi.spyOn(SessionCommandCoordinator, "closeSession").mockImplementation(async (sessionId) => ({
      project: useProjectStore.getState().projects[0],
      session: useProjectStore.getState().projects[0].sessions
        .find((session) => session.id === sessionId) ?? createProjectSession(sessionId),
    }));
    vi.spyOn(SessionCommandCoordinator, "getSessionCommandConfig")
      .mockResolvedValue({ model: undefined, thinkingLevel: "medium", availableModels: [] });
    vi.spyOn(SessionCommandCoordinator, "getSessionCommandStatus").mockReturnValue("idle");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("discards an empty session and tells the client it is gone", async () => {
    loadPage.mockResolvedValue({ messages: [], hasMore: false, nextBefore: null, firstSequence: 0 });

    const result = await executeRemoteSessionCommand(closeCommand("empty-session"), createContext(true).context);

    // 空对话不留历史：客户端收到 deleted 才会把它从本地列表移除，而不是标成"已关闭"。
    expect(result).toMatchObject({ deleted: true });
    expect(purgeSessionData).toHaveBeenCalledWith({ sessionIds: ["empty-session"], projectIds: [] });
    expect(remainingSessionIds()).toEqual(["busy-session"]);
  });

  it("only archives a session that still has messages", async () => {
    loadPage.mockResolvedValue({
      messages: [{ id: "m", role: "user", content: "hi", timestamp: 1 }],
      hasMore: false,
      nextBefore: null,
      firstSequence: 0,
    });

    const result = await executeRemoteSessionCommand(closeCommand("busy-session"), createContext(true).context);

    expect(result).not.toHaveProperty("deleted");
    expect(purgeSessionData).not.toHaveBeenCalled();
    expect(remainingSessionIds()).toEqual(["empty-session", "busy-session"]);
  });

  it("never deletes the session when the backend could not be closed", async () => {
    loadPage.mockResolvedValue({ messages: [], hasMore: false, nextBefore: null, firstSequence: 0 });
    vi.mocked(SessionCommandCoordinator.closeSession).mockRejectedValueOnce(new Error("backend busy"));

    await expect(
      executeRemoteSessionCommand(closeCommand("empty-session"), createContext(true).context)
    ).rejects.toThrow("backend busy");

    expect(purgeSessionData).not.toHaveBeenCalled();
    expect(remainingSessionIds()).toEqual(["empty-session", "busy-session"]);
  });
});

describe("remote session config output detail level", () => {
  const createSession = (id: string): ProjectSession => ({
    id,
    agentId: "codex",
    agentSessionId: id,
    title: "会话",
    createdAt: "2026-07-22T00:00:00.000Z",
    lastActiveAt: "2026-07-22T00:00:00.000Z",
  });

  const setProjects = () => {
    useProjectStore.setState({
      projects: [{
        id: "project-1",
        name: "demo",
        createdAt: 1,
        sessions: [createSession("session-1")],
      }],
      activeProjectId: "project-1",
      activeSessionId: "session-1",
      projectDataHydrated: true,
    } as never);
  };

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    vi.clearAllMocks();
    setProjects();
    useChatStore.setState({ messages: [], sessionMessages: {}, activeSessionId: null });
    vi.spyOn(SessionCommandCoordinator, "getSessionCommandConfig")
      .mockResolvedValue({ model: undefined, thinkingLevel: "medium", availableModels: [] });
    vi.spyOn(SessionCommandCoordinator, "getSessionCommandStatus").mockReturnValue("idle");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("publishes the stored output detail level so mobile renders the same way", async () => {
    const remotePublish = vi.fn();
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: {
        loadData: vi.fn(async () => ({ general: { outputDetailLevel: "concise" } })),
        remotePublish,
      },
    });

    await executeRemoteSessionCommand({
      commandId: "command-models",
      name: "session.models.get",
      payload: { sessionId: "session-1" },
    });

    await vi.waitFor(() => {
      const configEvent = remotePublish.mock.calls
        .map(([event]) => event)
        .find((event) => event?.type === "session.config");
      expect(configEvent?.config?.outputDetailLevel).toBe("concise");
    });
  });

  it("falls back to detailed when the setting is missing or invalid", async () => {
    const remotePublish = vi.fn();
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: {
        loadData: vi.fn(async () => ({ general: { outputDetailLevel: "nonsense" } })),
        remotePublish,
      },
    });

    await executeRemoteSessionCommand({
      commandId: "command-models",
      name: "session.models.get",
      payload: { sessionId: "session-1" },
    });

    await vi.waitFor(() => {
      const configEvent = remotePublish.mock.calls
        .map(([event]) => event)
        .find((event) => event?.type === "session.config");
      expect(configEvent?.config?.outputDetailLevel).toBe("detailed");
    });
  });
});

describe("remote context compaction", () => {
  const session: ProjectSession = {
    id: "session-compact",
    agentId: "codex",
    agentSessionId: "session-compact",
    title: "压缩测试",
    createdAt: "2026-07-22T00:00:00.000Z",
    lastActiveAt: "2026-07-22T00:00:00.000Z",
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    useProjectStore.setState({
      projects: [{
        id: "project-compact",
        name: "demo",
        createdAt: 1,
        sessions: [session],
      }],
      activeProjectId: "project-compact",
      activeSessionId: session.id,
      projectDataHydrated: true,
    } as never);
    useChatStore.setState({ contextUsageBySession: {} });
    useCompactionThresholdStore.setState({ thresholds: {}, policies: {} });
    vi.spyOn(SessionCommandCoordinator, "getSessionCommandConfig").mockResolvedValue({
      model: {
        id: "model-1",
        name: "Model",
        provider: "provider-1",
        reasoning: false,
        contextWindow: 200_000,
      },
      thinkingLevel: "medium",
      availableModels: [],
    });
    vi.spyOn(SessionCommandCoordinator, "getSessionCommandStatus").mockReturnValue("idle");
    vi.spyOn(SessionCommandCoordinator, "initializeSession").mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the desktop compact api for a remote session", async () => {
    const compact = vi.fn(async () => ({ success: true }));
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: { agentCompactSession: compact },
    });

    await expect(executeRemoteSessionCommand({
      commandId: "compact",
      name: "session.compact",
      payload: { sessionId: session.id },
    })).resolves.toEqual({ success: true });
    expect(compact).toHaveBeenCalledWith(session.id);
  });

  it("refuses to compact while the turn is running", async () => {
    vi.mocked(SessionCommandCoordinator.getSessionCommandStatus).mockReturnValue("running");
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: { agentCompactSession: vi.fn() },
    });

    await expect(executeRemoteSessionCommand({
      commandId: "compact-running",
      name: "session.compact",
      payload: { sessionId: session.id },
    })).rejects.toThrow("回合仍在运行");
  });

  it("sends the exact context usage and explicitly clears it after compaction", async () => {
    const usage: SessionContextUsage = {
      contextWindow: 200_000,
      usedTokens: 80_000,
      remainingTokens: 120_000,
      usageRatio: 0.4,
      source: "exact",
      model: { provider: "provider-1", id: "model-1" },
      updatedAt: 1,
    };
    const remotePublish = vi.fn();
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: {
        loadData: vi.fn(async () => ({ general: {} })),
        remotePublish,
      },
    });
    useChatStore.setState({ contextUsageBySession: { [session.id]: usage } });

    const config = await executeRemoteSessionCommand({
      commandId: "usage-before",
      name: "session.models.get",
      payload: { sessionId: session.id },
    }) as { contextUsage: { usedTokens?: number; usageRatio?: number } | null };
    expect(config.contextUsage).toMatchObject({ usedTokens: 80_000, usageRatio: 0.4 });

    useChatStore.setState({ contextUsageBySession: {} });
    const cleared = await executeRemoteSessionCommand({
      commandId: "usage-cleared",
      name: "session.models.get",
      payload: { sessionId: session.id },
    }) as { contextUsage: unknown };
    expect(cleared.contextUsage).toBeNull();
  });

  it("切换模型后不按旧模型的窗口计算默认阈值", async () => {
    vi.stubGlobal("window", { electronAPI: {
      loadData: vi.fn(async () => ({ general: {} })),
      remotePublish: vi.fn(),
    } });
    useChatStore.setState({ contextUsageBySession: { [session.id]: {
      model: { provider: "old", id: "model-1" }, contextWindow: 1_000_000,
      usedTokens: 300_000, updatedAt: 1, source: "exact",
    } } });
    await expect(executeRemoteSessionCommand({
      commandId: "switch", name: "session.models.get", payload: { sessionId: session.id },
    })).resolves.toMatchObject({ contextUsage: null, contextCompactionThreshold: 100 });
  });

  it.each([true, false])("Codex 默认值跟随后端实际能力（原生支持 %s）", async (native) => {
    useCompactionThresholdStore.setState({ policies: {
      [session.id]: native ? { mode: "background", defaultThreshold: 65 } : { mode: "token-limit" },
    } });
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: {
        loadData: vi.fn(async () => ({ general: {} })),
        remotePublish: vi.fn(),
      },
    });

    const config = await executeRemoteSessionCommand({
      commandId: "codex-default-threshold",
      name: "session.models.get",
      payload: { sessionId: session.id },
    }) as { contextCompactionThreshold?: number; contextCompactionMode?: string };
    expect(config.contextCompactionMode).toBe(native ? "background" : "inline");

    expect(config.contextCompactionThreshold).toBe(native ? 65 : 100);
  });

  it("saves the threshold for the session model and publishes the new config", async () => {
    let saved = 70;
    const setThreshold = vi.fn(async (percent: number) => {
      saved = percent;
      return { success: true };
    });
    const remotePublish = vi.fn();
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      electronAPI: {
        loadData: vi.fn(async () => ({
          general: { contextCompactionThresholds: { "provider-1:model-1": saved } },
        })),
        agentSetCompactionThreshold: setThreshold,
        remotePublish,
      },
    });

    await executeRemoteSessionCommand({
      commandId: "threshold",
      name: "session.setCompactionThreshold",
      payload: { sessionId: session.id, percent: 60 },
    });

    expect(setThreshold).toHaveBeenCalledWith(60, {
      sessionId: session.id,
      model: { provider: "provider-1", id: "model-1" },
    });
    await vi.waitFor(() => {
      const configEvent = remotePublish.mock.calls
        .map(([event]) => event)
        .find((event) => event?.type === "session.config");
      expect(configEvent?.config?.contextCompactionThreshold).toBe(60);
    });
  });
});
