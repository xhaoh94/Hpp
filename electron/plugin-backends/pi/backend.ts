import { execFile, spawn, type ChildProcess } from "child_process";
import { StringDecoder } from "string_decoder";
import { join } from "path";
import { AgentEventBuffer } from "../../plugin-runtime/agent-event-buffer";
import { buildDiffsFromToolEvent, isContextCompactionLike, normalizeQuestionProcessEvent, normalizeToolEvent, unwrapToolText, withoutToolDiffPayload } from "../../plugin-runtime/process-events";
import { getPluginWorkerInvocation } from "../../plugin-runtime/plugin-worker-runtime";
import { resolvePluginDataDir } from "../../plugin-runtime/plugin-data-dir";
import { STDERR_BUFFER_CHARS, STDERR_DETAIL_CHARS } from "../stderr-limits";
import { getBundledModelContextCatalogPath } from "../../agents/model-context-catalog";
import { appendTimingLogLines, logTiming } from "../../utils/timing-log";
import { ToolFileDiffFallback } from "../../plugin-runtime/turn-file-diff";
import type { ReviewBaselineSink } from "../../plugin-runtime/baseline-store";
import {
  formatSubagentModel,
  humanizeSubagentLabel,
  isNativeSubagentToolName,
  isTerminalNativeSubagentStatus,
  normalizeNativeSubagentStatus,
  normalizeNativeSubagentStopReason,
  type NativeSubagentStatus,
  type NativeSubagentStopReason,
} from "../../plugin-runtime/subagent-events";
import type { AgentImagePayload, AgentUIResponse, UnknownRecord } from "../../../src/types/ipc";
import { isRecord } from "../../../src/types/ipc";
import {
  normalizeAgentCompactionConfig,
  type AgentCompactionConfig,
} from "../../../shared/agent-compaction";
import type {
  AgentActionCatalogEntry,
  AgentActionInvocation,
  AgentActionListOptions,
} from "../../../shared/agent-actions";
import {
  normalizeAgentSubagentConfig,
  type AgentSubagentConfig,
} from "../../../shared/agent-subagent";
import {
  areBuiltinExtensionConfigsEqual,
  normalizeAgentBuiltinExtensionConfig,
  type AgentBuiltinExtensionConfig,
} from "../../../shared/agent-builtin-extensions";

interface AgentModel {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  contextWindow?: number;
  supportsImages?: boolean;
  supportedThinkingLevels?: string[];
  /** 思考档位呈现模式：levels=有档位声明（下拉）；toggle=仅有思考开关（无档位声明，如 mimo）。 */
  thinkingLevelMode?: "levels" | "toggle";
}

interface AgentSendOptions {
  planModeEnabled?: boolean;
  permissionMode?: import("../../../shared/agent-permissions").AgentPermissionMode;
  displayMessage?: string;
  hostSystemPrompt?: string;
  clientMessageId?: string;
  action?: AgentActionInvocation;
  /**
   * Hpp 的压缩阈值（百分比）。Pi 的原生自动压缩按 reserveTokens 判定，
   * 由 worker 按当前模型窗口换算后写进 SDK 设置。
   */
  contextCompactionThreshold?: number;
}

interface AgentInitOptions {
  hostSystemPrompt?: string;
  compaction?: AgentCompactionConfig;
  subagent?: AgentSubagentConfig;
  builtinExtensions?: AgentBuiltinExtensionConfig;
}

interface AgentForkTarget {
  newSessionId: string;
  sourceSessionFilePath?: string;
  sourceUserMessageIndex: number;
  rollbackUserMessageCount?: number;
  targetTurnId?: string;
  sourceMessageContent?: string;
  throughMessageId?: string;
}

interface AgentForkResult {
  supported: boolean;
  success: boolean;
  sessionFilePath?: string;
  nativeEntryId?: string;
  error?: string;
  reason?: string;
}

type WorkerCommand = UnknownRecord & {
  type: string;
  id?: string;
};

const asRecord = (value: unknown): UnknownRecord =>
  isRecord(value) ? value : {};

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * 回收 worker 及其子进程树。
 * Windows 上 worker 后台子 Agent 是它的后代，单独 kill 父进程会留下孤儿；
 * taskkill /t 才能一并结束。POSIX 下 worker 不在独立进程组，只能尽力 kill。
 */
const killChildTree = (child: ChildProcess | null | undefined): void => {
  // exitCode 与 signalCode 都要看：被信号终止的进程 exitCode 仍是 null，
  // 再对它发 taskkill 会打在已经回收的 pid 上（存在 pid 复用误杀风险）。
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => undefined);
    return;
  }
  try { child.kill("SIGKILL"); } catch { /* ignore */ }
};

/**
 * 需要等待用户回答的 UI 请求。
 *
 * Pi 的 RPC 模式会把所有扩展 UI 调用都发成 extension_ui_request，其中
 * setStatus/setWidget/setTitle/set_editor_text 只是一次性指令；把它们当成
 * question 会生成一个没有内容的问卷，用户既看不到问题也回答不了。
 */
const INTERACTIVE_UI_METHODS = new Set([
  "select",
  "confirm",
  "input",
  "editor",
  "custom",
  "questionnaire",
  "question",
  "ask_user_question",
  "ask_user",
]);

const normalizeModels = (value: unknown): AgentModel[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((rawModel) => {
    const model = asRecord(rawModel);
    const id = optionalString(model.id);
    const name = optionalString(model.name) || id;
    const provider = optionalString(model.provider);
    if (!id || !name || !provider) return [];
    return [{
      id,
      name,
      provider,
      reasoning: model.reasoning === true,
      contextWindow: Number.isFinite(Number(model.contextWindow)) && Number(model.contextWindow) > 0
        ? Number(model.contextWindow)
        : undefined,
      supportsImages: typeof model.supportsImages === "boolean" ? model.supportsImages : undefined,
      supportedThinkingLevels: Array.isArray(model.supportedThinkingLevels)
        ? model.supportedThinkingLevels.filter((level): level is string => typeof level === "string")
        : undefined,
      thinkingLevelMode: model.thinkingLevelMode === "levels" || model.thinkingLevelMode === "toggle"
        ? model.thinkingLevelMode
        : undefined,
    }];
  });
};

// 内层 init 超时必须短于主进程的会话初始化超时（agent-manager 90s）：
// 否则外层先超时并 dispose，这里的定时器还会再多挂 30s 才 reject。
const PI_WORKER_INIT_TIMEOUT_MS = 60_000;
// A context compaction keeps the worker busy for potentially tens of
// seconds. Probing for models mid-compaction can time out and report an
// empty list, which the renderer would treat as "no models available" and
// clear its model picker. Wait (bounded) for the compaction to settle before
// asking the worker for the model list.
const PI_COMPACTION_MODEL_WAIT_MS = 30_000;
// 模型切换的 RPC 内层超时必须长于主进程的总超时（agent-manager 120s），
// 否则会出现「前端已判失败、worker 稍后仍切换成功」的分叉。
const PI_MODEL_SWITCH_RPC_TIMEOUT_MS = 130_000;
const PI_SUBAGENT_DETAIL_CAP = 4000;
/** 监视窗里显示的实时输出片段上限（只取尾巴，不影响最终结果）。 */
const PI_SUBAGENT_LIVE_OUTPUT_CAP = 2400;

type PiSubagentStart = {
  startedAt: number;
  args: UnknownRecord;
  action?: "spawnAgent" | "resumeAgent";
};

const truncatePiSubagentText = (value: unknown, maxLength = PI_SUBAGENT_DETAIL_CAP) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return undefined;
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
};

const getPiSubagentDetails = (value: unknown): UnknownRecord => {
  const payload = asRecord(value);
  if (isRecord(payload.details)) return payload.details;
  return Array.isArray(payload.results) ? payload : {};
};

const getPiSubagentTaskItems = (
  args: UnknownRecord,
  fallbackStatus: NativeSubagentStatus = "pending",
) => {
  const collection = Array.isArray(args.chain)
    ? args.chain
    : Array.isArray(args.tasks)
      ? args.tasks
      : [args];
  return collection.flatMap((value, index) => {
    const item = asRecord(value);
    const agent = String(item.agent || item.name || "subagent").trim();
    const task = String(item.task || item.prompt || item.message || "").trim();
    const prompt = truncatePiSubagentText(task);
    if (!agent && !prompt) return [];
    return [{
      id: `task-${index + 1}`,
      label: humanizeSubagentLabel(agent || `subagent-${index + 1}`),
      ...(typeof item.title === "string" && item.title.trim() ? { title: item.title.trim() } : {}),
      status: fallbackStatus,
      model: typeof item.model === "string" ? item.model : undefined,
      message: undefined,
      prompt,
    }];
  });
};

const getPiSubagentUsage = (result: UnknownRecord) => {
  const usage = asRecord(result.usage);
  const numberValue = (...values: unknown[]) => {
    for (const value of values) {
      const number = Number(value);
      if (Number.isFinite(number) && number >= 0) return number;
    }
    return undefined;
  };
  const costRecord = asRecord(usage.cost);
  const inputTokens = numberValue(usage.inputTokens, usage.input, usage.promptTokens);
  const outputTokens = numberValue(usage.outputTokens, usage.output, usage.completionTokens);
  const parsed = {
    inputTokens,
    outputTokens,
    cacheReadTokens: numberValue(usage.cacheReadTokens, usage.cacheRead, usage.cache_read),
    cacheWriteTokens: numberValue(usage.cacheWriteTokens, usage.cacheWrite, usage.cache_write),
    // pi 只累加 input/output，没有 totalTokens；不补的话监视窗只能显示轮次
    totalTokens: numberValue(usage.totalTokens, usage.total_tokens)
      ?? ((inputTokens || outputTokens) ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined),
    cost: numberValue(usage.cost, costRecord.total, costRecord.totalUsd, costRecord.usd),
    turns: numberValue(usage.turns),
  };
  const compact = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
  return Object.keys(compact).length > 0 ? compact : undefined;
};

const getPiSubagentResultText = (result: UnknownRecord) => {
  // 子 Agent 可能已经完成过一轮工具调用并有旧 output，但当前仍在运行。
  // 运行中优先展示最近活动，否则摘要会一直停留在上一轮结果。
  if (result.exitCode === -1) {
    const activity = truncatePiSubagentText(result.message);
    if (activity) return activity;
  }
  const direct = [result.output, result.message, result.summary, result.detail, result.errorMessage, result.stderr]
    .map((value) => truncatePiSubagentText(value))
    .find(Boolean);
  if (direct) return direct;
  if (Array.isArray(result.messages)) {
    for (let index = result.messages.length - 1; index >= 0; index -= 1) {
      const message = asRecord(result.messages[index]);
      if (message.role !== "assistant") continue;
      const content = Array.isArray(message.content)
        ? message.content.map((part) => {
          const item = asRecord(part);
          return typeof item.text === "string" ? item.text : typeof part === "string" ? part : "";
        }).filter(Boolean).join("")
        : typeof message.content === "string" ? message.content : "";
      const text = truncatePiSubagentText(content);
      if (text) return text;
    }
  }
  return undefined;
};

const getPiSubagentResultStatus = (result: UnknownRecord, terminal: boolean): NativeSubagentStatus => {
  if (result.exitCode === -1) return "running";
  const stopReason = normalizeNativeSubagentStopReason(result.stopReason);
  if (stopReason === "timeout") return "error";
  const explicit = normalizeNativeSubagentStatus(result.status ?? result.state ?? result.stopReason);
  if (explicit) return explicit;
  if (result.isError === true || (typeof result.exitCode === "number" && result.exitCode !== 0)) return "error";
  return terminal ? "completed" : "running";
};

const getPiSubagentOverallState = (
  results: Array<{ status: NativeSubagentStatus }>,
  record: UnknownRecord,
  terminal: boolean,
): "running" | "completed" | "error" | "interrupted" => {
  if (results.some((result) => result.status === "running" || result.status === "pending")) return "running";
  if (results.some((result) => result.status === "interrupted")) return "interrupted";
  if (results.some((result) => result.status === "error")) return "error";
  if (record.isError === true) {
    const text = `${String(record.error || "")} ${String(record.result || "")}`.toLowerCase();
    return text.includes("abort") || text.includes("cancel") || text.includes("中断") ? "interrupted" : "error";
  }
  return terminal ? "completed" : "running";
};

const buildPiSubagentEvent = (
  record: UnknownRecord,
  start: PiSubagentStart | undefined,
  terminal: boolean,
): UnknownRecord => {
  const toolCallId = String(record.toolCallId || record.callId || record.id || "pi-subagent");
  const recordArgs = asRecord(record.args);
  const startArgs = asRecord(start?.args);
  const args = Object.keys(recordArgs).length > 0 ? { ...startArgs, ...recordArgs } : startArgs;
  const resultRecord = asRecord(record.result);
  const background = record.background === true
    || args.background === true
    || args.run_in_background === true
    || args.runInBackground === true
    || resultRecord.background === true;
  const action = record.action === "resumeAgent" || record.action === "resume"
    || start?.action === "resumeAgent"
    || asRecord(record.result).action === "resumeAgent"
    ? "resumeAgent"
    : "spawnAgent";
  const payload = record.partialResult ?? record.result;
  const details = getPiSubagentDetails(payload);
  const rawResults = Array.isArray(details.results) ? details.results : [];
  const parsedResults = rawResults.map((value, index) => {
    const result = asRecord(value);
    const status = getPiSubagentResultStatus(result, terminal);
    const agent = String(result.agent || result.name || args.agent || `subagent-${index + 1}`).trim();
    const task = truncatePiSubagentText(String(result.task || "").trim());
    const usage = getPiSubagentUsage(result);
    // 后台任务带稳定 id（sa_xxx），监视窗的停止/续聊都靠它；同步任务没有。
    const taskId = String(result.id || "").trim();
    const resultBackground = background || result.background === true;
    const stopDetail = truncatePiSubagentText(String(result.errorMessage || ""))?.trim();
    return {
      id: taskId ? `${taskId}:${index + 1}` : `${toolCallId}:${index + 1}`,
      ...(taskId ? { taskId } : {}),
      ...(resultBackground ? { background: true } : {}),
      ...(Number(result.rounds) > 0 ? { rounds: Number(result.rounds) } : {}),
      label: humanizeSubagentLabel(agent),
      // 调度方给的极简展示标题（插件 1.4.1+），透传给界面胶囊/页签。
      ...(typeof result.title === "string" && result.title.trim() ? { title: result.title.trim() } : {}),
      status,
      model: formatSubagentModel(result.model),
      message: getPiSubagentResultText(result),
      prompt: task || undefined,
      ...(normalizeNativeSubagentStopReason(result.stopReason) ? { stopReason: normalizeNativeSubagentStopReason(result.stopReason) } : {}),
      // 中断/失败的真实原因：界面上「已中断」悬停时给出，不然只能猜是谁停的。
      ...(stopDetail ? { stopDetail } : {}),
      ...(usage ? { usage } : {}),
      // 监视窗/耗时展示用；老版本 worker 没有这些字段时不写，渲染层按缺省处理。
      ...(Number.isFinite(Number(result.startedAt)) ? { startedAt: Number(result.startedAt) } : {}),
      ...(Number.isFinite(Number(result.completedAt)) ? { completedAt: Number(result.completedAt) } : {}),
      ...(Number.isFinite(Number(result.lastActivityAt)) ? { lastActivityAt: Number(result.lastActivityAt) } : {}),
      ...(typeof result.liveOutput === "string" && result.liveOutput.trim()
        // 实时输出取尾巴：用户要看的是最近在写什么。
        ? { liveOutput: result.liveOutput.slice(-PI_SUBAGENT_LIVE_OUTPUT_CAP) }
        : {}),
    };
  });
  const parsedSubagents = parsedResults.length > 0
    ? parsedResults
    : getPiSubagentTaskItems(args, terminal ? "completed" : "pending").map((item, index) => ({
      ...item,
      id: `${toolCallId}:${index + 1}`,
    }));
  // 同一个后台任务可能在 partial/terminal 事件里重复出现，例如
  // `sa_x:1` 已完成、`sa_x:2` 仍是 running。按 taskId 去重：终态优先，
  // 否则保留最新；否则监视窗会一直挂着一条已不存在的 running 任务。
  const subagentsByTaskId = new Map<string, (typeof parsedSubagents)[number]>();
  for (const subagent of parsedSubagents) {
    const taskId = (subagent as { taskId?: string }).taskId;
    const key = taskId || subagent.id;
    const previous = subagentsByTaskId.get(key);
    if (!previous) {
      subagentsByTaskId.set(key, subagent);
      continue;
    }
    const isTerminal = (status: string) =>
      status === "completed" || status === "error" || status === "interrupted";
    if (isTerminal(subagent.status) || !isTerminal(previous.status)) {
      subagentsByTaskId.set(key, subagent);
    }
  }
  const subagents = [...subagentsByTaskId.values()];
  const state = getPiSubagentOverallState(subagents, record, terminal);
  const childStopReason = subagents
    .map((subagent) => "stopReason" in subagent ? subagent.stopReason : undefined)
    .find(Boolean);
  const stopReason = childStopReason
    || normalizeNativeSubagentStopReason(record.stopReason)
    || normalizeNativeSubagentStopReason(asRecord(payload).stopReason);
  const output = truncatePiSubagentText(unwrapToolText(payload));
  const prompt = getPiSubagentTaskItems(args).map((item) => item.prompt).filter(Boolean).join("\n\n") || undefined;
  const startedAt = start?.startedAt || Date.now();
  const completed = state !== "running";
  return {
    type: "subagent_event",
    id: toolCallId,
    toolCallId,
    phase: completed ? "completed" : "started",
    action,
    tool: action,
    title: stopReason === "timeout" ? "已超时" : state === "error" ? "工作失败" : state === "interrupted" ? "已中断" : completed ? "已完成" : "正在工作",
    detail: output,
    prompt,
    stopReason,
    state,
    // 拿不到子任务身份时就不再补占位项：裸 toolCallId 的条目收不到后续 `:N` 的事件，
    // 会永远停在 running，进度算成 1/2。
    subagents,
    timestamp: startedAt,
    startedAt,
    completedAt: completed ? Date.now() : undefined,
    ...(background ? { background: true } : {}),
    ...(subagents[0] ? { agentThreadId: subagents[0].id } : {}),
    receiverThreadIds: subagents.map((subagent) => subagent.id),
    source: "pi",
  };
};

export class PiSDKAgent {
  private process: ChildProcess | null = null;
  // Keep ownership after a pipe failure until dispose() gets a chance to reap
  // a child that is still alive even though its transport is already closed.
  private processForCleanup: ChildProcess | null = null;
  private projectPath = "";
  private _sessionFilePath: string | null = null;
  private readonly toolFileDiffFallback: ToolFileDiffFallback;
  private eventBuffer: AgentEventBuffer;
  private pendingResponses = new Map<string, (data: UnknownRecord) => void>();
  private requestId = 0;
  private models: AgentModel[] = [];
  private pendingAssistantText = "";
  private pendingAssistantError = "";
  private streamedText = false;
  private streamedTextBuffer = "";
  private streamedMessageTextBuffer = "";
  private pendingAssistantTextNeedsEmit = false;
  private pendingUIRequestIds = new Set<string>();
  private turnFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private isAborting = false;
  private activePromptIds = new Set<string>();
  private turnActive = false;
  private agentEndObserved = false;
  private compactionActive = false;
  private turnToken = 0;
  private initPromise: Promise<void> | null = null;
  private initKey: string | null = null;
  private isReady = false;
  private hostSystemPrompt = "";
  private compactionConfig = normalizeAgentCompactionConfig(undefined);
  /** worker 上报：SDK 支持把 Hpp 阈值写进按模型的 reserveTokens。 */
  private nativeAutoCompactionSupported = false;
  private subagentConfig: AgentSubagentConfig | undefined;
  private builtinExtensionConfig: AgentBuiltinExtensionConfig = normalizeAgentBuiltinExtensionConfig(undefined);
  /**
   * 已入队、还没交付的引导条数。
   *
   * 用计数而不是布尔：同时有两条引导在途时，布尔会让第一条交付把信号吃掉，
   * 第二条的 `guidance_response_started` 永远不发，渲染层那条引导就卡在等待。
   */
  /** 已入队、还没被 agent 消费的引导 id。按 id 匹配，迟到的交付不会记到别的引导上。 */
  private guidancePendingIds = new Set<string>();
  private piSubagentStarts = new Map<string, PiSubagentStart>();
  private piSubagentTerminalStates = new Map<string, NativeSubagentStatus>();
  // Ordinary tool end notifications can be replayed by an adapter after a
  // turn is settled. Keep operation ids until the next turn so a replay cannot
  // create a second process entry or append the same Diff again.
  private activeToolCallIds = new Set<string>();
  private completedToolCallIds = new Set<string>();
  private ignoredToolCallIds = new Set<string>();

  constructor(
    hppSessionId = "default",
    emit?: (event: UnknownRecord) => void,
    baselineSink?: ReviewBaselineSink,
    private readonly dataDir?: string,
  ) {
    this.hppSessionId = hppSessionId;
    this.eventBuffer = new AgentEventBuffer(hppSessionId, emit);
    this.toolFileDiffFallback = new ToolFileDiffFallback(baselineSink);
  }

  private readonly hppSessionId: string;
  /** 每次 init 自增；dispose 或更新的 init 会让旧 init 立即作废。 */
  private initGeneration = 0;
  /** 在途 init 的 reject；dispose 时用它让 init 立即失败，而不是等超时。 */
  private initReject: ((error: Error) => void) | null = null;

  get sessionFilePath(): string | null {
    return this._sessionFilePath;
  }

  async init(projectPath: string, existingSessionFilePath?: string, options?: AgentInitOptions): Promise<void> {
    const initStartedAt = Date.now();
    const generation = ++this.initGeneration;
    const requestedSessionFilePath = existingSessionFilePath || null;
    const requestedHostSystemPrompt = String(options?.hostSystemPrompt || "").trim();
    const requestedCompactionConfig = normalizeAgentCompactionConfig(options?.compaction);
    const requestedSubagentConfig = options?.subagent;
    const requestedBuiltinExtensions = normalizeAgentBuiltinExtensionConfig(options?.builtinExtensions);
    const nextInitKey = `${projectPath}\n${requestedSessionFilePath || ""}\n${requestedHostSystemPrompt}\n${JSON.stringify(requestedCompactionConfig)}\n${JSON.stringify(requestedSubagentConfig || null)}\n${JSON.stringify(requestedBuiltinExtensions)}`;
    if (this.initPromise && this.initKey === nextInitKey) {
      return this.initPromise;
    }

    if (
      this.process &&
      this.isReady &&
      this.projectPath === projectPath &&
      this.hostSystemPrompt === requestedHostSystemPrompt &&
      JSON.stringify(this.compactionConfig) === JSON.stringify(requestedCompactionConfig) &&
      JSON.stringify(this.subagentConfig || null) === JSON.stringify(requestedSubagentConfig || null) &&
      areBuiltinExtensionConfigsEqual(this.builtinExtensionConfig, requestedBuiltinExtensions) &&
      (!requestedSessionFilePath || this._sessionFilePath === requestedSessionFilePath)
    ) {
      return;
    }

    this.initKey = nextInitKey;
    await this.disposeInternal();
    // 在拆卸旧 worker 期间可能又来了新的 init 或 dispose：自己的 generation
    // 已不是最新，不能再往下 spawn（否则会留下一个没人持有的 worker）。
    if (generation !== this.initGeneration) {
      throw new Error("Pi SDK init superseded by a newer init or dispose");
    }
    this.initKey = nextInitKey;
    this.projectPath = projectPath;
    this._sessionFilePath = existingSessionFilePath || null;
    this.hostSystemPrompt = requestedHostSystemPrompt;
    this.compactionConfig = requestedCompactionConfig;
    this.subagentConfig = requestedSubagentConfig;
    this.builtinExtensionConfig = requestedBuiltinExtensions;
    this.models = [];
    this.isReady = false;
    this.emitEvent({ type: "agent_init", agentId: "pi" });

    const worker = getPluginWorkerInvocation("pi-sdk-worker.mjs", ["PI_NODE_PATH"], true);
    const dataDir = resolvePluginDataDir(this.dataDir);
    const userRuntimeRoot = join(dataDir, "pi-sdk-runtime");
    // Let Pi use its own default config directory (~/.pi/agent), where its
    // CLI and SDK share auth.json/models.json. Hpp only supplies the runtime
    // package location and must not redirect credentials to a separate folder.
    const workerEnv = {
      ...worker.env,
      PI_SDK_PACKAGE_ROOT: userRuntimeRoot,
      // pi 内部自动压缩的分母要和 Hpp 的显示/阈值判定同源，否则同一个模型
      // 会「界面一个上限、内部按另一个上限触发」。worker 优先读
      // HPP_DATA_DIR 下的每日刷新缓存，读不到才回退这份内置快照。
      HPP_MODEL_CONTEXT_CATALOG: getBundledModelContextCatalogPath(),
    };
    const child = spawn(worker.command, worker.args, {
      cwd: projectPath,
      stdio: ["pipe", "pipe", "pipe"],
      env: workerEnv,
      windowsHide: true,
    });
    this.process = child;
    const spawnElapsed = Date.now() - initStartedAt;

    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let stderrText = "";
    const getWorkerErrorDetail = () => stderrText.trim().slice(-STDERR_DETAIL_CHARS);
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      while (true) {
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) break;
        let line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          // 非协议输出（依赖库 / 第三方扩展的 console.log）直接跳过。
          continue;
        }
        try {
          this.handleWorkerMessage(parsed, child);
        } catch (error) {
          // 处理异常不能当「非协议输出」吞掉，否则本批剩余行会滞留，
          // prompt_done / diff_update 可能永远不到渲染层。
          console.error("[pi] failed to handle worker event:", error instanceof Error ? error.message : String(error));
        }
      }
    });
    child.stdout?.on("end", () => {
      this.handleWorkerTermination(
        child,
        "Pi SDK worker disconnected",
        "Pi SDK worker output pipe closed before the process exited.",
      );
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrText = `${stderrText}${text}`.slice(-STDERR_BUFFER_CHARS);
      console.log("[pi-sdk-worker]", text.trim());
      // worker 的 [pi-init] 阶段计时走 stderr；正式包里没有 dev 控制台，
      // 所以同时落盘到 logs/hpp-timing.log 供事后分析。
      appendTimingLogLines("[pi-sdk-worker]", text);
    });

    child.stdin?.on("error", (error) => {
      this.handleWorkerTermination(
        child,
        "Pi SDK worker input failed",
        `Pi SDK worker input pipe closed: ${error.message}`,
      );
    });

    child.on("error", (error) => {
      this.handleWorkerTermination(
        child,
        "Pi 启动失败",
        `${error.message}\n请确认系统 PATH 中的 node 版本 >= 22.19.0，或设置 PI_NODE_PATH 指向兼容版本。`,
      );
    });

    child.on("exit", (code, signal) => {
      const exitReason = signal || (code ?? "unknown");
      const detail = getWorkerErrorDetail();
      this.handleWorkerTermination(child, "Pi SDK worker 已退出", [
        `Pi SDK worker exited before completing the request (${exitReason})`,
        detail,
      ].filter(Boolean).join("\n"));
    });

    let rejectInit: ((error: Error) => void) | null = null;
    const initPromise = new Promise<void>((resolve, reject) => {
      let initId = "";
      rejectInit = (error) => reject(error);
      this.initReject = rejectInit;
      const timeout = setTimeout(() => {
        if (initId) this.pendingResponses.delete(initId);
        reject(new Error("Pi SDK worker init timed out"));
      }, PI_WORKER_INIT_TIMEOUT_MS);
      try {
        initId = this.sendWorkerCommand({
          type: "init",
          projectPath,
          sessionFilePath: existingSessionFilePath,
          hostSystemPrompt: this.hostSystemPrompt,
          compactionConfig: this.compactionConfig,
          subagentConfig: this.subagentConfig,
          builtinExtensions: this.builtinExtensionConfig,
          subagentDataDir: join(dataDir, "pi-subagents"),
          sessionKey: this.hppSessionId,
          worktreeBaseDir: join(dataDir, "worktrees"),
        }, (data) => {
          clearTimeout(timeout);
          if (data.type === "ready") {
            this._sessionFilePath = optionalString(data.sessionFilePath) || existingSessionFilePath || null;
            this.isReady = true;
            this.nativeAutoCompactionSupported = data.nativeAutoCompactionSupported === true;
            // spawn→ready 的总耗时（含 node 启动、worker 模块加载和 init 全流程）。
            logTiming(
              `[Hpp timing] pi:worker-ready project=${projectPath} spawnMs=${spawnElapsed} totalMs=${Date.now() - initStartedAt}`,
            );
            this.emitEvent({ type: "agent_ready", agentId: "pi", mock: false });
            resolve();
          } else {
            reject(new Error(optionalString(data.error) || "Pi SDK worker init failed"));
          }
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
    this.initPromise = initPromise;
    try {
      await initPromise;
    } catch (error) {
      if (this.process === child || this.processForCleanup === child) {
        this.process = null;
        this.processForCleanup = null;
        this.isReady = false;
        killChildTree(child);
      }
      throw error;
    } finally {
      if (this.initReject === rejectInit) this.initReject = null;
      if (this.initPromise === initPromise) {
        this.initPromise = null;
        this.initKey = null;
      }
    }
  }

  async sendMessage(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<void> {
    if (!this.process) throw new Error("Pi SDK worker is not running");
    if (this.isAborting || this.compactionActive || this.turnActive || this.activePromptIds.size > 0) {
      throw new Error("SESSION_BUSY");
    }
    this.prepareNewTurn();

    const promptId = options?.clientMessageId || this.createCommandId();
    this.activePromptIds.add(promptId);
    this.emitEvent({ type: "message_start", role: "user", content: options?.displayMessage || message });
    this.beginTurn();
    try {
      this.sendWorkerCommand({
        id: promptId,
        type: "prompt",
        message,
        images,
        planModeEnabled: !!options?.planModeEnabled,
        permissionMode: options?.permissionMode || "auto",
        hostSystemPrompt: options?.hostSystemPrompt,
        action: options?.action,
        contextCompactionThreshold: options?.contextCompactionThreshold,
      });
    } catch (error) {
      this.activePromptIds.delete(promptId);
      this.emitEvent({
        type: "process_event",
        entryType: "error",
        kind: "error",
        title: "Pi request failed",
        detail: error instanceof Error ? error.message : String(error),
        state: "error",
      });
      this.completeTurn(true);
      throw error;
    }
  }

  async listActions(options?: AgentActionListOptions): Promise<AgentActionCatalogEntry[]> {
    if (!this.process) throw new Error("Pi SDK worker is not running");
    return new Promise((resolve, reject) => {
      let requestId = "";
      const timeout = setTimeout(() => {
        if (requestId) this.pendingResponses.delete(requestId);
        reject(new Error("Pi SDK list actions timed out"));
      }, 30000);
      try {
        requestId = this.sendWorkerCommand({ type: "listActions", reload: options?.reload === true }, (data) => {
          clearTimeout(timeout);
          if (data.type === "actions") {
            resolve(Array.isArray(data.actions) ? data.actions as AgentActionCatalogEntry[] : []);
            return;
          }
          reject(new Error(optionalString(data.error) || "Pi SDK list actions failed"));
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  /**
   * Pi SDK 自己在每次请求前按 reserveTokens 判定压缩，Hpp 的控制器再压一次
   * 会撞上它的压缩锁。只有确认 SDK 支持按模型覆盖阈值时才跳过控制器。
   */
  get prefersNativeAutoCompaction(): boolean {
    return this.nativeAutoCompactionSupported;
  }

  isIdle(): boolean {
    // Model/action/config callbacks in pendingResponses are control RPCs, not
    // conversation activity. Turn and UI state are tracked explicitly below.
    return (
      !this.isAborting &&
      !this.turnActive &&
      !this.compactionActive &&
      this.activePromptIds.size === 0 &&
      this.pendingUIRequestIds.size === 0
    );
  }

  async sendGuidance(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<{ guidanceId: string }> {
    if (!this.process) throw new Error("Pi SDK worker is not running");
    if (this.isAborting) this.finishAbortState();

    const guidanceId = this.createCommandId();
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingResponses.delete(guidanceId);
        reject(new Error("Pi SDK guidance timed out"));
      }, 12000);
      try {
        this.sendWorkerCommand({
          id: guidanceId,
          type: "guidance",
          guidanceId,
          message,
          images,
          hostSystemPrompt: options?.hostSystemPrompt,
        }, (data) => {
          clearTimeout(timeout);
          if (data.type === "accepted" || data.type === "guidance_done") {
            if (data.type === "guidance_done") this.guidancePendingIds.add(guidanceId);
            resolve();
          } else {
            reject(new Error(optionalString(data.error) || "Pi SDK guidance failed"));
          }
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
    return { guidanceId };
  }

  /**
   * 撤回一条还没交付的引导。
   *
   * Pi 只有 clearQueue()，所以 worker 那边是「清空 + 把剩下的重新压回去」；
   * 已交付的撤不回来，会明确回 false 让渲染层别假装成功。
   */
  async cancelGuidance(guidanceId: string): Promise<{ cancelled: boolean; reason?: string }> {
    if (!this.process) return { cancelled: false, reason: "not running" };
    const commandId = this.createCommandId();
    return await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.pendingResponses.delete(commandId);
        resolve({ cancelled: false, reason: "timeout" });
      }, 8000);
      try {
        this.sendWorkerCommand({ id: commandId, type: "cancelGuidance", guidanceId }, (data) => {
          clearTimeout(timeout);
          const cancelled = data.type === "guidance_cancelled" && data.cancelled === true;
          // 撤回成功就不会再有这条的交付事件，计数要同步减掉，否则后面会多冒
          // 一个 guidance_response_started 出来。
          if (cancelled) {
            this.guidancePendingIds.delete(guidanceId);
          }
          resolve({ cancelled, reason: optionalString(data.reason) });
        });
      } catch {
        clearTimeout(timeout);
        resolve({ cancelled: false, reason: "failed" });
      }
    });
  }

  async forkSession(target: AgentForkTarget): Promise<AgentForkResult> {
    if (!this.process) {
      return { supported: true, success: false, error: "Pi SDK worker is not running" };
    }

    const requestId = this.createCommandId();
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.pendingResponses.delete(requestId);
        resolve({ supported: true, success: false, error: "Pi SDK fork timed out" });
      }, 12000);
      try {
        this.sendWorkerCommand({
          id: requestId,
          type: "forkSession",
          ...target,
          sourceSessionFilePath: target.sourceSessionFilePath || this._sessionFilePath || undefined,
        }, (data) => {
          clearTimeout(timeout);
          if (data.type !== "fork_session_result") {
            resolve({
              supported: true,
              success: false,
              error: optionalString(data.error) || "Pi SDK fork returned an unexpected response",
            });
            return;
          }
          resolve({
            supported: data.supported !== false,
            success: !!data.success,
            sessionFilePath: optionalString(data.sessionFilePath),
            nativeEntryId: optionalString(data.nativeEntryId),
            error: optionalString(data.error),
            reason: optionalString(data.reason),
          });
        });
      } catch (error) {
        clearTimeout(timeout);
        resolve({ supported: true, success: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  async abort(): Promise<void> {
    if (this.isAborting) return;
    // 已空闲时不要走 5 秒的 abort 握手：否则用户「停完立刻发消息」会被
    // isAborting 挡住，报 SESSION_BUSY。前台子 Agent 仍需要收到中断事件，
    // 所以有前台子任务时继续走完整流程；后台子任务本来就不该被 abort 杀掉。
    const hasForegroundSubagent = [...this.piSubagentStarts.values()]
      .some((start) => asRecord(start.args).background !== true);
    if (!this.turnActive && this.activePromptIds.size === 0 && !this.compactionActive && !hasForegroundSubagent) {
      // 即使本地已经空闲，也要通知 worker：清 steer 队列、暂停自动唤醒、
      // 关掉待答对话框。不发的话，用户按停止后后台任务仍会自动唤醒。
      // 不等待响应：空闲路径不能因为 worker 晚回包而拖慢「停完立刻发消息」。
      try { this.sendWorkerCommand({ type: "abort" }); } catch { /* ignore */ }
      this.finishAbortState();
      this.emitEvent({ type: "aborted" });
      return;
    }
    this.guidancePendingIds.clear();
    this.pendingAssistantText = "";
    this.streamedText = false;
    this.streamedTextBuffer = "";
    this.streamedMessageTextBuffer = "";
    this.pendingAssistantTextNeedsEmit = false;
    this.pendingUIRequestIds.clear();
    this.activePromptIds.clear();
    for (const toolCallId of this.activeToolCallIds) this.ignoredToolCallIds.add(toolCallId);
    this.activeToolCallIds.clear();
    this.turnActive = false;
    this.eventBuffer.clear();
    this.interruptPiSubagents("用户已中止");
    this.clearTurnFallback();
    this.emitEvent({ type: "thinking_end" });
    this.emitEvent({ type: "stream_end", content: "" });
    this.emitEvent({ type: "agent_end" });
    this.isAborting = true;

    if (!this.process) {
      this.finishAbortState();
      this.emitEvent({ type: "aborted" });
      return;
    }
    await new Promise<void>((resolve) => {
      let requestId = "";
      const timeout = setTimeout(() => {
        if (requestId) this.pendingResponses.delete(requestId);
        resolve();
      }, 5000);
      try {
        requestId = this.sendWorkerCommand({ type: "abort" }, (data) => {
          clearTimeout(timeout);
          if (data.type === "error") {
            console.error("[pi] abort failed:", optionalString(data.error) || "unknown error");
          }
          resolve();
        });
      } catch {
        clearTimeout(timeout);
        resolve();
      }
    });
    this.finishAbortState();
    this.emitEvent({ type: "aborted" });
  }

  async getModels(): Promise<AgentModel[]> {
    if (this.models.length > 0) return this.models;
    if (!this.process) return [];
    if (this.compactionActive) {
      await this.waitForCompactionIdle(PI_COMPACTION_MODEL_WAIT_MS);
      if (this.models.length > 0) return this.models;
      if (!this.process) return [];
    }
    return new Promise((resolve) => {
      let requestId = "";
      const timeout = setTimeout(() => {
        if (requestId) this.pendingResponses.delete(requestId);
        resolve([]);
      }, 4000);
      try {
        requestId = this.sendWorkerCommand({ type: "getModels" }, (data) => {
          clearTimeout(timeout);
          if (data.type !== "models") {
            // 响应类型不对就不当成模型列表：否则会把错误当空列表缓存下来。
            resolve(this.models);
            return;
          }
          this.models = normalizeModels(data.models);
          resolve(this.models);
        });
      } catch {
        clearTimeout(timeout);
        resolve([]);
      }
    });
  }

  /**
   * Resolve once the running compaction (if any) settles. `timeoutMs` 只在
   * 需要「超时就先放弃」的调用方（如列模型）传；切模型必须同步等到底。
   */
  private waitForCompactionIdle(timeoutMs?: number): Promise<boolean> {
    if (!this.compactionActive) return Promise.resolve(true);
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (
          !this.compactionActive
          || (timeoutMs !== undefined && Date.now() - startedAt >= timeoutMs)
        ) {
          clearInterval(timer);
          resolve(!this.compactionActive);
        }
      }, 200);
    });
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    if (!this.process) throw new Error("Pi SDK worker is not running");
    // 不允许在压缩中途修改 Pi 的 session.model。压缩请求已经捕获了旧模型，
    // 这时切换会让 Hpp hook 看到新模型，造成准备数据、认证和实际模型不一致。
    // 这里同步等到压缩结束，不自己判超时：压缩常态要跑十几秒到一分钟，后端
    // 提前放弃会让前端收到「切换超时」、后端稍后却仍把模型切掉 —— UI 与运行
    // 时模型就此分叉。兜底交给 RPC 总超时（AGENT_MODEL_SWITCH_TIMEOUT_MS）。
    await this.waitForCompactionIdle();
    if (!this.process) throw new Error("Pi SDK worker is not running");
    let requestId = "";
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (requestId) this.pendingResponses.delete(requestId);
        reject(new Error("Pi SDK set model timed out"));
      }, PI_MODEL_SWITCH_RPC_TIMEOUT_MS);
      try {
        requestId = this.sendWorkerCommand({ type: "setModel", provider, modelId }, (data) => {
          clearTimeout(timeout);
          if (data.type === "model_changed") {
            resolve();
            return;
          }
          reject(new Error(optionalString(data.error) || "Pi SDK set model failed"));
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  async setThinkingLevel(level: string): Promise<void> {
    if (!this.process) throw new Error("Pi SDK worker is not running");
    let requestId = "";
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (requestId) this.pendingResponses.delete(requestId);
        reject(new Error("Pi SDK set thinking level timed out"));
      }, 8000);
      try {
        requestId = this.sendWorkerCommand({ type: "setThinkingLevel", level }, (data) => {
          clearTimeout(timeout);
          if (data.type === "thinking_level_changed") {
            this.emitEvent({ type: "thinking_level_changed", level: data.level });
            resolve();
            return;
          }
          reject(new Error(optionalString(data.error) || "Pi SDK set thinking level failed"));
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  /** 手动压缩一次上下文；实现与 slash 命令的 compact 完全一致。 */
  async compact(): Promise<void> {
    if (!this.process) throw new Error("Pi SDK worker is not running");
    if (!this.isIdle()) throw new Error("SESSION_BUSY");
    const data = await this.requestWorkerCommand({ type: "compact" }, 180_000);
    if (data.type !== "compacted") {
      throw new Error(optionalString(data.error) || "Pi SDK compact failed");
    }
  }

  async setCompactionConfig(value: AgentCompactionConfig): Promise<void> {
    const config = normalizeAgentCompactionConfig(value);
    if (!this.process) {
      this.compactionConfig = config;
      return;
    }
    const previous = this.compactionConfig;
    try {
      const data = await this.requestWorkerCommand({ type: "setCompactionConfig", config }, 8_000);
      if (data.type !== "compaction_config_changed") {
        throw new Error(optionalString(data.error) || "Pi SDK set compaction config failed");
      }
    } catch (error) {
      // 失败不能留在本地缓存：下次 init 的幂等判断会以为已下发而跳过。
      this.compactionConfig = previous;
      throw error;
    }
    this.compactionConfig = config;
  }

  /**
   * 热更新内置 SubAgent 配置。运行中的 worker 会把新配置用于下一次
   * subagent 调用（模型、profile 模型、启用状态检查），无需重载会话；
   * 未启动 worker 时仅记录，等下次初始化时随 init 参数下发。
   */
  async setSubagentConfig(value: AgentSubagentConfig): Promise<void> {
    const config = normalizeAgentSubagentConfig(value);
    if (!this.process) {
      this.subagentConfig = config;
      return;
    }
    const previous = this.subagentConfig;
    try {
      const data = await this.requestWorkerCommand({ type: "setSubagentConfig", config }, 8_000);
      if (data.type !== "subagent_config_changed") {
        throw new Error(optionalString(data.error) || "Pi SDK set subagent config failed");
      }
    } catch (error) {
      this.subagentConfig = previous;
      throw error;
    }
    this.subagentConfig = config;
  }

  async stopSubagent(taskId: string): Promise<boolean> {
    if (!this.process) return false;
    const id = String(taskId || "").trim();
    if (!id) return false;
    const data = await this.requestWorkerCommand({ type: "subagentStop", taskId: id }, 8_000);
    if (data.type !== "subagent_stopped") {
      throw new Error(optionalString(data.error) || "Pi SDK stop subagent failed");
    }
    return data.stopped === true;
  }

  /**
   * 热更新内置扩展（codemode / tool_search / mcp）启用状态。
   *
   * 不重启 worker：pi 的 session 只有 resourceLoader 的 getter，换 loader 实例它看不到；
   * 必须在原实例上换 extensionFactories/builtinExtensions 再 session.reload()。
   * 未初始化的 worker 仅记录配置，等下次 init 下发。
   *
   * `force` 用于「开关没变但外部状态变了」的场景 —— 例如 mcp.json 被改写后，
   * 扩展开关仍是开着的，但需要重连 server 才能读到新配置。
   */
  async setBuiltinExtensions(value: unknown, options?: { force?: boolean }): Promise<void> {
    const config = normalizeAgentBuiltinExtensionConfig(value);
    if (!this.process) {
      this.builtinExtensionConfig = config;
      return;
    }
    const previous = this.builtinExtensionConfig;
    try {
      const data = await this.requestWorkerCommand({
        type: "setBuiltinExtensions",
        config,
        force: options?.force === true,
      }, 15_000);
      if (data.type !== "builtin_extensions_changed") {
        throw new Error(optionalString(data.error) || "Pi SDK set builtin extensions failed");
      }
    } catch (error) {
      this.builtinExtensionConfig = previous;
      throw error;
    }
    this.builtinExtensionConfig = config;
  }

  async sendUIResponse(response: AgentUIResponse): Promise<void> {
    const id = optionalString(response.id) || optionalString(response.requestId);
    const data = await this.requestWorkerCommand({
      type: "uiResponse",
      response: {
        id,
        value: response.value ?? response.text,
        confirmed: response.confirmed,
        cancelled: !!response.cancelled,
        result: response.result ?? (response.answers ? { cancelled: false, answers: response.answers } : undefined),
      },
    }, 12_000);
    if (data.type !== "ui_response_done") {
      throw new Error(optionalString(data.error) || "Pi UI response failed");
    }
    if (id) this.pendingUIRequestIds.delete(id);
    if (this.pendingUIRequestIds.size === 0 && this.agentEndObserved) {
      this.scheduleTurnFallback(4000, true);
    } else if (this.pendingUIRequestIds.size === 0 && (this.pendingAssistantText || this.streamedText)) {
      this.scheduleTurnFallback(4000);
    }
  }

  async dispose(): Promise<void> {
    // 先作废在途 init，再拆资源：否则 init 的 60s 定时器会让调用方一直等到超时。
    this.initGeneration += 1;
    await this.disposeInternal();
  }

  private async disposeInternal(): Promise<void> {
    this.initReject?.(new Error("Pi SDK worker disposed during init"));
    this.initReject = null;
    this.initPromise = null;
    this.initKey = null;
    this.clearTurnFallback();
    if (this.turnActive) this.completeTurn(true);
    this.pendingResponses.clear();
    this.pendingUIRequestIds.clear();
    this.activePromptIds.clear();
    this.activeToolCallIds.clear();
    this.completedToolCallIds.clear();
    this.ignoredToolCallIds.clear();
    this.turnActive = false;
    this.agentEndObserved = false;
    this.compactionActive = false;
    this.isAborting = false;
    this.isReady = false;
    this.nativeAutoCompactionSupported = false;
    this.models = [];
    this.pendingAssistantError = "";
    this.piSubagentStarts.clear();
    this.piSubagentTerminalStates.clear();
    this.eventBuffer.flush();
    const child = this.process || this.processForCleanup;
    this.process = null;
    // 等待 disposed ack 期间要保留来源，否则 handleWorkerMessage 会把 ack 当成
    // 「已替换 worker 的杂散输出」丢弃。
    this.processForCleanup = child;
    if (!child) return;
    if (child.stdin?.writable) {
      // worker 要回收后台子 Agent（stopAll 最多 2.5s + abort 0.8s），等它回
      // disposed ack 再等进程退出；只等 1.5s 会必然强杀，Pi 会话收尾被截断。
      await this.waitForDisposeAck(child, 4000);
    }
    if (await this.waitForExit(child, 1500)) {
      this.processForCleanup = null;
      return;
    }
    if (process.platform === "win32" && child.pid) {
      await new Promise<void>((resolve) => {
        execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => resolve());
      });
    } else {
      // 先给 SIGTERM 一个收尾机会，再 SIGKILL。
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      if (!(await this.waitForExit(child, 1000))) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }
    await this.waitForExit(child, 500);
    this.processForCleanup = null;
  }

  /**
   * 发 dispose 并等 worker 回 disposed ack。
   * 正常路径（没有后台任务）worker 立即回包，不会增加关闭耗时。
   */
  private waitForDisposeAck(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    const id = this.createCommandId();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingResponses.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.pendingResponses.set(id, () => finish(true));
      try {
        child.stdin?.write(`${JSON.stringify({ type: "dispose", id })}\n`);
      } catch {
        finish(false);
      }
    });
  }

  private interruptPiSubagents(reason: string) {
    for (const [toolCallId, start] of [...this.piSubagentStarts.entries()]) {
      // 后台子任务不随主回合 abort 终止（与 Claude Code 一致）；它们由
      // subagent_stop / dispose 单独回收。
      if (asRecord(start.args).background === true) continue;
      const results = getPiSubagentTaskItems(start.args).map((item) => ({
        agent: item.label,
        task: item.prompt,
        exitCode: 1,
        status: "interrupted",
        stopReason: "aborted",
        errorMessage: reason,
      }));
      const event = buildPiSubagentEvent({
        toolCallId,
        args: start.args,
        result: { details: { results } },
        isError: true,
        error: reason,
      }, start, true);
      this.emitEvent(event);
      this.piSubagentTerminalStates.set(toolCallId, "interrupted");
      this.piSubagentStarts.delete(toolCallId);
    }
  }

  private waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.off("exit", onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timeout = setTimeout(() => finish(false), timeoutMs);
      child.once("exit", onExit);
    });
  }

  private handleWorkerMessage(data: unknown, sourceChild?: ChildProcess) {
    if (sourceChild && this.process !== sourceChild && this.processForCleanup !== sourceChild) return;
    const record = asRecord(data);
    const messageId = record.id !== undefined && record.id !== null ? String(record.id) : "";
    if (messageId) {
      const handler = this.pendingResponses.get(messageId);
      if (handler) {
        this.pendingResponses.delete(messageId);
        handler(record);
      }
    }

    switch (record.type) {
      case "context_compaction": {
        const compactionPhase = typeof record.phase === "string" ? record.phase : "";
        if (compactionPhase === "started") {
          this.compactionActive = true;
          // Pi can begin a long compaction after emitting agent_end. That is
          // continuation evidence, so the missing-prompt_done fallback must
          // not settle the turn while compaction is still running.
          this.clearTurnFallback();
        } else if (compactionPhase) {
          this.compactionActive = false;
        }
        // 无 phase 的是旧 SDK 的兜底事件（只知道「发生了压缩」）：只透传，
        // 不改 compactionActive、不触发回合兜底，避免把正在跑的压缩提前收尾。
        this.emitEvent({
          type: "context_compaction",
          id: record.id,
          phase: record.phase,
          detail: record.error,
          // 收尾型压缩（本轮对话已结束才开始）没有后续对话继续，
          // 渲染层据此隐藏压缩期间的引导入口。
          postTurn: record.postTurn === true,
        });
        if (compactionPhase && compactionPhase !== "started") this.refreshAgentEndFallback();
        break;
      }
      case "history_snapshot":
        this.emitEvent({ type: "history_snapshot", messages: record.messages });
        break;
      case "process_event": {
        // worker / 扩展主动上报的流程条目（例如中止时取消待答问卷）。
        // 问卷被取消时必须把 request id 从 pending 集合里摘掉，否则
        // isIdle() 会一直为 false，后台任务完成后也收不到 idle。
        const canceledRequestId = typeof record.requestId === "string" ? record.requestId : "";
        if (canceledRequestId && record.state === "interrupted") {
          this.pendingUIRequestIds.delete(canceledRequestId);
        }
        this.emitEvent(record);
        break;
      }
      case "turn_metadata":
        this.emitEvent({
          type: "turn_metadata",
          nativeTurnId: record.nativeTurnId,
          clientUserMessageId: record.clientUserMessageId,
        });
        break;
      case "model_changed":
        // 即使 setModel 的内层 RPC 已经超时、pending handler 被删，迟到响应
        // 也要把「运行时模型已切换」告诉渲染层，避免 UI 与实际模型分叉。
        this.models = [];
        this.emitEvent({ type: "model_changed", model: record.model });
        break;
      case "status": {
        const statusState = record.status === "error"
          ? "error"
          : record.status === "warning"
            ? "warning"
            : record.status === "completed"
              ? "completed"
               : "running";
        if (statusState === "running") {
          // Automatic retry notifications may arrive between agent_end and
          // the next agent_start. Keep the original prompt active throughout
          // that retry delay instead of firing the terminal fallback.
          this.clearTurnFallback();
          if (record.status === "retrying") this.agentEndObserved = false;
          else this.refreshAgentEndFallback();
        }
        this.emitEvent({
          type: "process_event",
          id: record.id,
          entryType: record.status === "error" ? "error" : "status",
          kind: record.status === "error" ? "error" : "status",
          title: optionalString(record.title) || "Pi 状态更新",
          detail: record.detail,
          state: statusState,
        });
        break;
      }
      case "agent_start":
        this.beginTurn();
        break;
      // The worker emits guidance_delivered when the steer message is really
      // consumed by the agent (its message enters the agent message flow)
      // instead of when the guidance command resolves (which only queues it).
      // Emitting the response start only then keeps the guidance bubble from
      // landing in the middle of pre-guidance output.
      case "guidance_delivered": {
        const deliveredGuidanceId = String(record.guidanceId || "");
        if (deliveredGuidanceId) {
          if (this.guidancePendingIds.delete(deliveredGuidanceId)) {
            this.emitEvent({ type: "guidance_response_started" });
          }
          break;
        }
        // 旧 worker 不带 guidanceId：按入队顺序取第一条。
        const [firstPendingGuidanceId] = this.guidancePendingIds;
        if (firstPendingGuidanceId) {
          this.guidancePendingIds.delete(firstPendingGuidanceId);
          this.emitEvent({ type: "guidance_response_started" });
        }
        break;
      }
      case "message_update": {
        if (!this.turnActive && this.activePromptIds.size > 0) this.beginTurn();
        if (!this.turnActive) break;
        this.clearTurnFallback();
        const assistantEvent = asRecord(record.assistantMessageEvent);
        if (assistantEvent.type === "text_delta") {
          const delta = String(assistantEvent.delta || "");
          if (delta) {
            this.streamedText = true;
            this.streamedTextBuffer += delta;
            this.streamedMessageTextBuffer += delta;
          }
          this.emitEventThrottled({ type: "stream_delta", delta });
        } else if (assistantEvent.type === "thinking_delta") {
          this.emitEventThrottled({ type: "thinking_delta", delta: String(assistantEvent.delta || "") });
        }
        this.refreshAgentEndFallback();
        break;
      }
      case "message_end":
        if (!this.turnActive && this.activePromptIds.size === 0) break;
        if (!this.turnActive) this.beginTurn();
        {
          const message = asRecord(record.message);
          if (message.role !== "assistant") break;
          if (message.thinking) this.emitEvent({ type: "thinking_end" });
          const stopReason = String(message.stopReason || "");
          const errorMessage = String(message.errorMessage || "").trim();
          if (stopReason !== "length" && (stopReason === "error" || errorMessage)) {
            this.pendingAssistantError = errorMessage || `Assistant stopped with reason: ${stopReason || "error"}`;
            this.pendingAssistantText = "";
            this.streamedText = false;
            this.streamedTextBuffer = "";
            this.streamedMessageTextBuffer = "";
            this.pendingAssistantTextNeedsEmit = false;
            this.clearTurnFallback();
            break;
          }
          // 保留部分正文和用量；如果 SDK 自动续写成功，下一条正常消息会清除此错误。
          this.pendingAssistantError = stopReason === "length"
            ? "模型输出达到长度上限，本轮未完成。可以继续当前会话补齐剩余工作。"
            : "";
          if (typeof message.text === "string" && message.text) {
            this.pendingAssistantText = message.text;
            this.pendingAssistantTextNeedsEmit = true;
            this.emitPendingAssistantText();
            this.streamedMessageTextBuffer = "";
          }
          const inputTokens = Number(record.inputTokens) || 0;
          const outputTokens = Number(record.outputTokens) || 0;
          const cacheInputTokens = Number(record.cacheInputTokens) || 0;
          if (inputTokens > 0 || outputTokens > 0) {
            this.emitEvent({
              type: "token_usage",
              inputTokens,
              outputTokens,
              cacheInputTokens,
              contextTokens: Number(record.contextTokens) || undefined,
              contextWindow: Number(record.contextWindow) || undefined,
              contextPrecision: record.contextPrecision === "exact" ? "exact" : "estimated",
              contextBreakdown: Array.isArray(record.contextBreakdown)
                ? record.contextBreakdown.flatMap((entry) => {
                    const item = asRecord(entry);
                    const id = optionalString(item.id);
                    const label = optionalString(item.label);
                    const tokens = Number(item.tokens);
                    return id && label && Number.isFinite(tokens) && tokens > 0
                      ? [{ id, label, tokens }]
                      : [];
                  })
                : undefined,
            });
          }
        }
        this.refreshAgentEndFallback();
        break;
      case "host_turn_started": {
        // 后台任务完成后由 worker 拉起的新回合：没有用户消息，但和普通回合
        // 一样占用 activePromptIds，直到 prompt_done 收尾。渲染层据此新建
        // 一条只有助手内容的回合，并在前面插入系统提示。
        const hostPromptId = String(record.id || "").trim();
        if (!hostPromptId || this.activePromptIds.has(hostPromptId)) break;
        this.prepareNewTurn();
        // 宿主回合也要走正常的 turn 生命周期：零输出回合结束时 completeTurn
        // 才有 turnActive 可收尾，不会只靠 5s 的 idle 探测。
        this.beginTurn();
        this.activePromptIds.add(hostPromptId);
        this.emitEvent({
          type: "host_turn_started",
          id: hostPromptId,
          reason: record.reason === "subagent_result" ? "subagent_result" : undefined,
          taskIds: Array.isArray(record.taskIds)
            ? record.taskIds.map((value) => String(value || "")).filter(Boolean)
            : [],
          ...(typeof record.clientUserMessageId === "string" ? { clientUserMessageId: record.clientUserMessageId } : {}),
        });
        break;
      }
      case "plan_update":
        // 后台子 Agent 的 todo 状态变更不在任何 tool_call 里，直接透传给渲染层。
        // background 必须一起透传：渲染层据此判断只更新既有消息，不新开回合。
        this.emitEvent({
          type: "plan_update",
          steps: Array.isArray(record.steps) ? record.steps : [],
          ...(record.background === true ? { background: true } : {}),
        });
        break;
      case "subagent_background": {
        // 后台子任务事件不走 activePromptId 闸门：派发它的工具调用早已返回，
        // 主回合可能已结束，但任务仍在跑。backend 只负责把它转成普通的
        // subagent_event，并带上 background 标记；生命周期由 registry 接管。
        const toolCallId = String(record.toolCallId || record.id || "pi-subagent-background");
        const start = this.piSubagentStarts.get(toolCallId) || {
          startedAt: Date.now(),
          args: asRecord(record.args),
          action: "spawnAgent",
        };
        this.piSubagentStarts.set(toolCallId, start);
        const terminal = isRecord(record.result);
        const backgroundEvent = buildPiSubagentEvent({ ...record, toolCallId }, start, terminal);
        this.emitEvent(backgroundEvent);
        if (terminal) {
          // 终态要登记：否则后续重放/迟到事件会再造一条「已完成」，耗时也会被重置。
          const terminalState = normalizeNativeSubagentStatus(asRecord(backgroundEvent).state) || "completed";
          this.piSubagentTerminalStates.set(toolCallId, terminalState);
          this.piSubagentStarts.delete(toolCallId);
        }
        break;
      }
      case "tool_execution_start": {
        this.clearTurnFallback();
        const toolCallId = String(record.toolCallId || record.callId || record.id || "").trim();
        if (isNativeSubagentToolName(record.toolName)) {
          const toolCallId = String(record.toolCallId || record.callId || record.id || `pi-subagent-${Date.now()}`);
          if (this.piSubagentTerminalStates.has(toolCallId)) break;
          this.piSubagentStarts.set(toolCallId, {
            startedAt: Date.now(),
            args: asRecord(record.args),
            action: record.action === "resumeAgent" || record.action === "resume" ? "resumeAgent" : "spawnAgent",
          });
          this.emitEvent(buildPiSubagentEvent({ ...record, toolCallId }, this.piSubagentStarts.get(toolCallId), false));
          break;
        }
        if (!this.turnActive && this.activePromptIds.size === 0) break;
        if (toolCallId && (
          this.ignoredToolCallIds.has(toolCallId) || this.completedToolCallIds.has(toolCallId)
        )) break;
        if (toolCallId) this.activeToolCallIds.add(toolCallId);
        const startEvent = normalizeToolEvent("tool_start", { ...record, args: record.args, name: record.toolName });
        // 工具刚开始执行，文件尚未被改写——此刻抓到的才是「修改前」快照。
        this.toolFileDiffFallback.onToolStart(this.projectPath, startEvent);
        this.emitEvent(startEvent);
        break;
      }
      case "tool_execution_update": {
        this.clearTurnFallback();
        if (isNativeSubagentToolName(record.toolName)) {
          const toolCallId = String(record.toolCallId || record.callId || record.id || "pi-subagent");
          if (this.piSubagentTerminalStates.has(toolCallId)) break;
          const start = this.piSubagentStarts.get(toolCallId) || {
            startedAt: Date.now(),
            args: asRecord(record.args),
            action: record.action === "resumeAgent" || record.action === "resume" ? "resumeAgent" : "spawnAgent",
          };
          this.piSubagentStarts.set(toolCallId, start);
          this.emitEvent(buildPiSubagentEvent({ ...record, toolCallId }, start, false));
          break;
        }
        const toolCallId = String(record.toolCallId || record.callId || record.id || "").trim();
        if (!this.turnActive && this.activePromptIds.size === 0) break;
        if (toolCallId && (
          this.ignoredToolCallIds.has(toolCallId) || this.completedToolCallIds.has(toolCallId)
        )) break;
        if (toolCallId) this.activeToolCallIds.add(toolCallId);
        const detail = unwrapToolText(record.partialResult);
        if (detail) {
          const updateEvent = normalizeToolEvent("tool_start", {
            ...record,
            args: record.args,
            result: record.partialResult,
            detail,
            name: record.toolName,
          });
          // 执行中文件可能已被部分改写，但快照按「本轮最早」保留，
          // 重复调用不会覆盖 tool_execution_start 抓到的基线。
          this.toolFileDiffFallback.onToolStart(this.projectPath, updateEvent);
          this.emitEvent(updateEvent);
        }
        break;
      }
      case "tool_execution_end": {
        this.clearTurnFallback();
        if (isNativeSubagentToolName(record.toolName)) {
          const toolCallId = String(record.toolCallId || record.callId || record.id || "pi-subagent");
          if (this.piSubagentTerminalStates.has(toolCallId)) break;
          const start = this.piSubagentStarts.get(toolCallId) || {
            startedAt: Date.now(),
            args: asRecord(record.args),
            action: record.action === "resumeAgent" || record.action === "resume" ? "resumeAgent" : "spawnAgent",
          };
          const finalEvent = buildPiSubagentEvent({ ...record, toolCallId }, start, true);
          this.emitEvent(finalEvent);
          if (finalEvent.state !== "running") {
            this.piSubagentStarts.delete(toolCallId);
            if (isTerminalNativeSubagentStatus(finalEvent.state as NativeSubagentStatus)) {
              this.piSubagentTerminalStates.set(toolCallId, finalEvent.state as NativeSubagentStatus);
            }
          }
          break;
        }
        const toolCallId = String(record.toolCallId || record.callId || record.id || "").trim();
        if (!this.turnActive && this.activePromptIds.size === 0) break;
        if (toolCallId && (
          this.ignoredToolCallIds.has(toolCallId) || this.completedToolCallIds.has(toolCallId)
        )) break;
        const toolEvent = normalizeToolEvent("tool_end", {
          ...record,
          args: record.args,
          result: record.result,
          output: record.result,
          name: record.toolName,
        });
        // provider 的补丁常基于过期上下文（行号/行尾都可能对不上），兜底由工具
        // 前后的磁盘快照算出、反向必然可应用，所以优先用它。
        const fallback = this.toolFileDiffFallback.resolve(this.projectPath, toolEvent);
        this.emitEvent(withoutToolDiffPayload(toolEvent));
        const diffs = buildDiffsFromToolEvent(toolEvent, fallback);
        if (diffs.length > 0) this.emitEvent({ type: "diff_update", diffs });
        if (toolCallId) {
          this.activeToolCallIds.delete(toolCallId);
          this.completedToolCallIds.add(toolCallId);
        }
        this.refreshAgentEndFallback();
        break;
      }
      case "extension_ui_request":
        this.handleUIRequest(record.request);
        break;
      case "prompt_done":
        if (messageId && !this.activePromptIds.delete(messageId)) break;
        if (!messageId) this.activePromptIds.clear();
        this.pendingUIRequestIds.clear();
        // 回合真正结束：没交付的引导不会再有 delivered 事件。
        this.guidancePendingIds.clear();
        // Pi 1.1.0 起 agent_settled 带 aborted，能区分「跑完」和「被取消」。
        // 用户主动停止时 abort() 已经发过 aborted 并清了 turnActive，这里会直接返回；
        // 只有 SDK 侧单方面取消（本轮没结束就作废）才会走到这，按取消收尾，
        // 否则半截输出会被当成正常完成的助手消息落盘。
        if (record.aborted === true && this.turnActive) {
          this.finishAbortState();
          this.emitEvent({ type: "aborted" });
          break;
        }
        this.completeTurn(true);
        break;
      case "agent_end":
        this.agentEndObserved = true;
        // 不清 guidancePendingIds：agent_end 不是终态，Pi 之后还可能 continue()
        // 消费队列里的引导；真正的清理在 prompt_done / abort。
        if (this.pendingUIRequestIds.size === 0) this.scheduleTurnFallback(4000, true);
        break;
      case "error":
        if (isContextCompactionLike(record.error, record.title, record.message)) {
          this.compactionActive = false;
          this.emitEvent({
            type: "context_compaction",
            id: record.id,
            phase: "interrupted",
            detail: record.error || record.message,
          });
          this.refreshAgentEndFallback();
          break;
        }
        if (messageId && !this.activePromptIds.delete(messageId)) break;
        this.pendingUIRequestIds.clear();
        this.emitEvent({
          type: "process_event",
          entryType: "error",
          kind: "error",
          title: "Pi 运行失败",
          detail: record.error || "Unknown error",
          state: "error",
        });
        this.completeTurn(true);
        break;
      default:
        // 没有 default 时新增事件会被静默吞掉，排查 UI 卡住非常困难。
        // 不在默认分支转发未知事件（可能没有渲染契约），但开发期至少留下日志。
        if (process.env.HPP_PI_DEBUG_EVENTS === "1") {
          console.warn("[pi] unhandled worker event:", record.type);
        }
        break;
    }
  }

  private handleUIRequest(request: unknown) {
    const requestRecord = asRecord(request);
    const method = optionalString(requestRecord.method) || "";
    if (!method) return;
    if (method === "notify") {
      const message = optionalString(requestRecord.message) || "Pi 通知";
      // Pi 的 MCP 扩展在会话启动后异步连接 server，失败时用 notify 报告配置问题
      // （server 不存在 / 连接关闭 / 缺少 codemode 等）。这些属于设置层面的提示，
      // 每次新建会话都会重复，不该作为对话里的流程条目出现：否则用户只是开了新会话、
      // 什么都没运行，也会凭空多出一条带「处理耗时」的助手消息。
      if (/^MCP (?:tools are only reachable|servers need attention|failed to load)/i.test(message)) {
        console.warn("[pi] MCP startup notice:", message);
        return;
      }
      this.emitEvent({
        type: "process_event",
        entryType: "status",
        kind: "status",
        title: message,
        state: "completed",
      });
      return;
    }
    // setStatus / setWidget / setTitle / set_editor_text 是单向 UI 指令，扩展只是
    // 更新宿主状态，并不等待用户回答。把它们当成 question 处理会弹出一个
    // 「正在询问用户」的空问卷（没有题目也没有选项），还会把会话卡在未回答状态。
    if (!INTERACTIVE_UI_METHODS.has(method.toLowerCase())) return;
    const requestId = requestRecord.id !== undefined && requestRecord.id !== null ? String(requestRecord.id) : "";
    if (!requestId) return;
    const kind = optionalString(requestRecord.kind) || "";
    const rawTitle = optionalString(requestRecord.title);
    const rawMessage = optionalString(requestRecord.message);
    const selectOptions = Array.isArray(requestRecord.options)
      ? requestRecord.options
        .map((option) => (typeof option === "string" ? option : optionalString(asRecord(option).label)))
        .filter((option): option is string => !!option && option.trim().length > 0)
      : [];
    // select 请求的选项就是问卷候选项：只把它留在 detail 里，渲染层一旦在
    // 兜底标题上生成了问题，就再也看不到这些选项了。
    const questions = method === "custom"
      ? requestRecord.questions
      : method === "select" && selectOptions.length > 0
        ? [{
          question: rawTitle || rawMessage || "请选择答案",
          options: selectOptions.map((label) => ({ label, value: label })),
          multiSelect: false,
        }]
        : undefined;
    const subagentAgent = optionalString(requestRecord.subagentAgent);
    const isSubagentRequest = requestRecord.source === "pi-subagent";
    const title = isSubagentRequest && subagentAgent
      // 子 Agent 只允许权限确认冒泡；标题里点明是谁在请求，避免用户以为是主 Agent。
      ? `子 Agent「${subagentAgent}」请求确认`
      : method === "custom" && kind === "ask_user_question"
        ? "请选择答案"
        : rawTitle || rawMessage || (method === "select" ? "请选择答案" : "正在询问用户");
    this.pendingUIRequestIds.add(requestId);
    this.clearTurnFallback();
    this.emitPendingAssistantText();
    this.emitEvent(normalizeQuestionProcessEvent({
      type: "extension_ui_request",
      id: requestId,
      requestId,
      method: method === "custom" ? kind : method,
      title,
      message: rawMessage,
      detail: request,
      questions,
      options: selectOptions.length > 0 ? selectOptions : undefined,
      toolName: requestRecord.toolName,
      state: "running",
    }));
  }

  private sendWorkerCommand(command: WorkerCommand, onResponse?: (data: UnknownRecord) => void): string {
    const id = command.id || this.createCommandId();
    const fullCommand = { ...command, id };
    const child = this.process;
    if (!child?.stdin?.writable) throw new Error("Pi SDK worker is not writable");
    if (onResponse) this.pendingResponses.set(id, onResponse);
    try {
      child.stdin.write(`${JSON.stringify(fullCommand)}\n`);
    } catch (error) {
      this.pendingResponses.delete(id);
      throw error;
    }
    return id;
  }

  private requestWorkerCommand(command: WorkerCommand, timeoutMs: number): Promise<UnknownRecord> {
    return new Promise((resolve, reject) => {
      let id = "";
      const timeout = setTimeout(() => {
        if (id) this.pendingResponses.delete(id);
        reject(new Error(`Pi SDK ${command.type} timed out`));
      }, timeoutMs);
      try {
        id = this.sendWorkerCommand(command, (data) => {
          clearTimeout(timeout);
          if (data.type === "error") reject(new Error(optionalString(data.error) || `${command.type} failed`));
          else resolve(data);
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  private createCommandId(): string {
    return `sdk-${++this.requestId}`;
  }

  private clearTurnFallback() {
    if (this.turnFallbackTimer) {
      clearTimeout(this.turnFallbackTimer);
      this.turnFallbackTimer = null;
    }
  }

  private scheduleTurnFallback(delayMs: number, force = false) {
    if (!force && this.pendingUIRequestIds.size > 0) return;
    this.clearTurnFallback();
    const token = this.turnToken;
    this.turnFallbackTimer = setTimeout(() => {
      this.turnFallbackTimer = null;
      if (token !== this.turnToken) return;
      if (force || this.pendingAssistantText || this.streamedText) this.completeTurn(force);
    }, delayMs);
  }

  private refreshAgentEndFallback() {
    if (!this.agentEndObserved || this.pendingUIRequestIds.size > 0) return;
    this.scheduleTurnFallback(4000, true);
  }

  private beginTurn() {
    this.clearTurnFallback();
    this.toolFileDiffFallback.reset();
    this.agentEndObserved = false;
    if (this.turnActive) return;
    this.turnToken += 1;
    this.turnActive = true;
    this.streamedText = false;
    this.streamedTextBuffer = "";
    this.streamedMessageTextBuffer = "";
    this.pendingAssistantTextNeedsEmit = false;
    this.pendingAssistantText = "";
    this.pendingAssistantError = "";
    this.emitEvent({ type: "stream_start", role: "assistant" });
  }

  private completeTurn(force = false) {
    if (!this.turnActive) return;
    if (force) {
      this.pendingUIRequestIds.clear();
      this.activePromptIds.clear();
    }
    if (this.pendingUIRequestIds.size > 0) return;
    if (this.activePromptIds.size > 0) return;
    this.clearTurnFallback();
    for (const toolCallId of this.activeToolCallIds) this.ignoredToolCallIds.add(toolCallId);
    this.activeToolCallIds.clear();
    try {
      if (this.pendingAssistantError) {
        this.emitEvent({
          type: "process_event",
          entryType: "error",
          kind: "error",
          title: "模型请求失败",
          detail: this.pendingAssistantError,
          state: "error",
        });
        this.pendingAssistantError = "";
      }
      this.eventBuffer.flush();
      this.emitPendingAssistantText();
      this.emitEvent({ type: "stream_end", content: this.pendingAssistantText, force });
      this.emitEvent({ type: "agent_end" });
    } finally {
      // 事件转发失败不能把 turnActive 留在 true：那会让会话永久卡在“运行中”。
      this.pendingAssistantText = "";
      this.pendingAssistantError = "";
      this.streamedText = false;
      this.streamedTextBuffer = "";
      this.streamedMessageTextBuffer = "";
      this.pendingAssistantTextNeedsEmit = false;
      this.turnActive = false;
      this.agentEndObserved = false;
      this.turnToken += 1;
    }
  }

  private emitPendingAssistantText() {
    if (!this.pendingAssistantText || !this.pendingAssistantTextNeedsEmit) return;

    if (!this.streamedText) {
      this.emitEvent({ type: "stream_delta", delta: this.pendingAssistantText });
      this.streamedTextBuffer = this.pendingAssistantText;
      this.streamedText = true;
    } else if (this.streamedMessageTextBuffer !== this.pendingAssistantText) {
      const messageStart = Math.max(0, this.streamedTextBuffer.length - this.streamedMessageTextBuffer.length);
      const turnPrefix = this.streamedTextBuffer.slice(0, messageStart);
      const reconciledTurnText = `${turnPrefix}${this.pendingAssistantText}`;
      this.emitEvent({ type: "stream_snapshot", content: reconciledTurnText });
      this.streamedTextBuffer = reconciledTurnText;
    }

    this.pendingAssistantTextNeedsEmit = false;
  }

  private prepareNewTurn() {
    this.clearTurnFallback();
    // Keep non-terminal external/background subagents alive across parent turns;
    // a new prompt is not evidence that a delegated process has completed.
    this.eventBuffer.flush();
    this.pendingAssistantText = "";
    this.pendingAssistantError = "";
    this.streamedText = false;
    this.streamedTextBuffer = "";
    this.streamedMessageTextBuffer = "";
    this.pendingAssistantTextNeedsEmit = false;
    this.pendingUIRequestIds.clear();
    this.activePromptIds.clear();
    this.activeToolCallIds.clear();
    this.completedToolCallIds.clear();
    this.ignoredToolCallIds.clear();
    this.turnActive = false;
    this.agentEndObserved = false;
    this.turnToken += 1;
  }

  private finishAbortState() {
    this.isAborting = false;
    this.pendingAssistantText = "";
    this.pendingAssistantError = "";
    this.streamedText = false;
    this.streamedTextBuffer = "";
    this.streamedMessageTextBuffer = "";
    this.pendingAssistantTextNeedsEmit = false;
    this.pendingUIRequestIds.clear();
    this.activePromptIds.clear();
    this.activeToolCallIds.clear();
    this.turnActive = false;
    this.agentEndObserved = false;
    this.compactionActive = false;
    this.piSubagentStarts.clear();
    this.turnToken += 1;
    this.eventBuffer.clear();
    this.clearTurnFallback();
  }

  private handleWorkerTermination(child: ChildProcess, title: string, detail: string) {
    if (this.process !== child) return;
    this.processForCleanup = child;
    this.process = null;
    this.isReady = false;
    const error = detail || title;
    if (!this.isAborting) {
      this.interruptPiSubagents(error);
      // worker 崩溃或管道断开时，它派生的后台子 Agent 可能还活着：
      // 兜底回收整棵树，不能只等 worker 自己退出。
      killChildTree(child);
    }
    const handlers = [...this.pendingResponses.values()];
    this.pendingResponses.clear();
    for (const handler of handlers) handler({ type: "error", error });
    this.pendingUIRequestIds.clear();
    this.activePromptIds.clear();
    if (this.turnActive) {
      this.pendingAssistantError = error;
      this.emitEvent({
        type: "process_event",
        entryType: "error",
        kind: "error",
        title,
        detail: error,
        state: "error",
      });
      this.completeTurn(true);
    } else if (!this.isAborting) {
      this.emitEvent({ type: "agent_disconnected", detail: error });
    }
    this.finishAbortState();
  }

  private emitEvent(data: unknown) {
    // 事件转发失败（序列化/超限/渲染层异常）不能打断调用方的状态清理：
    // completeTurn、prompt_done 等路径都依赖 emit 后的代码。
    try {
      this.eventBuffer.send(data);
    } catch (error) {
      console.error("[pi] failed to emit agent event:", error instanceof Error ? error.message : String(error));
    }
  }

  private emitEventThrottled(data: { type: string; [key: string]: unknown }) {
    this.eventBuffer.send(data);
  }
}
