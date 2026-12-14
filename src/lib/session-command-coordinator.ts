import { getAgentName, requiresProviderActivation, supportsAgentActions, supportsGuidance, supportsNativeFork } from "@/lib/agents";
import {
  cloneMessagesForFork,
  createSessionForkContext,
  getCompatibleForkSessionTitle,
  getForkSessionTitle,
  getForkTargetTurnId,
} from "@/lib/session-forks";
import {
  buildSessionReferencesContext,
  createSessionReferenceSnapshot,
  getReferencesDisplayText,
} from "@/lib/session-references";
import {
  ensureSessionMessagesLoaded,
  getSessionContextUsage,
  getSessionModel,
  getSessionModelThinking,
  getSessionThinking,
  getSessionThinkingOrDefault,
  saveSessionContextUsage,
  saveSessionModel,
  saveSessionModelThinking,
  saveSessionThinking,
  selectSessionModel,
} from "@/hooks/useDataPersistence";
import { useAgentCatalogStore } from "@/stores/agent-catalog-store";
import { archiveSessionsAfterBackendRemoval } from "@/lib/session-lifecycle";
import { createDefaultSessionTitle } from "@/lib/session-title";
import {
  getAssistantProcessLastActivityAt,
  hasOpenAssistantProcessState,
  useChatStore,
  type ChatMessage,
  type ModelInfo,
  type QueuedMessage,
  type QueuedMessageEditableDraft,
  type SessionContextUsage,
} from "@/stores/chat-store";
import { useProjectStore, type Project, type ProjectSession } from "@/stores/project-store";
import type { AgentForkResult, AgentImagePayload, AgentReloadConfigResult } from "@/types";
import { getQuestionnaireAnswerLabel } from "@shared/questionnaire";
import {
  getModelThinkingLevels,
  isModelThinkingLevelSelectable,
  normalizeModelThinkingLevel,
  normalizeSupportedThinkingLevels,
  normalizeThinkingLevelId,
  THINKING_LEVELS,
} from "@shared/models";
import type { AgentActionCatalogEntry, AgentActionInvocation } from "@shared/agent-actions";
import { normalizeAgentPermissionMode, type AgentPermissionMode } from "@shared/agent-permissions";
import { createComposerDraftSnapshot } from "@/lib/composer-history";
import { cloneComposerDocument, type ComposerDocument } from "@shared/composer-document";
import { USER_GUIDANCE_PROCESS_KIND } from "@shared/process-view";
import { formatModelRequestFailure, uiText } from "@/i18n/text";

export type PreparedSessionMessage = {
  editableContent?: string;
  displayContent: string;
  sendContent: string;
  messageImages?: Array<{ id: string; src: string; name: string }>;
  sessionReferences?: Array<{ sourceSessionId: string; sourceTitle: string }>;
  agentImages?: AgentImagePayload;
  planModeEnabled?: boolean;
  permissionMode?: AgentPermissionMode;
  forkContextUsed?: boolean;
  action?: AgentActionInvocation;
  editableDraft?: QueuedMessageEditableDraft;
  composerDocument?: ComposerDocument;
};

export type SendMessageHooks = {
  isProcessActive?: (sessionId: string) => boolean;
  commit?: (action: () => void) => void;
  onSendStarted?: (sessionId: string) => void;
  onOptimisticMessage?: (sessionId: string) => void;
  onReconcileCleanup?: (sessionId: string) => void;
  onSendFailureCleanup?: (sessionId: string) => void;
};

export type BackendSessionActivity = "busy" | "idle" | "missing" | "unknown";

type BackendSessionState = {
  success?: boolean;
  idle?: boolean;
  stale?: boolean;
};

export function classifyBackendSessionState(state: BackendSessionState | null | undefined): BackendSessionActivity {
  if (!state || state.stale === true) return "unknown";
  if (state.success === false && state.idle === true) return "missing";
  if (state.success === true && state.idle === false) return "busy";
  if (state.success === true && state.idle === true) return "idle";
  return "unknown";
}

export type InteractionCommandContext = {
  pendingInteraction?: {
    sessionId: string;
    requestId?: string;
    method?: string;
    entryId?: string;
  } | null;
  getPendingInteraction?: (sessionId: string) => {
    sessionId: string;
    requestId?: string;
    method?: string;
    entryId?: string;
  } | null;
  clearPendingInteraction: (sessionId: string) => void;
  onResponsePrepared?: (sessionId: string) => void;
  onResponseAccepted?: (sessionId: string) => void;
  onResponseFailed?: (
    sessionId: string,
    pendingInteraction: NonNullable<InteractionCommandContext["pendingInteraction"]>,
  ) => void | Promise<void>;
};

export type AbortCommandContext = {
  abortSession: (sessionId: string) => Promise<boolean>;
  clearPendingInteraction?: (sessionId: string) => void;
};

export type SessionCommandResult = {
  project: Project;
  session: ProjectSession;
  models?: ModelInfo[];
  warning?: string;
};

export type SendMessageResult = {
  queued: boolean;
  clientMessageId: string;
  abandoned?: boolean;
  error?: string;
};

const initializations = new Map<string, Promise<SessionCommandResult>>();
// Safety net above the main-process timeouts (90s session init + 15s backend
// calls): if an initialization still has not settled by then, treat it as
// failed so the user sees an error and the automatic retry can run.
const SESSION_INITIALIZATION_TIMEOUT_MS = 120_000;
const sessionSendLocks = new Map<string, Promise<void>>();
const recoveredRuntimeMonitors = new Map<string, ReturnType<typeof setTimeout>>();
const RECOVERED_RUNTIME_POLL_MS = 2_000;

const getErrorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const getTimingNow = () => typeof performance !== "undefined" ? performance.now() : Date.now();

async function withSessionSendLock<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
  const previous = sessionSendLocks.get(sessionId) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.catch(() => undefined).then(() => gate);
  sessionSendLocks.set(sessionId, current);

  await previous.catch(() => undefined);
  try {
    return await action();
  } finally {
    release();
    if (sessionSendLocks.get(sessionId) === current) sessionSendLocks.delete(sessionId);
  }
}

export function getSessionCommandTarget(sessionId: string) {
  const project = useProjectStore.getState().projects.find((candidate) =>
    candidate.sessions.some((session) => session.id === sessionId));
  const session = project?.sessions.find((candidate) => candidate.id === sessionId);
  if (!project || !session) throw new Error("SESSION_NOT_FOUND");
  return { project, session };
}

/** 会话实际传给 Agent 的 cwd：独立 worktree 优先，缺省使用项目目录。 */
export function getSessionWorkspacePath(project: Project, session: ProjectSession): string {
  return session.workspace?.rootPath || project.path;
}

const sessionIsOpen = (sessionId: string) => useProjectStore.getState().projects.some((project) =>
  project.sessions.some((session) => session.id === sessionId && !session.closed));

const addStartupError = (sessionId: string, warning: string) => {
  const chat = useChatStore.getState();
  chat.clearAgentStartupErrors(sessionId);
  chat.addMessage({
    id: crypto.randomUUID(),
    role: "system",
    content: `Agent 启动失败: ${warning}`,
    timestamp: Date.now(),
    systemType: "agent_startup_error",
  }, sessionId);
};

const sameModelSelection = (
  left: Pick<ModelInfo, "id" | "provider"> | null | undefined,
  right: Pick<ModelInfo, "id" | "provider"> | null | undefined,
) => !!left && !!right && left.id === right.id && left.provider === right.provider;

const getRetainedActiveModels = (sessionId: string) => {
  if (useProjectStore.getState().activeSessionId !== sessionId) return [];
  const chat = useChatStore.getState();
  const persisted = getSessionModel(sessionId);
  if (!sameModelSelection(chat.currentModel, persisted)) return [];
  // 没有已经发现过的目录时，单独的持久化 currentModel 不能证明
  // 当前 Agent 仍然拥有该模型；尤其是渠道被删除后不能继续把它显示出来。
  if (chat.availableModels.length > 0) return chat.availableModels;
  return [];
};

const applyActiveModels = (
  sessionId: string,
  models: ModelInfo[],
  selected?: ModelInfo | null,
  options: { allowEmpty?: boolean } = {},
) => {
  if (useProjectStore.getState().activeSessionId !== sessionId) return;
  const chat = useChatStore.getState();
  const effectiveModels = models.length > 0
    ? models
    : options.allowEmpty
      ? []
      : selected
      ? [selected]
      : getRetainedActiveModels(sessionId);
  if (effectiveModels.length > 0) {
    chat.setAvailableModels(effectiveModels);
  } else if (options.allowEmpty) {
    chat.setAvailableModels([]);
    useChatStore.setState({ currentModel: null });
  }
  if (selected) chat.setCurrentModel(selected);
};

/** Restore the cheap, per-session toolbar state before an async model refresh. */
const restoreActiveSessionSettings = (sessionId: string) => {
  if (useProjectStore.getState().activeSessionId !== sessionId) return;
  const chat = useChatStore.getState();
  const model = getSessionModel(sessionId);
  if (model) chat.setCurrentModel(model);

  const thinking = (model ? getSessionModelThinking(sessionId, model) : null) || getSessionThinking(sessionId);
  if (thinking) {
    chat.setThinkingLevel(normalizeModelThinkingLevel(thinking, model || chat.currentModel));
  }
};

const reconcileThinkingForModel = async (
  sessionId: string,
  agentId: string,
  model: ModelInfo,
) => {
  const thinkingLevels = getModelThinkingLevels(model);
  if (thinkingLevels.length === 0) return;
  // A model switch can invalidate the persisted level (for example,
  // minimal -> a model that starts at low). Reconcile it immediately rather
  // than showing a toolbar fallback while keeping/sending the stale value.
  const rememberedThinking = getSessionModelThinking(sessionId, model);
  const requestedThinking = rememberedThinking || await getSessionThinkingOrDefault(sessionId, agentId);
  const effectiveThinking = normalizeModelThinkingLevel(requestedThinking, model);
  const thinkingResult = await window.electronAPI.agentSetThinkingLevel(effectiveThinking, sessionId);
  if (!thinkingResult.success) throw new Error(thinkingResult.error || "THINKING_LEVEL_FAILED");
  saveSessionThinking(sessionId, effectiveThinking);
  saveSessionModelThinking(sessionId, model, effectiveThinking);
  if (useProjectStore.getState().activeSessionId === sessionId) {
    useChatStore.getState().setThinkingLevel(effectiveThinking);
  }
};

async function runInitialization(
  sessionId: string,
  options: { activate?: boolean; recordFailure?: boolean; refreshModels?: boolean } = {},
): Promise<SessionCommandResult> {
  const initStartedAt = getTimingNow();
  const logInitTiming = (stage: string) => {
    if (import.meta.env.DEV) {
      console.info(`[agent] init(${sessionId}): ${stage} +${Math.round(getTimingNow() - initStartedAt)}ms`);
    }
  };
  const initialTarget = getSessionCommandTarget(sessionId);
  const { project, session } = initialTarget;
  const projectStore = useProjectStore.getState();
  const chatStore = useChatStore.getState();
  let messageLoadPromise: Promise<boolean> | null = null;

  if (options.activate) {
    // 会话切换先立即更新 UI，再并行恢复目标会话最近一页；发送路径会
    // 等待同一个加载 Promise，避免用户在历史尚未恢复时追加消息。
    projectStore.setActiveProject(project.id);
    projectStore.setActiveSession(session.id);
    chatStore.setActiveAgent(session.agentId);
    chatStore.switchSession(session.id);
    messageLoadPromise = ensureSessionMessagesLoaded(sessionId);
    if (projectStore.agentStatuses[session.id] === "completed") projectStore.setAgentStatus(session.id, "idle");
    if (projectStore.initializedSessionIds.has(sessionId)) restoreActiveSessionSettings(sessionId);
  }

  let models: ModelInfo[] = [];
  let warning: string | undefined;
  // 冷路径（spawn/握手/恢复上下文）才需要“唤醒中”状态；已初始化会话的
  // 切换是纯 UI 操作，不应在界面上闪现这个提示。
  const needsRuntimeInitialization = !useProjectStore.getState().initializedSessionIds.has(sessionId);
  if (needsRuntimeInitialization) useProjectStore.getState().markSessionInitializing(sessionId);
  try {
    // Switching to an already initialized backend is a UI operation. Model
    // discovery is repeated by useSessionModels after the new session is
    // painted, so do not make the tab click wait for an IPC/backend roundtrip.
    if (options.activate && !needsRuntimeInitialization) {
      await messageLoadPromise;
      void window.electronAPI.agentSwitchSession(sessionId).catch((error) => {
        console.warn("[agent] background session switch failed:", error);
      });
      logInitTiming("ready");
      return { ...getSessionCommandTarget(sessionId) };
    }

    let createdRuntime = false;
    if (needsRuntimeInitialization) {
      console.info(`[agent] init(${sessionId}): probing backend activity`);
      const backendActivity = await getBackendSessionActivity(sessionId);
      logInitTiming(`backend=${backendActivity}`);
      if (backendActivity === "unknown") {
        throw new Error("SESSION_RUNTIME_STATE_UNKNOWN");
      }
      if (backendActivity === "missing") {
        console.info(`[agent] init(${sessionId}): creating session runtime (${session.agentId})`);
        const workspacePath = getSessionWorkspacePath(project, session);
        if (session.workspace) {
          const worktreeStatus = await window.electronAPI.worktreeStatus(session.workspace);
          if (!worktreeStatus.success) {
            throw new Error(`独立工作区不可用：${worktreeStatus.error || workspacePath}`);
          }
        }
        const result = await window.electronAPI.agentCreateSession(
          session.agentId,
          workspacePath,
          session.id,
          session.sessionFilePath,
        );
        if (!result.success) throw new Error(result.error || "SESSION_INITIALIZE_FAILED");
        if (result.sessionFilePath) {
          useProjectStore.getState().setSessionFilePath(project.id, session.id, result.sessionFilePath);
        }
        models = (result.models || []) as ModelInfo[];
        createdRuntime = true;
        console.info(`[agent] init(${sessionId}): session runtime created`);
      } else {
        recoverExistingBackendRuntime(sessionId, backendActivity);
      }
      useProjectStore.getState().markSessionInitialized(session.id);
      useChatStore.getState().clearAgentStartupErrors(session.id);
    }

    // agent:createSession 已经返回非空模型目录时直接复用；只有创建结果为空
    // 或恢复已有 backend 时才需要再次查询。这样不会在启动阶段无条件重复读目录。
    if (options.refreshModels !== false && models.length === 0) {
      try {
        const refreshed = await window.electronAPI.agentGetModels(sessionId);
        if (refreshed.length > 0 || models.length === 0) models = refreshed as ModelInfo[];
        logInitTiming(`models=${models.length}`);
      } catch {
        // Initialization models remain usable while a backend is still warming up.
      }
    }

    let selectedModel = selectSessionModel(sessionId, models);
    // 模型列表是独立的 UI 能力：先展示已经拿到的目录，再在后台完成
    // setModel/thinking level。否则用户会看到“会话已初始化但模型列表为空”。
    if (models.length > 0) {
      applyActiveModels(sessionId, models, selectedModel);
      logInitTiming(`models-ready=${models.length}`);
    }
    if (createdRuntime) {
      // 沿用的模型/思考档位只是用户上次的选择，不是会话能否启动的前提：
      // 模型失效（渠道被删、模型下架、上游不可用）时不自动换成别的模型，
      // 也不把会话判成启动失败；保持选择不变，等发消息时由后端如实报错。
      let modelReady = false;
      if (selectedModel) {
        saveSessionModel(sessionId, selectedModel);
        console.info(`[agent] init(${sessionId}): selecting model ${selectedModel.provider}/${selectedModel.id}`);
        try {
          const modelResult = await window.electronAPI.agentSetModel(selectedModel.provider, selectedModel.id, sessionId);
          if (!modelResult.success) throw new Error(modelResult.error || "MODEL_SWITCH_FAILED");
          modelReady = true;
          const refreshedModels = await window.electronAPI.agentGetModels(sessionId) as ModelInfo[];
          if (refreshedModels.length > 0) {
            models = refreshedModels;
            selectedModel = models.find((model) =>
              model.provider === selectedModel?.provider && model.id === selectedModel?.id
            ) || selectedModel;
            saveSessionModel(sessionId, selectedModel);
          }
        } catch (error) {
          console.warn(`[agent] init(${sessionId}): model setup skipped:`, getErrorMessage(error));
        }
      }

      const thinkingLevels = getModelThinkingLevels(selectedModel);
      if (modelReady && thinkingLevels.length > 0) {
        const requestedThinking = await getSessionThinkingOrDefault(sessionId, session.agentId);
        const thinking = normalizeModelThinkingLevel(requestedThinking, selectedModel);
        console.info(`[agent] init(${sessionId}): setting thinking level ${thinking}`);
        try {
          const thinkingResult = await window.electronAPI.agentSetThinkingLevel(thinking, sessionId);
          if (!thinkingResult.success) throw new Error(thinkingResult.error || "THINKING_LEVEL_FAILED");
          saveSessionThinking(sessionId, thinking);
          if (useProjectStore.getState().activeSessionId === sessionId) useChatStore.getState().setThinkingLevel(thinking);
        } catch (error) {
          console.warn(`[agent] init(${sessionId}): thinking level setup skipped:`, getErrorMessage(error));
        }
      }
    }
    applyActiveModels(sessionId, models, selectedModel);

    if (messageLoadPromise) await messageLoadPromise;
    if (options.activate && useProjectStore.getState().activeSessionId === sessionId) {
      await window.electronAPI.agentSwitchSession(sessionId);
    }
    logInitTiming("ready");
    if (createdRuntime) console.info(`[agent] init(${sessionId}): completed`);
  } catch (error) {
    warning = getErrorMessage(error);
    logInitTiming(`failed: ${warning}`);
    // The spinner overlay hides startup-error messages, so keep a console
    // trail for intermittent startup failures (e.g. startup races).
    console.warn(`[agent] session initialization failed (${sessionId}):`, warning);
    if (!options.recordFailure) throw error;
    // 初始化任一步骤失败都不能把会话锁定为“已初始化”。特别是应用在
    // 自动压缩期间退出后，首次恢复可能遇到短暂的 worker/文件清理延迟；
    // 保持未初始化状态，后续自动初始化、切换或发送才能真正重试。
    // 即使 backend 已经创建成功，下一次状态探测也会复用它，不会重复创建。
    clearMissingRuntimeInitialization(sessionId);
    addStartupError(sessionId, warning);
  } finally {
    if (needsRuntimeInitialization) useProjectStore.getState().clearSessionInitializing(sessionId);
  }

  const current = getSessionCommandTarget(sessionId);
  return { ...current, models, ...(warning ? { warning } : {}) };
}

export async function initializeSession(
  sessionId: string,
  options: { activate?: boolean; recordFailure?: boolean; refreshModels?: boolean } = {},
) {
  const current = initializations.get(sessionId);
  if (current) {
    const result = await current;
    if (options.activate) return runInitialization(sessionId, { ...options, refreshModels: true });
    return result;
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const pending = runInitialization(sessionId, options).finally(() => {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    initializations.delete(sessionId);
  });
  // A hung IPC/backend roundtrip must not spin the session spinner forever
  // with no error: bail out of the wait so the failure is recorded (and the
  // automatic retry can run), instead of pending indefinitely.
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      // The original attempt may still be running in the main process; drop
      // the dedupe entry anyway so the next call starts a fresh attempt
      // instead of awaiting a permanently hung promise.
      initializations.delete(sessionId);
      reject(new Error("Agent 会话初始化长时间未完成，已自动中断，正在重试。"));
    }, SESSION_INITIALIZATION_TIMEOUT_MS);
  });
  initializations.set(sessionId, pending);
  return Promise.race([pending, timeout]);
}

export async function createSession(input: {
  projectId: string;
  agentId: string;
  sessionId?: string;
  activate?: boolean;
  verifyInstalled?: boolean;
  workspaceMode?: "shared" | "worktree";
  /**
   * 新建会话弹窗用：会话记录写好就返回，后端启动放后台跑。
   * 用户在页签出现后立即关窗，不必等 agent 唤醒。失败仍由 recordFailure 记到启动错误。
   */
  deferRuntime?: boolean;
}) {
  const sessionId = input.sessionId || crypto.randomUUID();
  const projectState = useProjectStore.getState();
  const project = projectState.projects.find((candidate) => candidate.id === input.projectId);
  if (!project) throw new Error("PROJECT_NOT_FOUND");

  const existingProject = projectState.projects.find((candidate) =>
    candidate.sessions.some((session) => session.id === sessionId));
  const existing = existingProject?.sessions.find((session) => session.id === sessionId);
  if (existingProject && existing) {
    if (existingProject.id !== input.projectId || existing.agentId !== input.agentId) throw new Error("SESSION_ID_CONFLICT");
    return initializeSession(existing.id, { activate: input.activate, recordFailure: true });
  }

  const agents = await useAgentCatalogStore.getState().loadAgents();
  if (!agents.some((agent) => agent.id === input.agentId)) throw new Error("AGENT_NOT_FOUND");
  if (input.verifyInstalled !== false) {
    const status = await window.electronAPI.agentGetStatus(input.agentId);
    if (!status.installed) throw new Error("AGENT_NOT_INSTALLED");
  }

  const concurrent = useProjectStore.getState().projects.find((candidate) =>
    candidate.sessions.some((session) => session.id === sessionId));
  if (concurrent) throw new Error("SESSION_ID_CONFLICT");

  const workspaceResult = input.workspaceMode === "worktree"
    ? await window.electronAPI.worktreeCreate(project.path, sessionId)
    : undefined;
  if (workspaceResult && (!workspaceResult.success || !workspaceResult.workspace)) {
    throw new Error(workspaceResult.error || "创建独立工作区失败。");
  }

  const now = new Date();
  const session: ProjectSession = {
    id: sessionId,
    agentId: input.agentId,
    agentSessionId: sessionId,
    title: createDefaultSessionTitle(now),
    createdAt: now.toISOString(),
    lastActiveAt: now.toISOString(),
    ...(workspaceResult?.workspace ? { workspace: workspaceResult.workspace } : {}),
  };
  const currentModel = useChatStore.getState().currentModel;
  const activeSession = projectState.activeSessionId
    ? projectState.projects
      .flatMap((candidate) => candidate.sessions)
      .find((candidate) => candidate.id === projectState.activeSessionId)
    : undefined;
  // 新建不同 Agent 的会话不能继承当前模型，避免拿到上一会话的模型目录。
  if (activeSession?.agentId === input.agentId && currentModel) {
    saveSessionModel(sessionId, currentModel);
  }
  useProjectStore.getState().addSession(project.id, session, input.activate === true);
  const initOptions = { activate: input.activate, recordFailure: true };
  if (input.deferRuntime) {
    // 页签已经建好，让调用方立刻关窗；后端唤醒在后台进行，失败会记到会话启动错误。
    void initializeSession(sessionId, initOptions);
    return { project, session };
  }
  return initializeSession(sessionId, initOptions);
}

export async function closeSession(
  sessionId: string,
  context?: {
    clearPendingInteraction?: (sessionId: string) => void;
  },
) {
  return withSessionSendLock(sessionId, async () => {
    const { session } = getSessionCommandTarget(sessionId);
    let warning: string | undefined;
    if (!session.closed) {
      try {
        await window.electronAPI.agentRemoveSession(sessionId);
      } catch (error) {
        // AgentManager removes the backend from its maps in a finally block so
        // a dispose error can mean "removed with a cleanup warning", not that
        // the session is still usable. Confirm that state before preserving UI.
        if (await getBackendSessionActivity(sessionId) !== "missing") throw error;
        warning = `Agent 已关闭，但清理过程报告异常：${getErrorMessage(error)}`;
      }
    }
    archiveSessionsAfterBackendRemoval([sessionId]);
    context?.clearPendingInteraction?.(sessionId);
    return { ...getSessionCommandTarget(sessionId), ...(warning ? { warning } : {}) };
  });
}

export async function reopenSession(sessionId: string, options: { activate?: boolean } = {}) {
  return withSessionSendLock(sessionId, async () => {
    const { project, session } = getSessionCommandTarget(sessionId);
    if (session.closed) useProjectStore.getState().reopenSession(project.id, sessionId);
    if (options.activate) return initializeSession(sessionId, { activate: true, recordFailure: true });
    return getSessionCommandTarget(sessionId);
  });
}

export type IdleRuntimeReleaseResult = {
  released: boolean;
  reason?:
    | "active"
    | "closed"
    | "uninitialized"
    | "running"
    | "missing"
    | "pending-interaction"
    | "failed";
  error?: string;
};

/**
 * 释放一个空闲会话的后端（及其 worker/CLI 子进程）以回收内存，但保持页签
 * 与消息不变。下次激活或发送时会走既有的“后端缺失 → 重新初始化”路径
 * （与应用重启后打开会话完全同一条通路），从 sessionFilePath 恢复上下文。
 *
 * 任何无法确认“确实空闲”的情况都直接放弃，宁可不释放也不打断用户。
 */
export async function releaseIdleSessionRuntime(
  sessionId: string,
  hooks?: SendMessageHooks,
): Promise<IdleRuntimeReleaseResult> {
  return withSessionSendLock(sessionId, async () => {
    const projectState = useProjectStore.getState();
    if (projectState.activeSessionId === sessionId) return { released: false, reason: "active" };
    if (!sessionIsOpen(sessionId)) return { released: false, reason: "closed" };
    if (!projectState.initializedSessionIds.has(sessionId)) return { released: false, reason: "uninitialized" };
    if (isRunning(sessionId, hooks)) return { released: false, reason: "running" };

    // 主进程是后端的唯一权威：missing 说明已经释放过，busy 说明还有回合在跑。
    const activity = await getBackendSessionActivity(sessionId);
    if (activity === "missing") {
      clearMissingRuntimeInitialization(sessionId);
      return { released: false, reason: "missing" };
    }
    if (activity !== "idle") return { released: false, reason: "running" };

    // 待答交互（权限确认、问卷…）必须保留后端，否则用户无法作答。
    const pending = await window.electronAPI.agentGetPendingUIRequests(sessionId).catch(() => null);
    if (!pending) return { released: false, reason: "failed" };
    if (pending.requests.length > 0) return { released: false, reason: "pending-interaction" };

    // 上面的等待可能又来了新回合。
    if (useProjectStore.getState().activeSessionId === sessionId || isRunning(sessionId, hooks)) {
      return { released: false, reason: "running" };
    }

    try {
      await window.electronAPI.agentRemoveSession(sessionId);
    } catch (error) {
      // 与 closeSession 一致：主进程先摘除后清理，dispose 报错也可能已经移除。
      if (await getBackendSessionActivity(sessionId) !== "missing") {
        return { released: false, reason: "failed", error: getErrorMessage(error) };
      }
    }
    clearMissingRuntimeInitialization(sessionId);
    return { released: true };
  });
}

export async function forkSession(input: {
  sourceSessionId: string;
  throughMessageId: string;
  sessionId?: string;
  activate?: boolean;
}) {
  const sessionId = input.sessionId || crypto.randomUUID();
  const projectState = useProjectStore.getState();
  const { project, session: sourceSession } = getSessionCommandTarget(input.sourceSessionId);
  if (sourceSession.workspace) {
    throw new Error("独立工作区的会话暂不支持 fork；请先把工作区合并回主工作区。");
  }
  const existingProject = projectState.projects.find((candidate) =>
    candidate.sessions.some((session) => session.id === sessionId));
  const existing = existingProject?.sessions.find((session) => session.id === sessionId);
  if (existingProject && existing) {
    if (
      existingProject.id !== project.id ||
      existing.forkedFrom?.sourceSessionId !== input.sourceSessionId ||
      existing.forkedFrom?.throughMessageId !== input.throughMessageId
    ) throw new Error("SESSION_ID_CONFLICT");
    return { project: existingProject, session: existing };
  }

  await ensureSessionMessagesLoaded(input.sourceSessionId);
  const chat = useChatStore.getState();
  const currentMessages = chat.sessionMessages[input.sourceSessionId] ||
    (chat.activeSessionId === input.sourceSessionId ? chat.messages : []);
  const messageIndex = currentMessages.findIndex((message) => message.id === input.throughMessageId);
  if (messageIndex < 0) throw new Error("MESSAGE_NOT_FOUND");
  const sourceMessage = currentMessages[messageIndex];
  if (sourceMessage.role !== "assistant") throw new Error("FORK_REQUIRES_ASSISTANT_MESSAGE");

  const sourceMessages = currentMessages.slice(0, messageIndex + 1);
  const forkMessages = cloneMessagesForFork(sourceMessages);
  const sourceUserMessageIndex = sourceMessages.filter((message) => message.role === "user").length - 1;
  const rollbackUserMessageCount = Math.max(
    0,
    currentMessages.filter((message) => message.role === "user").length - (sourceUserMessageIndex + 1),
  );
  const targetTurnId = getForkTargetTurnId(sourceMessage, sourceMessages);
  const now = new Date().toISOString();
  let warning: string | undefined;
  let sessionFilePath: string | undefined;

  if (supportsNativeFork(sourceSession.agentId) && sourceUserMessageIndex >= 0) {
    await initializeSession(sourceSession.id);
    const initializedSource = getSessionCommandTarget(sourceSession.id).session;
    const nativeFork: AgentForkResult = await window.electronAPI.agentForkSession(sourceSession.id, {
      newSessionId: sessionId,
      sourceSessionFilePath: initializedSource.sessionFilePath,
      sourceUserMessageIndex,
      rollbackUserMessageCount,
      targetTurnId,
      sourceMessageContent: sourceMessage.content,
      throughMessageId: sourceMessage.id,
    }).catch((error: unknown) => ({
      supported: true,
      success: false,
      error: getErrorMessage(error),
    }));
    if (nativeFork.success && nativeFork.sessionFilePath) sessionFilePath = nativeFork.sessionFilePath;
    else {
      const detail = nativeFork.error || nativeFork.reason;
      warning = detail
        ? `${getAgentName(sourceSession.agentId)} 原生分叉失败，当前会话使用隐藏上下文兼容模式。\n原因：${detail}`
        : `${getAgentName(sourceSession.agentId)} 原生分叉失败，当前会话使用隐藏上下文兼容模式。`;
    }
  } else if (supportsNativeFork(sourceSession.agentId)) {
    warning = `${getAgentName(sourceSession.agentId)} 原生分叉失败，当前会话使用隐藏上下文兼容模式。\n原因：没有可定位的用户消息`;
  }

  const forkedFrom = {
    sourceSessionId: sourceSession.id,
    sourceTitle: sourceSession.title,
    throughMessageId: sourceMessage.id,
    createdAt: now,
  };
  const session: ProjectSession = {
    id: sessionId,
    agentId: sourceSession.agentId,
    agentSessionId: sessionId,
    title: warning ? getCompatibleForkSessionTitle(sourceMessage) : getForkSessionTitle(sourceMessage),
    createdAt: now,
    lastActiveAt: now,
    ...(sessionFilePath ? { sessionFilePath } : {}),
    forkedFrom,
    ...(!sessionFilePath ? { forkContext: createSessionForkContext(sourceSession, sourceMessages, sourceMessage.id) } : {}),
  };
  const visibleMessages: ChatMessage[] = warning
    ? [...forkMessages, { id: crypto.randomUUID(), role: "system", content: warning, timestamp: Date.now() }]
    : forkMessages;
  if (useProjectStore.getState().projects.some((candidate) =>
    candidate.sessions.some((candidate) => candidate.id === sessionId))) throw new Error("SESSION_ID_CONFLICT");
  useChatStore.getState().loadSessionMessages(sourceSession.id, currentMessages);
  useChatStore.getState().loadSessionMessages(sessionId, visibleMessages);
  useProjectStore.getState().addSession(project.id, session, input.activate === true);
  const sourceModel = getSessionModel(sourceSession.id);
  const sourceThinking = getSessionThinking(sourceSession.id);
  if (sourceModel) saveSessionModel(sessionId, sourceModel);
  if (sourceThinking) saveSessionThinking(sessionId, sourceThinking);
  if (input.activate) {
    useProjectStore.getState().setActiveProject(project.id);
    useProjectStore.getState().setActiveSession(sessionId);
    useChatStore.getState().setActiveAgent(session.agentId);
    useChatStore.getState().switchSession(sessionId);
  }
  return { project, session, ...(warning ? { warning } : {}) };
}

const modelChangeLocks = new Map<string, Promise<void>>();

const withModelChangeLock = async <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
  const previous = modelChangeLocks.get(sessionId);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  modelChangeLocks.set(sessionId, current);
  await previous?.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (modelChangeLocks.get(sessionId) === current) modelChangeLocks.delete(sessionId);
  }
};

const isRunning = (sessionId: string, hooks?: SendMessageHooks) => {
  const chat = useChatStore.getState();
  const messages = chat.activeSessionId === sessionId
    ? chat.messages
    : chat.sessionMessages[sessionId] || [];
  return hooks?.isProcessActive?.(sessionId) === true ||
    chat.compactingSessions[sessionId] === true ||
    (chat.activeSessionId === sessionId && chat.isStreaming) ||
    messages.some(hasOpenAssistantProcessState) ||
    useProjectStore.getState().agentStatuses[sessionId] === "running";
};

export async function getBackendSessionActivity(sessionId: string): Promise<BackendSessionActivity> {
  try {
    return classifyBackendSessionState(await window.electronAPI.agentGetSessionState(sessionId));
  } catch {
    return "unknown";
  }
}

const clearMissingRuntimeInitialization = (sessionId: string) => {
  useProjectStore.setState((state) => {
    if (!state.initializedSessionIds.has(sessionId)) return {};
    const initializedSessionIds = new Set(state.initializedSessionIds);
    initializedSessionIds.delete(sessionId);
    return { initializedSessionIds };
  });
};

const cleanupStaleRendererRuntime = (sessionId: string, hooks?: SendMessageHooks) => {
  const chat = useChatStore.getState();
  const messages = chat.activeSessionId === sessionId
    ? chat.messages
    : chat.sessionMessages[sessionId] || [];
  const latestOpenAssistant = [...messages].reverse().find(hasOpenAssistantProcessState);
  chat.finishAllAssistantProcesses(
    latestOpenAssistant ? getAssistantProcessLastActivityAt(latestOpenAssistant) : undefined,
    "interrupted",
    sessionId,
  );
  chat.interruptSessionCompaction(sessionId);
  if (chat.activeSessionId === sessionId) chat.setStreaming(false);
  useProjectStore.getState().setAgentStatus(sessionId, "idle");
  hooks?.onReconcileCleanup?.(sessionId);
};

const settleRecoveredRendererRuntime = (sessionId: string) => {
  const chat = useChatStore.getState();
  chat.finishAllAssistantProcesses(Date.now(), "completed", sessionId);
  chat.interruptSessionCompaction(sessionId);
  if (chat.activeSessionId === sessionId) chat.setStreaming(false);
  useProjectStore.getState().setAgentStatus(sessionId, "idle");
};

const stopRecoveredRuntimeMonitor = (sessionId: string) => {
  const timer = recoveredRuntimeMonitors.get(sessionId);
  if (timer) clearTimeout(timer);
  recoveredRuntimeMonitors.delete(sessionId);
};

/**
 * A renderer can reload while the main-process backend keeps running. The new
 * renderer has no SessionRuntime watchdog until another Agent event arrives,
 * so keep a lightweight backend poll alive for only those recovered turns.
 * It stops as soon as normal lifecycle events settle the renderer status.
 */
const scheduleRecoveredRuntimeMonitor = (sessionId: string) => {
  if (recoveredRuntimeMonitors.has(sessionId)) return;
  const timer = setTimeout(() => {
    if (recoveredRuntimeMonitors.get(sessionId) !== timer) return;
    recoveredRuntimeMonitors.delete(sessionId);
    const projectState = useProjectStore.getState();
    if (
      projectState.agentStatuses[sessionId] !== "running" ||
      !projectState.initializedSessionIds.has(sessionId) ||
      !sessionIsOpen(sessionId)
    ) {
      return;
    }
    void getBackendSessionActivity(sessionId).then((activity) => {
      if (activity === "idle") {
        settleRecoveredRendererRuntime(sessionId);
        return;
      }
      if (activity === "missing") {
        cleanupStaleRendererRuntime(sessionId);
        clearMissingRuntimeInitialization(sessionId);
        return;
      }
      // Busy and unknown are both unsafe to settle. Keep polling until the
      // backend becomes authoritative or the normal event lifecycle closes it.
      scheduleRecoveredRuntimeMonitor(sessionId);
    });
  }, RECOVERED_RUNTIME_POLL_MS);
  recoveredRuntimeMonitors.set(sessionId, timer);
};

const recoverExistingBackendRuntime = (
  sessionId: string,
  activity: Exclude<BackendSessionActivity, "missing" | "unknown">,
) => {
  stopRecoveredRuntimeMonitor(sessionId);
  if (activity === "idle") {
    settleRecoveredRendererRuntime(sessionId);
    return;
  }
  useProjectStore.getState().setAgentStatus(sessionId, "running");
  if (useChatStore.getState().activeSessionId === sessionId) {
    useChatStore.getState().setStreaming(true);
  }
  scheduleRecoveredRuntimeMonitor(sessionId);
};

const reconcileSessionRunningState = async (
  sessionId: string,
  hooks?: SendMessageHooks,
  options: { allowUnknownWhenRendererIdle?: boolean } = {},
) => {
  const rendererRunning = isRunning(sessionId, hooks);
  const backendActivity = await getBackendSessionActivity(sessionId);
  if (backendActivity === "busy") {
    useProjectStore.getState().setAgentStatus(sessionId, "running");
    if (useChatStore.getState().activeSessionId === sessionId) useChatStore.getState().setStreaming(true);
    return true;
  }
  if (backendActivity === "idle") {
    if (rendererRunning) cleanupStaleRendererRuntime(sessionId, hooks);
    return false;
  }
  if (backendActivity === "missing") {
    cleanupStaleRendererRuntime(sessionId, hooks);
    clearMissingRuntimeInitialization(sessionId);
    return false;
  }
  // A failed state query must not turn an uncertain renderer state into a
  // destructive cleanup or an unsafe immediate send. A pristine/new runtime
  // is the one exception: it cannot own a preceding turn, so its first send
  // must remain usable while a temporarily mismatched preload lacks the state
  // query IPC.
  return rendererRunning || options.allowUnknownWhenRendererIdle !== true;
};

const clearForkContext = (sessionId: string) => {
  const { project, session } = getSessionCommandTarget(sessionId);
  if (session.forkContext) useProjectStore.getState().setSessionForkContext(project.id, sessionId, undefined);
};

const settleFailedSend = (sessionId: string, hooks?: SendMessageHooks) => {
  useChatStore.getState().finishAllAssistantProcesses(Date.now(), "interrupted", sessionId);
  if (useChatStore.getState().activeSessionId === sessionId) useChatStore.getState().setStreaming(false);
  useProjectStore.getState().setAgentStatus(sessionId, "idle");
  hooks?.onSendFailureCleanup?.(sessionId);
};

const appendSendFailureNotice = (sessionId: string, detail: string) => {
  const chat = useChatStore.getState();
  const messages = chat.sessionMessages[sessionId] || (
    chat.activeSessionId === sessionId ? chat.messages : []
  );
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      latestUserIndex = index;
      break;
    }
  }
  if (messages.slice(latestUserIndex + 1).some((message) => (
    message.role === "assistant" && message.content.includes(uiText.process.modelRequestFailed)
  ))) return;

  chat.appendLastAssistantContent(formatModelRequestFailure(detail), sessionId);
};

export async function sendMessage(input: {
  sessionId: string;
  clientMessageId: string;
  message: PreparedSessionMessage;
  queueIfRunning?: boolean;
  /** 运行中入队时插到待发送区首位，而不是追加到队尾。 */
  queuePosition?: "front" | "back";
  throwOnFailure?: boolean;
  hooks?: SendMessageHooks;
}): Promise<SendMessageResult> {
  if (!input.sessionId || !input.clientMessageId) throw new Error("INVALID_REQUEST");
  const message = input.message;
  if (!message.displayContent.trim() && !message.sendContent.trim() && !message.messageImages?.length && !message.sessionReferences?.length && !message.action) {
    throw new Error("INVALID_REQUEST");
  }

  return withSessionSendLock(input.sessionId, async () => {
    let { session } = getSessionCommandTarget(input.sessionId);
    if (session.closed) throw new Error("SESSION_CLOSED");
    if (message.action && !supportsAgentActions(session.agentId)) {
      throw new Error("ACTION_NOT_SUPPORTED");
    }
    // 远程发送或启动竞态可能绕过普通的会话点击路径，发送前仍需确保
    // 目标会话的最近一页已经恢复，避免在空数组上追加消息覆盖历史。
    await ensureSessionMessagesLoaded(input.sessionId);

    const enqueue = (): SendMessageResult => {
      const chat = useChatStore.getState();
      const existing = (chat.messageQueues[input.sessionId] || [])
        .find((item) => item.id === input.clientMessageId);
      const queued: QueuedMessage = {
        id: input.clientMessageId,
        sessionId: input.sessionId,
        editableContent: message.editableContent,
        displayContent: message.displayContent,
        sendContent: message.sendContent,
        messageImages: message.messageImages,
        sessionReferences: message.sessionReferences,
        agentImages: message.agentImages,
        planModeEnabled: message.planModeEnabled,
        permissionMode: message.permissionMode,
        action: message.action,
        editableDraft: message.editableDraft,
        composerDocument: message.composerDocument,
        createdAt: existing?.createdAt ?? Date.now(),
        status: "queued" as const,
      };
      // upsertQueuedMessage 对不存在的项插到待发送区最前，但排在已插话（sending）的项之后，
      // 多条插话的列表顺序才和实际注入顺序一致；普通发送仍追加到队尾。
      if (existing || input.queuePosition === "front") chat.upsertQueuedMessage(queued);
      else chat.enqueueMessage(queued);
      if (message.forkContextUsed) clearForkContext(input.sessionId);
      return { queued: true, clientMessageId: input.clientMessageId };
    };

    const chatBeforeAdmission = useChatStore.getState();
    const messagesBeforeAdmission = chatBeforeAdmission.activeSessionId === input.sessionId
      ? chatBeforeAdmission.messages
      : chatBeforeAdmission.sessionMessages[input.sessionId] || [];
    const allowUnknownWhenRendererIdle =
      !useProjectStore.getState().initializedSessionIds.has(input.sessionId) ||
      !messagesBeforeAdmission.some((candidate) => candidate.role === "user" || candidate.role === "assistant");

    // Reconcile against the backend before initialization: model/thinking
    // synchronization is unsafe while any Agent still has an active turn.
    if (
      input.queueIfRunning !== false &&
      await reconcileSessionRunningState(input.sessionId, input.hooks, { allowUnknownWhenRendererIdle })
    ) {
      return enqueue();
    }

    ({ session } = await initializeSession(input.sessionId));
    if (session.closed || !sessionIsOpen(input.sessionId)) {
      input.hooks?.onSendFailureCleanup?.(input.sessionId);
      return { queued: false, clientMessageId: input.clientMessageId, abandoned: true };
    }
    // Initialization is asynchronous, so re-check in case another sender started the session meanwhile.
    if (
      input.queueIfRunning !== false &&
      await reconcileSessionRunningState(input.sessionId, input.hooks, { allowUnknownWhenRendererIdle })
    ) {
      return enqueue();
    }

    const commit = input.hooks?.commit || ((action: () => void) => action());
    commit(() => {
      useChatStore.getState().addMessage({
        id: input.clientMessageId,
        role: "user",
        content: message.displayContent,
        timestamp: Date.now(),
        images: message.messageImages,
        sessionReferences: message.sessionReferences,
        action: message.action,
        composerDraft: createComposerDraftSnapshot(message.editableDraft),
        composerDocument: message.composerDocument,
      }, input.sessionId);
      useProjectStore.getState().setAgentStatus(input.sessionId, "running");
      if (useChatStore.getState().activeSessionId === input.sessionId) useChatStore.getState().setStreaming(true);
      input.hooks?.onSendStarted?.(input.sessionId);
    });
    if (message.forkContextUsed) clearForkContext(input.sessionId);
    input.hooks?.onOptimisticMessage?.(input.sessionId);

    try {
      const chat = useChatStore.getState();
      const model = getSessionModel(input.sessionId) ||
        (chat.activeSessionId === input.sessionId ? chat.currentModel : null);
      if (model) {
        // 手机端可直接向后台会话发送消息，首轮前不一定有桌面面板同步私有模型窗口。
        const modelResult = await window.electronAPI.agentSetModel(
          model.provider, model.id, input.sessionId, model.contextWindow,
        );
        if (!modelResult.success) throw new Error(modelResult.error || "MODEL_SWITCH_FAILED");
      }
      const storedThinking = getSessionThinking(input.sessionId);
      const thinking = storedThinking && getModelThinkingLevels(model).length > 0
        ? normalizeModelThinkingLevel(storedThinking, model)
        : undefined;
      if (thinking) {
        const thinkingResult = await window.electronAPI.agentSetThinkingLevel(thinking, input.sessionId);
        if (!thinkingResult.success) throw new Error(thinkingResult.error || "THINKING_LEVEL_FAILED");
        if (thinking !== storedThinking) {
          saveSessionThinking(input.sessionId, thinking);
          if (chat.activeSessionId === input.sessionId) chat.setThinkingLevel(thinking);
        }
      }
      if (!sessionIsOpen(input.sessionId)) {
        input.hooks?.onSendFailureCleanup?.(input.sessionId);
        return { queued: false, clientMessageId: input.clientMessageId, abandoned: true };
      }
      const result = await window.electronAPI.agentSendMessage(
        message.sendContent,
        message.agentImages,
        input.sessionId,
        {
          planModeEnabled: !!message.planModeEnabled,
          permissionMode: message.permissionMode,
          clientMessageId: input.clientMessageId,
          ...(message.action ? { action: message.action } : {}),
        },
      );
      // 最后一次空闲检查与 IPC 入场之间也可能刚好开始压缩。后端明确没接收
      // 这条输入才允许回退，不对超时或不确定是否送达的错误自动重发。
      if (!result.success && result.error === "CODEX_COMPACTING" && sessionIsOpen(input.sessionId)) {
        input.hooks?.onSendFailureCleanup?.(input.sessionId);
        useChatStore.getState().discardUnsentUserMessage(input.sessionId, input.clientMessageId);
        return enqueue();
      }
      if (!result.success) throw new Error(result.error || "SEND_FAILED");
      if (!sessionIsOpen(input.sessionId)) {
        input.hooks?.onSendFailureCleanup?.(input.sessionId);
        return { queued: false, clientMessageId: input.clientMessageId, abandoned: true };
      }
    } catch (error) {
      if (!sessionIsOpen(input.sessionId)) {
        input.hooks?.onSendFailureCleanup?.(input.sessionId);
        return { queued: false, clientMessageId: input.clientMessageId, abandoned: true };
      }
      const detail = getErrorMessage(error);
      if (sessionIsOpen(input.sessionId)) {
        appendSendFailureNotice(input.sessionId, detail);
        settleFailedSend(input.sessionId, input.hooks);
      }
      if (input.throwOnFailure) throw error;
      return { queued: false, clientMessageId: input.clientMessageId, error: detail };
    }
    return { queued: false, clientMessageId: input.clientMessageId };
  });
}

export async function abortSession(sessionId: string, context: AbortCommandContext) {
  getSessionCommandTarget(sessionId);
  const success = await context.abortSession(sessionId);
  if (!success) throw new Error("ABORT_FAILED");
  context.clearPendingInteraction?.(sessionId);
  return { success: true };
}

async function setModelInternal(
  sessionId: string,
  model: Pick<ModelInfo, "id" | "provider">,
  options: { models?: ModelInfo[]; isProcessActive?: (sessionId: string) => boolean } = {},
) {
  // 切换模型只更新会话级参数；Pi、Codex 和 OpenCode 会将它用于后续请求，
  // 无需重启进程或打断当前响应，因此运行期间也可以切换。
  const { session } = await initializeSession(sessionId);
  const models = options.models || await window.electronAPI.agentGetModels(sessionId) as ModelInfo[];
  const selected = models.find((candidate) => candidate.provider === model.provider && candidate.id === model.id);
  if (!selected) throw new Error("MODEL_NOT_FOUND");
  const previous = getSessionModel(sessionId) ||
    (useChatStore.getState().activeSessionId === sessionId ? useChatStore.getState().currentModel : null);
  let availableModels = models;
  if (requiresProviderActivation(session.agentId) && previous && previous.provider !== selected.provider) {
    const activation = await window.electronAPI.agentConfigActivate(session.agentId, selected.provider);
    if (!activation.success) throw new Error(activation.error || "PROVIDER_ACTIVATION_FAILED");
    if (activation.models?.length) availableModels = activation.models as ModelInfo[];
  }
  const result = await window.electronAPI.agentSetModel(selected.provider, selected.id, sessionId);
  if (!result.success) throw new Error(result.error || "MODEL_SWITCH_FAILED");
  const refreshedModels = await window.electronAPI.agentGetModels(sessionId) as ModelInfo[];
  if (refreshedModels.length > 0) availableModels = refreshedModels;
  const effectiveModel = availableModels.find((candidate) =>
    candidate.provider === selected.provider && candidate.id === selected.id
  ) || selected;
  saveSessionModel(sessionId, effectiveModel);
  // 上下文读数属于会话，不随选中的模型走：换模型只是换窗口，读数仍然有效，
  // 按新窗口重算比例即可。以前这里直接清空，结果「切过去再切回来」（中间没有
  // 产生任何请求）之后界面变成空数据，看起来像上下文被清掉了。
  syncContextUsageToModel(sessionId, effectiveModel);
  applyActiveModels(sessionId, availableModels, effectiveModel);
  await reconcileThinkingForModel(sessionId, session.agentId, effectiveModel);
  appendModelChangeDivider(sessionId, previous, effectiveModel);
  return { model: effectiveModel, models: availableModels, previous };
}

/**
 * 把已有的上下文读数搬到新模型的窗口上。
 *
 * `usedTokens` 是「上一次请求实际带上的上下文长度」，属于会话而不是某个模型，
 * 换模型后仍然成立；要换的只有窗口和由它算出的比例。读数为空时只更新窗口，
 * 让用户至少能看到新模型的总量。
 */
function syncContextUsageToModel(sessionId: string, model: ModelInfo) {
  const chat = useChatStore.getState();
  const usage = chat.contextUsageBySession[sessionId] ?? getSessionContextUsage(sessionId);
  if (!usage) return;
  const contextWindow = model.contextWindow ?? usage.contextWindow;
  const usedTokens = usage.usedTokens;
  const nextUsage: SessionContextUsage = {
    ...usage,
    contextWindow,
    remainingTokens: contextWindow && usedTokens !== undefined
      ? Math.max(0, contextWindow - usedTokens)
      : undefined,
    usageRatio: contextWindow && usedTokens !== undefined
      ? Math.min(1, usedTokens / contextWindow)
      : undefined,
    // 读数保留，只是从现在起按当前模型的窗口解释。
    model: { provider: model.provider, id: model.id },
  };
  chat.setSessionContextUsage(sessionId, nextUsage);
  saveSessionContextUsage(sessionId, nextUsage);
}

/** 模型切换成功后在聊天流插入 divider；新模型与上一回合实际运行模型不同时附加性能提示。 */
function appendModelChangeDivider(
  sessionId: string,
  previous: Pick<ModelInfo, "id" | "provider" | "name"> | null,
  effectiveModel: ModelInfo,
) {
  if (!previous) return;
  if (previous.id === effectiveModel.id && previous.provider === effectiveModel.provider) return;
  const chatState = useChatStore.getState();
  const sourceMessages = sessionId === chatState.activeSessionId
    ? chatState.messages
    : chatState.sessionMessages[sessionId] || [];
  // 会话还没进行过对话（无任何 user/assistant 消息）时不插 divider：没有"中途"可言。
  const hasConversation = sourceMessages.some((msg) => msg.role === "user" || msg.role === "assistant");
  if (!hasConversation) return;
  // 对话「实际运行模型」以最近一条带 modelLabel 的 assistant 消息为准：
  // 仅切换选择器不发消息时，两者可能不同，此时不算中途换模。
  let lastRunLabel: string | undefined;
  for (let i = sourceMessages.length - 1; i >= 0; i -= 1) {
    const candidate = sourceMessages[i];
    if (candidate.role === "assistant" && candidate.modelLabel) {
      lastRunLabel = candidate.modelLabel;
      break;
    }
  }
  const from = previous.name || previous.id;
  const to = effectiveModel.name || effectiveModel.id;
  chatState.upsertModelChangeDivider({
    id: crypto.randomUUID(),
    role: "system",
    systemType: "model_change",
    content: `模型已从 ${from} 更改为 ${to}`,
    timestamp: Date.now(),
    modelChange: {
      from,
      to,
      performanceHint: !!lastRunLabel && lastRunLabel !== to,
    },
  }, sessionId);
}

export async function setModel(
  sessionId: string,
  model: Pick<ModelInfo, "id" | "provider">,
  options: { models?: ModelInfo[]; isProcessActive?: (sessionId: string) => boolean } = {},
) {
  return withModelChangeLock(sessionId, () => setModelInternal(sessionId, model, options));
}

/**
 * 档位校验用哪个模型对象：优先带档位声明的那个。
 * 旧版本的会话持久化记录里可能没有 supportedThinkingLevels，此时以界面上
 * 当前模型的声明为准，否则会把用户实际配置的档位误判成不支持。
 */
const pickThinkingCapabilityModel = <T extends { supportedThinkingLevels?: string[] }>(
  persisted: T | null | undefined,
  active: T | null | undefined,
) => {
  if (persisted && normalizeSupportedThinkingLevels(persisted.supportedThinkingLevels).length > 0) {
    return persisted;
  }
  return active || persisted || null;
};

/**
 * 档位是否可选：
 * - 模型声明了档位 → 按声明判断；
 * - 没声明（旧数据/后端未上报能力）→ 只放行 Hpp 已知档位，不给任意字符串开口子，
 *   真实能不能用由后端最终裁决（例如 claude 会把 minimal/ultra 映射到 SDK 档位）。
 */
const canSelectThinkingLevel = (
  model: { reasoning: boolean; thinkingLevelMode?: "levels" | "toggle"; supportedThinkingLevels?: string[] },
  level: string,
) => {
  if (normalizeSupportedThinkingLevels(model.supportedThinkingLevels).length > 0) {
    return isModelThinkingLevelSelectable(model, level);
  }
  return THINKING_LEVELS.some((candidate) => candidate.id === level);
};

export async function setThinking(
  sessionId: string,
  level: string,
  options: { isProcessActive?: (sessionId: string) => boolean } = {},
) {
  // Adjusting the thinking level only updates session-level parameters (it
  // does not interrupt the currently-streaming turn), so allow it while the
  // agent is running.
  const normalizedLevel = normalizeThinkingLevelId(level);
  const chat = useChatStore.getState();
  const knownModel = pickThinkingCapabilityModel(
    getSessionModel(sessionId),
    chat.activeSessionId === sessionId ? chat.currentModel : null,
  );
  if (knownModel && !canSelectThinkingLevel(knownModel, normalizedLevel)) {
    throw new Error("UNSUPPORTED_THINKING_LEVEL");
  }
  await initializeSession(sessionId);
  const model = pickThinkingCapabilityModel(
    getSessionModel(sessionId),
    chat.activeSessionId === sessionId ? chat.currentModel : null,
  );
  if (!model || !canSelectThinkingLevel(model, normalizedLevel)) {
    throw new Error("UNSUPPORTED_THINKING_LEVEL");
  }
  const previous = getSessionThinking(sessionId) ||
    (useChatStore.getState().activeSessionId === sessionId ? useChatStore.getState().thinkingLevel : "medium");
  const result = await window.electronAPI.agentSetThinkingLevel(normalizedLevel, sessionId);
  if (!result.success) throw new Error(result.error || "THINKING_LEVEL_FAILED");
  saveSessionThinking(sessionId, normalizedLevel);
  saveSessionModelThinking(sessionId, model, normalizedLevel);
  if (useChatStore.getState().activeSessionId === sessionId) useChatStore.getState().setThinkingLevel(normalizedLevel);
  return { level: normalizedLevel, previous };
}

export async function reloadSession(sessionId: string) {
  if (isRunning(sessionId)) throw new Error("SESSION_BUSY");
  const { session } = await initializeSession(sessionId);
  const result: AgentReloadConfigResult = await window.electronAPI.agentReloadConfig(session.agentId, sessionId);
  if (!result.success) throw new Error(result.error || "SESSION_RELOAD_FAILED");
  const models = (result.models || []) as ModelInfo[];
  const selected = selectSessionModel(sessionId, models);
  if (selected) {
    const modelResult = await window.electronAPI.agentSetModel(selected.provider, selected.id, sessionId);
    if (!modelResult.success) throw new Error(modelResult.error || "MODEL_SWITCH_FAILED");
    saveSessionModel(sessionId, selected);
  }
  applyActiveModels(sessionId, models, selected, { allowEmpty: true });
  if (selected) await reconcileThinkingForModel(sessionId, session.agentId, selected);
  return { ...result, models };
}

export async function getAvailableModels(sessionId: string) {
  const initialized = await initializeSession(sessionId);
  if (initialized.models && initialized.models.length > 0) return initialized.models;
  try {
    const models = await window.electronAPI.agentGetModels(sessionId) as ModelInfo[];
    if (models.length > 0) return models;
    return getRetainedActiveModels(sessionId);
  } catch (error) {
    const retainedModels = getRetainedActiveModels(sessionId);
    if (retainedModels.length > 0) return retainedModels;
    throw error;
  }
}

/**
 * 不等初始化完成、只读 Hpp 配置的模型目录。
 * Pi / Claude / Codex 的 modelListMode 是 "configured"，目录完全来自 models.json /
 * settings.json，与 worker 启动无关。新会话可以先拿到这份目录立即渲染，
 * 避免为显示模型名白等一次 worker 握手（实测 ~1s）。
 */
export async function getConfiguredModels(sessionId: string, agentId?: string): Promise<ModelInfo[]> {
  try {
    const models = await window.electronAPI.agentGetModels(sessionId, agentId) as ModelInfo[];
    if (models.length > 0) return models;
    return getRetainedActiveModels(sessionId);
  } catch {
    return getRetainedActiveModels(sessionId);
  }
}

export async function getActions(sessionId: string, reload = false): Promise<AgentActionCatalogEntry[]> {
  const { session } = getSessionCommandTarget(sessionId);
  if (!supportsAgentActions(session.agentId)) return [];
  await initializeSession(sessionId, { refreshModels: false });
  return window.electronAPI.agentListActions(sessionId, { reload });
}

export async function getSessionCommandConfig(sessionId: string, includeModels = false) {
  const chat = useChatStore.getState();
  const isActiveSession = chat.activeSessionId === sessionId;
  // 活跃会话以运行时状态为准，避免把已失效的持久化模型重新发给
  // Web/移动端；非活跃会话仍可使用其独立保存的模型设置。
  const model = isActiveSession ? chat.currentModel : getSessionModel(sessionId);
  const storedThinking = (model ? getSessionModelThinking(sessionId, model) : null) ||
    (isActiveSession ? chat.thinkingLevel : getSessionThinking(sessionId) || "medium");
  return {
    model,
    thinkingLevel: normalizeModelThinkingLevel(storedThinking, model),
    availableModels: includeModels ? await getAvailableModels(sessionId) : undefined,
  };
}

export const getSessionCommandStatus = (sessionId: string) =>
  useProjectStore.getState().agentStatuses[sessionId] || "idle";

export const getAllSessionCommandIds = () => useProjectStore.getState().projects
  .flatMap((project) => project.sessions.map((session) => session.id));

export async function prepareSessionReferenceContext(
  sessionId: string,
  referenceIds: string[],
  maxReferences: number,
) {
  const { project, session } = getSessionCommandTarget(sessionId);
  const uniqueIds = [...new Set(referenceIds)].slice(0, maxReferences);
  const sourceSessions = uniqueIds.map((sourceSessionId) => {
    if (sourceSessionId === sessionId) throw new Error("INVALID_SESSION_REFERENCE");
    const source = project.sessions.find((candidate) => candidate.id === sourceSessionId);
    if (!source) throw new Error("INVALID_SESSION_REFERENCE");
    return source;
  });
  await Promise.all(sourceSessions.map((source) => ensureSessionMessagesLoaded(source.id)));
  const sessionMessages = useChatStore.getState().sessionMessages;
  const references = sourceSessions.map((source) =>
    createSessionReferenceSnapshot(source, sessionMessages[source.id] || [], project.name));
  return {
    session,
    references,
    contextBlocks: [session.forkContext?.context, buildSessionReferencesContext(references)]
      .filter((value): value is string => !!value),
    messageReferences: references.map((reference) => ({
      sourceSessionId: reference.sourceSessionId,
      sourceTitle: reference.sourceTitle,
    })),
    displayText: getReferencesDisplayText(references),
  };
}

// Register guidance before invoking the main-process IPC. Some backends (most
// notably OpenCode) can emit guidance_response_started before the IPC promise
// resolves. Tracking transport acceptance and response start separately keeps
// that early event from being lost without rendering a bubble for a failed send.
interface PendingGuidanceData {
  guidanceEntryId: string;
  queueItemId: string;
  /** 后端给的引导 id，撤回时用它点名；不支持撤回的后端为 undefined。 */
  guidanceId?: string;
  displayContent: string;
  composerDocument: ComposerDocument | null;
  messageImages: Array<{ id: string; src: string; name: string }> | undefined;
  sendAccepted: boolean;
  responseStarted: boolean;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * 同一会话里可能有**多条**引导同时在途。
 *
 * 最初这里只允许一条，因为确认状态是按会话存的：第二条会覆盖第一条，
 * 于是第一条的队列项永远等不到自己的交付事件、卡在「等待调度」。
 * 现在改成按到达顺序排队的数组 —— 后端按同样顺序交付，确认时取最老的那条。
 */
const pendingGuidanceConfirmations = new Map<string, PendingGuidanceData[]>();

/** 同时在途的引导上限。再多说明用户在刷屏，先让队列消化掉一些。 */
const MAX_PENDING_GUIDANCE = 8;

const listPendingGuidance = (sessionId: string): PendingGuidanceData[] =>
  pendingGuidanceConfirmations.get(sessionId) || [];

/** 从在途列表里摘掉一条；返回它是否还在（不在说明已被取消或已确认）。 */
function dropPendingGuidance(sessionId: string, pending: PendingGuidanceData): boolean {
  const queue = pendingGuidanceConfirmations.get(sessionId);
  if (!queue) return false;
  const next = queue.filter((entry) => entry !== pending);
  if (next.length === queue.length) return false;
  if (next.length > 0) pendingGuidanceConfirmations.set(sessionId, next);
  else pendingGuidanceConfirmations.delete(sessionId);
  if (pending.fallbackTimer) clearTimeout(pending.fallbackTimer);
  return true;
}

function commitPendingGuidanceResponse(sessionId: string, pending: PendingGuidanceData) {
  if (!pending.sendAccepted || !pending.responseStarted) return;
  if (!dropPendingGuidance(sessionId, pending)) return;
  if (!sessionIsOpen(sessionId)) return;
  useChatStore.getState().appendLastAssistantProcessEntry({
    id: pending.guidanceEntryId,
    type: "info",
    kind: USER_GUIDANCE_PROCESS_KIND,
    toolKind: "guidance_messages",
    title: "插话",
    detail: pending.displayContent || undefined,
    timestamp: Date.now(),
    state: "completed",
    completedAt: Date.now(),
    guidanceDocument: pending.composerDocument
      ? cloneComposerDocument(pending.composerDocument)
      : undefined,
    guidanceImages: pending.messageImages?.map((image) => ({ ...image })),
  }, sessionId);
  useChatStore.getState().removeQueuedMessage(sessionId, pending.queueItemId);
}

export function confirmGuidanceResponse(sessionId: string) {
  // 后端按发送顺序交付引导，所以每次确认对应**最老**的那条在途记录。
  const pending = listPendingGuidance(sessionId)[0];
  if (!pending) return;
  pending.responseStarted = true;
  commitPendingGuidanceResponse(sessionId, pending);
}

export function clearPendingGuidanceConfirmation(sessionId: string) {
  const queue = pendingGuidanceConfirmations.get(sessionId);
  if (!queue) return;
  pendingGuidanceConfirmations.delete(sessionId);
  for (const pending of queue) {
    if (pending.fallbackTimer) clearTimeout(pending.fallbackTimer);
  }
}

export function cancelPendingGuidance(sessionId: string) {
  const queue = pendingGuidanceConfirmations.get(sessionId);
  if (!queue) return;
  pendingGuidanceConfirmations.delete(sessionId);
  const chat = useChatStore.getState();
  for (const pending of queue) {
    if (pending.fallbackTimer) clearTimeout(pending.fallbackTimer);
    chat.removeQueuedMessage(sessionId, pending.queueItemId);
  }
}

const GUIDANCE_CONFIRM_TIMEOUT_MS = 120_000;

export async function guideQueuedMessage(sessionId: string, queueItemId: string) {
  return withSessionSendLock(sessionId, async () => {
    const { session } = getSessionCommandTarget(sessionId);
    if (session.closed) throw new Error("SESSION_CLOSED");
    if (!supportsGuidance(session.agentId)) throw new Error("GUIDANCE_NOT_SUPPORTED");
    if (!isRunning(sessionId)) throw new Error("SESSION_NOT_RUNNING");
    const chat = useChatStore.getState();
    const item = (chat.messageQueues[sessionId] || []).find((candidate) => candidate.id === queueItemId);
    if (!item) throw new Error("QUEUE_ITEM_NOT_FOUND");
    if (item.status === "sending") throw new Error("QUEUE_ITEM_BUSY");
    if (item.action) throw new Error("GUIDANCE_NOT_SUPPORTED_FOR_ACTION");
    const pendingQueue = listPendingGuidance(sessionId);
    if (pendingQueue.length >= MAX_PENDING_GUIDANCE) {
      throw new Error(`插话排队过多（上限 ${MAX_PENDING_GUIDANCE} 条），等前面的注入完再发`);
    }
    const pending: PendingGuidanceData = {
      guidanceEntryId: `guidance-${item.id}`,
      queueItemId,
      displayContent: item.displayContent || "",
      composerDocument: item.composerDocument ? cloneComposerDocument(item.composerDocument) : null,
      messageImages: item.messageImages,
      sendAccepted: false,
      responseStarted: false,
      fallbackTimer: null,
    };
    chat.markQueuedMessageSending(sessionId, queueItemId);
    pendingGuidanceConfirmations.set(sessionId, [...pendingQueue, pending]);
    try {
      const result = await window.electronAPI.agentSendGuidance(
        item.sendContent,
        item.agentImages,
        sessionId,
        {
          planModeEnabled: !!item.planModeEnabled,
          permissionMode: item.permissionMode,
          // 让 CLI 在历史/实时确认/resume 回放里沿用 Hpp 的队列项 id，便于对账。
          clientMessageId: item.id,
        },
      );
      // 原生 Compact 明确拒收，不能记成已送达或发送失败。保留原队列项，
      // 等普通发送路径在会话空闲后消费；取消/关闭过的项不要重新创建。
      if (!result.success && result.error === "CODEX_COMPACTING") {
        if (dropPendingGuidance(sessionId, pending) && sessionIsOpen(sessionId)) {
          useChatStore.getState().clearQueuedMessageError(sessionId, queueItemId);
        }
        return { success: true, queued: true, queueItemId };
      }
      if (!result.success) throw new Error(result.error || "GUIDANCE_FAILED");
      if (result.guidanceId) pending.guidanceId = result.guidanceId;
      // The turn may have been interrupted while the guidance request was in
      // flight. In that case none of the in-flight guidances can be steered
      // into a running turn, so drop them all instead of leaving them sitting
      // in the queue until the confirmation timeout.
      if (!isRunning(sessionId)) {
        cancelPendingGuidance(sessionId);
        useChatStore.getState().removeQueuedMessage(sessionId, queueItemId);
        return { success: true, queueItemId };
      }
      // An abort/disconnect handler may already have cancelled this guidance
      // while the IPC request was in flight. Never recreate it afterward.
      if (!listPendingGuidance(sessionId).includes(pending)) {
        return { success: true, queueItemId };
      }
      pending.sendAccepted = true;
      if (pending.responseStarted) {
        commitPendingGuidanceResponse(sessionId, pending);
      } else {
        // Backends normally emit guidance_response_started once the guidance
        // enters the agent message flow. The fallback prevents a permanently
        // stuck queue item if an adapter loses that event.
        pending.fallbackTimer = setTimeout(() => {
          // 确认的是「这一条」，不是队首：多条在途时按序超时，不能让后一条
          // 提前把前一条确认掉。
          pending.responseStarted = true;
          commitPendingGuidanceResponse(sessionId, pending);
        }, GUIDANCE_CONFIRM_TIMEOUT_MS);
      }
      return { success: true, queueItemId };
    } catch (error) {
      dropPendingGuidance(sessionId, pending);
      const message = getErrorMessage(error);
      if (sessionIsOpen(sessionId)) {
        if (message.includes("SESSION_NOT_RUNNING")) {
          // 插话请求到达时回合刚好收尾（CodeBuddy 在 result 后不再接受
          // 追加输入）。把队列项放回 queued，让普通派发路径用新回合发送，
          // 不能把用户刚写的内容删掉或标成失败。
          useChatStore.getState().clearQueuedMessageError(sessionId, queueItemId);
          return { success: true, queued: true, deferred: true, queueItemId };
        }
        if (!isRunning(sessionId)) {
          useChatStore.getState().removeQueuedMessage(sessionId, queueItemId);
        } else {
          useChatStore.getState().markQueuedMessageFailed(sessionId, queueItemId, message);
        }
      }
      throw error;
    }
  });
}

/**
 * 撤回一条还在「等待调度」的引导：后端把它从 steer 队列里摘掉，队列项回到普通排队。
 *
 * 必须真的撤回、而不是只改本地状态：Pi 的 steer 早就进了队列，只删本地记录会让
 * 模型收到一条界面上不存在的指令（幽灵引导）。撤不回来（已交付、后端不支持）就
 * 明确失败，交回调用方提示，不假装成功。
 */
export async function cancelQueuedGuidance(sessionId: string, queueItemId: string) {
  return withSessionSendLock(sessionId, async () => {
    const pending = listPendingGuidance(sessionId).find((entry) => entry.queueItemId === queueItemId);
    if (!pending) throw new Error("QUEUE_ITEM_NOT_FOUND");
    const cancel = window.electronAPI.agentCancelGuidance;
    if (!pending.guidanceId || typeof cancel !== "function") {
      throw new Error("这条插话无法撤回：当前 Agent 不支持");
    }
    const result = await cancel(sessionId, pending.guidanceId);
    if (!result.success) throw new Error(result.error || "撤回插话失败");
    if (!result.cancelled) {
      throw new Error(result.reason === "delivered"
        ? "插话已送达模型，无法撤回"
        : "撤回插话失败，请稍后重试");
    }
    dropPendingGuidance(sessionId, pending);
    // 回到普通排队：下一轮当普通消息发出，也可以再点一次「引导」。
    useChatStore.getState().clearQueuedMessageError(sessionId, queueItemId);
    return { success: true, queueItemId };
  });
}

export function editQueuedMessage(sessionId: string, queueItemId: string, message: PreparedSessionMessage) {
  getSessionCommandTarget(sessionId);
  if ((message.editableContent || "").length > 200_000) throw new Error("MESSAGE_TOO_LARGE");
  const chat = useChatStore.getState();
  const item = (chat.messageQueues[sessionId] || []).find((candidate) => candidate.id === queueItemId);
  if (!item) throw new Error("QUEUE_ITEM_NOT_FOUND");
  if (item.status === "sending") throw new Error("QUEUE_ITEM_BUSY");
  if (
    !message.displayContent.trim() && !message.sendContent.trim() && !message.messageImages?.length &&
    !message.sessionReferences?.length && !message.action
  ) throw new Error("INVALID_REQUEST");
  const updated: QueuedMessage = {
    id: item.id,
    sessionId: item.sessionId,
    editableContent: message.editableContent,
    displayContent: message.displayContent,
    sendContent: message.sendContent,
    messageImages: message.messageImages,
    sessionReferences: message.sessionReferences,
    agentImages: message.agentImages,
    planModeEnabled: item.planModeEnabled,
    permissionMode: item.permissionMode,
    action: message.action,
    editableDraft: message.editableDraft,
    composerDocument: message.composerDocument,
    createdAt: item.createdAt,
    status: "queued",
    error: undefined,
  };
  chat.upsertQueuedMessage(updated);
  return {
    success: true,
    queueItem: {
      id: updated.id,
      editableContent: updated.editableContent,
      displayContent: updated.displayContent,
      messageImages: updated.messageImages,
      sessionReferences: updated.sessionReferences,
      action: updated.action,
      status: updated.status,
    },
  };
}

export function reorderQueuedMessage(sessionId: string, queueItemId: string, toIndex: number) {
  getSessionCommandTarget(sessionId);
  const chat = useChatStore.getState();
  const queue = chat.messageQueues[sessionId] || [];
  const item = queue.find((candidate) => candidate.id === queueItemId);
  if (!item) throw new Error("QUEUE_ITEM_NOT_FOUND");
  if (item.status === "sending") throw new Error("QUEUE_ITEM_BUSY");
  if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= queue.length) throw new Error("INVALID_QUEUE_INDEX");
  chat.reorderQueuedMessage(sessionId, queueItemId, toIndex);
  return { success: true, queueItemId, toIndex };
}

export function removeQueuedMessage(sessionId: string, queueItemId: string) {
  getSessionCommandTarget(sessionId);
  const item = (useChatStore.getState().messageQueues[sessionId] || [])
    .find((candidate) => candidate.id === queueItemId);
  if (!item) throw new Error("QUEUE_ITEM_NOT_FOUND");
  if (item.status === "sending") throw new Error("QUEUE_ITEM_BUSY");
  useChatStore.getState().removeQueuedMessage(sessionId, queueItemId);
  return { success: true, queueItemId };
}

export async function setPlanMode(enabled: boolean) {
  const data = await window.electronAPI.loadData("settings").catch(() => null);
  const settings = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const general = settings.general && typeof settings.general === "object" && !Array.isArray(settings.general)
    ? settings.general as Record<string, unknown>
    : {};
  const result = await window.electronAPI.saveData("settings", {
    ...settings,
    general: { ...general, planModeEnabled: enabled },
  });
  if (!result.success) throw new Error(result.error || "SETTINGS_SAVE_FAILED");
  window.dispatchEvent(new CustomEvent("agent-settings-updated", { detail: { planModeEnabled: enabled } }));
  return { enabled };
}

export async function setPermissionMode(mode: AgentPermissionMode) {
  const normalizedMode = normalizeAgentPermissionMode(mode);
  const data = await window.electronAPI.loadData("settings").catch(() => null);
  const settings = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const general = settings.general && typeof settings.general === "object" && !Array.isArray(settings.general)
    ? settings.general as Record<string, unknown>
    : {};
  const result = await window.electronAPI.saveData("settings", {
    ...settings,
    general: { ...general, permissionMode: normalizedMode },
  });
  if (!result.success) throw new Error(result.error || "SETTINGS_SAVE_FAILED");
  window.dispatchEvent(new CustomEvent("agent-settings-updated", { detail: { permissionMode: normalizedMode } }));
  return { mode: normalizedMode };
}

export async function respondToInteraction(
  input: { sessionId: string; cancelled?: boolean; confirmed?: boolean; answers?: unknown[]; text?: string },
  context: InteractionCommandContext,
) {
  return withSessionSendLock(input.sessionId, async () => {
    const pending = context.getPendingInteraction
      ? context.getPendingInteraction(input.sessionId)
      : context.pendingInteraction;
    if (!pending || pending.sessionId !== input.sessionId) throw new Error("INTERACTION_NOT_FOUND");
    const cancelled = input.cancelled === true;
    const isConfirmation = pending.method?.toLowerCase() === "confirm";
    const isPermissionChoice = !isConfirmation && pending.method?.toLowerCase().includes("permission") === true;
    const confirmed = isConfirmation ? input.confirmed === true : undefined;
    const answers = input.answers;
    const summary = isConfirmation
      ? (confirmed ? "允许" : "拒绝")
      : input.text || answers?.map(getQuestionnaireAnswerLabel)
        .filter(Boolean).join("\n") || (cancelled ? "" : "已提交问卷回答");
    const chat = useChatStore.getState();

    // Match the desktop response path: close the question process and clear
    // the interaction before handing control back to the backend. This keeps
    // continuation events out of an already-ended question process.
    context.clearPendingInteraction(input.sessionId);
    if (pending.entryId) {
      chat.updateLastAssistantProcessEntry(pending.entryId, {
        state: cancelled ? "error" : "completed",
        expanded: false,
      }, input.sessionId);
      chat.finishAssistantProcessContainingEntry(
        pending.entryId,
        Date.now(),
        cancelled ? "interrupted" : "completed",
        input.sessionId,
      );
    } else {
      chat.finishLastAssistantProcess(Date.now(), cancelled ? "interrupted" : "completed", input.sessionId);
    }
    if (!cancelled && !isConfirmation && !isPermissionChoice) {
      chat.addMessage({
        id: crypto.randomUUID(),
        role: "user",
        content: summary,
        timestamp: Date.now(),
        uiGenerated: true,
      }, input.sessionId);
    }
    context.onResponsePrepared?.(input.sessionId);

    let result: { success: boolean; error?: string };
    try {
      result = await window.electronAPI.agentSendUIResponse({
        sessionId: input.sessionId,
        type: "extension_ui_response",
        id: pending.requestId,
        method: pending.method,
        cancelled,
        ...(isConfirmation ? { confirmed } : {}),
        result: { cancelled, answers: answers || [] },
        value: summary,
        text: summary,
        answers,
      });
      if (!result.success) throw new Error(result.error || "INTERACTION_RESPONSE_FAILED");
    } catch (error) {
      if (context.onResponseFailed) {
        await context.onResponseFailed(input.sessionId, pending);
      } else {
        chat.finishAllAssistantProcesses(Date.now(), "interrupted", input.sessionId);
        chat.interruptSessionCompaction(input.sessionId);
        useProjectStore.getState().setAgentStatus(input.sessionId, "error");
      }
      throw error;
    }

    context.onResponseAccepted?.(input.sessionId);
    return { cancelled };
  });
}

export const SessionCommandCoordinator = {
  getBackendSessionActivity,
  createSession,
  initializeSession,
  closeSession,
  reopenSession,
  forkSession,
  sendMessage,
  abortSession,
  setModel,
  setThinking,
  setPlanMode,
  setPermissionMode,
  reloadSession,
  getAvailableModels,
  getConfiguredModels,
  getActions,
  getSessionCommandConfig,
  getSessionCommandStatus,
  getAllSessionCommandIds,
  prepareSessionReferenceContext,
  guideQueuedMessage,
  cancelQueuedGuidance,
  editQueuedMessage,
  reorderQueuedMessage,
  removeQueuedMessage,
  respondToInteraction,
};
