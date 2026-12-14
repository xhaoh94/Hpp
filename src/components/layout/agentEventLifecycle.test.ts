import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/stores/chat-store";
import { useProjectStore } from "@/stores/project-store";
import { buildSessionConfig } from "@/hooks/useRemoteBridge";
import { SESSION_CONFIG_UPDATED_EVENT, saveSessionContextUsage } from "@/hooks/useDataPersistence";
import { createAgentEventController } from "./agentEventController";
import { dispatchAgentEvent } from "./agentEventDispatcher";
import type { AgentEvent } from "@/types";
import type { PendingUIResponse, PendingUIResponseUpdate } from "./agentEventTypes";
import { getVisibleProcessEntries } from "@shared/process-view";
import { resetSessionRuntimeAfterTurn, type SessionRuntime } from "./agentEventUtils";

const SESSION_ID = "lifecycle-session";

const agentGetSessionState = vi.fn(async () => ({ success: true, idle: false }));
const agentAbort = vi.fn(async () => ({ success: true }));
const showNotification = vi.fn(async () => undefined);

type ControllerHarness = ReturnType<typeof createHarness>;

function createHarness() {
  const sessionRuntimeRef: { current: Record<string, SessionRuntime> } = { current: {} };
  const pendingUIResponseRef: { current: PendingUIResponse } = { current: null };
  const streaming = { current: false };
  const setPendingUIResponse = (next: PendingUIResponseUpdate) => {
    pendingUIResponseRef.current = typeof next === "function"
      ? next(pendingUIResponseRef.current)
      : next;
  };
  const controller = createAgentEventController({
    activeAgentIdRef: { current: "codex" },
    sessionRuntimeRef,
    getPendingUIResponse: (sessionId) => (
      pendingUIResponseRef.current?.sessionId === sessionId ? pendingUIResponseRef.current : null
    ),
    setPendingUIResponse,
    setStreamingState: (next) => {
      streaming.current = next;
    },
  });
  return { controller, pendingUIResponseRef, sessionRuntimeRef, streaming };
}

const getMessages = () => {
  const state = useChatStore.getState();
  return state.sessionMessages[SESSION_ID] || (state.activeSessionId === SESSION_ID ? state.messages : []);
};

const startRunningProcess = (harness: ControllerHarness, entryId = "running-entry") => {
  const chat = useChatStore.getState();
  chat.startAssistantProcess(100, SESSION_ID);
  chat.appendLastAssistantProcessEntry({
    id: entryId,
    timestamp: 101,
    type: "thinking",
    title: "正在处理",
    state: "running",
  }, SESSION_ID);
  const runtime = harness.controller.getRuntime(SESSION_ID);
  runtime.processActive = true;
  runtime.streamStarted = true;
  useProjectStore.getState().setAgentStatus(SESSION_ID, "running");
  harness.streaming.current = true;
  return runtime;
};

beforeEach(() => {
  agentGetSessionState.mockReset().mockResolvedValue({ success: true, idle: false });
  agentAbort.mockReset().mockResolvedValue({ success: true });
  showNotification.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("window", {
    dispatchEvent: vi.fn(),
    electronAPI: {
      agentGetSessionState,
      agentAbort,
      showNotification,
    },
  });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    hasFocus: () => true,
  });
  useProjectStore.setState({
    projects: [{
      id: "project-1",
      name: "Project",
      path: "C:\\project",
      createdAt: "2026-01-01T00:00:00.000Z",
      agents: ["codex"],
      sessions: [{
        id: SESSION_ID,
        agentId: "codex",
        agentSessionId: SESSION_ID,
        title: "Lifecycle",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
      }],
    }],
    activeProjectId: "project-1",
    activeSessionId: SESSION_ID,
    agentStatuses: {},
    initializedSessionIds: new Set([SESSION_ID]),
  });
  useChatStore.setState({
    messages: [],
    sessionMessages: { [SESSION_ID]: [] },
    activeSessionId: SESSION_ID,
    isStreaming: false,
    compactingSessions: {},
    contextUsageBySession: {},
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("agent event terminal reconciliation", () => {
  it.each(["completed-only", "started-completed"])(
    "压缩事件 %s 后的连续 commentary 和工具输出不拆成空过程消息",
    (mode) => {
      const harness = createHarness();
      dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
      const originalId = getMessages()[0].id;
      dispatchAgentEvent({ type: "commentary_delta", itemId: "note-before", delta: "压缩前说明", sessionId: SESSION_ID }, harness.controller);
      dispatchAgentEvent({ type: "stream_delta", delta: "压缩前正文", sessionId: SESSION_ID }, harness.controller);
      if (mode === "started-completed") {
        dispatchAgentEvent({ type: "context_compaction", id: "compact-mid", phase: "started", sessionId: SESSION_ID }, harness.controller);
      }
      // Codex 和 Claude 可以只上报完成通知；Pi/OpenCode 通常提供起止阶段。
      dispatchAgentEvent({ type: "context_compaction", id: "compact-mid", sessionId: SESSION_ID }, harness.controller);
      for (let i = 0; i < 20; i++) {
        dispatchAgentEvent({ type: "commentary_delta", itemId: "note-after", delta: "继续", sessionId: SESSION_ID }, harness.controller);
      }
      dispatchAgentEvent({ type: "commentary_end", itemId: "note-after", content: "继续".repeat(20), sessionId: SESSION_ID }, harness.controller);
      dispatchAgentEvent({ type: "tool_start", toolCallId: "after-tool", toolKind: "run_command", command: "git status", sessionId: SESSION_ID }, harness.controller);
      dispatchAgentEvent({ type: "tool_end", toolCallId: "after-tool", toolKind: "run_command", sessionId: SESSION_ID }, harness.controller);
      dispatchAgentEvent({ type: "stream_end", content: "任务完成", sessionId: SESSION_ID }, harness.controller);
      const assistants = getMessages().filter((message) => message.role === "assistant");
      expect(getMessages().map((message) => message.role)).toEqual(["assistant", "system", "assistant"]);
      expect(assistants).toHaveLength(2);
      expect(assistants[0]).toMatchObject({
        id: originalId, isStreaming: false,
        commentary: [{ id: "note-before", content: "压缩前说明", isStreaming: false }],
      });
      expect(assistants[0].process?.entries.some((entry) => entry.detail === "压缩前正文")).toBe(true);
      expect(assistants[1].id).not.toBe(originalId);
      expect(assistants[1]).toMatchObject({
        content: "任务完成", isStreaming: false,
        commentary: [{ id: "note-after", content: "继续".repeat(20) }],
      });
      expect(assistants[1].process?.entries.filter((entry) => entry.type === "tool")).toHaveLength(1);
      harness.controller.clearAllStreamWatchdogs();
    },
  );
  it("压缩后仅收到最终正文时仍在分隔线下方显示", () => {
    const harness = createHarness();
    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "context_compaction", id: "compact-final", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "stream_end", content: "最终正文", sessionId: SESSION_ID }, harness.controller);
    expect(getMessages().map((message) => message.role)).toEqual(["assistant", "system", "assistant"]);
    expect(getMessages().at(-1)?.content).toBe("最终正文");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("tracks context usage and clears it after compaction settles", () => {
    const harness = createHarness();
    useChatStore.getState().setCurrentModel({
      id: "model-a",
      name: "Model A",
      provider: "test",
      reasoning: false,
      contextWindow: 128000,
    });

    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 82000,
      contextWindow: 128000,
      contextPrecision: "official",
    }, harness.controller);
    // 后端声明的精度要原样落到会话记录上（tooltip/脚注都读它）。
    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toMatchObject({
      usedTokens: 82000,
      source: "official",
    });

    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      // 本回合增量 input 远小于上下文总量：占用必须取 contextTokens。
      inputTokens: 5000,
      outputTokens: 1000,
      contextTokens: 82000,
      contextWindow: 128000,
      // 旧事件只带 contextEstimated：false 仍要归到精确。
      contextEstimated: false,
    }, harness.controller);
    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toMatchObject({
      contextWindow: 128000,
      usedTokens: 82000,
      remainingTokens: 46000,
      source: "exact",
      usageRatio: 0.640625,
    });

    dispatchAgentEvent({ type: "context_compaction", id: "usage-compact", phase: "started", sessionId: SESSION_ID }, harness.controller);
    const published: unknown[] = [];
    const stop = useChatStore.subscribe((state, previous) => {
      if (state.contextUsageBySession !== previous.contextUsageBySession) {
        published.push(buildSessionConfig(SESSION_ID, false, "auto").contextUsage);
      }
    });
    dispatchAgentEvent({ type: "context_compaction", id: "usage-compact", phase: "completed", sessionId: SESSION_ID }, harness.controller);
    stop();
    expect(published).toEqual([null]);
    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toBeUndefined();
    harness.controller.clearAllStreamWatchdogs();
  });

  it("只有持久化读数时，压缩结束也通知远程桥接清空", () => {
    const harness = createHarness();
    saveSessionContextUsage(SESSION_ID, { contextWindow: 200_000, usedTokens: 80_000, updatedAt: 1, source: "exact" });
    expect(buildSessionConfig(SESSION_ID, false, "auto").contextUsage?.usedTokens).toBe(80_000);
    dispatchAgentEvent({ type: "context_compaction", id: "persisted", phase: "completed", sessionId: SESSION_ID }, harness.controller);
    expect(window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: SESSION_CONFIG_UPDATED_EVENT, detail: { sessionId: SESSION_ID },
    }));
    expect(buildSessionConfig(SESSION_ID, false, "auto").contextUsage).toBeNull();
    harness.controller.clearAllStreamWatchdogs();
  });

  it("以模型目录的窗口为准，不受各插件自己上报的分母影响", () => {
    const harness = createHarness();
    // 模型目录（Hpp 统一目录）给的是 1M，后端照自己的口径只报 258k：
    // 分母必须取目录值，否则同一个模型换个插件占用比例就变了。
    useChatStore.getState().setCurrentModel({
      id: "model-catalog",
      name: "Model Catalog",
      provider: "test",
      reasoning: false,
      contextWindow: 1048576,
    });

    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 262144,
      contextWindow: 258400,
      contextPrecision: "official",
    }, harness.controller);

    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toMatchObject({
      contextWindow: 1048576,
      usedTokens: 262144,
      usageRatio: 0.25,
    });
    harness.controller.clearAllStreamWatchdogs();
  });

  it("keeps the last reading when a usage event only carries the window", () => {
    const harness = createHarness();
    useChatStore.getState().setCurrentModel({
      id: "model-a",
      name: "Model A",
      provider: "test",
      reasoning: false,
      contextWindow: 128000,
    });
    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      contextTokens: 82000,
      contextWindow: 128000,
      contextPrecision: "official",
    }, harness.controller);
    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toMatchObject({
      usedTokens: 82000,
      updatedAt: expect.any(Number),
    });
    const updatedAt = useChatStore.getState().contextUsageBySession[SESSION_ID].updatedAt;

    // 切模型 / 后端重建后常见「只有窗口、没有用量」的事件：
    // 不能把上一次读数抹掉，否则界面上的上下文占用会凭空消失。
    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      contextWindow: 128000,
    }, harness.controller);
    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toMatchObject({
      contextWindow: 128000,
      usedTokens: 82000,
      usageRatio: 82000 / 128000,
      updatedAt,
    });
    harness.controller.clearAllStreamWatchdogs();
  });

  it("ignores the compaction request's own usage for the context ring", () => {
    const harness = createHarness();
    dispatchAgentEvent({ type: "context_compaction", id: "sum", phase: "started", sessionId: SESSION_ID }, harness.controller);
    // 摘要请求的输入是压缩前的整段历史：只算 Token 统计，不能当上下文占用。
    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      inputTokens: 190000,
      outputTokens: 200,
      contextTokens: 190000,
      contextWindow: 1000000,
      contextPrecision: "official",
      compaction: true,
    }, harness.controller);
    dispatchAgentEvent({ type: "context_compaction", id: "sum", phase: "completed", sessionId: SESSION_ID }, harness.controller);
    // 压缩完成后迟到的 step 用量同样带标记，不能让圆环回到压缩前的大小。
    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      inputTokens: 190000,
      outputTokens: 0,
      contextTokens: 190000,
      contextWindow: 1000000,
      contextPrecision: "official",
      compaction: true,
    }, harness.controller);
    expect(useChatStore.getState().contextUsageBySession[SESSION_ID]).toBeUndefined();
    harness.controller.clearAllStreamWatchdogs();
  });

  it("does not flush a pending stream render for unrelated turn activity", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "stream_delta", sessionId: SESSION_ID, delta: "first" }, harness.controller);
    dispatchAgentEvent({ type: "stream_delta", sessionId: SESSION_ID, delta: "second" }, harness.controller);

    const beforeActivity = getMessages();
    const processEntryBefore = beforeActivity.at(-1)?.process?.entries.at(-1);
    expect(processEntryBefore?.detail).toBe("first");

    dispatchAgentEvent({
      type: "token_usage",
      sessionId: SESSION_ID,
      inputTokens: 10,
      outputTokens: 2,
    }, harness.controller);

    const afterActivity = getMessages();
    expect(afterActivity.at(-1)?.process?.entries.at(-1)?.detail).toBe("first");
    vi.advanceTimersByTime(120);
    expect(getMessages().at(-1)?.process?.entries.at(-1)?.detail).toBe("firstsecond");
    harness.controller.clearAllStreamWatchdogs();
  });

  it.each([
    { type: "stream_delta", delta: "late text" },
    { type: "stream_snapshot", content: "late snapshot" },
    { type: "commentary_delta", itemId: "late-commentary", delta: "late note" },
    { type: "commentary_end", itemId: "late-commentary", content: "late note" },
    { type: "thinking_delta", delta: "late thought" },
    { type: "thinking_end" },
    { type: "tool_start", toolKind: "read_file", toolCallId: "late-tool" },
    { type: "tool_end", toolKind: "read_file", toolCallId: "late-tool" },
    { type: "diff_update", diffs: [{ file: "late.ts", patch: "+late" }] },
    { type: "plan_update", steps: [{ step: "late plan", status: "in_progress" }] },
    { type: "process_event", entryType: "status", id: "late-process", state: "running" },
    { type: "ask_user_question", id: "late-question", question: "Continue?" },
    { type: "subagent_event", id: "late-subagent", state: "running" },
    { type: "agent_disconnected", detail: "late disconnect" },
    { type: "aborted" },
    { type: "agent_end" },
    { type: "backend_idle" },
  ] satisfies AgentEvent[])(
    "ignores a late $type event from a settled lifecycle revision",
    (lateEvent) => {
      const harness = createHarness();
      useChatStore.getState().addMessage({
        id: "user-turn-1",
        role: "user",
        content: "run",
        timestamp: 90,
      }, SESSION_ID);
      dispatchAgentEvent({
        type: "stream_start",
        lifecycleRevision: "backend:1",
        clientUserMessageId: "user-turn-1",
        sessionId: SESSION_ID,
      }, harness.controller);
      dispatchAgentEvent({
        type: "stream_end",
        lifecycleRevision: "backend:1",
        content: "done",
        sessionId: SESSION_ID,
      }, harness.controller);
      const before = getMessages();

      dispatchAgentEvent({
        ...lateEvent,
        lifecycleRevision: "backend:1",
        sessionId: SESSION_ID,
      }, harness.controller);

      expect(getMessages()).toBe(before);
      expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
      expect(harness.pendingUIResponseRef.current).toBeNull();
      expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
    },
  );

  it("keeps a newer turn active when terminal events from an older revision arrive late", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "user-turn-1",
      role: "user",
      content: "first",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "stream_end",
      lifecycleRevision: "backend:1",
      content: "first done",
      sessionId: SESSION_ID,
    }, harness.controller);

    useChatStore.getState().addMessage({
      id: "user-turn-2",
      role: "user",
      content: "second",
      timestamp: 200,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:2",
      clientUserMessageId: "user-turn-2",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "stream_delta",
      lifecycleRevision: "backend:2",
      delta: "second running",
      sessionId: SESSION_ID,
    }, harness.controller);

    dispatchAgentEvent({
      type: "stream_end",
      lifecycleRevision: "backend:1",
      // Even if a generic host can only stamp the currently active client id
      // onto a queued old event, the comparable lower revision must win.
      clientUserMessageId: "user-turn-2",
      content: "stale final",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "agent_disconnected",
      lifecycleRevision: "backend:1",
      clientUserMessageId: "user-turn-1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(runtime.turnEventState).toBe("active");
    expect(runtime.processActive).toBe(true);
    expect(runtime.activeTurnRevision).toBe("backend:2");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("settles a host turn that fails before plugin output and ignores its delayed delta", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "failed-user-turn",
      role: "user",
      content: "run",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "turn_lifecycle",
      lifecycleRevision: "backend:failed-1",
      clientUserMessageId: "failed-user-turn",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "turn_failed",
      lifecycleRevision: "backend:failed-1",
      clientUserMessageId: "failed-user-turn",
      sessionId: SESSION_ID,
    }, harness.controller);
    const before = getMessages();

    dispatchAgentEvent({
      type: "stream_delta",
      lifecycleRevision: "backend:failed-1",
      clientUserMessageId: "failed-user-turn",
      delta: "late output",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(getMessages()).toBe(before);
    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
  });

  it("writes a model request failure into the assistant response body", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "model-error-user",
      role: "user",
      content: "run",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:model-error:1",
      clientUserMessageId: "model-error-user",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "process_event",
      entryType: "error",
      title: "模型请求失败",
      detail: "authentication failed",
      state: "error",
      lifecycleRevision: "backend:model-error:1",
      clientUserMessageId: "model-error-user",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(getMessages().find((message) => message.role === "assistant")?.content)
      .toBe("模型请求失败：authentication failed");
    dispatchAgentEvent({
      type: "stream_end",
      content: "",
      lifecycleRevision: "backend:model-error:1",
      clientUserMessageId: "model-error-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(getMessages()).toContainEqual(expect.objectContaining({
      role: "assistant",
      content: "模型请求失败：authentication failed",
    }));
  });

  it("removes every trailing duplicate of the final narration before showing the answer bubble", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "duplicate-final-user",
      role: "user",
      content: "run",
      timestamp: 90,
    }, SESSION_ID);

    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({
      type: "stream_delta",
      delta: "子 Agent 成功了。",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "subagent_event",
      id: "subagent-completed-1",
      state: "completed",
      phase: "completed",
      subagents: [{ id: "subagent-1", label: "General purpose", status: "completed" }],
      sessionId: SESSION_ID,
    }, harness.controller);

    const finalContent = "**成功。** 子 Agent 已按要求运行。";
    dispatchAgentEvent({ type: "stream_delta", delta: finalContent, sessionId: SESSION_ID }, harness.controller);
    // 第二个 Task 生命周期事件会结束当前 narration 节点；模拟 Claude
    // 在同一回合再次交付相同最终正文的情况。
    dispatchAgentEvent({
      type: "subagent_event",
      id: "subagent-completed-2",
      state: "completed",
      phase: "completed",
      subagents: [{ id: "subagent-1", label: "General purpose", status: "completed" }],
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({ type: "stream_delta", delta: finalContent, sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "stream_end", content: "", sessionId: SESSION_ID }, harness.controller);

    const assistant = getMessages().find((message) => message.role === "assistant");
    expect(assistant?.content).toBe(finalContent);
    expect(assistant?.process?.entries.filter((entry) => entry.detail === finalContent)).toHaveLength(0);
    harness.controller.clearAllStreamWatchdogs();
  });

  it("settles a missing-terminal stream on backend_idle and rejects later output", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "idle-fallback-user",
      role: "user",
      content: "run",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:idle-fallback:1",
      clientUserMessageId: "idle-fallback-user",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "stream_delta",
      lifecycleRevision: "backend:idle-fallback:1",
      clientUserMessageId: "idle-fallback-user",
      delta: "final output",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "backend_idle",
      lifecycleRevision: "backend:idle-fallback:1",
      clientUserMessageId: "idle-fallback-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(runtime.turnEventState).toBe("settled");
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeTypeOf("number");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
    const settledMessages = getMessages();

    dispatchAgentEvent({
      type: "stream_delta",
      lifecycleRevision: "backend:idle-fallback:1",
      clientUserMessageId: "idle-fallback-user",
      delta: "late output",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(getMessages()).toBe(settledMessages);
  });

  it("keeps accepting output after a recoverable process error until the backend is idle", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "recoverable-error-user",
      role: "user",
      content: "try another way",
      timestamp: 90,
    }, SESSION_ID);
    const identity = {
      lifecycleRevision: "backend:recoverable-error:1",
      clientUserMessageId: "recoverable-error-user",
      sessionId: SESSION_ID,
    };

    dispatchAgentEvent({ type: "stream_start", ...identity }, harness.controller);
    dispatchAgentEvent({
      type: "process_event",
      id: "failed-tool",
      entryType: "error",
      title: "第一次读取失败",
      detail: "temporary failure",
      state: "error",
      ...identity,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(runtime.turnEventState).toBe("active");
    expect(runtime.processActive).toBe(true);
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");
    expect(getMessages().find((message) => message.process)?.process?.entries)
      .toContainEqual(expect.objectContaining({ id: "failed-tool", state: "error" }));

    dispatchAgentEvent({
      type: "stream_delta",
      delta: "已换用其他方式完成。",
      ...identity,
    }, harness.controller);
    dispatchAgentEvent({ type: "backend_idle", ...identity }, harness.controller);

    expect(runtime.turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
    expect(getMessages().some((message) => message.role === "assistant" && message.content === "已换用其他方式完成。"))
      .toBe(true);
  });

  it("does not let backend_idle consume a pending UI question", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "pending-question-user",
      role: "user",
      content: "ask",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:pending-question:1",
      clientUserMessageId: "pending-question-user",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "ask_user_question",
      id: "pending-question",
      lifecycleRevision: "backend:pending-question:1",
      clientUserMessageId: "pending-question-user",
      question: "Continue?",
      sessionId: SESSION_ID,
    }, harness.controller);

    dispatchAgentEvent({
      type: "backend_idle",
      lifecycleRevision: "backend:pending-question:1",
      clientUserMessageId: "pending-question-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(harness.pendingUIResponseRef.current?.requestId).toBe("pending-question");
    expect(runtime.turnEventState).toBe("active");
    expect(runtime.processActive).toBe(true);
    expect(runtime.streamWatchdog).not.toBeNull();
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeUndefined();
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");

    // Mirror the UI response path: it closes the question block and clears
    // transient render buffers while preserving the active lifecycle identity.
    harness.pendingUIResponseRef.current = null;
    useChatStore.getState().finishLastAssistantProcess(Date.now(), "completed", SESSION_ID);
    resetSessionRuntimeAfterTurn(runtime);
    dispatchAgentEvent({
      type: "backend_idle",
      lifecycleRevision: "backend:pending-question:1",
      clientUserMessageId: "pending-question-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(runtime.turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
  });

  it("notifies with the last user message instead of the assistant reply", () => {
    // 通知要回显「用户本次让它做的事」：agent 回复往往很长且是 Markdown，
    // 截成一行后看不出重点；session.title 又是会话首条用户消息，也不合适。
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
    const harness = createHarness();
    useProjectStore.setState((state) => ({
      projects: state.projects.map((project) => ({
        ...project,
        sessions: project.sessions.map((session) => (
          session.id === SESSION_ID
            ? { ...session, title: "最初的问题：帮我配 MCP" }
            : session
        )),
      })),
    }));
    const chat = useChatStore.getState();
    chat.addMessage({
      id: "first-user",
      role: "user",
      content: "最初的问题：帮我配 MCP",
      timestamp: 1,
    }, SESSION_ID);
    startRunningProcess(harness);
    chat.addMessage({
      id: "last-user",
      role: "user",
      content: "## 顺便把通知正文换成我最后发的那句",
      timestamp: 2,
    }, SESSION_ID);
    chat.addMessage({
      id: "last-assistant",
      role: "assistant",
      content: "最后结论：MCP 已经配好，可以直接用 concat 工具了",
      timestamp: 3,
    }, SESSION_ID);

    dispatchAgentEvent({ type: "stream_end", sessionId: SESSION_ID }, harness.controller);

    expect(showNotification).toHaveBeenCalledTimes(1);
    const body = String((showNotification.mock.calls[0] as [{ body?: string }])[0].body || "");
    expect(body).toContain("顺便把通知正文换成我最后发的那句");
    expect(body).not.toContain("最后结论：MCP 已经配好");
    expect(body).not.toContain("最初的问题：帮我配 MCP");
    expect(body).not.toContain("##");
  });

  it("terminalizes an empty stream_end runtime and allows the next revision", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "empty-stream-user",
      role: "user",
      content: "first",
      timestamp: 90,
    }, SESSION_ID);

    dispatchAgentEvent({
      type: "stream_end",
      lifecycleRevision: "backend:1",
      clientUserMessageId: "empty-stream-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(showNotification).not.toHaveBeenCalled();

    useChatStore.getState().addMessage({
      id: "next-stream-user",
      role: "user",
      content: "second",
      timestamp: 100,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:2",
      clientUserMessageId: "next-stream-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("active");
    expect(harness.controller.getRuntime(SESSION_ID).activeTurnRevision).toBe("backend:2");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("terminalizes an empty agent_end after idle reconciliation and allows the next revision", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: true });
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "empty-agent-user",
      role: "user",
      content: "first",
      timestamp: 90,
    }, SESSION_ID);

    dispatchAgentEvent({
      type: "agent_end",
      lifecycleRevision: "backend:1",
      clientUserMessageId: "empty-agent-user",
      sessionId: SESSION_ID,
    }, harness.controller);
    await vi.advanceTimersByTimeAsync(750);

    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(showNotification).not.toHaveBeenCalled();

    useChatStore.getState().addMessage({
      id: "next-agent-user",
      role: "user",
      content: "second",
      timestamp: 100,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:2",
      clientUserMessageId: "next-agent-user",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.controller.getRuntime(SESSION_ID).activeTurnRevision).toBe("backend:2");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("supersedes stale in-memory runtime state for a host-stamped remote turn", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "desktop-user-1",
      role: "user",
      content: "first",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:1",
      clientUserMessageId: "desktop-user-1",
      sessionId: SESSION_ID,
    }, harness.controller);

    // Remote command reconciliation can authoritatively close store/status
    // state without access to ChatPanel's in-memory runtime ref.
    useChatStore.getState().finishAllAssistantProcesses(150, "interrupted", SESSION_ID);
    useProjectStore.getState().setAgentStatus(SESSION_ID, "idle");
    useChatStore.getState().addMessage({
      id: "mobile-user-2",
      role: "user",
      content: "second",
      timestamp: 200,
    }, SESSION_ID);

    dispatchAgentEvent({
      type: "tool_start",
      lifecycleRevision: "backend:2",
      clientUserMessageId: "mobile-user-2",
      toolKind: "read_file",
      toolCallId: "remote-first-tool",
      filePath: "README.md",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(runtime.turnEventState).toBe("active");
    expect(runtime.activeTurnRevision).toBe("backend:2");
    expect(runtime.activeTurnUserMessageId).toBe("mobile-user-2");
    expect(runtime.processActive).toBe(true);
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("uses a new user message as the fallback identity when an adapter has no revision", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "user-turn-1",
      role: "user",
      content: "first",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "stream_end", content: "done", sessionId: SESSION_ID }, harness.controller);

    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");

    useChatStore.getState().addMessage({
      id: "user-turn-2",
      role: "user",
      content: "second",
      timestamp: 200,
    }, SESSION_ID);
    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);

    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("active");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("allows post-response compaction once but rejects duplicate starts and compaction after abort", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "user-turn-1",
      role: "user",
      content: "first",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "stream_end", content: "done", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-after-final",
      phase: "started",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBe(true);
    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-after-final",
      phase: "completed",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();

    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-after-final",
      phase: "started",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();

    useChatStore.getState().addMessage({
      id: "user-turn-2",
      role: "user",
      content: "second",
      timestamp: 200,
    }, SESSION_ID);
    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "aborted", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-after-abort",
      phase: "started",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();
  });

  it("completes a post-response compaction when backend_idle replaces a lost completion event", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "user-before-compaction",
      role: "user",
      content: "run",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "backend:turn:1",
      clientUserMessageId: "user-before-compaction",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "stream_end",
      lifecycleRevision: "backend:turn:1",
      content: "done",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-without-completion",
      phase: "started",
      lifecycleRevision: "backend:compaction:2",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBe(true);
    dispatchAgentEvent({
      type: "backend_idle",
      lifecycleRevision: "backend:compaction:2",
      sessionId: SESSION_ID,
    }, harness.controller);

    const divider = getMessages().find((message) => message.eventId === "compact-without-completion");
    expect(divider?.compactionState).toBe("completed");
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();
    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
  });

  it("keeps a closed and reopened session protected from its queued old events", () => {
    const harness = createHarness();
    useChatStore.getState().addMessage({
      id: "user-before-close",
      role: "user",
      content: "run",
      timestamp: 90,
    }, SESSION_ID);
    dispatchAgentEvent({
      type: "stream_start",
      lifecycleRevision: "closed-backend:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    useProjectStore.getState().closeSession("project-1", SESSION_ID);

    dispatchAgentEvent({
      type: "tool_start",
      lifecycleRevision: "closed-backend:1",
      toolKind: "read_file",
      toolCallId: "queued-before-close",
      sessionId: SESSION_ID,
    }, harness.controller);
    const afterClose = getMessages();
    expect(afterClose.every((message) => !message.process || message.process.endedAt !== undefined)).toBe(true);

    useProjectStore.getState().reopenSession("project-1", SESSION_ID);
    dispatchAgentEvent({
      type: "stream_delta",
      lifecycleRevision: "closed-backend:1",
      delta: "late after reopen",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(getMessages()).toBe(afterClose);
    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).not.toBe("running");
  });

  it("settles every open process for an aborted event without a manual-abort flag", () => {
    const harness = createHarness();
    const runtime = startRunningProcess(harness);

    dispatchAgentEvent({ type: "aborted", sessionId: SESSION_ID }, harness.controller);

    const process = getMessages().find((message) => message.process)?.process;
    expect(process?.endedAt).toBeTypeOf("number");
    expect(process?.entries[0].state).toBe("interrupted");
    expect(runtime.processActive).toBe(false);
    expect(runtime.streamWatchdog).toBeNull();
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
  });

  it("uses agent_end grace plus backend idle state when stream_end is missing", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: true });
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(750);

    expect(agentGetSessionState).toHaveBeenCalledWith(SESSION_ID);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeTypeOf("number");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
  });

  it.each(["model_changed", "thinking_level_changed"])(
    "does not let a %s control event cancel agent_end reconciliation",
    async (controlEventType) => {
      vi.useFakeTimers();
      agentGetSessionState.mockResolvedValue({ success: true, idle: true });
      const harness = createHarness();
      startRunningProcess(harness);

      dispatchAgentEvent({
        type: "agent_end",
        lifecycleRevision: "backend:control-event:1",
        sessionId: SESSION_ID,
      }, harness.controller);
      await vi.advanceTimersByTimeAsync(100);
      dispatchAgentEvent({
        type: controlEventType,
        lifecycleRevision: "backend:control-event:1",
        sessionId: SESSION_ID,
      }, harness.controller);
      await vi.advanceTimersByTimeAsync(700);

      expect(agentGetSessionState).toHaveBeenCalledTimes(1);
      expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
      expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
    },
  );

  it("does not let a trailing compaction completion cancel agent_end reconciliation", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: true });
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({
      type: "agent_end",
      lifecycleRevision: "backend:trailing-compaction:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    await vi.advanceTimersByTimeAsync(100);
    dispatchAgentEvent({
      type: "context_compaction",
      id: "trailing-compaction",
      phase: "completed",
      lifecycleRevision: "backend:trailing-compaction:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    await vi.advanceTimersByTimeAsync(700);

    expect(agentGetSessionState).toHaveBeenCalledTimes(1);
    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
  });

  it.each([
    { label: "tool_end", event: { type: "tool_end", toolKind: "read_file", toolCallId: "late-tool" } },
    { label: "thinking_end", event: { type: "thinking_end" } },
    { label: "commentary_end", event: { type: "commentary_end", itemId: "late-commentary" } },
    {
      label: "completed process_event",
      event: { type: "process_event", entryType: "status", id: "late-process-complete", state: "completed" },
    },
    {
      label: "errored process_event",
      event: { type: "process_event", entryType: "error", id: "late-process-error", state: "error" },
    },
    {
      label: "interrupted process_event",
      event: { type: "process_event", entryType: "status", id: "late-process-stop", state: "interrupted" },
    },
    {
      label: "completed subagent_event",
      event: { type: "subagent_event", id: "late-subagent-complete", state: "completed" },
    },
    {
      label: "errored subagent_event",
      event: { type: "subagent_event", id: "late-subagent-error", state: "error" },
    },
    {
      label: "interrupted subagent_event",
      event: { type: "subagent_event", id: "late-subagent-stop", state: "interrupted" },
    },
    {
      label: "diff_update",
      event: { type: "diff_update", diffs: [{ file: "late.ts", patch: "+late" }] },
    },
    {
      label: "completed plan_update",
      event: { type: "plan_update", steps: [{ step: "late plan", status: "completed" }] },
    },
    { label: "empty stream_delta", event: { type: "stream_delta", delta: "" } },
    { label: "empty stream_snapshot", event: { type: "stream_snapshot", content: "" } },
    {
      label: "commentary_delta without an item id",
      event: { type: "commentary_delta", delta: "late note" },
    },
    {
      label: "commentary_delta without content",
      event: { type: "commentary_delta", itemId: "late-commentary", delta: "" },
    },
    { label: "empty thinking_delta", event: { type: "thinking_delta", delta: "" } },
  ] satisfies Array<{ label: string; event: AgentEvent }>)(
    "does not let a trailing $label cancel agent_end reconciliation",
    async ({ event }) => {
      vi.useFakeTimers();
      agentGetSessionState.mockResolvedValue({ success: true, idle: true });
      const harness = createHarness();
      startRunningProcess(harness);

      dispatchAgentEvent({
        type: "agent_end",
        lifecycleRevision: "backend:trailing-terminal:1",
        sessionId: SESSION_ID,
      }, harness.controller);
      await vi.advanceTimersByTimeAsync(100);
      dispatchAgentEvent({
        ...event,
        lifecycleRevision: "backend:trailing-terminal:1",
        sessionId: SESSION_ID,
      }, harness.controller);
      await vi.advanceTimersByTimeAsync(700);

      expect(agentGetSessionState).toHaveBeenCalledTimes(1);
      expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
      expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
    },
  );

  it("interrupts an agent_end turn when the backend no longer exists", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({
      success: false,
      idle: true,
      error: "No active agent",
    });
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(750);

    const process = getMessages().find((message) => message.process)?.process;
    expect(process?.endedAt).toBeTypeOf("number");
    expect(process?.entries[0].state).toBe("interrupted");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  it("bounds state-query failures after an explicit agent_end", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockRejectedValue(new Error("IPC unavailable"));
    const harness = createHarness();
    const runtime = startRunningProcess(harness);

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(3_750);

    const process = getMessages().find((message) => message.process)?.process;
    expect(agentGetSessionState).toHaveBeenCalledTimes(3);
    expect(process?.endedAt).toBeTypeOf("number");
    expect(process?.entries[0].state).toBe("interrupted");
    expect(runtime.streamWatchdog).toBeNull();
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  it("bounds stale cached-busy results after an explicit agent_end", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({
      success: true,
      idle: false,
      stale: true,
      error: "idle query failed",
    });
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(agentGetSessionState).toHaveBeenCalledTimes(3);
    expect(harness.controller.getRuntime(SESSION_ID).turnEventState).toBe("settled");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  it("does not let duplicate agent_end events reset the query-failure bound", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockRejectedValue(new Error("IPC unavailable"));
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(750);
    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(2_750);

    expect(agentGetSessionState).toHaveBeenCalledTimes(3);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeTypeOf("number");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  it("does not count agent_end query failures while a user response is pending", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockRejectedValue(new Error("IPC unavailable"));
    const harness = createHarness();
    const runtime = startRunningProcess(harness, "pending-agent-end-question");
    harness.pendingUIResponseRef.current = {
      sessionId: SESSION_ID,
      requestId: "pending-agent-end-question",
      entryId: "pending-agent-end-question",
    };

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(750);

    expect(agentGetSessionState).toHaveBeenCalledTimes(1);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeUndefined();
    expect(runtime.streamWatchdog).not.toBeNull();
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");

    harness.pendingUIResponseRef.current = null;
    await vi.advanceTimersByTimeAsync(48_000);

    expect(agentGetSessionState).toHaveBeenCalledTimes(4);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeTypeOf("number");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  it("cancels agent_end grace when a retry emits continuation output", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: true });
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({ type: "agent_end", sessionId: SESSION_ID }, harness.controller);
    dispatchAgentEvent({ type: "thinking_delta", delta: "retrying", sessionId: SESSION_ID }, harness.controller);
    await vi.advanceTimersByTimeAsync(750);

    expect(agentGetSessionState).not.toHaveBeenCalled();
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeUndefined();
    harness.controller.clearAllStreamWatchdogs();
  });

  it("settles a store-open process and running compaction after runtime state was lost", () => {
    const harness = createHarness();
    const chat = useChatStore.getState();
    chat.startAssistantProcess(100, SESSION_ID);
    chat.appendLastAssistantProcessEntry({
      id: "lost-runtime-entry",
      timestamp: 101,
      type: "tool",
      title: "正在执行",
      state: "running",
    }, SESSION_ID);
    chat.appendContextCompactionDivider("compact-lost", SESSION_ID, "running");
    chat.setSessionCompacting(SESSION_ID, true);
    useProjectStore.getState().setAgentStatus(SESSION_ID, "running");
    expect(harness.controller.getRuntime(SESSION_ID).processActive).toBe(false);

    dispatchAgentEvent({ type: "agent_disconnected", sessionId: SESSION_ID }, harness.controller);

    const messages = getMessages();
    const process = messages.find((message) => message.process)?.process;
    const divider = messages.find((message) => message.eventId === "compact-lost");
    expect(process?.endedAt).toBeTypeOf("number");
    expect(process?.entries.every((entry) => entry.state !== "running")).toBe(true);
    expect(divider?.compactionState).toBe("interrupted");
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  // 新建会话后还没发过任何消息，后端 worker 在空闲时退出会上报
  // agent_disconnected。此时没有任何轮次可收尾，不能凭空建出一条
  // 「处理耗时 0s / 未收到响应结束事件」的空 assistant 消息。
  it("ignores an idle backend disconnect before any turn starts", () => {
    const harness = createHarness();
    expect(getMessages()).toHaveLength(0);

    dispatchAgentEvent({
      type: "agent_disconnected",
      detail: "worker exited",
    }, harness.controller);

    expect(getMessages()).toHaveLength(0);
    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(runtime.turnEventState).toBe("initial");
    expect(runtime.processActive).toBe(false);
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBeUndefined();
    expect(harness.streaming.current).toBe(false);
    harness.controller.clearAllStreamWatchdogs();
  });

  it("still finishes a running turn when the backend disconnects", () => {
    const harness = createHarness();
    dispatchAgentEvent({ type: "stream_start" }, harness.controller);
    dispatchAgentEvent({ type: "stream_delta", delta: "partial answer" }, harness.controller);

    dispatchAgentEvent({
      type: "agent_disconnected",
      detail: "worker exited",
    }, harness.controller);

    const process = getMessages().find((message) => message.process)?.process;
    expect(process?.endedAt).toBeTypeOf("number");
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("fills a command description when the backend does not send one", () => {
    const harness = createHarness();
    startRunningProcess(harness);

    dispatchAgentEvent({
      type: "process_event",
      entryType: "tool",
      toolKind: "run_command",
      title: "运行 ls",
      command: "ls",
      state: "completed",
    }, harness.controller);

    const entries = getMessages().flatMap((message) => message.process?.entries || []);
    const commandEntry = entries.find((entry) => entry.command === "ls");
    expect(commandEntry?.description).toBe("列出项目文件");

    // 后端自己写了意图时优先用它，不能被兜底覆盖。
    dispatchAgentEvent({
      type: "process_event",
      entryType: "tool",
      toolKind: "run_command",
      title: "运行 grep",
      command: "grep -rn idle src",
      description: "查看空闲时长的渲染位置",
      state: "completed",
    }, harness.controller);
    const writtenEntry = getMessages()
      .flatMap((message) => message.process?.entries || [])
      .find((entry) => entry.command === "grep -rn idle src");
    expect(writtenEntry?.description).toBe("查看空闲时长的渲染位置");
    harness.controller.clearAllStreamWatchdogs();
  });

  // 「Pi 仍在运行，暂时没有新输出」提示已下线：即使 watchdog 判定后端仍在跑、
  // 且一个字节的新输出都没有，也不允许往处理过程里插状态条目。
  it("does not insert an idle notice when the watchdog sees no new output", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: false });
    const harness = createHarness();
    startRunningProcess(harness);

    harness.controller.refreshStreamWatchdog(SESSION_ID);
    await vi.advanceTimersByTimeAsync(45_000);

    const entries = getMessages().flatMap((message) => message.process?.entries || []);
    expect(entries.filter((entry) => entry.toolKind === "stream_idle_notice")).toHaveLength(0);
    expect(entries.filter((entry) => /仍在运行/.test(entry.title))).toHaveLength(0);
    harness.controller.clearAllStreamWatchdogs();
  });

  it("tracks whether a compaction runs while the turn is still active", () => {
    const harness = createHarness();

    harness.controller.appendContextCompactionDivider(SESSION_ID, "compact-mid-run", "started", false);
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBe(true);
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBe(false);

    harness.controller.appendContextCompactionDivider(SESSION_ID, "compact-mid-run", "completed");
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBeUndefined();

    harness.controller.appendContextCompactionDivider(SESSION_ID, "compact-post-turn", "started", true);
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBe(true);

    harness.controller.appendContextCompactionDivider(SESSION_ID, "compact-post-turn", "interrupted");
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBeUndefined();
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();

    harness.controller.clearAllStreamWatchdogs();
  });

  it("keeps a failed compaction visibly failed instead of completed", () => {
    const harness = createHarness();

    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-failed",
      phase: "started",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-failed",
      phase: "failed",
      detail: "Auto-compaction failed: model switch race",
      sessionId: SESSION_ID,
    }, harness.controller);

    const failed = getMessages().find((message) => message.eventId === "compact-failed");
    // 分隔条现在会带上失败原因（`上下文压缩失败：<detail>`），断言前缀即可。
    expect(failed).toMatchObject({
      content: expect.stringContaining("上下文压缩失败"),
      compactionState: "failed",
    });
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();
    harness.controller.clearAllStreamWatchdogs();
  });

  it("keeps blocking guidance only for compactions that report a post-turn phase", () => {
    const harness = createHarness();

    // Pi 上报运行中压缩（postTurn=false）：压缩结束 Pi 会继续对话，仍可引导。
    dispatchAgentEvent(
      { type: "context_compaction", id: "compact-mid-run", phase: "started", postTurn: false, sessionId: SESSION_ID },
      harness.controller,
    );
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBe(true);
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBe(false);
    dispatchAgentEvent(
      { type: "context_compaction", id: "compact-mid-run", phase: "completed", sessionId: SESSION_ID },
      harness.controller,
    );
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBeUndefined();

    // Pi 上报收尾型压缩（postTurn=true）：本轮已结束，压缩期间不提供引导。
    dispatchAgentEvent(
      { type: "context_compaction", id: "compact-post-turn", phase: "started", postTurn: true, sessionId: SESSION_ID },
      harness.controller,
    );
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBe(true);
    dispatchAgentEvent(
      { type: "context_compaction", id: "compact-post-turn", phase: "completed", sessionId: SESSION_ID },
      harness.controller,
    );
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBeUndefined();

    // 旧后端不上报压缩阶段：保持“压缩期间不引导”。
    dispatchAgentEvent(
      { type: "context_compaction", id: "compact-unknown", phase: "started", sessionId: SESSION_ID },
      harness.controller,
    );
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBe(true);
    expect(useChatStore.getState().compactionPostTurnSessions[SESSION_ID]).toBeUndefined();
    dispatchAgentEvent(
      { type: "context_compaction", id: "compact-unknown", phase: "completed", sessionId: SESSION_ID },
      harness.controller,
    );
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();

    harness.controller.clearAllStreamWatchdogs();
  });

  it("keeps the process clean across repeated silent watchdog rounds", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: false });
    const harness = createHarness();
    startRunningProcess(harness);
    harness.controller.refreshStreamWatchdog(SESSION_ID);

    const countIdleEntries = () => getMessages()
      .flatMap((message) => message.process?.entries || [])
      .filter((entry) => entry.toolKind === "stream_idle_notice").length;

    await vi.advanceTimersByTimeAsync(45_000);
    expect(countIdleEntries()).toBe(0);

    dispatchAgentEvent({
      type: "thinking_delta",
      delta: "恢复输出",
      sessionId: SESSION_ID,
    }, harness.controller);

    await vi.advanceTimersByTimeAsync(45_000);
    expect(countIdleEntries()).toBe(0);
    harness.controller.clearAllStreamWatchdogs();
  });

  it.each(["completed", "interrupted"] as const)(
    "returns an idle compaction to idle after %s",
    (phase) => {
    const harness = createHarness();

    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-idle",
      phase: "started",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBe(true);

    dispatchAgentEvent({
      type: "context_compaction",
      id: "compact-idle",
      phase,
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("idle");
    expect(useChatStore.getState().compactingSessions[SESSION_ID]).toBeUndefined();
    expect(harness.streaming.current).toBe(false);
    expect(getMessages().find((message) => message.eventId === "compact-idle")?.compactionState).toBe(phase);
    },
  );

  it("does not recreate pending UI for a terminal process question", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "question-1",
      state: "running",
      title: "请选择",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(harness.pendingUIResponseRef.current?.requestId).toBe("question-1");

    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "question-1",
      state: "completed",
      title: "已选择",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.pendingUIResponseRef.current).toBeNull();
    const question = getMessages()
      .flatMap((message) => message.process?.entries || [])
      .find((entry) => entry.id === "question-1");
    expect(question?.state).toBe("completed");
  });

  it("settles a generic process question when its terminal id drifts", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "generic-question-start",
      state: "running",
      lifecycleRevision: "backend:generic-question:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "generic-question-end",
      state: "completed",
      lifecycleRevision: "backend:generic-question:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const questions = getMessages().flatMap((message) => (
      message.process?.entries.filter((entry) => entry.type === "question") || []
    ));
    expect(harness.pendingUIResponseRef.current).toBeNull();
    expect(questions).toEqual([
      expect.objectContaining({ id: "generic-question-start", state: "completed" }),
    ]);
    expect(questions.some((entry) => entry.id === "generic-question-end")).toBe(false);
    harness.controller.clearAllStreamWatchdogs();
  });

  it("clears a generic pending question on an id-drifted error terminal", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "generic-error-start",
      state: "running",
      lifecycleRevision: "backend:generic-error:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "generic-error-end",
      state: "error",
      lifecycleRevision: "backend:generic-error:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const questions = getMessages().flatMap((message) => (
      message.process?.entries.filter((entry) => entry.type === "question") || []
    ));
    expect(harness.pendingUIResponseRef.current).toBeNull();
    expect(questions).toEqual([
      expect.objectContaining({ id: "generic-error-start", state: "error" }),
    ]);
    expect(questions.some((entry) => entry.id === "generic-error-end")).toBe(false);
    harness.controller.clearAllStreamWatchdogs();
  });

  it.each([
    { label: "isError", terminal: { isError: true }, expectedState: "error" },
    { label: "status", terminal: { status: "completed" }, expectedState: "completed" },
    { label: "phase", terminal: { phase: "error" }, expectedState: "error" },
  ] as const)(
    "settles an id-drifted generic question whose terminal uses $label without state",
    ({ label, terminal, expectedState }) => {
      const harness = createHarness();
      dispatchAgentEvent({
        type: "process_event",
        entryType: "question",
        id: `generic-${label}-start`,
        state: "running",
        lifecycleRevision: `backend:generic-${label}:1`,
        sessionId: SESSION_ID,
      }, harness.controller);
      dispatchAgentEvent({
        type: "process_event",
        entryType: "question",
        id: `generic-${label}-end`,
        lifecycleRevision: `backend:generic-${label}:1`,
        sessionId: SESSION_ID,
        ...terminal,
      }, harness.controller);

      const questions = getMessages().flatMap((message) => (
        message.process?.entries.filter((entry) => entry.type === "question") || []
      ));
      expect(harness.pendingUIResponseRef.current).toBeNull();
      expect(questions).toEqual([
        expect.objectContaining({ id: `generic-${label}-start`, state: expectedState }),
      ]);
      expect(questions.some((entry) => entry.id === `generic-${label}-end`)).toBe(false);
      harness.controller.clearAllStreamWatchdogs();
    },
  );

  it("does not let a delayed generic terminal close a newer question", () => {
    const harness = createHarness();
    for (const id of ["generic-old-question", "generic-new-question"]) {
      dispatchAgentEvent({
        type: "process_event",
        entryType: "question",
        id,
        state: "running",
        lifecycleRevision: "backend:generic-sequence:1",
        sessionId: SESSION_ID,
      }, harness.controller);
    }

    dispatchAgentEvent({
      type: "process_event",
      entryType: "question",
      id: "generic-old-question",
      state: "completed",
      lifecycleRevision: "backend:generic-sequence:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const questions = getMessages().flatMap((message) => (
      message.process?.entries.filter((entry) => entry.type === "question") || []
    ));
    expect(harness.pendingUIResponseRef.current?.requestId).toBe("generic-new-question");
    expect(questions.find((entry) => entry.id === "generic-old-question")?.state).toBe("completed");
    expect(questions.find((entry) => entry.id === "generic-new-question")?.state).toBe("running");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("correlates direct questions with default terminal events without consuming a newer question", () => {
    const harness = createHarness();
    for (const id of ["direct-old-question", "direct-new-question"]) {
      dispatchAgentEvent({
        type: "ask_user_question",
        id,
        question: "Continue?",
        lifecycleRevision: "backend:direct-sequence:1",
        sessionId: SESSION_ID,
      }, harness.controller);
    }

    dispatchAgentEvent({
      type: "legacy_question",
      mode: "question",
      id: "direct-old-question",
      state: "completed",
      lifecycleRevision: "backend:direct-sequence:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(harness.pendingUIResponseRef.current?.requestId).toBe("direct-new-question");

    dispatchAgentEvent({
      type: "legacy_question",
      mode: "question",
      id: "direct-new-terminal-id",
      state: "completed",
      lifecycleRevision: "backend:direct-sequence:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const questions = getMessages().flatMap((message) => (
      message.process?.entries.filter((entry) => entry.type === "question") || []
    ));
    expect(harness.pendingUIResponseRef.current).toBeNull();
    expect(questions.find((entry) => entry.id === "direct-old-question")?.state).toBe("completed");
    expect(questions.find((entry) => entry.id === "direct-new-question")?.state).toBe("completed");
    expect(questions.some((entry) => entry.id === "direct-new-terminal-id")).toBe(false);
    harness.controller.clearAllStreamWatchdogs();
  });

  it("does not consume a newer direct question when the old terminal crosses a user-response boundary", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "ask_user_question",
      id: "question-before-answer",
      question: "First?",
      lifecycleRevision: "backend:cross-boundary:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    harness.pendingUIResponseRef.current = null;
    useChatStore.getState().finishLastAssistantProcess(Date.now(), "completed", SESSION_ID);
    resetSessionRuntimeAfterTurn(runtime);
    useChatStore.getState().addMessage({
      id: "question-answer",
      role: "user",
      content: "yes",
      timestamp: Date.now(),
    }, SESSION_ID);

    dispatchAgentEvent({
      type: "ask_user_question",
      id: "question-after-answer",
      question: "Second?",
      lifecycleRevision: "backend:cross-boundary:1",
      sessionId: SESSION_ID,
    }, harness.controller);
    dispatchAgentEvent({
      type: "legacy_question",
      mode: "question",
      id: "question-before-answer",
      state: "completed",
      lifecycleRevision: "backend:cross-boundary:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.pendingUIResponseRef.current?.requestId).toBe("question-after-answer");
    const questions = getMessages().flatMap((message) => (
      message.process?.entries.filter((entry) => entry.type === "question") || []
    ));
    expect(questions.find((entry) => entry.id === "question-after-answer")?.state).toBe("running");
    harness.controller.clearAllStreamWatchdogs();
  });

  it("clears pending UI and marks a failed question tool terminal", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "tool_start",
      toolKind: "question",
      toolCallId: "question-tool-1",
      id: "request-1",
      title: "是否继续",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(harness.pendingUIResponseRef.current).not.toBeNull();

    dispatchAgentEvent({
      type: "tool_end",
      toolKind: "question",
      toolCallId: "question-tool-1",
      isError: true,
      errorText: "request cancelled",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.pendingUIResponseRef.current).toBeNull();
    const question = getMessages()
      .flatMap((message) => message.process?.entries || [])
      .find((entry) => entry.type === "question");
    expect(question?.state).toBe("error");
  });

  it("clears matching pending UI after a successful question tool ends", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "tool_start",
      toolKind: "question",
      toolCallId: "question-tool-success",
      id: "request-success",
      sessionId: SESSION_ID,
    }, harness.controller);
    expect(harness.pendingUIResponseRef.current).not.toBeNull();

    dispatchAgentEvent({
      type: "tool_end",
      toolKind: "question",
      toolCallId: "question-tool-success",
      sessionId: SESSION_ID,
    }, harness.controller);

    expect(harness.pendingUIResponseRef.current).toBeNull();
    const question = getMessages()
      .flatMap((message) => message.process?.entries || [])
      .find((entry) => entry.type === "question");
    expect(question?.state).toBe("completed");
  });

  it("settles a question tool when its end changes id and omits toolKind", () => {
    const harness = createHarness();
    dispatchAgentEvent({
      type: "tool_start",
      toolKind: "question",
      toolCallId: "question-kindless-start",
      requestId: "question-kindless-request",
      lifecycleRevision: "backend:question-kindless:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    dispatchAgentEvent({
      type: "tool_end",
      toolCallId: "question-kindless-end",
      lifecycleRevision: "backend:question-kindless:1",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    const questions = getMessages().flatMap((message) => (
      message.process?.entries.filter((entry) => entry.type === "question") || []
    ));
    expect(harness.pendingUIResponseRef.current).toBeNull();
    expect(questions).toEqual([expect.objectContaining({ state: "completed" })]);
    expect(runtime.activeToolEntry).toEqual({});
    expect(runtime.activeToolKind).toEqual({});
    harness.controller.clearAllStreamWatchdogs();
  });

  it.each(["read_file", "write_file"] as const)(
    "settles an active %s tool when its end changes id and omits toolKind",
    (toolKind) => {
      const harness = createHarness();
      const filePath = toolKind === "read_file" ? "src/read.ts" : "src/write.ts";
      dispatchAgentEvent({
        type: "tool_start",
        toolKind,
        toolCallId: `${toolKind}-kindless-start`,
        filePath,
        lifecycleRevision: `backend:${toolKind}-kindless:1`,
        sessionId: SESSION_ID,
      }, harness.controller);

      dispatchAgentEvent({
        type: "tool_end",
        toolCallId: `${toolKind}-kindless-end`,
        filePath,
        lifecycleRevision: `backend:${toolKind}-kindless:1`,
        sessionId: SESSION_ID,
      }, harness.controller);

      const runtime = harness.controller.getRuntime(SESSION_ID);
      const tools = getMessages().flatMap((message) => (
        message.process?.entries.filter((entry) => entry.type === "tool") || []
      ));
      expect(tools).toEqual([
        expect.objectContaining({ state: "completed", toolKind }),
      ]);
      expect(tools[0].files).toEqual([
        expect.objectContaining({ file: filePath }),
      ]);
      expect(runtime.activeToolEntry).toEqual({});
      expect(runtime.activeToolFile).toEqual({});
      expect(runtime.activeToolKind).toEqual({});
      harness.controller.clearAllStreamWatchdogs();
    },
  );

  it("interrupts a stale pending question before a genuinely new stream_start", () => {
    const harness = createHarness();
    const chat = useChatStore.getState();
    chat.startAssistantProcess(100, SESSION_ID);
    chat.appendLastAssistantProcessEntry({
      id: "stale-question",
      timestamp: 101,
      type: "question",
      title: "等待回答",
      state: "running",
    }, SESSION_ID);
    harness.pendingUIResponseRef.current = {
      sessionId: SESSION_ID,
      requestId: "stale-question",
      entryId: "stale-question",
    };

    dispatchAgentEvent({ type: "stream_start", sessionId: SESSION_ID }, harness.controller);

    const processes = getMessages().filter((message) => message.process).map((message) => message.process!);
    expect(processes).toHaveLength(2);
    expect(processes[0].endedAt).toBeTypeOf("number");
    expect(processes[0].entries[0].state).toBe("interrupted");
    expect(processes[1].endedAt).toBeUndefined();
    expect(harness.pendingUIResponseRef.current).toBeNull();
  });
});

describe("stream watchdog backend reconciliation", () => {
  it.each([
    {
      label: "a direct question",
      event: { type: "ask_user_question", id: "first-question", question: "Continue?" },
    },
    {
      label: "a generic question",
      event: { type: "extension_event", mode: "question", id: "generic-question", question: "Continue?" },
    },
    {
      label: "a tool result whose start event was lost",
      event: { type: "tool_end", toolKind: "read_file", toolCallId: "first-tool-end", filePath: "README.md" },
    },
  ] satisfies Array<{ label: string; event: AgentEvent }>)(
    "opens and watches the turn when the first event is $label",
    ({ event }) => {
      const harness = createHarness();

      dispatchAgentEvent({
        ...event,
        lifecycleRevision: "plugin-backend:first-event",
        sessionId: SESSION_ID,
      }, harness.controller);

      const runtime = harness.controller.getRuntime(SESSION_ID);
      expect(runtime.processActive).toBe(true);
      expect(runtime.streamWatchdog).not.toBeNull();
      expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("running");
      expect(getMessages().some((message) => message.process)).toBe(true);
      harness.controller.clearAllStreamWatchdogs();
    },
  );

  it("arms the watchdog when a tool event is the first turn event", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: true });
    const harness = createHarness();

    dispatchAgentEvent({
      type: "tool_start",
      lifecycleRevision: "plugin-backend:1",
      toolKind: "read_file",
      toolCallId: "first-tool",
      filePath: "README.md",
      sessionId: SESSION_ID,
    }, harness.controller);

    const runtime = harness.controller.getRuntime(SESSION_ID);
    expect(runtime.processActive).toBe(true);
    expect(runtime.streamWatchdog).not.toBeNull();
    await vi.advanceTimersByTimeAsync(45_000);

    expect(agentGetSessionState).toHaveBeenCalledWith(SESSION_ID);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeTypeOf("number");
    expect(runtime.turnEventState).toBe("settled");
  });

  it("settles the turn when the backend confirms it is idle", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: true });
    const harness = createHarness();
    startRunningProcess(harness);

    harness.controller.refreshStreamWatchdog(SESSION_ID);
    await vi.advanceTimersByTimeAsync(45_000);

    expect(agentGetSessionState).toHaveBeenCalledTimes(1);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeTypeOf("number");
  });

  it("interrupts the turn when the backend no longer exists", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({
      success: false,
      idle: true,
      error: "No active agent",
    });
    const harness = createHarness();
    const runtime = startRunningProcess(harness);

    harness.controller.refreshStreamWatchdog(SESSION_ID);
    await vi.advanceTimersByTimeAsync(45_000);

    const process = getMessages().find((message) => message.process)?.process;
    expect(agentGetSessionState).toHaveBeenCalledTimes(1);
    expect(process?.endedAt).toBeTypeOf("number");
    expect(process?.entries[0].state).toBe("interrupted");
    expect(runtime.streamWatchdog).toBeNull();
    expect(useProjectStore.getState().agentStatuses[SESSION_ID]).toBe("error");
  });

  it("keeps waiting only when the backend is still busy", async () => {
    vi.useFakeTimers();
    agentGetSessionState.mockResolvedValue({ success: true, idle: false });
    const harness = createHarness();
    const runtime = startRunningProcess(harness);

    harness.controller.refreshStreamWatchdog(SESSION_ID);
    await vi.advanceTimersByTimeAsync(45_000);

    expect(agentGetSessionState).toHaveBeenCalledTimes(1);
    expect(getMessages().find((message) => message.process)?.process?.endedAt).toBeUndefined();
    expect(runtime.streamWatchdog).not.toBeNull();
    // 继续等待，但不再往处理过程里插「仍在运行」提示。
    expect(getMessages().flatMap((message) => message.process?.entries || [])
      .filter((entry) => entry.toolKind === "stream_idle_notice")).toHaveLength(0);
    harness.controller.clearAllStreamWatchdogs();
  });
});
