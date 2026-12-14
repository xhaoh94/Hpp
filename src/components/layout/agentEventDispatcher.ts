import { getAgentName } from "@/lib/agents";
import { confirmGuidanceResponse } from "@/lib/session-command-coordinator";
import { formatModelRequestFailure } from "@/i18n/text";
import {
  getSessionModel,
  getSessionContextUsage,
  saveSessionContextUsage,
} from "@/hooks/useDataPersistence";
import { useProjectStore } from "@/stores/project-store";
import {
  hasOpenAssistantProcessState,
  useChatStore,
  type AgentCommentary,
  type AgentProcessFile,
  type ChatMessage,
} from "@/stores/chat-store";
import type { AgentEvent } from "@/types";
import { isAgentTurnContinuationEvidence } from "@shared/agent-event-lifecycle";
import { resolveContextUsagePrecision } from "@shared/models";
import {
  activateSessionRuntimeTurn,
  compareAgentTurnRevisions,
  createProcessEntryId,
  getToolProcessFiles,
  isModelRequestFailureTitle,
  isPlanLikeProcessEvent,
  getPlanStepsSnapshotFromEvent,
  normalizeAgentTurnRevision,
  normalizeProcessEntryState,
  normalizeProcessEntryType,
  normalizeToolKind,
  stringifyProcessValue,
  truncateProcessDetail,
  type SessionRuntime,
} from "./agentEventUtils";
import {
  clearResolvedPendingQuestion,
  getQuestionEventId,
  handleDefaultQuestionEvent,
  handleDirectQuestionEvent,
  isPendingQuestionEvent,
  normalizeQuestionEventState,
  resolveTerminalQuestionEvent,
} from "./agentQuestionHandlers";
import {
  handleAgentDisconnectedEvent,
  handleCommentaryDeltaEvent,
  handleCommentaryEndEvent,
  handleDiffUpdateEvent,
  handleMessageStartEvent,
  handleStreamDeltaEvent,
  handleStreamEndEvent,
  handleStreamSnapshotEvent,
  handleStreamStartEvent,
  handleThinkingDeltaEvent,
} from "./agentStreamHandlers";
import {
  handleToolEndEvent,
  handleToolStartEvent,
} from "./agentToolHandlers";
import type { AgentEventRuntimeController } from "./agentEventTypes";
import { getSubagentProcessEntry } from "./subagentEvents";

const TURN_START_EVENT_TYPES = new Set(["turn_lifecycle", "message_start", "stream_start", "agent_start", "host_turn_started"]);
const TURN_TERMINAL_EVENT_TYPES = new Set([
  "stream_end",
  "agent_end",
  "agent_disconnected",
  "aborted",
  "turn_failed",
  "backend_idle",
]);
const TURN_ACTIVITY_EVENT_TYPES = new Set([
  "stream_delta",
  "stream_snapshot",
  "commentary_delta",
  "commentary_end",
  "thinking_delta",
  "thinking_end",
  "subagent_event",
  "user_ask_question",
  "ask_user_question",
  "ask_user",
  "tool_start",
  "tool_end",
  "diff_update",
  "plan_update",
  "process_event",
]);

const getLatestUserMessageId = (sessionId: string) => {
  const chatState = useChatStore.getState();
  const messages = chatState.sessionMessages[sessionId] || (
    chatState.activeSessionId === sessionId ? chatState.messages : []
  );
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return messages[index].id;
  }
  return null;
};

/**
 * 后台事件（plan_update / subagent_event）只更新既有消息，不应因为主回合已
 * settled、revision 已归档而被门禁丢掉。
 */
const isBackgroundStateEvent = (event: AgentEvent) => (
  event.background === true
  && (event.type === "plan_update" || event.type === "subagent_event")
);

/** 该条目是否已经在历史消息里（后台事件要原地更新，不能另开一条助手消息）。 */
const hasAssistantProcessEntry = (sessionId: string, entryId: string) => {
  const chatState = useChatStore.getState();
  const messages = chatState.sessionMessages[sessionId] || (
    chatState.activeSessionId === sessionId ? chatState.messages : []
  );
  return messages.some((message) => (
    Array.isArray(message.process?.entries)
    && message.process!.entries.some((entry) => entry.id === entryId)
  ));
};

/**
 * 渲染层是否还有「看得见」的轮次痕迹（未结束的处理过程、进行中的压缩、
 * running 状态）。用于区分「真的有关掉一个轮次」和「后端空闲断开时顺手
 * 上报的一个终止事件」。
 */
const hasVisibleSessionTurnState = (sessionId: string) => {
  const chatState = useChatStore.getState();
  const messages = chatState.sessionMessages[sessionId] || (
    chatState.activeSessionId === sessionId ? chatState.messages : []
  );
  return messages.some(hasOpenAssistantProcessState) ||
    chatState.compactingSessions[sessionId] === true ||
    useProjectStore.getState().agentStatuses[sessionId] === "running";
};

const getEventTurnRevision = (event: AgentEvent) => normalizeAgentTurnRevision(
  event.lifecycleRevision ?? event.turnRevision,
);

const isQuestionLikeEvent = (event: AgentEvent) =>
  normalizeToolKind(event.mode || event.entryType || event.kind || event.toolKind) === "question";

const isTurnScopedEvent = (event: AgentEvent) =>
  TURN_START_EVENT_TYPES.has(event.type) ||
  TURN_TERMINAL_EVENT_TYPES.has(event.type) ||
  TURN_ACTIVITY_EVENT_TYPES.has(event.type) ||
  isQuestionLikeEvent(event);

export function shouldAcceptTurnScopedAgentEvent(
  event: AgentEvent,
  sessionId: string,
  runtime: SessionRuntime,
) {
  const revision = getEventTurnRevision(event);
  if (TURN_START_EVENT_TYPES.has(event.type)) {
    return activateSessionRuntimeTurn(runtime, {
      revision,
      userMessageId: typeof event.clientUserMessageId === "string"
        ? event.clientUserMessageId
        : getLatestUserMessageId(sessionId),
    });
  }

  const isTerminal = TURN_TERMINAL_EVENT_TYPES.has(event.type);
  const isActivity = TURN_ACTIVITY_EVENT_TYPES.has(event.type) || isQuestionLikeEvent(event);
  if (!isTerminal && !isActivity) return true;

  // 后端在没有轮次的空闲态也会上报终止事件：worker 进程退出、插件宿主重启
  // 都会发 agent_disconnected。这类事件既没有 lifecycle revision，也没有
  // clientUserMessageId，放行会把 runtime 从 initial/idle 直接推到 active，
  // 收尾时再凭空建出一条「处理耗时 0s / 未收到响应结束事件」的空消息。
  // 只有渲染层确实还有可见轮次（残留的处理过程、压缩、running 状态）时，
  // 这种无身份终止事件才可信，用来兜住「runtime 状态丢失但界面还开着」的场景。
  const hasTurnIdentity = !!revision || (
    typeof event.clientUserMessageId === "string" && event.clientUserMessageId.trim() !== ""
  );
  if (
    isTerminal &&
    !hasTurnIdentity &&
    runtime.turnEventState !== "active" &&
    !runtime.processActive &&
    !hasVisibleSessionTurnState(sessionId)
  ) {
    // 保留一条日志：界面上不再显示中断错误，排查「后端为何空闲时掉线」时
    // 需要靠它定位是哪个后端、哪个进程退出。
    console.warn("[agent] 忽略无轮次的终止事件", {
      sessionId,
      type: event.type,
      detail: typeof event.detail === "string" ? event.detail : undefined,
    });
    return false;
  }

  // Once a turn has reached a terminal state, unscoped events are ambiguous
  // and must not reopen it. A host-stamped new revision is authoritative and
  // still lets adapters that omit stream_start recover on their next turn.
  if (runtime.turnEventState === "settled" && !revision) return false;
  return activateSessionRuntimeTurn(runtime, {
    revision,
    userMessageId: typeof event.clientUserMessageId === "string" ? event.clientUserMessageId : null,
  });
}

export function shouldAcceptContextCompactionEvent(event: AgentEvent, runtime: SessionRuntime) {
  const eventId = typeof event.id === "string" && event.id.trim() ? event.id.trim() : null;
  const phase = event.phase === "started" || event.phase === "interrupted" || event.phase === "failed"
    ? event.phase
    : "completed";
  if (phase === "started") {
    if (eventId && (runtime.settledCompactionEventIds || []).includes(eventId)) return false;
    return runtime.turnEventState !== "settled" || runtime.turnTerminalReason === "completed";
  }
  if (runtime.activeCompactionId) return true;
  if (eventId && (runtime.settledCompactionEventIds || []).includes(eventId)) return false;
  return runtime.turnEventState !== "settled" || runtime.turnTerminalReason === "completed";
}

const parseHistoryCommentary = (value: unknown, fallbackTimestamp: number): AgentCommentary[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const commentary = item as Record<string, unknown>;
    const content = typeof commentary.content === "string"
      ? commentary.content
      : typeof commentary.message === "string"
        ? commentary.message
        : "";
    if (!content.trim()) return [];
    const timestamp = typeof commentary.timestamp === "number" && Number.isFinite(commentary.timestamp)
      ? commentary.timestamp
      : fallbackTimestamp;
    const id = typeof commentary.id === "string" && commentary.id.trim()
      ? commentary.id
      : typeof commentary.itemId === "string" && commentary.itemId.trim()
        ? commentary.itemId
        : `history-commentary-${fallbackTimestamp}-${index}`;
    return [{ id, content, timestamp, isStreaming: false }];
  });
};

export const parseHistorySnapshotMessages = (value: unknown): ChatMessage[] => {
  if (!Array.isArray(value)) return [];
  const messages: ChatMessage[] = [];
  let pendingCommentary: AgentCommentary[] = [];
  const flushPendingCommentary = () => {
    if (pendingCommentary.length === 0) return;
    messages.push({
      id: `history-commentary-message-${pendingCommentary[0].id}`,
      role: "assistant",
      content: "",
      timestamp: pendingCommentary[0].timestamp,
      commentary: pendingCommentary,
    });
    pendingCommentary = [];
  };

  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const message = item as Record<string, unknown>;
    const role = message.role;
    const timestamp = message.timestamp;
    if (
      typeof message.id !== "string" ||
      (role !== "user" && role !== "assistant" && role !== "system") ||
      typeof message.content !== "string" ||
      typeof timestamp !== "number" ||
      !Number.isFinite(timestamp)
    ) {
      continue;
    }

    if (message.phase === "commentary") {
      if (message.content.trim()) {
        pendingCommentary.push({
          id: typeof message.itemId === "string" && message.itemId.trim() ? message.itemId : message.id,
          content: message.content,
          timestamp,
          isStreaming: false,
        });
      }
      continue;
    }

    if (role !== "assistant") flushPendingCommentary();
    const directCommentary = role === "assistant"
      ? parseHistoryCommentary(message.commentary, timestamp)
      : [];
    const commentary = role === "assistant"
      ? [...pendingCommentary, ...directCommentary]
      : [];
    if (role === "assistant") pendingCommentary = [];
    messages.push({
      id: message.id,
      role,
      content: message.content,
      timestamp,
      nativeTurnId: typeof message.nativeTurnId === "string" ? message.nativeTurnId : undefined,
      commentary: commentary.length > 0 ? commentary : undefined,
    });
  }
  flushPendingCommentary();
  return messages;
};

export const mergeHistoryCommentary = (
  existingMessages: ChatMessage[],
  recoveredMessages: ChatMessage[],
): ChatMessage[] => {
  const recoveredByTurn = new Map(
    recoveredMessages
      .filter((message) => message.role === "assistant" && message.nativeTurnId && message.commentary?.length)
      .map((message) => [message.nativeTurnId!, message.commentary!] as const),
  );
  if (recoveredByTurn.size === 0) return existingMessages;

  let changed = false;
  const merged = existingMessages.map((message) => {
    if (message.role !== "assistant" || !message.nativeTurnId) return message;
    const recovered = recoveredByTurn.get(message.nativeTurnId);
    if (!recovered?.length) return message;

    const commentary = [...(message.commentary || [])];
    const seenIds = new Set(commentary.map((item) => item.id));
    const remainingContentMatches = new Map<string, number>();
    for (const item of commentary) {
      const key = item.content.trim();
      remainingContentMatches.set(key, (remainingContentMatches.get(key) || 0) + 1);
    }
    let messageChanged = false;
    for (const item of recovered) {
      const contentKey = item.content.trim();
      const matchingContentCount = remainingContentMatches.get(contentKey) || 0;
      if (seenIds.has(item.id) || matchingContentCount > 0) {
        if (matchingContentCount > 0) {
          remainingContentMatches.set(contentKey, matchingContentCount - 1);
        }
        continue;
      }
      commentary.push({ ...item, isStreaming: false });
      seenIds.add(item.id);
      messageChanged = true;
    }
    if (!messageChanged) return message;
    changed = true;
    commentary.sort((left, right) => left.timestamp - right.timestamp);
    return { ...message, commentary };
  });

  const existingAssistantTurns = new Set(
    existingMessages
      .filter((message) => message.role === "assistant" && message.nativeTurnId)
      .map((message) => message.nativeTurnId!),
  );
  for (const recovered of recoveredMessages) {
    if (
      recovered.role !== "assistant" ||
      recovered.content.trim() ||
      !recovered.nativeTurnId ||
      !recovered.commentary?.length ||
      existingAssistantTurns.has(recovered.nativeTurnId)
    ) {
      continue;
    }
    let insertAfter = -1;
    for (let index = merged.length - 1; index >= 0; index -= 1) {
      if (merged[index].nativeTurnId === recovered.nativeTurnId) {
        insertAfter = index;
        break;
      }
    }
    if (insertAfter < 0) continue;
    merged.splice(insertAfter + 1, 0, recovered);
    existingAssistantTurns.add(recovered.nativeTurnId);
    changed = true;
  }

  return changed ? merged : existingMessages;
};

export function dispatchAgentEvent(event: AgentEvent, controller: AgentEventRuntimeController) {
  const handlerContext = controller;
  const {
    appendContextCompactionDivider,
    appendOrRefreshAlreadyRunningNotice,
    appendProcessEntry,
    cancelAgentEndGrace,
    discardRuntime,
    ensureAssistantContinuation,
    finishAbortedTurn,
    finishAssistantProcessText,
    finishManualAbort,
    finishThinkingEntry,
    getPendingUIFromEvent,
    getRuntime,
    isOpenProjectSession,
    recordProcessFiles,
    refreshStreamWatchdog,
    scheduleAgentEndGrace,
    setPendingUIResponse,
    updateInferredPlanSteps,
    updateProcessPlanSteps,
  } = controller;
  // Always read from store to avoid stale closure (useEffect deps=[])
  const currentSessionId = typeof event.sessionId === "string"
    ? event.sessionId
    : useProjectStore.getState().activeSessionId;
  if (!currentSessionId) return;
  if (!isOpenProjectSession(currentSessionId)) {
    discardRuntime(currentSessionId, event);
    return;
  }
  if (event.type === "guidance_response_started") {
    confirmGuidanceResponse(currentSessionId);
    return;
  }
  const runtime = getRuntime(currentSessionId);
  const eventRevision = getEventTurnRevision(event);
  const eventUserMessageId = typeof event.clientUserMessageId === "string" && event.clientUserMessageId.trim()
    ? event.clientUserMessageId.trim()
    : null;
  if (
    event.type !== "context_compaction" &&
    isTurnScopedEvent(event) &&
    runtime.turnEventState === "active" &&
    eventRevision &&
    runtime.activeTurnRevision &&
    eventRevision !== runtime.activeTurnRevision &&
    compareAgentTurnRevisions(eventRevision, runtime.activeTurnRevision) !== -1 &&
    eventUserMessageId &&
    eventUserMessageId === getLatestUserMessageId(currentSessionId) &&
    runtime.activeTurnUserMessageId &&
    eventUserMessageId !== runtime.activeTurnUserMessageId
  ) {
    // A new host-stamped send is authoritative. If store reconciliation has
    // already closed a stale renderer turn (for example a send initiated by
    // the mobile client), close its in-memory runtime before accepting the new
    // revision instead of treating the new start as an "already running" retry.
    finishAbortedTurn(currentSessionId);
  }
  if (event.type === "context_compaction") {
    if (!shouldAcceptContextCompactionEvent(event, runtime)) return;
  } else if (!isBackgroundStateEvent(event) && !shouldAcceptTurnScopedAgentEvent(event, currentSessionId, runtime)) {
    // 后台事件有独立生命周期：它们只更新既有消息，不新开回合。主回合已经
    // settled、revision 被归档后，不能因为门禁把这些状态更新丢掉。
    return;
  }
  if (
    runtime.manualAbortRequested &&
    event.type !== "aborted" &&
    event.type !== "agent_disconnected" &&
    event.type !== "agent_end"
  ) {
    return;
  }
  const turnContinuationEvidence = isAgentTurnContinuationEvidence(event);
  const authoritativeTerminal = TURN_TERMINAL_EVENT_TYPES.has(event.type)
    && event.type !== "agent_end";
  const compactionStarted = event.type === "context_compaction" && event.phase === "started";
  if (turnContinuationEvidence || authoritativeTerminal || compactionStarted) {
    // Only real turn activity can invalidate an agent_end reconciliation.
    // Model/config/metadata notifications may arrive concurrently but do not
    // mean the Agent resumed; cancelling here would postpone settlement until
    // the 45-second watchdog.
    cancelAgentEndGrace(currentSessionId);
  }
  if (
    turnContinuationEvidence &&
    event.type !== "message_start" &&
    event.type !== "stream_start" &&
    event.type !== "stream_snapshot" &&
    event.type !== "stream_end"
  ) {
    refreshStreamWatchdog(currentSessionId);
  }
  switch (event.type) {
    case "message_start":
      handleMessageStartEvent(event, currentSessionId, runtime, handlerContext);
      break;
    case "stream_start":
      handleStreamStartEvent(currentSessionId, runtime, handlerContext);
      break;
    case "stream_delta":
      handleStreamDeltaEvent(event, currentSessionId, handlerContext);
      break;
    case "commentary_delta":
      handleCommentaryDeltaEvent(event, currentSessionId, handlerContext);
      break;
    case "commentary_end":
      handleCommentaryEndEvent(event, currentSessionId, handlerContext);
      break;
    case "stream_snapshot":
      handleStreamSnapshotEvent(event, currentSessionId, handlerContext);
      break;
    case "thinking_delta":
      handleThinkingDeltaEvent(event, currentSessionId, handlerContext);
      break;
    case "thinking_end":
      finishThinkingEntry(currentSessionId);
      break;
    case "host_turn_started": {
      // 后台任务完成后宿主自动拉起的回合：没有用户消息，先建一条助手消息，
      // 在最前面插入系统提示，让用户知道这是自动继续而不是凭空输出。
      ensureAssistantContinuation(currentSessionId);
      const taskIds = Array.isArray(event.taskIds)
        ? event.taskIds.map((value) => String(value || "")).filter(Boolean)
        : [];
      // 宿主回合是这些后台任务已经结束的直接信号。终态事件可能因为
      // 回合切换而没落到子任务项上；这里按 taskId 再归并一次，
      // 否则胶囊会在汇总已经出来后继续显示「后台任务运行中」。
      if (taskIds.length > 0) {
        useChatStore.getState().settleBackgroundSubagents(undefined, taskIds.map((taskId) => ({
          id: taskId,
          label: "",
          taskId,
          status: "completed" as const,
          background: true,
          completedAt: Date.now(),
        })), currentSessionId);
      }
      appendProcessEntry(currentSessionId, {
        id: `host-turn-${String(event.id || "started")}`,
        type: "status",
        title: "后台任务已完成，Agent 自动继续",
        detail: taskIds.length > 0 ? `任务：${taskIds.join("、")}` : undefined,
        timestamp: Date.now(),
        state: "completed",
      });
      break;
    }
    case "subagent_event": {
      const draft = getSubagentProcessEntry(event);
      // 终态后台事件先做一次全量归并：宿主回合切换、条目封口后，
      // updateLastAssistantProcessEntry 可能匹配不到原条目，
      // 不归并就会留下永远 running 的子任务，监视窗胶囊不消失。
      if (event.background === true && draft.state !== "running" && draft.subagents?.length) {
        useChatStore.getState().settleBackgroundSubagents(
          draft.id,
          draft.subagents,
          currentSessionId,
        );
      }
      // 后台子任务在派发它的工具调用返回后仍会持续上报。此时不能
      // ensureAssistantContinuation —— 那会为每条进度新建一条助手消息
      // （空气泡），也会让完成通知重复出现。原地更新原来的 process entry，
      // 监视窗和已完成的历史记录都能继续工作。
      if (event.background === true) {
        if (draft.id && hasAssistantProcessEntry(currentSessionId, draft.id)) {
          useChatStore.getState().updateLastAssistantProcessEntry(draft.id, {
            title: draft.title,
            detail: draft.detail,
            prompt: draft.prompt,
            state: draft.state,
            ...(draft.phase ? { phase: draft.phase } : {}),
            ...(draft.timestamp !== undefined ? { timestamp: draft.timestamp } : {}),
            ...(draft.startedAt !== undefined ? { startedAt: draft.startedAt } : {}),
            ...(draft.completedAt !== undefined ? { completedAt: draft.completedAt } : {}),
            ...(draft.subagents ? { subagents: draft.subagents } : {}),
          }, currentSessionId);
          break;
        }
        // 条目不存在说明这个会话的 process 历史已经丢了；只有在当前已有
        // 活跃回合时才补一条，避免空闲态凭空造消息。
        if (!runtime.processActive && !runtime.streamStarted) break;
      }
      updateInferredPlanSteps(currentSessionId, "operate");
      ensureAssistantContinuation(currentSessionId);
      finishAssistantProcessText(currentSessionId);
      finishThinkingEntry(currentSessionId);
      appendProcessEntry(currentSessionId, draft);
      break;
    }
    case "user_ask_question":
    case "ask_user_question":
    case "ask_user":
      handleDirectQuestionEvent(event, currentSessionId, handlerContext);
      break;
    case "stream_end":
      handleStreamEndEvent(event, currentSessionId, runtime, handlerContext);
      break;
    case "agent_end":
      // Some backends emit agent_end between automatic retries. Reconcile the
      // backend's generic idle state after a short grace period so a real final
      // end cannot leave the renderer process open when stream_end is missing.
      scheduleAgentEndGrace(currentSessionId);
      break;
    case "token_usage":
      {
        const inputTokens = Number(event.inputTokens) || 0;
        const outputTokens = Number(event.outputTokens) || 0;
        const cacheInputTokens = Number(event.cacheInputTokens) || 0;
        const contextTokens = Number(event.contextTokens);
        const contextWindow = Number(event.contextWindow);
        const chat = useChatStore.getState();
        // 各后端把最近一次请求携带的输入上下文统一映射到 contextTokens。
        // 精度由后端自己声明：专用接口=exact，官方上报=official，借位请求计数=estimated。
        const usedTokens = Number.isFinite(contextTokens) && contextTokens > 0
          ? contextTokens
          : inputTokens > 0
            ? inputTokens
            : 0;
        const usageModel = chat.activeSessionId === currentSessionId
          ? chat.currentModel
          : getSessionModel(currentSessionId);
        if (inputTokens > 0 || outputTokens > 0) {
          chat.addAssistantTokenUsage(
            inputTokens,
            outputTokens,
            cacheInputTokens,
            currentSessionId,
            usageModel,
          );
        }
        const breakdown = Array.isArray(event.contextBreakdown)
          ? event.contextBreakdown.flatMap((entry) => {
              const item = entry as { id?: unknown; label?: unknown; tokens?: unknown };
              const id = typeof item?.id === "string" ? item.id : "";
              const label = typeof item?.label === "string" ? item.label : "";
              const tokens = Number(item?.tokens);
              return id && label && Number.isFinite(tokens) && tokens > 0 ? [{ id, label, tokens }] : [];
            })
          : undefined;
        // 分母优先取模型目录里的窗口（Hpp 已用 models.dev 统一过），后端事件里的
        // 数值只做兜底：四家口径不同，同一个模型在不同插件里会算出不同比例。
        const resolvedWindow = usageModel?.contextWindow
          || (Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined);
        // 压缩（摘要）请求自己的用量：照常计入上面的 Token 统计，
        // 但它的输入是压缩前的整段历史，不能当成压缩后的上下文占用，
        // 否则圆环会停在压缩前的大小，看起来像「压缩没生效」。
        if (event.compaction !== true && (usedTokens > 0 || resolvedWindow)) {
          const previousUsage = useChatStore.getState().contextUsageBySession[currentSessionId];
          // 只报窗口、不报用量的事件（切模型或后端重建后很常见）不能把已有读数
          // 抹成空：同一个模型的上一次读数仍然有效，等真正的用量事件再覆盖。
          const canInherit = previousUsage
            && (!previousUsage.model || !usageModel
              || (previousUsage.model.provider === usageModel.provider
                && previousUsage.model.id === usageModel.id));
          const effectiveUsedTokens = usedTokens > 0
            ? usedTokens
            : canInherit
              ? previousUsage.usedTokens
              : undefined;
          const nextUsage = {
            contextWindow: resolvedWindow,
            usedTokens: effectiveUsedTokens,
            remainingTokens: resolvedWindow && effectiveUsedTokens !== undefined
              ? Math.max(0, resolvedWindow - effectiveUsedTokens)
              : undefined,
            usageRatio: resolvedWindow && effectiveUsedTokens !== undefined
              ? Math.min(1, effectiveUsedTokens / resolvedWindow)
              : undefined,
            source: usedTokens > 0
              ? resolveContextUsagePrecision(event)
              : previousUsage?.source ?? resolveContextUsagePrecision(event),
            ...(breakdown && breakdown.length > 0
              ? { breakdown }
              : canInherit && previousUsage?.breakdown?.length
                ? { breakdown: previousUsage.breakdown }
                : {}),
            model: usageModel
              ? { provider: usageModel.provider, id: usageModel.id }
              : previousUsage?.model,
            // 读数没更新时保留原来的时间，避免看起来刚刚上报过。
            updatedAt: usedTokens > 0 ? Date.now() : previousUsage?.updatedAt ?? Date.now(),
          };
          chat.setSessionContextUsage(currentSessionId, nextUsage);
          // 事件流重启后不会重放，因此同步落盘，供下次启动直接显示。
          saveSessionContextUsage(currentSessionId, nextUsage);
        }
      }
      break;
    case "agent_disconnected":
      if (runtime.manualAbortRequested) {
        finishManualAbort(currentSessionId);
        break;
      }
      handleAgentDisconnectedEvent(currentSessionId, runtime, handlerContext);
      break;
    case "aborted":
      finishAbortedTurn(currentSessionId);
      break;
    case "turn_failed":
      finishAbortedTurn(currentSessionId);
      break;
    case "backend_idle":
      controller.finishIdleBackendTurn(currentSessionId);
      break;
    case "tool_start":
      handleToolStartEvent(event, currentSessionId, runtime, handlerContext);
      break;
    case "tool_end":
      handleToolEndEvent(event, currentSessionId, runtime, handlerContext);
      break;
    case "diff_update":
      handleDiffUpdateEvent(event, currentSessionId, handlerContext);
      break;
    case "context_compaction":
      // 压缩成功或失败后，压缩前的上下文占用都不再可靠；
      // 暂时只显示当前模型窗口，等待下一次请求重新上报用量。
      if (event.phase !== "started") {
        // Zustand 会同步通知远程桥接，必须先清掉它读取的持久化缓存。
        saveSessionContextUsage(currentSessionId, null);
        useChatStore.getState().clearSessionContextUsage(currentSessionId);
      }
      appendContextCompactionDivider(
        currentSessionId,
        typeof event.id === "string" ? event.id : undefined,
        event.phase === "started" || event.phase === "interrupted" || event.phase === "failed"
          ? event.phase
          : "completed",
        typeof event.postTurn === "boolean" ? event.postTurn : undefined,
        // 失败原因（后端放在 detail / error 里）：不传的话分隔条只剩一句
        // 「上下文压缩失败」，和自动压缩那条带原因的提示对不上。
        typeof event.detail === "string"
          ? event.detail.trim().slice(0, 240)
          : typeof event.error === "string"
            ? event.error.trim().slice(0, 240)
            : undefined,
      );
      break;
    case "auto_compaction_failed":
      // 自动压缩是静默发生的：失败必须留一条可见记录，否则用户只会看到
      // 上下文一直涨，却不知道为什么没压。
      appendContextCompactionDivider(
        currentSessionId,
        undefined,
        "failed",
        undefined,
        typeof event.message === "string" ? event.message.trim().slice(0, 240) : undefined,
      );
      break;
    case "turn_metadata":
      {
        const nativeTurnId = typeof event.nativeTurnId === "string"
          ? event.nativeTurnId
          : typeof event.turnId === "string"
            ? event.turnId
            : "";
        const clientUserMessageId = typeof event.clientUserMessageId === "string" ? event.clientUserMessageId : "";
        if (nativeTurnId && clientUserMessageId) {
          useChatStore.getState().setNativeTurnIdForTurn(clientUserMessageId, nativeTurnId, currentSessionId);
        }
      }
      break;
    case "plan_update":
      {
        const steps = getPlanStepsSnapshotFromEvent(event);
        if (steps === null) break;
        // 后台任务在主回合结束后也会更新计划。此时只更新既有消息上的计划，
        // 不 ensureAssistantContinuation：否则每条 plan_update 都会新建一条
        // 只有计划条的空气泡，并多触发一次完成通知。
        if (event.background === true) {
          const backgroundRuntime = getRuntime(currentSessionId);
          if (!backgroundRuntime.processActive && !backgroundRuntime.streamStarted) {
            updateProcessPlanSteps(currentSessionId, steps, true, { createIfMissing: false });
            break;
          }
        }
        ensureAssistantContinuation(currentSessionId);
        finishAssistantProcessText(currentSessionId);
        finishThinkingEntry(currentSessionId);
        // 显式空 steps 表示清空计划，也要写入。
        updateProcessPlanSteps(currentSessionId, steps, true);
      }
      break;
    case "process_event":
      const eventType = normalizeProcessEntryType(event.entryType || event.kind || event.mode || event.toolName || event.name);
      const eventTitle = String(event.title || "Agent 事件");
      const rawProcessToolKind = typeof event.toolKind === "string" ? event.toolKind.trim() : "";
      const isGuidanceEvent = rawProcessToolKind === "guidance_message" || rawProcessToolKind === "guidance";
      const eventDetail = event.detail
        ? (isGuidanceEvent ? stringifyProcessValue(event.detail) : truncateProcessDetail(stringifyProcessValue(event.detail)))
        : undefined;
      const eventState = eventType === "question"
        ? normalizeQuestionEventState(event)
        : normalizeProcessEntryState(event.state);
      const eventCommand = typeof event.command === "string" ? event.command : undefined;
      const processToolKind = isGuidanceEvent
        ? rawProcessToolKind
        : eventType === "tool"
        ? (normalizeToolKind(event.toolKind) === "unknown" && eventCommand
            ? "run_command"
            : normalizeToolKind(event.toolKind))
        : undefined;
      if (isPlanLikeProcessEvent(event)) {
        const steps = getPlanStepsSnapshotFromEvent(event);
        if (steps !== null) {
          ensureAssistantContinuation(currentSessionId);
          finishAssistantProcessText(currentSessionId);
          finishThinkingEntry(currentSessionId);
          updateProcessPlanSteps(currentSessionId, steps, true);
          break;
        }
      }
      if (
        (eventType === "error" || eventState === "error") &&
        event.reason === "already-running" &&
        (runtime.processActive || useProjectStore.getState().agentStatuses[currentSessionId] === "running")
      ) {
        if (!runtime.processActive) ensureAssistantContinuation(currentSessionId);
        appendOrRefreshAlreadyRunningNotice(currentSessionId);
        break;
      }
      if (eventType === "subagent") {
        ensureAssistantContinuation(currentSessionId);
        finishAssistantProcessText(currentSessionId);
        finishThinkingEntry(currentSessionId);
        updateInferredPlanSteps(currentSessionId, "operate");
        appendProcessEntry(currentSessionId, getSubagentProcessEntry(event));
        break;
      }
      ensureAssistantContinuation(currentSessionId);
      finishAssistantProcessText(currentSessionId);
      finishThinkingEntry(currentSessionId);
      if (eventType !== "question" && (eventType === "error" || eventState === "error")) {
        // A process/tool error is an entry-level failure, not an authoritative
        // turn terminal. Several agents can recover from a failed tool and
        // continue with more thinking, tools, or a final answer. The plugin
        // host will emit backend_idle when the backend really becomes idle;
        // explicit stream/abort/disconnect events remain terminal as well.
        if (eventType === "error" && eventState === "error" && isModelRequestFailureTitle(eventTitle)) {
          useChatStore.getState().appendLastAssistantContent(
            formatModelRequestFailure(eventDetail),
            currentSessionId,
          );
        }
        appendProcessEntry(currentSessionId, {
          id: typeof event.id === "string" ? event.id : undefined,
          type: "error",
          title: eventTitle,
          detail: eventDetail,
          state: "error",
          expanded: false,
        });
        break;
      }
      let questionEntryId: string | undefined;
      const questionIsPending = eventType === "question" && isPendingQuestionEvent(event);
      if (questionIsPending) {
        const eventQuestionId = getQuestionEventId(event);
        const pending = handlerContext.getPendingUIResponse(currentSessionId);
        const pendingMatches = !!pending && (
          !eventQuestionId || pending.requestId === eventQuestionId || pending.entryId === eventQuestionId
        );
        questionEntryId = (pendingMatches ? pending.entryId : undefined)
          || eventQuestionId
          || createProcessEntryId();
        setPendingUIResponse(getPendingUIFromEvent(event, currentSessionId, questionEntryId));
      } else if (eventType === "question") {
        const resolution = resolveTerminalQuestionEvent(event, currentSessionId, handlerContext);
        questionEntryId = resolution.entryId;
        if (resolution.pendingToClear) {
          clearResolvedPendingQuestion(currentSessionId, resolution.pendingToClear, handlerContext);
        }
      }
      const processEntryId = questionEntryId || getQuestionEventId(event);
      const processFiles = Array.isArray(event.files) ? getToolProcessFiles(event) : undefined;
      const changedProcessFiles = (processFiles || []).filter((file) =>
        file.action === "edited" ||
        file.action === "written" ||
        file.action === "modified" ||
        typeof file.additions === "number" ||
        typeof file.deletions === "number"
      );
      if (changedProcessFiles.length > 0) {
        recordProcessFiles(currentSessionId, changedProcessFiles, "modify");
      } else if (eventType === "tool" || eventType === "diff") {
        updateInferredPlanSteps(currentSessionId, eventType === "diff" ? "modify" : "operate");
      }

      let processedTitle = eventTitle;
      if (eventType === "tool" && !eventTitle.includes("运行") && !eventTitle.includes("已完成") && !eventTitle.includes("失败")) {
        processedTitle = `正在执行: ${eventTitle}`;
      } else if (eventType === "diff" && !eventTitle.includes("修改") && !eventTitle.includes("变更")) {
        processedTitle = `文件变更: ${eventTitle}`;
      } else if (eventType === "thinking" && !eventTitle.includes("思考")) {
        processedTitle = `思考: ${eventTitle}`;
      } else if (eventType === "question" && !eventTitle.includes("询问") && !eventTitle.includes("问题")) {
        processedTitle = `询问用户: ${eventTitle}`;
      }

      appendProcessEntry(currentSessionId, {
        id: processEntryId,
        type: eventType,
        kind: isGuidanceEvent ? "user_guidance" : undefined,
        title: processedTitle,
        detail: eventType === "question" ? undefined : eventDetail,
        files: processFiles,
        toolKind: processToolKind,
        command: eventCommand,
        // 模型写的命令意图（部分后端直接放在 process_event 上），优先于按命令推断。
        ...(typeof event.description === "string" ? { description: event.description } : {}),
        state: eventType === "question" ? eventState || "running" : eventState,
        expanded: false,
      });
      break;
    case "agent_ready":
      const agentName = getAgentName(String(event.agentId || controller.getActiveAgentId()));
      appendProcessEntry(currentSessionId, {
        type: "status",
        title: `${agentName} 已就绪，可以开始对话`,
        state: "completed",
      });
      // Models are fetched by the useEffect watching activeSessionId
      break;
    case "session_file_path":
      {
        const sessionFilePath = String(event.sessionFilePath || "");
        if (!sessionFilePath) break;
        const project = useProjectStore.getState().projects.find((p) =>
          p.sessions.some((session) => session.id === currentSessionId)
        );
        if (project) {
          useProjectStore.getState().setSessionFilePath(project.id, currentSessionId, sessionFilePath);
        }
      }
      break;
    case "history_snapshot":
      {
        const chatState = useChatStore.getState();
        const storedMessages = chatState.sessionMessages[currentSessionId] || [];
        const visibleMessages = chatState.activeSessionId === currentSessionId ? chatState.messages : [];
        const recoveredMessages = parseHistorySnapshotMessages(event.messages);
        if (recoveredMessages.length === 0) break;
        const existingMessages = visibleMessages.length > 0 ? visibleMessages : storedMessages;
        if (existingMessages.length === 0) {
          chatState.loadSessionMessages(currentSessionId, recoveredMessages);
          break;
        }
        const mergedMessages = mergeHistoryCommentary(existingMessages, recoveredMessages);
        if (mergedMessages !== existingMessages) {
          chatState.loadSessionMessages(currentSessionId, mergedMessages);
        }
      }
      break;
    default:
      if (handleDefaultQuestionEvent(event, currentSessionId, handlerContext)) break;
      break;
  }
}
