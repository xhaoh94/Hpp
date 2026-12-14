import {
  getSessionCommandTarget,
  SessionCommandCoordinator,
} from "@/lib/session-command-coordinator";
import { buildSessionMessagePayload } from "@/lib/session-message-payload";
import { discardSessionsCompletely } from "@/lib/session-discard";
import { hasNoSessionMessages } from "@/lib/session-lifecycle";
import { getSessionContextUsage } from "@/hooks/useDataPersistence";
import { toRemoteContextUsage } from "@/lib/remote-context-usage";
import {
  resolveSessionThreshold,
  saveContextCompactionThreshold,
  useCompactionThresholdStore,
} from "@/lib/context-compaction-threshold";
import type { ProjectSession } from "@/stores/project-store";
import { useChatStore } from "@/stores/chat-store";
import type { PendingUIResponse } from "@/components/layout/agentEventTypes";
import type {
  RemoteRendererCommand,
  RemoteSession,
  RemoteSessionConfig,
  RemoteSessionCreateResult,
} from "@/types";
import { MAX_REMOTE_SESSION_REFERENCES } from "@shared/remote-constants";
import { isAgentActionInvocation } from "@shared/agent-actions";
import { normalizeAgentPermissionMode } from "@shared/agent-permissions";
import { normalizeOutputDetailLevel } from "@shared/output-detail";
import {
  CONTEXT_COMPACTION_THRESHOLDS_KEY,
  normalizeContextCompactionThresholdMap,
  resolveCompactionMode,
} from "@shared/context-compaction-threshold";
import { createComposerDocument, getComposerFullText, MAX_COMPOSER_PASTE_CHARS, type ComposerDocument, type ComposerNode } from "@shared/composer-document";
import type { SessionReference } from "@/stores/project-store";

export type RemoteCommandContext = {
  getPendingInteraction: (sessionId: string) => PendingUIResponse;
  abortSession: (sessionId: string) => Promise<boolean>;
  clearPendingInteraction: (sessionId: string) => void;
  onInteractionResponsePrepared?: (sessionId: string) => void;
  onInteractionResponseAccepted?: (sessionId: string) => void;
  onInteractionResponseFailed?: (
    sessionId: string,
    pendingInteraction: Exclude<PendingUIResponse, null>,
  ) => void | Promise<void>;
};

const getString = (value: unknown) => typeof value === "string" ? value : "";
const getErrorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const hydrateRemoteComposerDocument = (
  value: unknown,
  images: Array<{ id: string; name: string; mimeType: string; src: string }>,
  references: SessionReference[],
  allowedAttachments = new Map<string, Extract<ComposerNode, { type: "path" | "snippet" }>>(),
): ComposerDocument | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { version?: unknown; nodes?: unknown };
  if (raw.version !== 1 || !Array.isArray(raw.nodes)) return undefined;
  const imageMap = new Map(images.map((image) => [image.id, image]));
  const referenceMap = new Map(references.map((reference) => [reference.sourceSessionId, reference]));
  const nodes = raw.nodes.flatMap((entry): ComposerNode[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const node = entry as Record<string, unknown>;
    const id = getString(node.id);
    if (!id) return [];
    if (node.type === "text") return [{ id, type: "text", text: getString(node.text) }];
    if (node.type === "paste") {
      const text = getString(node.text);
      // 超上限或空的粘贴块降级为文本标签，避免后续发送被 MESSAGE_TOO_LARGE 拒绝。
      return text && text.length <= MAX_COMPOSER_PASTE_CHARS
        ? [{ id, type: "paste", text }]
        : [{ id, type: "text", text: `[粘贴文本: ${text.split(/\r?\n/).length} 行]` }];
    }
    if (node.type === "image") {
      const image = imageMap.get(id);
      return image ? [{ ...image, type: "image" }] : [{ id, type: "text", text: `[image: ${getString(node.name) || "图片"}]` }];
    }
    if (node.type === "path" || node.type === "snippet") {
      const attachment = allowedAttachments.get(id);
      return attachment ? [{ ...attachment }] : [];
    }
    if (node.type === "session") {
      const rawReference = node.reference && typeof node.reference === "object" && !Array.isArray(node.reference)
        ? node.reference as Record<string, unknown>
        : {};
      const reference = referenceMap.get(getString(rawReference.sourceSessionId));
      return reference ? [{ id, type: "session", reference: { ...reference } }] : [];
    }
    return [];
  });
  return createComposerDocument(nodes);
};

/**
 * 渠道 id → 渠道名。
 *
 * config 会在每次会话变化时推送，每次都走一遍 IPC 读配置没必要：
 * 短 TTL 缓存足够反映用户在桌面改的渠道名，又不会让推送变慢。
 */
const PROVIDER_NAMES_TTL_MS = 5_000;
const providerNamesCache = new Map<string, { at: number; names: Record<string, string> }>();

/** 会话可能刚被删除：取不到 agent 就返回空，让移动端回退显示渠道 id。 */
function getSessionAgentId(sessionId: string): string {
  try {
    return getSessionCommandTarget(sessionId).session.agentId;
  } catch {
    return "";
  }
}

async function getProviderNames(agentId: string): Promise<Record<string, string>> {
  const id = String(agentId || "").trim();
  if (!id) return {};
  const cached = providerNamesCache.get(id);
  if (cached && Date.now() - cached.at < PROVIDER_NAMES_TTL_MS) return cached.names;
  try {
    const result = await window.electronAPI.agentConfigList(id);
    const providers = result.success && result.config ? result.config.providers : [];
    const names = Object.fromEntries(
      providers.map((provider) => [provider.providerId, provider.displayName || provider.providerId]),
    );
    providerNamesCache.set(id, { at: Date.now(), names });
    return names;
  } catch {
    // 读不到就让移动端回退显示渠道 id，不影响模型列表本身。
    return {};
  }
}

async function getSessionConfig(sessionId: string, includeModels = false): Promise<RemoteSessionConfig> {
  const state = await SessionCommandCoordinator.getSessionCommandConfig(sessionId, includeModels);
  const settings = await window.electronAPI.loadData("settings").catch(() => null) as
    {
      general?: {
        planModeEnabled?: unknown;
        permissionMode?: unknown;
        outputDetailLevel?: unknown;
        contextCompactionThresholds?: unknown;
      };
    } | null;
  const chat = useChatStore.getState();
  const thresholdMap = normalizeContextCompactionThresholdMap(
    settings?.general?.[CONTEXT_COMPACTION_THRESHOLDS_KEY],
  );
  const contextUsage = toRemoteContextUsage(
    chat.contextUsageBySession[sessionId] ?? getSessionContextUsage(sessionId),
    state.model,
  );
  const agentId = getSessionAgentId(sessionId);
  const { policies } = useCompactionThresholdStore.getState();
  const contextWindow = contextUsage?.contextWindow ?? state.model?.contextWindow;
  return {
    model: state.model,
    thinkingLevel: state.thinkingLevel,
    planModeEnabled: settings?.general?.planModeEnabled === true,
    permissionMode: normalizeAgentPermissionMode(settings?.general?.permissionMode),
    // 输出详细等级随会话配置下发，让移动端与桌面端保持同一套渲染口径。
    outputDetailLevel: normalizeOutputDetailLevel(settings?.general?.outputDetailLevel),
    // 精确上下文读数与压缩阈值也随配置下发；读数缺失时显式给 null，
    // 移动端才能区分「暂无读数」和「旧版宿主不支持」。
    contextUsage,
    contextCompactionThreshold: resolveSessionThreshold({ thresholds: thresholdMap, policies }, sessionId, state.model, contextWindow),
    contextCompactionMode: resolveCompactionMode(policies[sessionId], contextWindow),
    availableModels: state.availableModels,
    providerNames: await getProviderNames(agentId),
  };
}

async function publishSessionConfig(sessionId: string, includeModels = false) {
  const config = await getSessionConfig(sessionId, includeModels);
  window.electronAPI.remotePublish({ type: "session.config", sessionId, config });
  return config;
}

function toRemoteSession(session: ProjectSession, config: RemoteSessionConfig): RemoteSession {
  return {
    id: session.id,
    agentId: session.agentId,
    title: session.preview || session.title,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    closed: session.closed === true,
    status: SessionCommandCoordinator.getSessionCommandStatus(session.id),
    ...(session.forkedFrom ? {
      forkedFrom: {
        sourceSessionId: session.forkedFrom.sourceSessionId,
        sourceTitle: session.forkedFrom.sourceTitle,
      },
    } : {}),
    config,
  };
}

async function serializeSessionResult(
  result: { project: { id: string }; session: ProjectSession; warning?: string },
  includeModels = false,
): Promise<RemoteSessionCreateResult> {
  const config = await getSessionConfig(result.session.id, includeModels);
  return {
    projectId: result.project.id,
    session: toRemoteSession(result.session, config),
    config,
    ...(result.warning ? { warning: result.warning } : {}),
  };
}

async function createRemoteSession(payload: Record<string, unknown>) {
  const result = await SessionCommandCoordinator.createSession({
    projectId: getString(payload.projectId),
    agentId: getString(payload.agentId),
    sessionId: getString(payload.clientSessionId),
    activate: false,
  });
  const serialized = await serializeSessionResult(result, true);
  window.electronAPI.remotePublish({
    type: "session.config",
    sessionId: result.session.id,
    config: serialized.config,
  });
  return serialized;
}

async function forkRemoteSession(payload: Record<string, unknown>) {
  const result = await SessionCommandCoordinator.forkSession({
    sourceSessionId: getString(payload.sessionId),
    throughMessageId: getString(payload.throughMessageId),
    sessionId: getString(payload.clientSessionId),
    activate: false,
  });
  return serializeSessionResult(result);
}

async function closeRemoteSession(payload: Record<string, unknown>, context: RemoteCommandContext) {
  const sessionId = getString(payload.sessionId);
  // 空对话与桌面端同一口径：关闭 = 彻底删除，不进历史。必须先把后端关掉再删，
  // 所以关闭抛错时直接向上抛，不落到删除。
  const discard = await hasNoSessionMessages(sessionId);
  const result = await SessionCommandCoordinator.closeSession(sessionId, {
    clearPendingInteraction: context.clearPendingInteraction,
  });
  const serialized = await serializeSessionResult(result);
  if (!discard) return serialized;

  try {
    await discardSessionsCompletely([sessionId]);
  } catch (error) {
    // 会话已经从列表移除，只是磁盘没清干净：客户端该收到"已删除"，否则它会把这个
    // 早就不存在的会话留在历史里，重开会必然失败。
    console.error("[remote] empty session discard failed:", getErrorMessage(error));
  }
  return { ...serialized, deleted: true };
}

async function reopenRemoteSession(payload: Record<string, unknown>) {
  const result = await SessionCommandCoordinator.reopenSession(getString(payload.sessionId));
  return serializeSessionResult(result);
}

async function sendRemoteMessage(payload: Record<string, unknown>) {
  const sessionId = getString(payload.sessionId);
  const clientMessageId = getString(payload.clientMessageId);
  if (!sessionId || !clientMessageId) throw new Error("INVALID_REQUEST");
  const content = getString(payload.content).trim();
  const action = isAgentActionInvocation(payload.action) ? payload.action : undefined;
  const rawReferenceIds = Array.isArray(payload.sessionReferences)
    ? payload.sessionReferences.map((value) => getString(
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>).sourceSessionId
          : undefined,
      )).filter(Boolean)
    : [];
  const referenceContext = await SessionCommandCoordinator.prepareSessionReferenceContext(
    sessionId,
    rawReferenceIds,
    MAX_REMOTE_SESSION_REFERENCES,
  );
  const rawImages = Array.isArray(payload.images) ? payload.images : [];
  const editableImages = rawImages.map((image) => {
    const raw = image as { id: string; name: string; mimeType: string; data: string };
    return { id: raw.id, name: raw.name, mimeType: raw.mimeType, src: `data:${raw.mimeType};base64,${raw.data}` };
  });
  const displayContent = content || (rawImages.length > 0 ? "请查看附件图片。" : "");
  const hydratedDocument = hydrateRemoteComposerDocument(
    payload.composerDocument,
    editableImages,
    referenceContext.references,
  );
  // 粘贴块只显示标签，移动端的 content 可能为空（它只含手打文本），
  // 判定有没有内容、大小校验和编辑回填都必须看完整文档文本。
  const documentText = hydratedDocument ? getComposerFullText(hydratedDocument).trim() : "";
  if (!displayContent && !documentText && referenceContext.contextBlocks.length === 0 && !action) {
    throw new Error("INVALID_REQUEST");
  }
  const prepared = await buildSessionMessagePayload({
    text: displayContent,
    images: editableImages,
    pendingFiles: [],
    pendingPathAttachments: [],
    sessionReferences: referenceContext.references,
    document: hydratedDocument,
    forkContext: referenceContext.session.forkContext?.context,
    action,
    readFile: (path) => window.electronAPI.readFile(path),
  });
  const editableContent = prepared.editableContent || content;
  const result = await SessionCommandCoordinator.sendMessage({
    sessionId,
    clientMessageId,
    throwOnFailure: true,
    message: {
      ...prepared,
      editableContent,
      displayContent: prepared.displayContent || referenceContext.displayText,
      editableDraft: prepared.editableDraft ? { ...prepared.editableDraft, text: editableContent } : undefined,
      planModeEnabled: payload.planModeEnabled === true,
      permissionMode: normalizeAgentPermissionMode(payload.permissionMode),
    },
  });
  return { ...result, agentId: referenceContext.session.agentId };
}

async function setRemoteModel(payload: Record<string, unknown>) {
  const sessionId = getString(payload.sessionId);
  await SessionCommandCoordinator.setModel(sessionId, {
    provider: getString(payload.provider),
    id: getString(payload.modelId),
  });
  return publishSessionConfig(sessionId, true);
}

async function editRemoteQueuedMessage(payload: Record<string, unknown>) {
  const sessionId = getString(payload.sessionId);
  const queueItemId = getString(payload.queueItemId);
  const item = (useChatStore.getState().messageQueues[sessionId] || [])
    .find((candidate) => candidate.id === queueItemId);
  if (!item) throw new Error("QUEUE_ITEM_NOT_FOUND");
  const original = item.editableDraft;
  const retainedAttachmentIds = new Set(
    Array.isArray(payload.retainedAttachmentIds)
      ? payload.retainedAttachmentIds.map(getString).filter(Boolean)
      : [],
  );
  const rawReferenceIds = Array.isArray(payload.sessionReferences)
    ? payload.sessionReferences.map((value) => getString(
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>).sourceSessionId
          : undefined,
      )).filter(Boolean)
    : [];
  const referenceContext = await SessionCommandCoordinator.prepareSessionReferenceContext(
    sessionId,
    rawReferenceIds,
    MAX_REMOTE_SESSION_REFERENCES,
  );
  const rawImages = Array.isArray(payload.images) ? payload.images : [];
  const images = rawImages.map((image) => {
    const raw = image as { id: string; name: string; mimeType: string; data: string };
    return { id: raw.id, name: raw.name, mimeType: raw.mimeType, src: `data:${raw.mimeType};base64,${raw.data}` };
  });
  const action = payload.action === null
    ? undefined
    : isAgentActionInvocation(payload.action) ? payload.action : item.action;
  const originalDocument = original?.document || item.composerDocument;
  const allowedAttachments = new Map(
    (originalDocument?.nodes || []).flatMap((node): Array<[string, Extract<ComposerNode, { type: "path" | "snippet" }>]> =>
      (node.type === "path" || node.type === "snippet") && retainedAttachmentIds.has(node.id) ? [[node.id, node]] : []
    ),
  );
  const prepared = await buildSessionMessagePayload({
    text: getString(payload.content),
    images,
    pendingFiles: (original?.pendingFiles || []).filter((file) => retainedAttachmentIds.has(file.id)),
    pendingPathAttachments: (original?.pendingPathAttachments || [])
      .filter((attachment) => retainedAttachmentIds.has(attachment.id)),
    sessionReferences: referenceContext.references,
    document: hydrateRemoteComposerDocument(payload.composerDocument, images, referenceContext.references, allowedAttachments),
    forkContext: original?.forkContext,
    action,
    readFile: (path) => window.electronAPI.readFile(path),
  });
  const result = SessionCommandCoordinator.editQueuedMessage(sessionId, queueItemId, prepared);
  // 保存即编辑结束：即使客户端稍后没有发解锁命令，也要恢复该条消息的正常派发。
  useChatStore.getState().clearQueueEditLock(queueItemId);
  return result;
}

// 远程编辑锁：客户端打开队列消息编辑框时锁定该条消息，派发器在锁存续期间
// 暂停该会话队列（保持顺序），等编辑退出后继续。设备断开时按 deviceId 清理。
function setRemoteQueueEditLock(payload: Record<string, unknown>, deviceId: string) {
  const sessionId = getString(payload.sessionId);
  const queueItemId = getString(payload.queueItemId);
  const chat = useChatStore.getState();
  if (payload.locked === true) {
    getSessionCommandTarget(sessionId);
    chat.setQueueEditLock(sessionId, queueItemId, deviceId || "unknown-device");
  } else {
    chat.clearQueueEditLock(queueItemId);
  }
  return { success: true, queueItemId, locked: payload.locked === true };
}

async function setRemoteThinking(payload: Record<string, unknown>) {
  const sessionId = getString(payload.sessionId);
  await SessionCommandCoordinator.setThinking(sessionId, getString(payload.level));
  return publishSessionConfig(sessionId, true);
}

async function setRemotePlanMode(payload: Record<string, unknown>) {
  const result = await SessionCommandCoordinator.setPlanMode(payload.enabled === true);
  for (const sessionId of SessionCommandCoordinator.getAllSessionCommandIds()) void publishSessionConfig(sessionId);
  return result;
}

async function setRemotePermissionMode(payload: Record<string, unknown>) {
  const result = await SessionCommandCoordinator.setPermissionMode(
    normalizeAgentPermissionMode(payload.mode),
  );
  for (const sessionId of SessionCommandCoordinator.getAllSessionCommandIds()) void publishSessionConfig(sessionId);
  return result;
}

async function compactRemoteSession(payload: Record<string, unknown>) {
  const sessionId = getString(payload.sessionId);
  getSessionCommandTarget(sessionId);
  if (SessionCommandCoordinator.getSessionCommandStatus(sessionId) === "running") {
    throw new Error("当前回合仍在运行，请等待完成后再压缩。");
  }
  // 移动端不一定已经激活过这个会话；压缩前先把运行时唤醒。
  await SessionCommandCoordinator.initializeSession(sessionId, { activate: false });
  const result = await window.electronAPI.agentCompactSession(sessionId);
  if (!result?.success) throw new Error(result?.error || "压缩上下文失败");
  return { success: true };
}

async function setRemoteCompactionThreshold(payload: Record<string, unknown>) {
  const sessionId = getString(payload.sessionId);
  const percent = Number(payload.percent);
  getSessionCommandTarget(sessionId);
  const { model } = await SessionCommandCoordinator.getSessionCommandConfig(sessionId);
  if (!model) throw new Error("当前会话还没有选择模型，无法设置压缩阈值。");
  await saveContextCompactionThreshold(model, percent, { sessionId });
  return publishSessionConfig(sessionId, true);
}

async function respondToRemoteInteraction(payload: Record<string, unknown>, context: RemoteCommandContext) {
  const sessionId = getString(payload.sessionId);
  return SessionCommandCoordinator.respondToInteraction({
    sessionId,
    cancelled: payload.cancelled === true,
    confirmed: typeof payload.confirmed === "boolean" ? payload.confirmed : undefined,
    answers: Array.isArray(payload.answers) ? payload.answers : undefined,
    text: getString(payload.text),
  }, {
    getPendingInteraction: context.getPendingInteraction,
    clearPendingInteraction: context.clearPendingInteraction,
    onResponsePrepared: context.onInteractionResponsePrepared,
    onResponseAccepted: context.onInteractionResponseAccepted,
    onResponseFailed: context.onInteractionResponseFailed,
  });
}

export async function abortRemoteSession(sessionId: string, context: RemoteCommandContext) {
  const success = await context.abortSession(sessionId);
  if (!success) throw new Error("ABORT_FAILED");
  context.clearPendingInteraction(sessionId);
  return { success: true };
}

export async function executeRemoteSessionCommand(
  command: RemoteRendererCommand,
  context: RemoteCommandContext,
): Promise<unknown> {
  const payload = command.payload;
  switch (command.name) {
    case "session.create": return createRemoteSession(payload);
    case "session.fork": return forkRemoteSession(payload);
    case "session.close": return closeRemoteSession(payload, context);
    case "session.reopen": return reopenRemoteSession(payload);
    case "session.send": return sendRemoteMessage(payload);
    case "session.abort": {
      const sessionId = getString(payload.sessionId);
      getSessionCommandTarget(sessionId);
      return abortRemoteSession(sessionId, context);
    }
    case "session.reload": {
      const sessionId = getString(payload.sessionId);
      const result = await SessionCommandCoordinator.reloadSession(sessionId);
      return {
        reloaded: result.reloadedSessionIds?.includes(sessionId) === true,
        config: await publishSessionConfig(sessionId, true),
      };
    }
    case "session.compact": return compactRemoteSession(payload);
    case "session.setCompactionThreshold": return setRemoteCompactionThreshold(payload);
    case "session.queue.guide":
      return SessionCommandCoordinator.guideQueuedMessage(getString(payload.sessionId), getString(payload.queueItemId));
    case "session.queue.edit":
      return editRemoteQueuedMessage(payload);
    case "session.queue.editLock":
      return setRemoteQueueEditLock(payload, getString(command.deviceId));
    case "session.queue.reorder":
      return SessionCommandCoordinator.reorderQueuedMessage(
        getString(payload.sessionId),
        getString(payload.queueItemId),
        Number(payload.toIndex),
      );
    case "session.queue.remove":
      return SessionCommandCoordinator.removeQueuedMessage(getString(payload.sessionId), getString(payload.queueItemId));
    case "session.setModel": return setRemoteModel(payload);
    case "session.setThinking": return setRemoteThinking(payload);
    case "session.models.get": {
      const sessionId = getString(payload.sessionId);
      return publishSessionConfig(sessionId, true);
    }
    case "session.actions.get": {
      const sessionId = getString(payload.sessionId);
      return { actions: await SessionCommandCoordinator.getActions(sessionId, payload.reload === true) };
    }
    case "settings.setPlanMode": return setRemotePlanMode(payload);
    case "settings.setPermissionMode": return setRemotePermissionMode(payload);
    case "interaction.respond": return respondToRemoteInteraction(payload, context);
    default: throw new Error("UNSUPPORTED_REMOTE_COMMAND");
  }
}
