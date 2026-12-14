import { useCallback, useEffect, useRef, useState } from "react";
import { ensureSessionMessagesLoaded, getSessionContextUsage, getSessionModel, getSessionThinking, SESSION_CONFIG_UPDATED_EVENT } from "@/hooks/useDataPersistence";
import { executeRemoteSessionCommand } from "@/lib/remote-session-commands";
import { toRemoteContextUsage } from "@/lib/remote-context-usage";
import { resolveCompactionMode } from "@shared/context-compaction-threshold";
import {
  cacheContextCompactionThresholds,
  resolveSessionThreshold,
  subscribeCompactionPolicies,
  useCompactionThresholdStore,
} from "@/lib/context-compaction-threshold";
import { showFloatingToastMessage } from "@/lib/floating-toast";
import { relativeRemotePath } from "@/lib/project-file-path";
import { getChatMessagePreviewText } from "@/lib/chat-message-preview";

export { relativeRemotePath } from "@/lib/project-file-path";
import { useChatStore, isUserSpeechMessage, type ChatMessage, type QueuedMessage } from "@/stores/chat-store";
import { useAgentCatalogStore } from "@/stores/agent-catalog-store";
import { useProjectStore, type AgentStatus, type Project } from "@/stores/project-store";
import type { PendingUIResponse } from "@/components/layout/agentEventTypes";
import type { PendingUIResponses } from "@/components/layout/usePendingUIResponse";
import type {
  RemoteChatMessage,
  RemoteAgent,
  RemoteInteraction,
  RemoteProject,
  RemoteQueuedMessage,
  RemoteRendererPublish,
  RemoteSessionConfig,
} from "@/types";
import { normalizeAgentPermissionMode, type AgentPermissionMode } from "@shared/agent-permissions";
import {
  DEFAULT_OUTPUT_DETAIL_LEVEL,
  normalizeOutputDetailLevel,
  type OutputDetailLevel,
} from "@shared/output-detail";
import {
  getActiveAssistantTurnId,
  normalizeProcessForView,
  type ProcessTerminalViewState,
} from "@shared/process-view";
import {
  AGENT_SETTINGS_UPDATED_EVENT,
  GENERAL_SETTINGS_UPDATED_EVENT,
  type AgentSettingsUpdatedDetail,
  type GeneralSettingsUpdatedDetail,
} from "@/lib/app-events";

type UseRemoteBridgeOptions = {
  pendingInteractions: PendingUIResponses;
  getPendingInteraction: (sessionId: string) => PendingUIResponse;
  clearPendingInteraction: (sessionId: string) => void;
  abortSession: (sessionId: string) => Promise<boolean>;
  onInteractionResponsePrepared?: (sessionId: string) => void;
  onInteractionResponseAccepted?: (sessionId: string) => void;
  onInteractionResponseFailed?: (
    sessionId: string,
    pendingInteraction: Exclude<PendingUIResponse, null>,
  ) => void | Promise<void>;
};

export function sanitizeRemoteMessage(
  message: ChatMessage,
  projectPath: string,
  options: {
    turnRunning?: boolean;
    terminalState?: ProcessTerminalViewState;
  } = {},
): RemoteChatMessage {
  const turnRunning = options.turnRunning !== false;
  const fallbackProcessEndedAt = Math.max(
    message.timestamp,
    ...(message.commentary || []).map((item) => item.timestamp),
  );
  const process = message.process ? normalizeProcessForView(message.process, {
    running: turnRunning,
    terminalState: options.terminalState,
    fallbackEndedAt: fallbackProcessEndedAt,
  }) : undefined;
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    timestamp: message.timestamp,
    isStreaming: message.isStreaming === true ? turnRunning : message.isStreaming,
    systemType: message.systemType,
    compactionState: message.compactionState,
    modelChange: message.modelChange ? { ...message.modelChange } : undefined,
    modelLabel: message.modelLabel,
    modelProvider: message.modelProvider,
    modelId: message.modelId,
    tokenUsage: message.tokenUsage ? { ...message.tokenUsage } : undefined,
    nativeTurnId: message.nativeTurnId,
    commentary: message.commentary?.map((item) => ({
      id: item.id,
      content: item.content,
      timestamp: item.timestamp,
      isStreaming: item.isStreaming === true ? turnRunning : item.isStreaming,
    })),
    action: message.action ? { kind: message.action.kind, name: message.action.name } : undefined,
    composerDocument: message.composerDocument ? {
      version: message.composerDocument.version,
      nodes: message.composerDocument.nodes.map((node) => node.type === "image"
        ? { id: node.id, type: node.type, name: node.name, mimeType: node.mimeType }
        : node),
    } : undefined,
    sessionReferences: message.sessionReferences?.map((reference) => ({
      sourceSessionId: reference.sourceSessionId,
      sourceTitle: reference.sourceTitle,
    })),
    images: message.images
      ?.filter((image) => image.src.startsWith("data:image/"))
      .map(({ id, src, name }) => ({ id, src, name })),
    diffs: message.diffs?.map((diff) => ({
      ...diff,
      file: relativeRemotePath(diff.file, projectPath),
    })),
    process: process ? {
      startedAt: process.startedAt,
      endedAt: process.endedAt,
      planSteps: process.planSteps,
      planStepsSource: process.planStepsSource,
      changeSummary: process.changeSummary,
      entries: process.entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        kind: entry.kind,
        title: entry.title,
        toolKind: entry.toolKind,
        detail: entry.detail,
        prompt: entry.prompt,
        command: entry.command,
        exitCode: entry.exitCode,
        timestamp: entry.timestamp,
        state: entry.state,
        phase: entry.phase,
        action: entry.action,
        tool: entry.tool,
        activityKind: entry.activityKind,
        startedAt: entry.startedAt,
        completedAt: entry.completedAt,
        ...(entry.guidanceDocument ? {
          guidanceDocument: {
            version: entry.guidanceDocument.version,
            nodes: entry.guidanceDocument.nodes.map((node) => node.type === "image"
              ? { id: node.id, type: node.type, name: node.name, mimeType: node.mimeType }
              : node),
          },
        } : {}),
        ...(entry.guidanceImages?.length ? {
          guidanceImages: entry.guidanceImages
            .filter((image) => image.src.startsWith("data:image/"))
            .map(({ id, src, name }) => ({ id, src, name })),
        } : {}),
        files: entry.files?.map((file) => ({
          ...file,
          file: relativeRemotePath(file.file, projectPath),
        })),
        subagents: entry.subagents?.map((subagent) => ({
          id: subagent.id,
          label: subagent.label,
          status: subagent.status,
          model: subagent.model,
          path: subagent.path,
          message: subagent.message,
          prompt: subagent.prompt,
          ...(subagent.usage ? { usage: subagent.usage } : {}),
        })),
      })),
    } : undefined,
  };
}

export function sanitizeRemoteMessages(
  messages: ChatMessage[],
  projectPath: string,
  sessionStatus: AgentStatus,
) {
  const activeTurnId = getActiveAssistantTurnId(messages, sessionStatus === "running");
  const terminalState: ProcessTerminalViewState = sessionStatus === "error" ? "error" : "completed";
  return messages.map((message) => sanitizeRemoteMessage(message, projectPath, {
    turnRunning: message.id === activeTurnId,
    terminalState,
  }));
}

export function shouldPublishRemoteMessagesReplace(
  previous: ChatMessage[],
  next: ChatMessage[],
  sessionStatus: AgentStatus,
) {
  if (!canPublishMessageUpsert(previous, next)) return true;
  const sessionRunning = sessionStatus === "running";
  const previousActiveTurnId = getActiveAssistantTurnId(previous, sessionRunning);
  return previousActiveTurnId !== null &&
    previousActiveTurnId !== getActiveAssistantTurnId(next, sessionRunning);
}

export function getRemoteStatusSettlementUpdates(
  previousStatuses: Record<string, AgentStatus>,
  nextStatuses: Record<string, AgentStatus>,
  projects: Project[],
  sessionMessages: Record<string, ChatMessage[]>,
): RemoteMessagePublish[] {
  const updates: RemoteMessagePublish[] = [];
  for (const [sessionId, previousStatus] of Object.entries(previousStatuses)) {
    const project = getProjectForSession(projects, sessionId);
    if (previousStatus !== "running" || !project) continue;
    // Closing a session removes its explicit status while retaining it in the
    // catalog. Treat that missing value exactly like buildCatalog does: idle.
    const nextStatus = nextStatuses[sessionId] || "idle";
    if (nextStatus === "running") continue;
    updates.push({
      type: "session.messages.replace",
      sessionId,
      messages: sanitizeRemoteMessages(
        sessionMessages[sessionId] || [],
        project.path,
        nextStatus,
      ),
    });
  }
  return updates;
}

export function sanitizeQueue(queue: QueuedMessage[]): RemoteQueuedMessage[] {
  return queue.map((item) => ({
    id: item.id,
    sessionId: item.sessionId,
    editableContent: item.editableContent,
    displayContent: item.displayContent,
    status: item.status,
    createdAt: item.createdAt,
    error: item.error,
    action: item.action ? { kind: item.action.kind, name: item.action.name } : undefined,
    images: (item.editableDraft?.images || item.messageImages?.map((image) => ({
      ...image,
      mimeType: /^data:([^;,]+)[;,]/.exec(image.src)?.[1] || "image/png",
    })) || []).map((image) => ({
        id: image.id,
        name: image.name,
        src: image.src,
        mimeType: image.mimeType,
      })),
    sessionReferences: item.editableDraft?.sessionReferences.map((reference) => ({
      sourceSessionId: reference.sourceSessionId,
      sourceTitle: reference.sourceTitle,
    })) || item.sessionReferences,
    attachments: item.editableDraft ? [
      ...item.editableDraft.pendingFiles.map((file) => ({
        id: file.id,
        name: `${file.fileName}:${file.startLine}-${file.endLine}`,
        kind: "snippet" as const,
      })),
      ...item.editableDraft.pendingPathAttachments.map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        kind: attachment.kind,
      })),
    ] : undefined,
    composerDocument: item.composerDocument ? {
      version: item.composerDocument.version,
      nodes: item.composerDocument.nodes.map((node) => node.type === "image"
        ? { id: node.id, type: node.type, name: node.name, mimeType: node.mimeType }
        : node),
    } : undefined,
  }));
}

function getProjectForSession(projects: Project[], sessionId: string) {
  return projects.find((project) => project.sessions.some((session) => session.id === sessionId));
}

export function buildSessionConfig(
  sessionId: string,
  planModeEnabled: boolean,
  permissionMode: AgentPermissionMode,
  outputDetailLevel: OutputDetailLevel = DEFAULT_OUTPUT_DETAIL_LEVEL,
): RemoteSessionConfig {
  const chatState = useChatStore.getState();
  const isActiveSession = chatState.activeSessionId === sessionId;
  const model = isActiveSession ? chatState.currentModel : getSessionModel(sessionId);
  const contextUsage = toRemoteContextUsage(
    chatState.contextUsageBySession[sessionId] ?? getSessionContextUsage(sessionId),
    model,
  );
  const compaction = useCompactionThresholdStore.getState();
  const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow;
  return {
    // 活跃会话必须以当前运行时状态为准。持久化模型可能是旧版本在
    // 跨 Agent 切换时遗留的值，不能在模型目录为空时继续同步给远端客户端。
    model,
    thinkingLevel: isActiveSession ? chatState.thinkingLevel : (getSessionThinking(sessionId) || "medium"),
    planModeEnabled,
    permissionMode,
    outputDetailLevel,
    contextUsage,
    contextCompactionThreshold: resolveSessionThreshold(compaction, sessionId, model, contextWindow),
    contextCompactionMode: resolveCompactionMode(compaction.policies[sessionId], contextWindow),
    availableModels: isActiveSession ? chatState.availableModels : undefined,
  };
}

export function getRemoteSessionTitle(sessionTitle: string, messages: ChatMessage[], persistedPreview?: string) {
  const firstUserMessage = messages.find((message) => isUserSpeechMessage(message) && message.content.trim());
  if (!firstUserMessage) return persistedPreview || sessionTitle;
  return getChatMessagePreviewText(firstUserMessage) || persistedPreview || sessionTitle;
}

function buildCatalog(
  projects: Project[],
  planModeEnabled: boolean,
  permissionMode: AgentPermissionMode,
  outputDetailLevel: OutputDetailLevel = DEFAULT_OUTPUT_DETAIL_LEVEL,
): RemoteProject[] {
  const statuses = useProjectStore.getState().agentStatuses;
  const messages = useChatStore.getState().sessionMessages;
  return projects.map((project) => ({
    id: project.id,
    name: project.name,
    createdAt: project.createdAt,
    sessions: project.sessions.map((session) => ({
      id: session.id,
      agentId: session.agentId,
      title: getRemoteSessionTitle(session.title, messages[session.id] || [], session.preview),
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      closed: session.closed === true,
      status: statuses[session.id] || "idle",
      forkedFrom: session.forkedFrom ? {
        sourceSessionId: session.forkedFrom.sourceSessionId,
        sourceTitle: session.forkedFrom.sourceTitle,
      } : undefined,
      config: buildSessionConfig(session.id, planModeEnabled, permissionMode, outputDetailLevel),
    })),
  }));
}

export function sanitizeRemoteAgent(agent: {
  id: string;
  name: string;
  desc?: string;
  description?: string;
  runtime: "cli" | "sdk" | "plugin";
  capabilities?: { providerActivation?: string; guidance?: boolean; actions?: boolean; permissions?: boolean };
}): RemoteAgent {
  const description = agent.description || agent.desc;
  return {
    id: agent.id,
    name: agent.name,
    ...(description ? { description } : {}),
    runtime: agent.runtime,
    ...(agent.capabilities?.providerActivation === "single-active"
      ? { requiresProviderActivation: true }
      : {}),
    ...(agent.capabilities?.guidance === true ? { supportsGuidance: true } : {}),
    ...(agent.capabilities?.actions === true ? { supportsActions: true } : {}),
    ...(agent.capabilities?.permissions === true ? { supportsPermissions: true } : {}),
  };
}

export function toRemoteInteraction(value: PendingUIResponse): RemoteInteraction | null {
  if (!value) return null;
  return {
    sessionId: value.sessionId,
    requestId: value.requestId,
    method: value.method,
    ...(value.title ? { title: value.title } : {}),
    ...(value.description ? { description: value.description } : {}),
    questions: value.questions || [],
  };
}

type RemoteInteractionPublish = Extract<RemoteRendererPublish, { type: "session.interaction" }>;

export function buildRemoteInteractionSnapshot(
  sessions: ReadonlyArray<{ id: string; closed?: boolean }>,
  getPendingInteraction: (sessionId: string) => PendingUIResponse,
): Record<string, RemoteInteraction | null> {
  const interactions: Record<string, RemoteInteraction | null> = {};
  for (const session of sessions) {
    interactions[session.id] = session.closed
      ? null
      : toRemoteInteraction(getPendingInteraction(session.id));
  }
  return interactions;
}

export function getRemoteInteractionUpdates(
  previous: PendingUIResponses,
  current: PendingUIResponses,
): RemoteInteractionPublish[] {
  const updates: RemoteInteractionPublish[] = [];
  const sessionIds = new Set([...Object.keys(previous), ...Object.keys(current)]);
  for (const sessionId of sessionIds) {
    if (previous[sessionId] === current[sessionId]) continue;
    updates.push({
      type: "session.interaction",
      sessionId,
      interaction: toRemoteInteraction(current[sessionId] || null),
    });
  }
  return updates;
}

export function canPublishMessageUpsert(previous: ChatMessage[], next: ChatMessage[]) {
  if (next.length === 0) return false;
  if (next.length !== previous.length && next.length !== previous.length + 1) return false;

  // Store 的高频路径只有两种：追加一条消息，或替换最后一条流式消息。
  // 先验证尾部边界引用，避免每 100ms 为了确认 upsert 而扫描整个历史前缀。
  // 若边界不符合常见路径，再走完整比较，保证历史消息被修改时仍发送 replace。
  const lastIndex = next.length - 1;
  if (next.length === previous.length) {
    if (
      previous[lastIndex] !== next[lastIndex]
      && (lastIndex === 0 || previous[lastIndex - 1] === next[lastIndex - 1])
    ) {
      return true;
    }
  } else if (
    previous.length === 0
    || previous[previous.length - 1] === next[lastIndex - 1]
  ) {
    return true;
  }

  const prefixLength = next.length - 1;
  for (let index = 0; index < prefixLength; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

export function shouldFlushPendingMessageUpdate(
  pending: RemoteRendererPublish | undefined,
  update: RemoteRendererPublish,
) {
  return pending?.type === "session.message.upsert" &&
    update.type === "session.message.upsert" &&
    pending.message.id !== update.message.id;
}

export type RemoteMessagePublish = Extract<
  RemoteRendererPublish,
  { type: "session.message.upsert" | "session.messages.replace" }
>;

export function coalescePendingMessageUpdate(
  pending: RemoteMessagePublish | undefined,
  update: RemoteMessagePublish,
): { pending: RemoteMessagePublish; flush?: RemoteMessagePublish } {
  if (!pending) return { pending: update };
  if (pending.sessionId !== update.sessionId) return { pending: update, flush: pending };

  // A replace is an authoritative repair of the whole message list. Never
  // downgrade it to a later single-message upsert while it is still queued;
  // fold that upsert into the replace instead so both updates reach clients.
  if (pending.type === "session.messages.replace" && update.type === "session.message.upsert") {
    const messages = [...pending.messages];
    const index = messages.findIndex((message) => message.id === update.message.id);
    if (index >= 0) messages[index] = update.message;
    else messages.push(update.message);
    return { pending: { ...pending, messages } };
  }

  // A newer full replacement already contains any preceding upsert and can
  // supersede it without an intermediate publish.
  if (update.type === "session.messages.replace") return { pending: update };
  if (shouldFlushPendingMessageUpdate(pending, update)) return { pending: update, flush: pending };
  return { pending: update };
}

export function flushPendingMessageUpdates(
  pendingUpdates: Map<string, RemoteMessagePublish>,
  publish: (update: RemoteMessagePublish) => void,
) {
  for (const update of pendingUpdates.values()) publish(update);
  pendingUpdates.clear();
}

export type RemoteMessagePublishIntent =
  | { type: "session.message.upsert"; sessionId: string; message: ChatMessage }
  | { type: "session.messages.replace"; sessionId: string; messages: ChatMessage[] };

/**
 * 没有远程客户端时，流式 upsert 的 sanitize + IPC structured clone 是纯浪费
 * ——主进程缓存只有客户端 session.get 会读。跳过它；下一个回合边界的
 * replace 仍会带上权威全量状态，客户端连上来的瞬间由快照和后续 upsert 补齐。
 */
export function shouldPublishMessageUpdate(
  update: RemoteMessagePublishIntent,
  remoteClientCount: number,
): boolean {
  if (remoteClientCount > 0) return true;
  return update.type === "session.messages.replace";
}

function coalescePendingMessageIntent(
  pending: RemoteMessagePublishIntent | undefined,
  update: RemoteMessagePublishIntent,
): { pending: RemoteMessagePublishIntent; flush?: RemoteMessagePublishIntent } {
  if (!pending) return { pending: update };
  if (pending.sessionId !== update.sessionId) return { pending: update, flush: pending };
  // A replacement already contains all preceding updates. Keeping only the
  // latest raw snapshot avoids sanitizing/allocating the entire history while
  // the 100ms bridge debounce is still open.
  if (update.type === "session.messages.replace") return { pending: update };
  // The upsert may be newer than the replacement snapshot. Publish the
  // authoritative replacement now, then keep the upsert queued so it cannot
  // be lost while avoiding a full-history clone on every normal delta.
  if (pending.type === "session.messages.replace") return { pending: update, flush: pending };
  if (pending.message.id !== update.message.id) return { pending: update, flush: pending };
  return { pending: update };
}

function materializeRemoteMessageIntent(
  intent: RemoteMessagePublishIntent,
): RemoteMessagePublish | null {
  const projects = useProjectStore.getState().projects;
  const project = getProjectForSession(projects, intent.sessionId);
  if (!project) return null;
  const state = useChatStore.getState();
  const sessionStatus = useProjectStore.getState().agentStatuses[intent.sessionId] || "idle";
  if (intent.type === "session.messages.replace") {
    return {
      type: "session.messages.replace",
      sessionId: intent.sessionId,
      messages: sanitizeRemoteMessages(intent.messages, project.path, sessionStatus),
    };
  }
  const messages = state.sessionMessages[intent.sessionId] || [];
  const activeTurnId = getActiveAssistantTurnId(messages, sessionStatus === "running");
  const terminalState: ProcessTerminalViewState = sessionStatus === "error" ? "error" : "completed";
  return {
    type: "session.message.upsert",
    sessionId: intent.sessionId,
    message: sanitizeRemoteMessage(intent.message, project.path, {
      turnRunning: intent.message.id === activeTurnId,
      terminalState,
    }),
  };
}

function flushPendingMessageIntents(
  pendingUpdates: Map<string, RemoteMessagePublishIntent>,
  publish: (update: RemoteMessagePublish) => void,
) {
  for (const intent of pendingUpdates.values()) {
    const update = materializeRemoteMessageIntent(intent);
    if (update) publish(update);
  }
  pendingUpdates.clear();
}

export function useRemoteBridge({
  pendingInteractions,
  getPendingInteraction,
  clearPendingInteraction,
  abortSession,
  onInteractionResponsePrepared,
  onInteractionResponseAccepted,
  onInteractionResponseFailed,
}: UseRemoteBridgeOptions) {
  const [planModeEnabled, setPlanModeEnabled] = useState(false);
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>("auto");
  const publishedInteractionsRef = useRef<PendingUIResponses>({});
  const planModeRef = useRef(false);
  const permissionModeRef = useRef<AgentPermissionMode>("auto");
  // 输出详细等级不需要触发本 hook 重渲染，只用 ref 供各发布路径读取。
  const outputDetailLevelRef = useRef<OutputDetailLevel>(DEFAULT_OUTPUT_DETAIL_LEVEL);
  const remoteAgentsRef = useRef<RemoteAgent[]>([]);
  const messageTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const pendingMessageUpdatesRef = useRef(new Map<string, RemoteMessagePublishIntent>());

  planModeRef.current = planModeEnabled;
  permissionModeRef.current = permissionMode;

  const publish = useCallback((update: RemoteRendererPublish) => {
    window.electronAPI.remotePublish(update);
  }, []);

  const clearRemotePendingInteraction = useCallback((sessionId: string) => {
    clearPendingInteraction(sessionId);
    publish({ type: "session.interaction", sessionId, interaction: null });
    const current = publishedInteractionsRef.current;
    if (!current[sessionId]) return;
    const next = { ...current };
    delete next[sessionId];
    publishedInteractionsRef.current = next;
  }, [clearPendingInteraction, publish]);

  const publishSnapshot = useCallback(() => {
    const projectState = useProjectStore.getState();
    const chatState = useChatStore.getState();
    const messages: Record<string, RemoteChatMessage[]> = {};
    const queues: Record<string, RemoteQueuedMessage[]> = {};
    const configs: Record<string, RemoteSessionConfig> = {};
    const sessions = projectState.projects.flatMap((project) => project.sessions);
    const interactions = buildRemoteInteractionSnapshot(sessions, getPendingInteraction);
    for (const project of projectState.projects) {
      for (const session of project.sessions) {
        messages[session.id] = sanitizeRemoteMessages(
          chatState.sessionMessages[session.id] || [],
          project.path,
          projectState.agentStatuses[session.id] || "idle",
        );
        queues[session.id] = sanitizeQueue(chatState.messageQueues[session.id] || []);
        configs[session.id] = buildSessionConfig(session.id, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current);
      }
    }
    publish({
      type: "snapshot",
      catalog: buildCatalog(projectState.projects, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current),
      agents: remoteAgentsRef.current,
      messages,
      queues,
      interactions,
      configs,
    });
  }, [getPendingInteraction, publish]);

  // 远程客户端数量决定流式 upsert 是否值得 sanitize + IPC 序列化。
  // 启动时先拉一次快照（渲染层加载完成时可能已有客户端连着），之后靠事件更新。
  const remoteClientCountRef = useRef(0);
  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.remoteGetAccessStatus()
      .then((status) => {
        if (!cancelled) remoteClientCountRef.current = Math.max(0, Number(status?.connectedClients) || 0);
      })
      .catch(() => undefined);
    const unsubscribe = window.electronAPI.onRemoteClientsChanged((status) => {
      const next = Math.max(0, Number(status?.connected) || 0);
      const previous = remoteClientCountRef.current;
      remoteClientCountRef.current = next;
      // 门控期间跳过的流式 upsert 没进主进程缓存，客户端连上来的瞬间补全量快照。
      if (previous === 0 && next > 0) publishSnapshot();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [publishSnapshot]);

  useEffect(() => {
    let cancelled = false;
    let previousAgents = useAgentCatalogStore.getState().agents;
    let refreshGeneration = 0;
    const refresh = async (agents = useAgentCatalogStore.getState().agents) => {
      const generation = ++refreshGeneration;
      const statuses = await Promise.all(agents.map(async (agent) => {
        try {
          const status = await window.electronAPI.agentGetStatus(agent.id);
          return status.installed === true ? sanitizeRemoteAgent(agent) : null;
        } catch {
          return null;
        }
      }));
      if (cancelled || generation !== refreshGeneration) return;
      remoteAgentsRef.current = statuses.filter((agent): agent is RemoteAgent => agent !== null);
      const projectState = useProjectStore.getState();
      publish({
        type: "catalog",
        catalog: buildCatalog(projectState.projects, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current),
        agents: remoteAgentsRef.current,
      });
    };

    const catalogState = useAgentCatalogStore.getState();
    if (catalogState.loaded) {
      void refresh(catalogState.agents);
    } else {
      void catalogState.loadAgents().then((agents) => {
        previousAgents = agents;
        return refresh(agents);
      });
    }
    const unsubscribe = useAgentCatalogStore.subscribe((state) => {
      if (state.agents === previousAgents) return;
      previousAgents = state.agents;
      void refresh(state.agents);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [publish]);

  useEffect(() => {
    let cancelled = false;
    // 事件可能先于 loadData 到达：一旦事件写过 ref，就不能再用旧磁盘值覆盖，
    // 否则用户刚改的设置会被回退（移动端下一次 snapshot 也拿到旧值）。
    let overriddenByEvent = false;
    void window.electronAPI.loadData("settings").then((data) => {
      const settings = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
      const general = settings.general && typeof settings.general === "object" && !Array.isArray(settings.general)
        ? settings.general as Record<string, unknown>
        : {};
      // 阈值是 config 的同步字段，远程快照/推送前先填好缓存。
      if (!cancelled) cacheContextCompactionThresholds(general);
      if (cancelled || overriddenByEvent) return;
      const enabled = general.planModeEnabled === true;
      const nextPermissionMode = normalizeAgentPermissionMode(general.permissionMode);
      setPlanModeEnabled(enabled);
      setPermissionMode(nextPermissionMode);
      planModeRef.current = enabled;
      permissionModeRef.current = nextPermissionMode;
      outputDetailLevelRef.current = normalizeOutputDetailLevel(general.outputDetailLevel);
      setTimeout(publishSnapshot, 0);
    });
    const onSettings = (event: Event) => {
      const detail = (event as CustomEvent<AgentSettingsUpdatedDetail>).detail;
      const hasPlanUpdate = typeof detail?.planModeEnabled === "boolean";
      const hasPermissionUpdate = detail?.permissionMode !== undefined;
      if (!hasPlanUpdate && !hasPermissionUpdate) return;
      overriddenByEvent = true;
      const nextPlanModeEnabled = hasPlanUpdate ? detail.planModeEnabled! : planModeRef.current;
      const nextPermissionMode = hasPermissionUpdate
        ? normalizeAgentPermissionMode(detail.permissionMode)
        : permissionModeRef.current;
      setPlanModeEnabled(nextPlanModeEnabled);
      setPermissionMode(nextPermissionMode);
      planModeRef.current = nextPlanModeEnabled;
      permissionModeRef.current = nextPermissionMode;
      const projectState = useProjectStore.getState();
      publish({
        type: "catalog",
        catalog: buildCatalog(projectState.projects, nextPlanModeEnabled, nextPermissionMode),
        agents: remoteAgentsRef.current,
      });
      for (const project of projectState.projects) {
        for (const session of project.sessions) {
          publish({
            type: "session.config",
            sessionId: session.id,
            config: buildSessionConfig(
              session.id,
              nextPlanModeEnabled,
              nextPermissionMode,
              outputDetailLevelRef.current,
            ),
          });
        }
      }
    };
    // 输出详细等级只在桌面端「通用设置」里改，改完需要立刻推给移动端，
    // 否则移动端要等下一次会话配置更新才生效。
    const onGeneralSettings = (event: Event) => {
      const detail = (event as CustomEvent<GeneralSettingsUpdatedDetail>).detail;
      if (detail?.outputDetailLevel === undefined) return;
      overriddenByEvent = true;
      const nextLevel = normalizeOutputDetailLevel(detail.outputDetailLevel);
      if (nextLevel === outputDetailLevelRef.current) return;
      outputDetailLevelRef.current = nextLevel;
      for (const project of useProjectStore.getState().projects) {
        for (const session of project.sessions) {
          publish({
            type: "session.config",
            sessionId: session.id,
            config: buildSessionConfig(
              session.id,
              planModeRef.current,
              permissionModeRef.current,
              nextLevel,
            ),
          });
        }
      }
    };
    window.addEventListener(AGENT_SETTINGS_UPDATED_EVENT, onSettings);
    window.addEventListener(GENERAL_SETTINGS_UPDATED_EVENT, onGeneralSettings);
    return () => {
      cancelled = true;
      window.removeEventListener(AGENT_SETTINGS_UPDATED_EVENT, onSettings);
      window.removeEventListener(GENERAL_SETTINGS_UPDATED_EVENT, onGeneralSettings);
    };
  }, [publish, publishSnapshot]);

  useEffect(() => {
    // 原生能力和自定义阈值分别按会话、模型变化。只更新生效值有变化的会话。
    const unsubscribe = useCompactionThresholdStore.subscribe((next, previous) => {
      const chat = useChatStore.getState();
      for (const project of useProjectStore.getState().projects) {
        for (const { id } of project.sessions) {
          const previousPolicy = previous.policies[id];
          const nextPolicy = next.policies[id];
          const modeChanged = previousPolicy?.mode !== nextPolicy?.mode;
          if (!modeChanged && next.thresholds === previous.thresholds
            && previousPolicy?.defaultThreshold === nextPolicy?.defaultThreshold
            && previousPolicy?.maxDefaultThreshold === nextPolicy?.maxDefaultThreshold) continue;
          const model = id === chat.activeSessionId ? chat.currentModel : getSessionModel(id);
          const usage = chat.contextUsageBySession[id] ?? getSessionContextUsage(id);
          const contextWindow = toRemoteContextUsage(usage, model)?.contextWindow ?? model?.contextWindow;
          if (!modeChanged && resolveSessionThreshold(next, id, model, contextWindow)
            === resolveSessionThreshold(previous, id, model, contextWindow)) continue;
          publish({
            type: "session.config",
            sessionId: id,
            config: buildSessionConfig(id, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current),
          });
        }
      }
    });
    const unsubscribeNative = subscribeCompactionPolicies();
    return () => {
      unsubscribe();
      unsubscribeNative();
    };
  }, [publish]);

  useEffect(() => {
    const onSessionConfigUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
      const sessionId = detail?.sessionId;
      if (!sessionId || !getProjectForSession(useProjectStore.getState().projects, sessionId)) return;
      publish({
        type: "session.config",
        sessionId,
        config: buildSessionConfig(sessionId, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current),
      });
    };
    window.addEventListener(SESSION_CONFIG_UPDATED_EVENT, onSessionConfigUpdated);
    return () => window.removeEventListener(SESSION_CONFIG_UPDATED_EVENT, onSessionConfigUpdated);
  }, [publish]);

  useEffect(() => {
    let previousProjects = useProjectStore.getState().projects;
    let previousStatuses = useProjectStore.getState().agentStatuses;
    const unsubscribe = useProjectStore.subscribe((state) => {
      if (state.projects === previousProjects && state.agentStatuses === previousStatuses) return;
      const settlementUpdates = state.agentStatuses === previousStatuses
        ? []
        : getRemoteStatusSettlementUpdates(
            previousStatuses,
            state.agentStatuses,
            state.projects,
            useChatStore.getState().sessionMessages,
          );
      previousProjects = state.projects;
      previousStatuses = state.agentStatuses;
      publish({ type: "catalog", catalog: buildCatalog(state.projects, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current), agents: remoteAgentsRef.current });
      for (const update of settlementUpdates) {
        const timer = messageTimersRef.current.get(update.sessionId);
        if (timer) clearTimeout(timer);
        messageTimersRef.current.delete(update.sessionId);
        // A queued running upsert is older than this authoritative terminal
        // replacement. Remove it so it cannot revive the remote cache after
        // the catalog has already reported the session as idle/completed.
        pendingMessageUpdatesRef.current.delete(update.sessionId);
        publish(update);
      }
    });
    return unsubscribe;
  }, [publish]);

  useEffect(() => {
    let previousMessages = useChatStore.getState().sessionMessages;
    let previousQueues = useChatStore.getState().messageQueues;
    let previousContextUsage = useChatStore.getState().contextUsageBySession;
    let previousCurrentModel = useChatStore.getState().currentModel;
    let previousThinking = useChatStore.getState().thinkingLevel;
    let previousModels = useChatStore.getState().availableModels;
    const scheduleMessagePublish = (sessionId: string, update: RemoteMessagePublishIntent) => {
      const pending = pendingMessageUpdatesRef.current.get(sessionId);
      const coalesced = coalescePendingMessageIntent(pending, update);
      if (coalesced.flush) {
        const flushed = materializeRemoteMessageIntent(coalesced.flush);
        if (flushed) publish(flushed);
      }
      pendingMessageUpdatesRef.current.set(sessionId, coalesced.pending);
      if (messageTimersRef.current.has(sessionId)) return;
      const timer = setTimeout(() => {
        messageTimersRef.current.delete(sessionId);
        const pending = pendingMessageUpdatesRef.current.get(sessionId);
        pendingMessageUpdatesRef.current.delete(sessionId);
        if (!pending) return;
        const flushed = materializeRemoteMessageIntent(pending);
        if (flushed) publish(flushed);
      }, 100);
      messageTimersRef.current.set(sessionId, timer);
    };
    const unsubscribe = useChatStore.subscribe((state) => {
      if (state.sessionMessages !== previousMessages) {
        const projects = useProjectStore.getState().projects;
        const sessionIds = new Set([...Object.keys(previousMessages), ...Object.keys(state.sessionMessages)]);
        let catalogTitleChanged = false;
        for (const sessionId of sessionIds) {
          const previous = previousMessages[sessionId] || [];
          const next = state.sessionMessages[sessionId] || [];
          if (previous === next) continue;
          if (getRemoteSessionTitle("", previous) !== getRemoteSessionTitle("", next)) {
            catalogTitleChanged = true;
          }
          const project = getProjectForSession(projects, sessionId);
          if (!project) continue;
          const sessionStatus = useProjectStore.getState().agentStatuses[sessionId] || "idle";
          const intent: RemoteMessagePublishIntent = shouldPublishRemoteMessagesReplace(previous, next, sessionStatus)
            ? { type: "session.messages.replace", sessionId, messages: next }
            : { type: "session.message.upsert", sessionId, message: next[next.length - 1] };
          if (!shouldPublishMessageUpdate(intent, remoteClientCountRef.current)) continue;
          scheduleMessagePublish(sessionId, intent);
        }
        if (catalogTitleChanged) {
          publish({ type: "catalog", catalog: buildCatalog(projects, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current), agents: remoteAgentsRef.current });
        }
        previousMessages = state.sessionMessages;
      }
      if (state.messageQueues !== previousQueues) {
        const sessionIds = new Set([...Object.keys(previousQueues), ...Object.keys(state.messageQueues)]);
        for (const sessionId of sessionIds) {
          if (previousQueues[sessionId] !== state.messageQueues[sessionId]) {
            publish({ type: "session.queue", sessionId, queue: sanitizeQueue(state.messageQueues[sessionId] || []) });
          }
        }
        previousQueues = state.messageQueues;
      }
      // 上下文读数（含压缩后清空）也随会话配置同步给移动端，
      // 移动端不再自己从消息里的 tokenUsage 反推。
      if (state.contextUsageBySession !== previousContextUsage) {
        const previousUsage = previousContextUsage;
        const nextUsage = state.contextUsageBySession;
        previousContextUsage = nextUsage;
        const projects = useProjectStore.getState().projects;
        const sessionIds = new Set([...Object.keys(previousUsage), ...Object.keys(nextUsage)]);
        for (const sessionId of sessionIds) {
          if (previousUsage[sessionId] === nextUsage[sessionId]) continue;
          if (!getProjectForSession(projects, sessionId)) continue;
          publish({
            type: "session.config",
            sessionId,
            config: buildSessionConfig(
              sessionId,
              planModeRef.current,
              permissionModeRef.current,
              outputDetailLevelRef.current,
            ),
          });
        }
      }
      if (
        state.currentModel !== previousCurrentModel ||
        state.thinkingLevel !== previousThinking ||
        state.availableModels !== previousModels
      ) {
        previousCurrentModel = state.currentModel;
        previousThinking = state.thinkingLevel;
        previousModels = state.availableModels;
        if (state.activeSessionId) {
          publish({
            type: "session.config",
            sessionId: state.activeSessionId,
            config: buildSessionConfig(state.activeSessionId, planModeRef.current, permissionModeRef.current, outputDetailLevelRef.current),
          });
        }
      }
    });
    return () => {
      unsubscribe();
      for (const timer of messageTimersRef.current.values()) clearTimeout(timer);
      messageTimersRef.current.clear();
      flushPendingMessageIntents(pendingMessageUpdatesRef.current, publish);
    };
  }, [publish]);

  useEffect(() => {
    const previous = publishedInteractionsRef.current;
    for (const update of getRemoteInteractionUpdates(previous, pendingInteractions)) publish(update);
    publishedInteractionsRef.current = pendingInteractions;
  }, [pendingInteractions, publish]);

  useEffect(() => window.electronAPI.onRemoteClientDisconnected(({ deviceId }) => {
    // 设备离线后它留下的队列编辑锁必须释放，否则该条消息会一直卡住派发。
    if (deviceId) useChatStore.getState().clearQueueEditLocksForDevice(deviceId);
  }), []);

  useEffect(() => window.electronAPI.onRemoteCommand((command) => {
    void executeRemoteSessionCommand(command, {
      getPendingInteraction,
      abortSession,
      clearPendingInteraction: clearRemotePendingInteraction,
      onInteractionResponsePrepared,
      onInteractionResponseAccepted,
      onInteractionResponseFailed,
    }).then((payload) => {
      window.electronAPI.remoteCommandResult({ commandId: command.commandId, success: true, payload });
    }).catch((error: unknown) => {
      window.electronAPI.remoteCommandResult({
        commandId: command.commandId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }), [
    abortSession,
    clearRemotePendingInteraction,
    getPendingInteraction,
    onInteractionResponseAccepted,
    onInteractionResponseFailed,
    onInteractionResponsePrepared,
  ]);

  useEffect(() => window.electronAPI.onQuickAskSubmit((payload) => {
    // 和手机端同一条路径：走远程命令发送，保证排队、引导、运行时唤起的行为一致。
    const command = {
      commandId: payload.clientMessageId,
      name: "session.send" as const,
      payload: {
        sessionId: payload.sessionId,
        clientMessageId: payload.clientMessageId,
        content: payload.content,
      },
    };
    void executeRemoteSessionCommand(command, {
      getPendingInteraction,
      abortSession,
      clearPendingInteraction: clearRemotePendingInteraction,
      onInteractionResponsePrepared,
      onInteractionResponseAccepted,
      onInteractionResponseFailed,
    }).then(() => {
      // 主窗口可能正停在别的会话上：发完把界面切到目标会话，否则用户看不到刚发的消息。
      const projectStore = useProjectStore.getState();
      if (projectStore.activeSessionId === payload.sessionId) return;
      const project = projectStore.projects.find((candidate) =>
        candidate.sessions.some((session) => session.id === payload.sessionId));
      const session = project?.sessions.find((candidate) => candidate.id === payload.sessionId);
      if (!project || !session) return;
      projectStore.setActiveProject(project.id);
      projectStore.setActiveSession(session.id);
      useChatStore.getState().setActiveAgent(session.agentId);
      useChatStore.getState().switchSession(session.id);
      void ensureSessionMessagesLoaded(session.id);
    }).catch((error: unknown) => {
      showFloatingToastMessage(error instanceof Error ? error.message : String(error));
    });
  }), [
    abortSession,
    clearRemotePendingInteraction,
    getPendingInteraction,
    onInteractionResponseAccepted,
    onInteractionResponseFailed,
    onInteractionResponsePrepared,
  ]);

  useEffect(() => {
    const timer = setTimeout(publishSnapshot, 750);
    return () => clearTimeout(timer);
  }, [publishSnapshot]);
}
