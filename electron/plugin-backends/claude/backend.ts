import { randomUUID } from "crypto";
import { spawn, type ChildProcess } from "child_process";
import { join } from "path";
import { StringDecoder } from "string_decoder";
import type {
  AgentActionCatalogEntry,
  AgentActionInvocation,
  AgentActionListOptions,
  AgentImagePayload,
  AgentUIResponse,
  UnknownRecord,
} from "../../../src/types/ipc";
import { isRecord } from "../../../src/types/ipc";
import { AgentEventBuffer } from "../../plugin-runtime/agent-event-buffer";
import {
  buildDiffsFromToolEvent,
  normalizeQuestionProcessEvent,
  normalizeToolEvent,
  unwrapToolText,
} from "../../plugin-runtime/process-events";
import { ToolFileDiffFallback } from "../../plugin-runtime/turn-file-diff";
import type { ReviewBaselineSink } from "../../plugin-runtime/baseline-store";
import {
  withoutToolDiffPayload,
  type NormalizedToolPayload,
} from "../../plugin-runtime/process-events";
import { getPluginWorkerInvocation } from "../../plugin-runtime/plugin-worker-runtime";
import { resolvePluginDataDir } from "../../plugin-runtime/plugin-data-dir";
import { STDERR_BUFFER_CHARS, STDERR_DETAIL_CHARS } from "../stderr-limits";
import {
  buildNativeSubagentEvent,
  formatSubagentModel,
  getFirstNonEmptyString,
  getNonEmptyString,
  humanizeSubagentLabel,
  isNativeSubagentToolName,
  isTerminalNativeSubagentStatus,
  normalizeNativeSubagentStatus,
  normalizeNativeSubagentStopReason,
  type NativeSubagentAction,
  type NativeSubagentSnapshot,
  type NativeSubagentStatus,
  type NativeSubagentUsage,
} from "../../plugin-runtime/subagent-events";

export interface ClaudeBackendContext {
  getConfigState?: () => Promise<unknown>;
  dataDir?: string;
  pluginDir?: string;
}

interface AgentModel {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  contextWindow?: number;
  supportsImages?: boolean;
  supportedThinkingLevels?: string[];
}

interface AgentSendOptions {
  contextCompactionThreshold?: number;
  planModeEnabled?: boolean;
  permissionMode?: import("../../../shared/agent-permissions").AgentPermissionMode;
  displayMessage?: string;
  hostSystemPrompt?: string;
  clientMessageId?: string;
  action?: AgentActionInvocation;
}

interface AgentInitOptions {
  hostSystemPrompt?: string;
}

interface AgentForkTarget {
  newSessionId: string;
  sourceSessionFilePath?: string;
  sourceUserMessageIndex: number;
  targetTurnId?: string;
}

interface AgentForkResult {
  supported: boolean;
  success: boolean;
  sessionFilePath?: string;
  nativeEntryId?: string;
  error?: string;
  reason?: string;
}

type WorkerCommand = UnknownRecord & { type: string; id?: string };

type PendingClaudeGuidance = {
  id: string;
  accepted: boolean;
  responseStarted: boolean;
};

const CLAUDE_WORKER_INIT_TIMEOUT_MS = 120_000;
const FORK_DESCRIPTOR_PREFIX = "hpp-claude-fork:v1:";

/** task_* 里的非子 Agent 任务类型（后台化的 Bash、MCP 调用、工作流）。 */
const CLAUDE_NON_AGENT_TASK_TYPES = new Set(["local_bash", "local_shell", "mcp_task", "local_workflow"]);

const asRecord = (value: unknown): UnknownRecord => isRecord(value) ? value : {};
const optionalString = (value: unknown) => typeof value === "string" && value ? value : undefined;
const isClaudeTaskOutputToolName = (value: unknown) => ["taskoutput", "task_output"]
  .includes(String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_"));

function getClaudeSubagentInput(value: unknown): UnknownRecord {
  return asRecord(value);
}

function getClaudeSubagentLabel(input: UnknownRecord, metadata: UnknownRecord): string | undefined {
  const label = getFirstNonEmptyString(input, ["subagent_type", "subagentType", "agent_type", "agentType", "task_type", "taskType"])
    || getFirstNonEmptyString(metadata, ["subagent_type", "subagentType", "agent_type", "agentType", "task_type", "taskType"]);
  return label ? humanizeSubagentLabel(label) : undefined;
}

function getClaudeSubagentStatus(data: UnknownRecord, fallback: NativeSubagentStatus = "running"): NativeSubagentStatus {
  const direct = normalizeNativeSubagentStatus(data.status ?? data.state ?? data.subagentStatus);
  if (direct) return direct;
  if (data.isError === true || data.is_error === true) return "error";
  const detail = String(data.error || data.errorText || data.message || "");
  if (/abort|cancel|interrupt/i.test(detail)) return "interrupted";
  return fallback;
}

function getClaudeSubagentMetadata(data: UnknownRecord): UnknownRecord {
  return {
    ...asRecord(data.metadata),
    ...asRecord(data.result),
    ...asRecord(data.tool_use_result),
    ...asRecord(data.toolUseResult),
  };
}

function getClaudeSubagentUsage(...records: UnknownRecord[]): NativeSubagentUsage | undefined {
  const sources = records.flatMap((record) => [
    record,
    asRecord(record.usage),
    asRecord(record.result),
    asRecord(record.toolUseResult),
    asRecord(record.tool_use_result),
  ]);
  const numberValue = (...keys: string[]) => {
    for (const source of sources) {
      for (const key of keys) {
        const number = Number(source[key]);
        if (Number.isFinite(number) && number >= 0) return number;
      }
    }
    return undefined;
  };
  const usage = {
    inputTokens: numberValue("inputTokens", "input_tokens", "prompt_tokens", "promptTokens"),
    outputTokens: numberValue("outputTokens", "output_tokens", "completion_tokens", "completionTokens"),
    cacheReadTokens: numberValue("cacheReadTokens", "cache_read_input_tokens", "cacheReadInputTokens"),
    cacheWriteTokens: numberValue("cacheWriteTokens", "cache_creation_input_tokens", "cacheWriteInputTokens"),
    totalTokens: numberValue("totalTokens", "total_tokens"),
    cost: numberValue("cost", "cost_usd", "total_cost_usd"),
    turns: numberValue("turns"),
  };
  const compact = Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined));
  return Object.keys(compact).length > 0 ? compact : undefined;
}

function createForkDescriptor(sourceSessionId: string, targetMessageId: string, newSessionId: string) {
  const payload = Buffer.from(JSON.stringify({ sourceSessionId, targetMessageId, newSessionId }), "utf8").toString("base64url");
  return `${FORK_DESCRIPTOR_PREFIX}${payload}`;
}

function normalizeModels(value: unknown): AgentModel[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((rawModel) => {
    const model = asRecord(rawModel);
    const id = optionalString(model.id);
    const provider = optionalString(model.provider);
    if (!id || !provider) return [];
    return [{
      id,
      name: optionalString(model.name) || id,
      provider,
      reasoning: model.reasoning !== false,
      contextWindow: Number.isFinite(Number(model.contextWindow)) && Number(model.contextWindow) > 0
        ? Number(model.contextWindow)
        : undefined,
      supportsImages: model.supportsImages !== false,
      supportedThinkingLevels: Array.isArray(model.supportedThinkingLevels)
        ? model.supportedThinkingLevels.filter((level): level is string => typeof level === "string")
        : undefined,
    }];
  });
}

export class ClaudeSDKAgent {
  readonly nativeCompactionMode = "inline" as const;
  private process: ChildProcess | null = null;
  // stdout/input can fail before the worker exits; retain the child for the
  // next dispose() so a transport failure cannot orphan it.
  private processForCleanup: ChildProcess | null = null;
  private projectPath = "";
  private _sessionFilePath: string | null = null;
  private readonly eventBuffer: AgentEventBuffer;
  private readonly context?: ClaudeBackendContext;
  private pendingResponses = new Map<string, (data: UnknownRecord) => void>();
  private pendingUIRequestIds = new Set<string>();
  private requestId = 0;
  private activePromptId: string | null = null;
  private turnActive = false;
  private isAborting = false;
  private streamedText = false;
  private isReady = false;
  /** provider 未回报补丁时的自算兜底（tool_start 抓快照 → tool_end 出差异）。 */
  private readonly toolFileDiffFallback: ToolFileDiffFallback;
  private models: AgentModel[] = [];
  private secretValues: string[] = [];
  private pendingGuidance: PendingClaudeGuidance | null = null;
  private claudeSubagentsByToolCallId = new Map<string, NativeSubagentSnapshot>();
  private claudeSubagentToolCallIdByTaskId = new Map<string, string>();
  private completedToolUseIds = new Set<string>();

  constructor(
    sessionId = "default",
    emit?: (event: UnknownRecord) => void,
    context?: ClaudeBackendContext,
    baselineSink?: ReviewBaselineSink,
  ) {
    this.eventBuffer = new AgentEventBuffer(sessionId, emit);
    this.context = context;
    this.toolFileDiffFallback = new ToolFileDiffFallback(baselineSink);
  }

  get sessionFilePath() {
    return this._sessionFilePath;
  }

  async init(projectPath: string, existingSessionFilePath?: string, options?: AgentInitOptions): Promise<void> {
    const isNewSession = !existingSessionFilePath;
    await this.dispose();
    this.projectPath = projectPath;
    this._sessionFilePath = existingSessionFilePath || randomUUID();
    this.emitEvent({ type: "agent_init", agentId: "claude" });
    const config = await this.context?.getConfigState?.();
    const configRecord = asRecord(config);
    const providers = Array.isArray(configRecord.providers) ? configRecord.providers.map(asRecord) : [];
    this.secretValues = providers.map((provider) => optionalString(provider.apiKey)).filter((value): value is string => !!value);

    const worker = getPluginWorkerInvocation("claude-sdk-worker.mjs", ["CLAUDE_NODE_PATH"], true);
    const runtimeRoot = join(resolvePluginDataDir(this.context?.dataDir), "claude-agent-sdk-runtime");
    const child = spawn(worker.command, worker.args, {
      cwd: projectPath,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...worker.env,
        CLAUDE_AGENT_SDK_PACKAGE_ROOT: runtimeRoot,
      },
      windowsHide: true,
    });
    this.process = child;

    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let stderrText = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      while (true) {
        const index = buffer.indexOf("\n");
        if (index < 0) break;
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        try { this.handleWorkerMessage(JSON.parse(line), child); } catch { /* dependency output */ }
      }
    });
    child.stdout?.on("end", () => this.handleWorkerTermination(
      child,
      "Claude Agent SDK worker output pipe closed before the process exited.",
    ));
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = this.redact(chunk.toString());
      stderrText = `${stderrText}${text}`.slice(-STDERR_BUFFER_CHARS);
      console.log("[claude-sdk-worker]", text.trim());
    });
    child.stdin?.on("error", (error) => this.handleWorkerTermination(
      child,
      `Claude Agent SDK worker 输入通道已断开：${error.message}`,
    ));
    child.on("error", (error) => this.handleWorkerTermination(child, `Claude Code 启动失败：${error.message}`));
    child.on("exit", (code, signal) => this.handleWorkerTermination(
      child,
      `Claude Agent SDK worker 已退出（${signal || (code ?? "unknown")}）${stderrText.trim() ? `\n${stderrText.trim().slice(-STDERR_DETAIL_CHARS)}` : ""}`,
    ));

    await new Promise<void>((resolve, reject) => {
      let initId = "";
      const timeout = setTimeout(() => {
        if (initId) this.pendingResponses.delete(initId);
        reject(new Error("Claude Agent SDK worker 初始化超时"));
      }, CLAUDE_WORKER_INIT_TIMEOUT_MS);
      initId = this.sendWorkerCommand({
        type: "init",
        projectPath,
        sessionFilePath: this._sessionFilePath,
        isNewSession,
        config,
        hostSystemPrompt: options?.hostSystemPrompt,
      }, (data) => {
        clearTimeout(timeout);
        if (data.type !== "ready") {
          reject(new Error(optionalString(data.error) || "Claude Agent SDK worker 初始化失败"));
          return;
        }
        this._sessionFilePath = optionalString(data.sessionFilePath) || this._sessionFilePath;
        this.models = normalizeModels(data.models);
        this.isReady = true;
        this.emitEvent({ type: "session_file_path", sessionFilePath: this._sessionFilePath });
        this.emitEvent({ type: "agent_ready", agentId: "claude", mock: false });
        resolve();
      });
    });
  }

  isIdle() {
    return !this.turnActive && !this.activePromptId && this.pendingUIRequestIds.size === 0;
  }

  /**
   * 开始一个 Claude 回合（用户 prompt 或 SDK 后台通知自动拉起的宿主回合）。
   * 两者共用同一套清理：保留 background 子任务快照，丢掉上一轮的 foreground
   * 状态；否则后台任务完成后的自动回合会被当成已结束回合的迟到输出丢掉。
   */
  private beginTurn(promptId: string) {
    this.pendingGuidance = null;
    for (const [toolCallId, snapshot] of this.claudeSubagentsByToolCallId) {
      if (snapshot.background !== true) this.claudeSubagentsByToolCallId.delete(toolCallId);
    }
    for (const [taskId, toolCallId] of this.claudeSubagentToolCallIdByTaskId) {
      if (!this.claudeSubagentsByToolCallId.has(toolCallId)) this.claudeSubagentToolCallIdByTaskId.delete(taskId);
    }
    this.completedToolUseIds.clear();
    this.activePromptId = promptId;
    this.turnActive = true;
    this.streamedText = false;
    this.isAborting = false;
  }

  async sendMessage(message: string, images?: AgentImagePayload, options?: AgentSendOptions) {
    if (!this.process || !this.isReady) throw new Error("Claude Agent SDK worker is not running");
    if (!this.isIdle()) throw new Error("SESSION_BUSY");
    const promptId = options?.clientMessageId || this.createCommandId();
    this.beginTurn(promptId);
    this.emitEvent({ type: "message_start", role: "user", content: options?.displayMessage || message });
    this.emitEvent({ type: "stream_start", role: "assistant" });
    try {
      this.sendWorkerCommand({
        type: "prompt",
        id: promptId,
        message,
        images,
        contextCompactionThreshold: options?.contextCompactionThreshold,
        planModeEnabled: !!options?.planModeEnabled,
        permissionMode: options?.permissionMode || "auto",
        hostSystemPrompt: options?.hostSystemPrompt,
        action: options?.action,
      });
    } catch (error) {
      this.emitEvent({
        type: "process_event",
        entryType: "error",
        kind: "error",
        title: "Claude Code 请求发送失败",
        detail: this.redact(error instanceof Error ? error.message : error),
        state: "error",
      });
      this.activePromptId = null;
      this.finishTurn(true);
      throw error;
    }
  }

  async sendGuidance(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<void> {
    if (!this.process || !this.isReady) throw new Error("Claude Agent SDK worker is not running");
    if (!this.turnActive || !this.activePromptId) throw new Error("SESSION_NOT_RUNNING");
    if (this.pendingGuidance) throw new Error("GUIDANCE_BUSY");

    const guidanceId = this.createCommandId();
    const pending: PendingClaudeGuidance = {
      id: guidanceId,
      accepted: false,
      responseStarted: false,
    };
    this.pendingGuidance = pending;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingResponses.delete(guidanceId);
        if (this.pendingGuidance === pending) this.pendingGuidance = null;
        reject(new Error("Claude SDK guidance timed out"));
      }, 12_000);
      try {
        this.sendWorkerCommand({
          id: guidanceId,
          type: "guidance",
          message,
          images,
          hostSystemPrompt: options?.hostSystemPrompt,
        }, (data) => {
          clearTimeout(timeout);
          if (data.type !== "guidance_done") {
            if (this.pendingGuidance === pending) this.pendingGuidance = null;
            reject(new Error(optionalString(data.error) || "Claude SDK guidance failed"));
            return;
          }
          pending.accepted = true;
          this.maybeConfirmGuidance(pending);
          resolve();
        });
      } catch (error) {
        clearTimeout(timeout);
        if (this.pendingGuidance === pending) this.pendingGuidance = null;
        reject(error);
      }
    });
  }

  async forkSession(target: AgentForkTarget): Promise<AgentForkResult> {
    const sourceSessionId = target.sourceSessionFilePath || this._sessionFilePath;
    if (!sourceSessionId) return { supported: true, success: false, reason: "missing Claude source session ID" };
    if (!target.targetTurnId) return { supported: true, success: false, reason: "missing native Claude message ID" };
    return {
      supported: true,
      success: true,
      sessionFilePath: createForkDescriptor(sourceSessionId, target.targetTurnId, target.newSessionId),
      nativeEntryId: target.targetTurnId,
    };
  }

  async abort() {
    this.isAborting = true;
    this.cancelPendingGuidance("Claude guidance interrupted");
    this.pendingUIRequestIds.clear();
    this.interruptClaudeSubagents("用户已中止");
    try {
      if (this.process) {
        const data = await this.request({ type: "abort" }, 10_000);
        if (data.type !== "aborted") throw new Error(optionalString(data.error) || "Claude Code 中断失败");
      }
    } catch (error) {
      const child = this.process;
      const detail = `Claude Code 中断失败：${error instanceof Error ? error.message : String(error)}`;
      if (child) {
        this.handleWorkerTermination(child, detail);
        try { child.kill("SIGKILL"); } catch { /* already stopped */ }
      } else if (this.turnActive) {
        this.emitEvent({
          type: "process_event",
          entryType: "error",
          kind: "error",
          title: "Claude Code 中断失败",
          detail: this.redact(detail),
          state: "error",
        });
        this.activePromptId = null;
        this.finishTurn(true);
      }
      this.isAborting = false;
      throw error;
    }
    this.activePromptId = null;
    this.finishTurn(true);
    this.emitEvent({ type: "aborted" });
    this.isAborting = false;
  }

  async getModels() {
    if (this.models.length > 0) return this.models;
    const config = asRecord(await this.context?.getConfigState?.());
    const providers = Array.isArray(config.providers) ? config.providers : [];
    this.models = providers.flatMap((provider) => {
      const rawProvider = asRecord(provider);
      const providerId = optionalString(rawProvider.providerId);
      if (!providerId || !Array.isArray(rawProvider.models)) return [];
      return normalizeModels(rawProvider.models.map((model) => ({ ...asRecord(model), provider: providerId })));
    });
    return this.models;
  }

  async listActions(options?: AgentActionListOptions): Promise<AgentActionCatalogEntry[]> {
    if (!this.process || !this.isReady) return [];
    const data = await this.request({ type: "listActions", reload: options?.reload === true }, 30000);
    return Array.isArray(data.actions) ? data.actions as AgentActionCatalogEntry[] : [];
  }

  async setModel(provider: string, modelId: string) {
    const config = await this.context?.getConfigState?.();
    const data = await this.request({ type: "setModel", provider, modelId, config }, 12000);
    if (data.type !== "model_changed") throw new Error(optionalString(data.error) || "Claude Code 切换模型失败");
    this.emitEvent({ type: "model_changed", model: data.model });
  }

  async setThinkingLevel(level: string) {
    const data = await this.request({ type: "setThinkingLevel", level }, 12000);
    if (data.type !== "thinking_level_changed") {
      throw new Error(optionalString(data.error) || "Claude Code 切换思考等级失败");
    }
    this.emitEvent({ type: "thinking_level_changed", level: optionalString(data.level) || level });
  }

  /** 手动压缩：向 worker 发一条 `/compact` 命令，进度由 context_compaction 事件驱动。 */
  async compact() {
    if (!this.process || !this.isReady) throw new Error("Claude Agent SDK worker is not running");
    if (!this.isIdle()) throw new Error("SESSION_BUSY");
    const data = await this.request({ type: "compact" }, 180_000);
    if (data.type !== "compacted") {
      throw new Error(optionalString(data.error) || "Claude Code 压缩上下文失败");
    }
  }

  async sendUIResponse(response: AgentUIResponse): Promise<void> {
    const id = optionalString(response.id) || optionalString(response.requestId);
    const data = await this.request({
      type: "uiResponse",
      response: { ...response, id },
    }, 12_000);
    if (data.type !== "ui_response_done") {
      throw new Error(optionalString(data.error) || "Claude UI response failed");
    }
    if (id) this.pendingUIRequestIds.delete(id);
  }

  async dispose() {
    if (this.turnActive) {
      this.activePromptId = null;
      this.finishTurn(true);
    }
    this.isReady = false;
    this.models = [];
    for (const callback of this.pendingResponses.values()) {
      callback({ type: "error", error: "Claude backend disposed" });
    }
    this.pendingResponses.clear();
    this.pendingUIRequestIds.clear();
    this.claudeSubagentsByToolCallId.clear();
    this.claudeSubagentToolCallIdByTaskId.clear();
    this.completedToolUseIds.clear();
    this.pendingGuidance = null;
    this.activePromptId = null;
    this.turnActive = false;
    this.isAborting = false;
    this.eventBuffer.clear();
    const child = this.process || this.processForCleanup;
    this.process = null;
    this.processForCleanup = null;
    if (!child) {
      this.secretValues = [];
      return;
    }
    if (child.stdin?.writable) {
      try {
        child.stdin.write(`${JSON.stringify({ type: "dispose" })}\n`);
      } catch {
        // Continue with forced termination below.
      }
    }
    if (!await this.waitForExit(child, 2000)) child.kill("SIGKILL");
    this.secretValues = [];
  }

  private handleWorkerMessage(value: unknown, sourceChild?: ChildProcess) {
    if (sourceChild && this.process !== sourceChild) return;
    const data = asRecord(value);
    const id = data.id === undefined || data.id === null ? "" : String(data.id);
    // guidance_delivered is an asynchronous lifecycle event correlated by the
    // same command id, not the response to the guidance control request. Do
    // not consume the pending response callback if it races ahead of
    // guidance_done.
    if (id && data.type !== "guidance_delivered") {
      const callback = this.pendingResponses.get(id);
      if (callback) {
        this.pendingResponses.delete(id);
        callback(data);
      }
    }

    switch (data.type) {
      case "history_snapshot":
        this.emitEvent({ type: "history_snapshot", messages: data.messages });
        break;
      case "host_turn_started": {
        // 后台任务完成后由 Claude SDK 自动拉起的回合：没有用户消息，但和
        // 普通回合一样占用 activePromptId/turnActive，直到 prompt_done 收尾。
        // 渲染层据此新建一条只有助手内容的回合，并插入系统提示。
        const hostPromptId = String(optionalString(data.id) || "").trim();
        if (!hostPromptId || this.turnActive || this.activePromptId) {
          break;
        }
        this.beginTurn(hostPromptId);
        this.emitEvent({
          type: "host_turn_started",
          id: hostPromptId,
          reason: data.reason === "subagent_result" ? "subagent_result" : undefined,
          taskIds: Array.isArray(data.taskIds)
            ? data.taskIds.map((value) => String(value || "")).filter(Boolean)
            : [],
          clientUserMessageId: optionalString(data.clientUserMessageId) || `host:${hostPromptId}`,
        });
        break;
      }
      case "session_file_path":
        this._sessionFilePath = optionalString(data.sessionFilePath) || this._sessionFilePath;
        this.emitEvent({ type: "session_file_path", sessionFilePath: this._sessionFilePath });
        break;
      case "context_compaction":
        this.emitEvent({
          type: "context_compaction",
          id: data.uuid || data.id,
          phase: data.phase,
        });
        break;
      case "text_delta": {
        if (!this.turnActive || this.isAborting) break;
        const delta = optionalString(data.delta) || "";
        if (delta) this.streamedText = true;
        this.emitEventThrottled({ type: "stream_delta", delta });
        break;
      }
      case "thinking_delta":
        if (!this.turnActive || this.isAborting) break;
        this.emitEventThrottled({ type: "thinking_delta", delta: optionalString(data.delta) || "" });
        break;
      case "thinking_end":
        if (!this.turnActive || this.isAborting) break;
        this.emitEvent({ type: "thinking_end" });
        break;
      case "guidance_delivered": {
        const pending = this.pendingGuidance;
        if (pending && id === pending.id) {
          pending.responseStarted = true;
          this.maybeConfirmGuidance(pending);
        }
        break;
      }
      case "message_end":
        if (!this.turnActive || this.isAborting) {
          break;
        }
        if (!this.streamedText && optionalString(data.text)) {
          this.emitEvent({ type: "stream_delta", delta: data.text });
          this.streamedText = true;
        }
        this.emitEvent({ type: "turn_metadata", nativeTurnId: data.nativeTurnId, clientUserMessageId: this.activePromptId });
        break;
      case "subagent_started":
      case "subagent_update":
        if (this.isAborting) break;
        this.handleClaudeSubagentWorkerEvent(data, data.type === "subagent_started" ? "started" : "update");
        break;
      case "tool_execution_start":
        if (this.isAborting) break;
        const startToolUseId = optionalString(data.toolUseId);
        if (startToolUseId && this.completedToolUseIds.has(startToolUseId)) break;
        if (isClaudeTaskOutputToolName(data.toolName)) break;
        if (isNativeSubagentToolName(data.toolName)) {
          this.handleClaudeSubagentWorkerEvent(data, "started");
          break;
        }
        if (!this.turnActive || this.isAborting) break;
        const startEvent = normalizeToolEvent("tool_start", {
          ...data, toolCallId: data.toolUseId, name: data.toolName, args: data.input,
        });
        // 工具刚开始执行，文件尚未被改写——此刻抓到的才是「修改前」快照。
        this.toolFileDiffFallback.onToolStart(this.projectPath, startEvent);
        this.emitEvent(startEvent);
        break;
      case "tool_execution_update":
        if (this.isAborting) break;
        const updateToolUseId = optionalString(data.toolUseId);
        if (updateToolUseId && this.completedToolUseIds.has(updateToolUseId)) break;
        if (isClaudeTaskOutputToolName(data.toolName)) break;
        if (isNativeSubagentToolName(data.toolName) || this.claudeSubagentsByToolCallId.has(String(data.toolUseId || ""))) {
          this.handleClaudeSubagentWorkerEvent(data, "update");
          break;
        }
        if (!this.turnActive || this.isAborting) break;
        const updateEvent = normalizeToolEvent("tool_start", {
          ...data,
          toolCallId: data.toolUseId,
          name: data.toolName,
          args: data.input,
          detail: unwrapToolText(data.output),
          result: data.output,
        });
        // 执行中：文件可能已被部分改写，但快照按「本轮最早」保留，
        // 重复调用不会覆盖 tool_execution_start 抓到的基线。
        this.toolFileDiffFallback.onToolStart(this.projectPath, updateEvent);
        this.emitEvent(updateEvent);
        break;
      case "tool_execution_end": {
        if (this.isAborting) break;
        const endToolUseId = optionalString(data.toolUseId);
        if (endToolUseId && this.completedToolUseIds.has(endToolUseId)) break;
        if (isClaudeTaskOutputToolName(data.toolName)) {
          this.handleClaudeTaskOutputEvent(data);
          break;
        }
        if (isNativeSubagentToolName(data.toolName) || this.claudeSubagentsByToolCallId.has(String(data.toolUseId || ""))) {
          this.handleClaudeSubagentWorkerEvent(data, "end");
          break;
        }
        if (!this.turnActive || this.isAborting) break;
        const event = normalizeToolEvent("tool_end", {
          ...data,
          toolCallId: data.toolUseId,
          name: data.toolName,
          args: data.input,
          result: data.output,
          output: data.output,
        });
        this.emitEvent(withoutToolDiffPayload(event));
        const fallback = this.toolFileDiffFallback.resolve(this.projectPath, event);
        const diffs = buildDiffsFromToolEvent(event, fallback);
        if (diffs.length > 0) this.emitEvent({ type: "diff_update", diffs });
        if (endToolUseId) this.completedToolUseIds.add(endToolUseId);
        break;
      }
      case "ui_request": {
        if (!this.turnActive || this.isAborting) break;
        const requestId = optionalString(data.requestId);
        if (!requestId) break;
        this.pendingUIRequestIds.add(requestId);
        this.emitEvent(normalizeQuestionProcessEvent({
          type: "extension_ui_request",
          id: requestId,
          requestId,
          method: data.method,
          title: data.title,
          detail: data,
          questions: data.questions,
          toolName: data.toolName,
          state: "running",
        }));
        break;
      }
      case "token_usage": {
        // worker 对每条 API 响应逐条上报（去重后的增量），这里只做转发：
        // 回合进行中底部统计才有数字，不必等 prompt_done。
        if (!this.turnActive || this.isAborting) break;
        const inputTokens = Number(data.inputTokens) || 0;
        const outputTokens = Number(data.outputTokens) || 0;
        const cacheInputTokens = Number(data.cacheInputTokens) || 0;
        if (inputTokens <= 0 && outputTokens <= 0) break;
        const contextTokens = Number(data.contextTokens) || 0;
        this.emitEvent({
          type: "token_usage",
          inputTokens,
          outputTokens,
          cacheInputTokens,
          ...(contextTokens > 0 ? { contextTokens, contextPrecision: "estimated" } : {}),
        });
        break;
      }
      case "prompt_done":
        // A late terminal record from an aborted/restarted SDK query must not
        // settle the newer prompt. Doing so would leave its id behind while
        // turnActive becomes false, making isIdle() stay false indefinitely.
        if (id && id !== this.activePromptId) break;
        {
          const usage = asRecord(data.usage);
          // input_tokens 不含缓存部分，缓存命中/写入的输入也要计入总消耗。
          const inputTokens = (Number(usage.input_tokens) || 0)
            + (Number(usage.cache_read_input_tokens) || 0)
            + (Number(usage.cache_creation_input_tokens) || 0);
          const outputTokens = Number(usage.output_tokens) || 0;
          const cacheInputTokens = Number(usage.cache_read_input_tokens) || 0;
          if (inputTokens > 0 || outputTokens > 0) {
            // worker 会把「最后一条响应的输入长度」当作上下文占用传过来：
            // 它才是当下的上下文大小，整回合输入之和（多轮请求累加）不是。
            const measuredContext = Number(data.contextTokens) || 0;
            this.emitEvent({
              type: "token_usage",
              inputTokens,
              outputTokens,
              cacheInputTokens,
              contextTokens: measuredContext > 0 ? measuredContext : inputTokens,
              contextPrecision: "estimated",
            });
          }
        }
        this.activePromptId = null;
        this.finishTurn(true);
        break;
      case "context_usage": {
        // SDK 的 getContextUsage 读数：只更新上下文占用，不带本回合消耗，
        // 否则会和逐条 usage / prompt_done 重复计入 token 统计。
        const contextTokens = Number(data.contextTokens) || 0;
        const contextWindow = Number(data.contextWindow) || 0;
        const breakdown = Array.isArray(data.breakdown)
          ? data.breakdown.flatMap((entry) => {
              const item = asRecord(entry);
              const label = optionalString(item.label) || "";
              const tokens = Number(item.tokens) || 0;
              return label && tokens > 0
                ? [{ id: optionalString(item.id) || label, label, tokens }]
                : [];
            })
          : [];
        if (contextTokens <= 0 && contextWindow <= 0) break;
        this.emitEvent({
          type: "token_usage",
          inputTokens: 0,
          outputTokens: 0,
          cacheInputTokens: 0,
          ...(contextTokens > 0 ? { contextTokens } : {}),
          ...(contextWindow > 0 ? { contextWindow } : {}),
          // full 档是逐类 count_tokens 数出来的；summary 档是本地估算，不能跟着标精确。
          contextPrecision: data.precision === "exact" ? "exact" : "estimated",
          ...(breakdown.length > 0 ? { contextBreakdown: breakdown } : {}),
        });
        break;
      }
      case "error":
        if (!this.turnActive || (id && id !== this.activePromptId)) break;
        this.emitEvent({
          type: "process_event", entryType: "error", kind: "error", title: "Claude Code 运行失败",
          detail: optionalString(data.error) || "Unknown error", state: "error",
        });
        if (!id || id === this.activePromptId) this.activePromptId = null;
        this.finishTurn(true);
        break;
    }
  }

  private handleClaudeTaskOutputEvent(data: UnknownRecord) {
    const result = asRecord(data.toolUseResult || data.tool_use_result || data.output || data.result);
    const task = asRecord(result.task);
    const taskId = getFirstNonEmptyString(task, ["taskId", "task_id"])
      || getFirstNonEmptyString(result, ["taskId", "task_id"]);
    if (!taskId) return;
    const toolCallId = this.claudeSubagentToolCallIdByTaskId.get(taskId);
    if (!toolCallId) return;
    this.handleClaudeSubagentWorkerEvent({
      type: "subagent_update",
      toolUseId: toolCallId,
      taskId,
      agentId: taskId,
      status: task.status || result.status,
      result: task,
      toolUseResult: task,
    }, "update");
  }

  private handleClaudeSubagentWorkerEvent(data: UnknownRecord, phase: "started" | "update" | "end") {
    // claude 的 task_* 事件也覆盖 Bash / MCP / 工作流任务，只有 local_agent 是子 Agent。
    // worker 已按类型筛过一遍，这里再兜一次——旧版 worker 或漏筛时不会凭空多一张卡片。
    const taskType = getFirstNonEmptyString(data, ["taskType", "task_type"])?.toLowerCase();
    if (taskType && CLAUDE_NON_AGENT_TASK_TYPES.has(taskType)) return;
    const metadata = getClaudeSubagentMetadata(data);
    const input = getClaudeSubagentInput(data.input || data.args || metadata.input);
    const taskId = getFirstNonEmptyString(data, ["taskId", "task_id", "agentId", "agent_id"])
      || getFirstNonEmptyString(metadata, ["taskId", "task_id", "agentId", "agent_id"]);
    const toolCallId = getFirstNonEmptyString(data, ["toolUseId", "toolCallId", "tool_use_id"])
      || getFirstNonEmptyString(metadata, ["toolUseId", "toolCallId", "tool_use_id"])
      || (taskId ? this.claudeSubagentToolCallIdByTaskId.get(taskId) : undefined)
      || (taskId ? `claude-task-${taskId}` : undefined);
    if (!toolCallId) return;

    const previous = this.claudeSubagentsByToolCallId.get(toolCallId);
    if (taskId) this.claudeSubagentToolCallIdByTaskId.set(taskId, toolCallId);
    const background = input.run_in_background === true
      || input.runInBackground === true
      || input.background === true
      || data.background === true
      || data.isBackgrounded === true
      || data.is_backgrounded === true
      || metadata.run_in_background === true
      || metadata.runInBackground === true
      || metadata.background === true
      || asRecord(data.toolUseResult || data.tool_use_result).background === true
      || previous?.background === true;
    const rawResult = data.toolUseResult || data.tool_use_result || data.output || data.result;
    const resultRecord = typeof rawResult === "object" && rawResult !== null && !Array.isArray(rawResult)
      ? asRecord(rawResult)
      : {};
    const rawStatus = data.status ?? data.state ?? data.subagentStatus
      ?? metadata.status ?? metadata.state ?? resultRecord.status;
    const stopReason = normalizeNativeSubagentStopReason(
      data.stopReason ?? metadata.stopReason ?? resultRecord.stopReason,
    );
    // Claude 的后台 Agent tool_result 是「Async agent launched successfully」
    // 启动回执，不是任务终态；把它当成 completed 会让监视窗立即消失。
    const resultText = [
      typeof rawResult === "string" ? rawResult : "",
      typeof data.output === "string" ? data.output : "",
      typeof data.result === "string" ? data.result : "",
      typeof data.message === "string" ? data.message : "",
      getNonEmptyString(resultRecord.text),
      getNonEmptyString(resultRecord.content),
      getNonEmptyString(resultRecord.output),
      getNonEmptyString(resultRecord.result),
      getNonEmptyString(asRecord(data.output).text),
      getNonEmptyString(asRecord(data.output).content),
      getNonEmptyString(data.result),
      getNonEmptyString(data.message),
    ].filter(Boolean).join("\n");
    const asyncLaunchReceipt = /async agent launched/i.test(resultText);
    // task_progress / task_updated 不带 status 时不能当成 completed：
    // 后台 Agent 的进度帧会在 task_notification 之前持续到达，误判 completed
    // 会让监视窗从第一帧就把任务过滤掉，胶囊永远不显示。
    const fallbackStatus: NativeSubagentStatus = phase === "end"
      ? "completed"
      : previous?.status || "running";
    let status = getClaudeSubagentStatus({ ...data, status: rawStatus }, fallbackStatus);
    if (stopReason === "timeout") status = "error";
    if (phase === "end" && background && !isTerminalNativeSubagentStatus(status)) status = "running";
    if (phase === "end" && background && status === "completed" && (
      resultRecord.status === "running"
      || resultRecord.status === "pending"
      || resultRecord.async === true
      || resultRecord.background === true
      || !["completed", "complete", "done", "success", "succeeded"].includes(String(resultRecord.status || "").toLowerCase())
    )) status = "running";
    if (phase === "end" && background && asyncLaunchReceipt) status = "running";
    if (previous && isTerminalNativeSubagentStatus(previous.status) && !isTerminalNativeSubagentStatus(status)) {
      status = previous.status;
    }

    const action: NativeSubagentAction = input.resume || input.task_id || input.taskId || previous?.action === "resumeAgent"
      ? "resumeAgent"
      : "spawnAgent";
    const prompt = getFirstNonEmptyString(input, ["prompt", "description", "assignment", "task"])
      || getFirstNonEmptyString(data, ["prompt", "description", "assignment"])
      || previous?.prompt;
    const detail = getFirstNonEmptyString(input, ["description", "prompt", "assignment", "task"])
      || getFirstNonEmptyString(data, ["description", "prompt", "assignment"])
      || previous?.detail;
    // claude 的 Task 工具没有 title 参数，用 worker 转发的 title 或 agent 写的
    // description 简述做界面标题（前端已有 title 通道，缺的只是这里填值）。
    const title = getFirstNonEmptyString(data, ["title"])
      || getFirstNonEmptyString(input, ["title"])
      || getFirstNonEmptyString(data, ["description"])
      || getFirstNonEmptyString(input, ["description"])
      || previous?.title;
    // 子任务 id 必须稳定在 toolUseId 上：tool_execution_start 先创建占位项，
    // task_started 再带真实 agentId；若这里改用 agentId，渲染层会把它当成
    // 第二个子任务，出现「Subagent + Fork」两张卡片。真实 taskId 另存。
    const subagentId = previous?.subagentId || `claude-subagent-${toolCallId}`;
    const model = formatSubagentModel(input.model || data.model || metadata.model || resultRecord.model)
      || previous?.model;
    const usage = getClaudeSubagentUsage(data, metadata, resultRecord);
    const outputRecord = asRecord(data.output);
    const errorText = getNonEmptyString(data.error || data.errorText || resultRecord.error || resultRecord.errorText);
    const message = errorText
      || getNonEmptyString(resultRecord.content)
      || getNonEmptyString(resultRecord.summary)
      || getNonEmptyString(resultRecord.result)
      || getNonEmptyString(resultRecord.output)
      || getNonEmptyString(outputRecord.content)
      || getNonEmptyString(outputRecord.summary)
      || getNonEmptyString(data.result)
      || getNonEmptyString(data.message)
      || previous?.message;
    const snapshot: NativeSubagentSnapshot = {
      toolCallId,
      subagentId,
      label: getClaudeSubagentLabel(input, { ...metadata, ...resultRecord })
        || previous?.label
        || "Subagent",
      status,
      action,
      model,
      detail,
      prompt,
      ...(title ? { title } : {}),
      message,
      stopReason,
      startedAt: previous?.startedAt
        || Number(data.startedAt || data.started_at || metadata.startedAt || metadata.started_at)
        || Date.now(),
      background,
      ...(taskId ? { taskId } : {}),
      ...(usage || previous?.usage ? { usage: usage || previous?.usage } : {}),
    };
    this.claudeSubagentsByToolCallId.set(toolCallId, snapshot);
    this.emitEvent(buildNativeSubagentEvent(
      snapshot,
      "claude",
      isTerminalNativeSubagentStatus(status) ? Number(data.completedAt || data.completed_at) || Date.now() : undefined,
    ));
  }

  private interruptClaudeSubagents(message: string) {
    for (const [toolCallId, snapshot] of this.claudeSubagentsByToolCallId) {
      if (isTerminalNativeSubagentStatus(snapshot.status)) continue;
      const interrupted: NativeSubagentSnapshot = {
        ...snapshot,
        status: "interrupted",
        message,
      };
      this.claudeSubagentsByToolCallId.set(toolCallId, interrupted);
      this.emitEvent(buildNativeSubagentEvent(interrupted, "claude", Date.now()));
    }
  }

  private cancelPendingGuidance(error?: string) {
    const pending = this.pendingGuidance;
    this.pendingGuidance = null;
    if (!pending || !error) return;
    const callback = this.pendingResponses.get(pending.id);
    if (!callback) return;
    this.pendingResponses.delete(pending.id);
    callback({ type: "error", id: pending.id, error });
  }

  private maybeConfirmGuidance(pending: PendingClaudeGuidance) {
    if (this.pendingGuidance !== pending || !pending.accepted || !pending.responseStarted) return;
    this.pendingGuidance = null;
    // message_end from the interrupted Assistant has already supplied its
    // fallback text. Start fallback tracking afresh for Claude's response to
    // the newly-started async user command.
    this.streamedText = false;
    this.emitEvent({ type: "guidance_response_started" });
  }

  private finishTurn(force = false) {
    if (!this.turnActive) return;
    this.cancelPendingGuidance("Claude turn ended before guidance started");
    this.eventBuffer.flush();
    this.emitEvent({ type: "stream_end", content: "", force });
    this.emitEvent({ type: "agent_end" });
    this.turnActive = false;
    this.streamedText = false;
    this.pendingUIRequestIds.clear();
    this.toolFileDiffFallback.reset();
  }

  private request(command: WorkerCommand, timeoutMs: number) {
    return new Promise<UnknownRecord>((resolve, reject) => {
      let id = "";
      const timeout = setTimeout(() => {
        if (id) this.pendingResponses.delete(id);
        reject(new Error(`Claude SDK ${command.type} timed out`));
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

  private sendWorkerCommand(command: WorkerCommand, callback?: (data: UnknownRecord) => void) {
    const id = command.id || this.createCommandId();
    const child = this.process;
    if (!child?.stdin?.writable) throw new Error("Claude Agent SDK worker is not writable");
    if (callback) this.pendingResponses.set(id, callback);
    try {
      child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    } catch (error) {
      this.pendingResponses.delete(id);
      throw error;
    }
    return id;
  }

  private createCommandId() {
    return `claude-sdk-${++this.requestId}`;
  }

  private emitEvent(event: UnknownRecord | NormalizedToolPayload) {
    this.eventBuffer.send(event as UnknownRecord);
  }

  private emitEventThrottled(event: UnknownRecord) {
    this.eventBuffer.send(event);
  }

  private waitForExit(child: ChildProcess, timeoutMs: number) {
    if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.off("exit", onExit);
        resolve(result);
      };
      const onExit = () => finish(true);
      const timeout = setTimeout(() => finish(false), timeoutMs);
      child.once("exit", onExit);
    });
  }

  private handleWorkerTermination(child: ChildProcess, detail: string) {
    if (this.process !== child) return;
    this.processForCleanup = child;
    this.process = null;
    this.isReady = false;
    this.claudeSubagentsByToolCallId.clear();
    const redactedDetail = this.redact(detail);
    for (const callback of this.pendingResponses.values()) callback({ type: "error", error: redactedDetail });
    this.pendingResponses.clear();
    this.pendingUIRequestIds.clear();
    this.claudeSubagentToolCallIdByTaskId.clear();
    this.completedToolUseIds.clear();
    this.pendingGuidance = null;
    if (this.turnActive) {
      this.emitEvent({ type: "process_event", entryType: "error", kind: "error", title: "Claude Code 已断开", detail: redactedDetail, state: "error" });
      this.activePromptId = null;
      this.finishTurn(true);
    } else {
      this.activePromptId = null;
      this.streamedText = false;
      this.emitEvent({ type: "agent_disconnected", detail: redactedDetail });
    }
  }

  private redact(value: unknown) {
    let text = String(value || "");
    for (const secret of this.secretValues) {
      if (secret) text = text.split(secret).join("[REDACTED]");
    }
    return text;
  }
}
