import { join } from "path";
import { homedir, tmpdir } from "os";
import { randomUUID } from "crypto";
import { execFile, spawn, type ChildProcess } from "child_process";
import * as http from "http";
import { existsSync, readFileSync } from "fs";
import { rm, writeFile } from "fs/promises";
import { AgentEventBuffer } from "../../plugin-runtime/agent-event-buffer";
import {
  normalizeNativeSubagentStopReason,
  type NativeSubagentStopReason,
} from "../../plugin-runtime/subagent-events";
import { buildDiffsFromToolEvent, isContextCompactionLike, normalizeQuestionProcessEvent, normalizeToolEvent } from "../../plugin-runtime/process-events";
import { ToolFileDiffFallback } from "../../plugin-runtime/turn-file-diff";
import type { ReviewBaselineSink } from "../../plugin-runtime/baseline-store";
import { normalizeOpenCodeSessionDiffResult, normalizeOpenCodeSessionDiffs } from "./session-diff";
import {
  getOpenCodeProtocol,
  resolveOpenCodeProtocolId,
  type OpenCodeProtocol,
} from "./protocol";
import {
  getCommandEnv,
  getExecFileInvocation,
  getNpmPackageBinTarget,
  isWindowsShellShim,
  resolveCommand,
} from "../../utils/command-utils";
import type { AgentImagePayload, AgentUIResponse, UnknownRecord } from "../../../src/types/ipc";
import type { AgentPermissionMode } from "../../../shared/agent-permissions";
import { isHighRiskAgentPermissionRequest } from "../../../shared/agent-permissions";
import { normalizeSupportedThinkingLevels, normalizeThinkingLevelId } from "../../../shared/models";
import {
  normalizeAgentCompactionConfig,
  type AgentCompactionConfig,
} from "../../../shared/agent-compaction";
import { isRecord } from "../../../src/types/ipc";
import type {
  AgentActionCatalogEntry,
  AgentActionInvocation,
  AgentActionListOptions,
} from "../../../shared/agent-actions";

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
  clientMessageId?: string;
  displayMessage?: string;
  hostSystemPrompt?: string;
  permissionMode?: AgentPermissionMode;
  action?: AgentActionInvocation;
}

interface AgentInitOptions {
  hostSystemPrompt?: string;
  compaction?: AgentCompactionConfig;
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

function resolveOpenCodeCommand(): string {
  const command = resolveCommand("opencode");
  if (!isWindowsShellShim(command)) return command;
  // npm 全局 shim 指向真正的二进制；1.x 与 2.x 是不同的包，两个都要试，
  // 否则装了 2.x 仍会拿到 .cmd shim（execFile 在 Windows 上无法直接执行它）。
  for (const packageName of ["opencode-ai", "@opencode/cli"]) {
    const target = getNpmPackageBinTarget(command, packageName, join("bin", "opencode.exe"));
    if (target) return target;
  }
  return command;
}

/**
 * `opencode --version` 的结果（每次进程内只探测一次）。
 * null 表示还没探测过；undefined 表示探测失败。
 */
let detectedOpenCodeVersion: string | undefined | null = null;

async function detectOpenCodeVersion(command: string): Promise<string | undefined> {
  if (detectedOpenCodeVersion !== null) return detectedOpenCodeVersion;
  detectedOpenCodeVersion = await new Promise<string | undefined>((resolve) => {
    try {
      const invocation = getExecFileInvocation(command, ["--version"], getCommandEnv());
      execFile(invocation.command, invocation.args, { timeout: 5000, windowsHide: true }, (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        const firstLine = String(stdout || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        resolve(firstLine || undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
  return detectedOpenCodeVersion;
}

interface PendingOpenCodeUIRequest {
  kind: "question" | "permission";
  sessionId?: string;
}

type OpenCodePromptPart =
  | { type: "text"; text: string }
  | { type: "file"; mime: string; filename: string; url: string };

type HttpMethod = "POST" | "PUT" | "DELETE";

interface OpenCodePromptBody {
  parts: OpenCodePromptPart[];
  system?: string;
  agent?: "plan" | "build";
  model?: { providerID: string; modelID: string };
  variant?: string;
}

interface OpenCodeCommandBody {
  command: string;
  arguments: string;
  agent?: "plan" | "build";
  model?: { providerID: string; modelID: string };
  variant?: string;
  parts?: OpenCodePromptPart[];
}

const asRecord = (value: unknown): UnknownRecord =>
  isRecord(value) ? value : {};

function formatProcessDetail(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") return value;

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function summarizeToolPart(props: unknown) {
  const propsRecord = asRecord(props);
  const part = asRecord(propsRecord.part || propsRecord);
  const state = asRecord(part.state);
  const toolName =
    part.tool || part.toolName || part.name || part.type || propsRecord.tool || propsRecord.toolName || "tool";
  const toolCallId = part.id || part.callID || part.callId || propsRecord.partID || propsRecord.partId || propsRecord.id || toolName;
  const args = part.input || part.args || state.input || state.args || propsRecord.input || propsRecord.args;
  const output = part.output || part.result || state.output || state.result || propsRecord.output || propsRecord.result;
  const error = part.error || state.error || propsRecord.error;

  return {
    toolName,
    toolCallId: String(toolCallId),
    args,
    result: output,
    detail: formatProcessDetail(error ? { args, error } : output !== undefined ? { args, output } : args),
    isError: !!error,
  };
}

function normalizeEventName(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

function isAskUserName(value: unknown) {
  return ["ask_user", "ask_user_question", "user_ask_question"].includes(normalizeEventName(value));
}

function isToolLikePart(props: unknown) {
  const propsRecord = asRecord(props);
  const part = asRecord(propsRecord.part || propsRecord);
  const partType = part.type || propsRecord.type;
  const toolName = part.tool || part.toolName || part.name || propsRecord.tool || propsRecord.toolName || partType;
  return (
    (partType && String(partType).startsWith("tool")) ||
    isAskUserName(partType) ||
    isAskUserName(toolName)
  );
}

function isToolPartComplete(props: unknown) {
  const propsRecord = asRecord(props);
  const part = asRecord(propsRecord.part || propsRecord);
  const partState = asRecord(part.state);
  const state = partState.status || part.state || part.status || propsRecord.status;
  const normalizedState = typeof state === "string" ? state.toLowerCase() : "";
  return (
    part.output !== undefined ||
    part.result !== undefined ||
    part.error !== undefined ||
    propsRecord.output !== undefined ||
    propsRecord.result !== undefined ||
    propsRecord.error !== undefined ||
    ["done", "completed", "complete", "success", "error", "failed"].includes(normalizedState)
  );
}

type OpenCodeSubagentStatus = "pending" | "running" | "completed" | "error" | "interrupted";
type OpenCodeSubagentAction = "spawnAgent" | "resumeAgent";

interface OpenCodeSubagentSnapshot {
  toolCallId: string;
  subagentId: string;
  sessionId?: string;
  label: string;
  status: OpenCodeSubagentStatus;
  action: OpenCodeSubagentAction;
  model?: string;
  detail?: string;
  prompt?: string;
  message?: string;
  startedAt?: number;
  stopReason?: NativeSubagentStopReason;
  /** 主回合结束后仍继续运行的后台任务。 */
  background?: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
    cost?: number;
    turns?: number;
  };
}

const OPENCODE_SUBAGENT_TOOL_NAMES = new Set(["task", "delegate_task"]);

function getNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getFirstNonEmptyString(record: UnknownRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = getNonEmptyString(record[key]);
    if (value) return value;
  }
  return undefined;
}

function getOpenCodeToolName(props: unknown): string {
  const propsRecord = asRecord(props);
  const part = asRecord(propsRecord.part || propsRecord);
  return normalizeEventName(part.tool || part.toolName || part.name || propsRecord.tool || propsRecord.toolName)
    .replace(/[\s-]+/g, "_");
}

function isOpenCodeSubagentToolPart(props: unknown): boolean {
  if (OPENCODE_SUBAGENT_TOOL_NAMES.has(getOpenCodeToolName(props))) return true;
  const propsRecord = asRecord(props);
  const part = asRecord(propsRecord.part || propsRecord);
  const partType = normalizeEventName(part.type || propsRecord.type);
  // OpenCode 把子代理建模为 SubtaskPart / AgentPart，或把子会话 id 塞进
  // task 工具的 metadata.sessionId。无论确切的工具名是什么，这些都意味着
  // 当前 part 是一个子代理调用。
  if (partType === "subtask" || partType === "agent") return true;
  const state = asRecord(part.state);
  const metadata = asRecord(state.metadata || part.metadata || propsRecord.metadata);
  return !!getFirstNonEmptyString(metadata, [
    "sessionId", "sessionID", "session_id", "taskId", "taskID", "task_id",
  ]);
}

function humanizeOpenCodeSubagentLabel(value: string): string {
  const label = value.replace(/^agent[-_:]?/i, "").replace(/[_-]+/g, " ").trim();
  return label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : "Subagent";
}

function getOpenCodeSubagentLabel(input: UnknownRecord, metadata: UnknownRecord): string | undefined {
  const value = getFirstNonEmptyString(input, ["subagent_type", "subagentType", "agent", "agentName", "category"])
    || getFirstNonEmptyString(metadata, ["subagent_type", "subagentType", "agent", "agentName", "category"]);
  return value ? humanizeOpenCodeSubagentLabel(value) : undefined;
}

function formatOpenCodeSubagentModel(value: unknown): string | undefined {
  const direct = getNonEmptyString(value);
  if (direct) return direct;
  const model = asRecord(value);
  const provider = getFirstNonEmptyString(model, ["providerID", "providerId", "provider"]);
  const modelId = getFirstNonEmptyString(model, ["modelID", "modelId", "id", "name"]);
  if (provider && modelId) return `${provider}/${modelId}`;
  return modelId || provider;
}

function getOpenCodeSubagentUsage(...records: UnknownRecord[]): OpenCodeSubagentSnapshot["usage"] {
  const sources = records.flatMap((record) => [record, asRecord(record.usage), asRecord(record.metadata), asRecord(record.result), asRecord(record.output)]);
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

function getOpenCodeTaskOutputState(value: unknown): OpenCodeSubagentStatus | undefined {
  const output = getNonEmptyString(value);
  if (!output) return undefined;
  const taskState = output.match(/<task\b[^>]*\bstate=["']?([a-z_-]+)/i)?.[1]?.toLowerCase();
  if (taskState === "running" || taskState === "pending") return taskState;
  if (["completed", "complete", "done", "success", "succeeded"].includes(taskState || "")) return "completed";
  if (["cancelled", "canceled", "interrupted", "stopped"].includes(taskState || "")) return "interrupted";
  if (["error", "failed", "failure"].includes(taskState || "") || /<task_error>/i.test(output)) return "error";
  return undefined;
}

function getOpenCodeSubagentSessionId(
  part: UnknownRecord,
  state: UnknownRecord,
  metadata: UnknownRecord,
  input: UnknownRecord,
): string | undefined {
  const direct = getFirstNonEmptyString(metadata, ["sessionId", "sessionID", "session_id", "taskId", "taskID", "task_id", "jobId"])
    || getFirstNonEmptyString(state, ["sessionId", "sessionID", "session_id", "taskId", "taskID", "task_id"])
    || getFirstNonEmptyString(part, ["childSessionId", "childSessionID"])
    || getFirstNonEmptyString(input, ["task_id", "taskId", "session_id", "sessionId"]);
  if (direct) return direct;

  const output = getNonEmptyString(state.output ?? part.output ?? state.result ?? part.result);
  if (!output) return undefined;
  return output.match(/<task\b[^>]*\bid=["']([^"']+)/i)?.[1]
    || output.match(/(?:task[_ ]id|session[_ ]id)\*{0,2}\s*[:=]\s*["']?([\w.:-]+)/i)?.[1];
}

function getOpenCodeSubagentStatus(part: UnknownRecord): OpenCodeSubagentStatus {
  const state = asRecord(part.state);
  const metadata = asRecord(state.metadata || part.metadata);
  const output = state.output ?? part.output ?? state.result ?? part.result;
  const outputState = getOpenCodeTaskOutputState(output);
  if (outputState) return outputState;

  const rawStatus = String(state.status || part.status || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["pending", "queued", "not_started"].includes(rawStatus)) return "pending";
  if (["running", "active", "working", "in_progress", "inprogress"].includes(rawStatus)) return "running";
  if (["error", "failed", "failure", "errored"].includes(rawStatus)) {
    const errorText = formatProcessDetail(state.error ?? part.error) || "";
    return metadata.interrupted === true || /abort|cancel|interrupt/i.test(errorText) ? "interrupted" : "error";
  }
  if (["cancelled", "canceled", "interrupted", "stopped"].includes(rawStatus)) return "interrupted";
  if (["completed", "complete", "done", "success", "succeeded"].includes(rawStatus)) {
    // OpenCode 的后台 task 工具调用会先结束，但子会话仍在运行；它通过
    // metadata.background 和 output 中的 task state 区分工具结束与任务结束。
    if (metadata.background === true) return "running";
    return "completed";
  }
  return "running";
}

function getOpenCodePartTime(part: UnknownRecord, key: "start" | "end"): number | undefined {
  const value = Number(asRecord(asRecord(part.state).time || part.time)[key]);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isTerminalOpenCodeSubagentStatus(status: OpenCodeSubagentStatus): boolean {
  return status === "completed" || status === "error" || status === "interrupted";
}

function isOpenCodeSubagentInteractionEvent(eventType: string): boolean {
  return [
    "question.asked",
    "question.v2.asked",
    "question.replied",
    "question.rejected",
    "question.v2.replied",
    "question.v2.rejected",
    "permission.asked",
    "permission.v2.asked",
    "permission.replied",
    "permission.v2.replied",
  ].includes(eventType);
}

const HPP_OPENCODE_COMPACTION_PROVIDER = "hpp-compaction";
const HPP_OPENCODE_COMPACTION_PROVIDER_NAME = "Hpp 上下文压缩";

function stripJsonComments(source: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    if (char === "/" && next === "/") {
      result += "  ";
      index += 1;
      while (index + 1 < source.length && source[index + 1] !== "\n" && source[index + 1] !== "\r") {
        result += " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      result += "  ";
      index += 1;
      while (index + 1 < source.length) {
        const commentChar = source[index + 1];
        const commentNext = source[index + 2];
        if (commentChar === "*" && commentNext === "/") {
          result += "  ";
          index += 2;
          break;
        }
        result += commentChar === "\n" || commentChar === "\r" ? commentChar : " ";
        index += 1;
      }
      continue;
    }
    result += char;
  }
  return result;
}

function stripTrailingCommas(source: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    if (char === ",") {
      let lookahead = index + 1;
      while (lookahead < source.length && /\s/.test(source[lookahead])) lookahead += 1;
      if (source[lookahead] === "}" || source[lookahead] === "]") continue;
    }
    result += char;
  }
  return result;
}

function parseOpenCodeConfigContent(source?: string): UnknownRecord {
  if (!source?.trim()) return {};
  try {
    const parsed = JSON.parse(stripTrailingCommas(stripJsonComments(source.replace(/^\uFEFF/, ""))));
    if (!isRecord(parsed)) throw new Error("configuration root must be an object");
    return parsed;
  } catch (error) {
    throw new Error(`无法解析 OpenCode 配置：${error instanceof Error ? error.message : String(error)}`);
  }
}

function readOpenCodeConfigContent(): string | undefined {
  const inlineConfig = process.env.OPENCODE_CONFIG_CONTENT;
  if (inlineConfig?.trim()) return inlineConfig;
  const configuredPath = process.env.OPENCODE_CONFIG;
  const configDir = join(homedir(), ".config", "opencode");
  const jsonPath = join(configDir, "opencode.json");
  const jsoncPath = join(configDir, "opencode.jsonc");
  const configPath = configuredPath || (existsSync(jsonPath) ? jsonPath : jsoncPath);
  try {
    return readFileSync(configPath, "utf-8");
  } catch {
    return undefined;
  }
}

function getOpenCodeCompactionVariant(config: AgentCompactionConfig): string | undefined {
  if (config.thinkingLevel === "inherit") return undefined;
  if (config.thinkingLevel === "xhigh") return "max";
  return config.thinkingLevel;
}

// 早期 v2 的配置校验会拒绝未知字段。2.3.0 支持 buffer，2.3.1 起有 background。
export function getOpenCodeCompactionMode(version: string | undefined, source?: string) {
  const match = version?.match(/\bv?(\d+)\.(\d+)\.(\d+)\b/i);
  if (!match || Number(match[1]) !== 2 || Number(match[2]) < 3) return undefined;
  const settings = asRecord(parseOpenCodeConfigContent(source).compaction);
  if (settings.auto === false) return undefined;
  if (Number(match[2]) === 3 && Number(match[3]) === 0) return "inline";
  return settings.background === false ? "inline" : "background";
}

export function buildOpenCodeConfigContent(
  source: string | undefined,
  value: unknown,
  currentModel?: { provider: string; id: string } | null,
  protocolId: "v1" | "v2" = "v1",
  threshold?: { percent: number; mode: "background" | "inline" },
): string {
  const config = normalizeAgentCompactionConfig(value);
  const parsed = parseOpenCodeConfigContent(source);
  const useV2 = protocolId === "v2";
  const agents = { ...asRecord(parsed.agent) };
  const compactionAgent = { ...asRecord(agents.compaction) };
  delete compactionAgent.model;
  delete compactionAgent.variant;

  // OpenCode 的压缩只能用会话模型（Hpp 已移除手填渠道）。仅在设置了独立压缩
  // 思考等级时显式指定当前模型：OpenCode 只对显式 model 应用 variant。
  if (config.thinkingLevel !== "inherit" && currentModel?.provider && currentModel.id) {
    compactionAgent.model = `${currentModel.provider}/${currentModel.id}`;
  }

  const variant = getOpenCodeCompactionVariant(config);
  if (variant && compactionAgent.model) compactionAgent.variant = variant;
  agents.compaction = compactionAgent;

  const nextConfig: UnknownRecord = {
    ...parsed,
    agent: agents,
    ...(!useV2 && !("permission" in parsed) ? { permission: "allow" } : {}),
  };
  if (useV2) {
    // 2.x 的权限是 ordered rules（permissions 数组）；schema 细节还在演进，
    // 这里不主动写权限，让 OpenCode 走默认策略，Hpp 在事件层自动批准。
    delete nextConfig.permission;
    if (threshold && Number.isFinite(threshold.percent)) {
      const percent = Math.min(100, Math.max(10, Math.round(threshold.percent)));
      const compaction = { ...asRecord(parsed.compaction) };
      // buffer 是预留的比例。0 token 表示不提前触发，保留后端超窗恢复。
      compaction.buffer = percent === 100 ? 0 : `${100 - percent}%`;
      if (threshold.mode === "background") compaction.background = percent < 100;
      nextConfig.compaction = compaction;
    }
  }
  return JSON.stringify(nextConfig);
}

function modelSupportsImages(modelInfo: unknown): boolean {
  const info = asRecord(modelInfo);
  if (info.attachment === true || info.supportsImages === true || info.imageInput === true) return true;
  const capabilities = asRecord(info.capabilities);
  if (capabilities.attachment === true || asRecord(capabilities.input).image === true) return true;
  const modalities = asRecord(info.modalities);
  const input = info.input || modalities.input;
  return Array.isArray(input) && input.includes("image");
}

function modelSupportsReasoning(modelInfo: unknown): boolean {
  const info = asRecord(modelInfo);
  return info.reasoning === true || asRecord(info.capabilities).reasoning === true;
}

// opencode 的模型元数据把窗口放在 limit.context（实测 /config/providers），不是 contextWindow；
// 只认后者会让分母永远为空，圆环就只能显示"当前模型未提供上下文窗口"。
function getOpenCodeContextWindow(modelInfo: unknown): number | undefined {
  const info = asRecord(modelInfo);
  for (const candidate of [info.contextWindow, asRecord(info.limit).context]) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/**
 * 压缩失败事件的错误文案。
 * 2.x 是 { type: "compaction.unavailable", message }，1.x 可能是裸字符串。
 * 只取给人看的那一句，type 留给日志。
 */
function readCompactionFailure(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  const record = asRecord(value);
  const data = asRecord(record.data);
  const message = [record.message, data.message, record.detail, data.detail]
    .find((item) => typeof item === "string" && item.trim());
  return typeof message === "string" ? message.trim() : undefined;
}

function getModelVariants(modelInfo: unknown): string[] {
  const variants = asRecord(asRecord(modelInfo).variants);
  return Object.entries(variants).flatMap(([variantId, value]) => {
    return asRecord(value).disabled === true ? [] : [variantId];
  });
}

// OpenCode historically exposes `max` as the wire-level name for Hpp's
// `xhigh` option. Keep that backend-specific alias here instead of collapsing
// the native Codex `max` level in the shared model layer.
function normalizeOpenCodeThinkingLevel(level: string): string {
  const normalized = normalizeThinkingLevelId(level);
  return normalized === "max" ? "xhigh" : normalized;
}

function normalizeOpenCodeThinkingLevels(levels: string[]): string[] {
  return normalizeSupportedThinkingLevels(levels.map(normalizeOpenCodeThinkingLevel));
}

function selectThinkingVariant(level: string, variants: string[]): string | undefined {
  const normalized = normalizeOpenCodeThinkingLevel(level);
  if (!normalized || variants.length === 0) return undefined;
  return variants.find((variant) => normalizeOpenCodeThinkingLevel(variant) === normalized);
}

function imageExtension(mimeType: string) {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes("jpeg") || normalized.includes("jpg")) return "jpg";
  if (normalized.includes("webp")) return "webp";
  if (normalized.includes("gif")) return "gif";
  return "png";
}

function parseHttpBody(body: string): unknown {
  if (!body) return "";
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function isMissingEndpointError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /failed \((?:(?:404)|(?:405))\)/.test(message);
}

function createHttpError(method: string, path: string, statusCode: number, body: string) {
  const detail = body.trim().slice(0, 500);
  return new Error(`OpenCode ${method} ${path} failed (${statusCode})${detail ? `: ${detail}` : ""}`);
}

/**
 * 2.x 的部分路由把结果包在 `{ data: ... }` 里，V1 是裸对象/数组。
 * 这里统一解包，解析逻辑两个版本共用。
 */
function unwrapData(value: unknown): unknown {
  const record = asRecord(value);
  return record.data !== undefined ? record.data : value;
}

function unwrapList(value: unknown): unknown[] {
  const unwrapped = unwrapData(value);
  if (Array.isArray(unwrapped)) return unwrapped;
  const record = asRecord(unwrapped);
  for (const key of ["items", "messages"]) {
    if (Array.isArray(record[key])) return record[key] as unknown[];
  }
  return [];
}

function getUIAnswerValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const answer = asRecord(value);
  const collect = (candidate: unknown) => (
    Array.isArray(candidate) ? candidate.map(String).filter(Boolean) : []
  );
  // 渲染端会同时带 values（选项值，如 once/always/reject）和 selected
  // （展示用 label）；协议侧要的是前者，退回 selected 只是兜底。
  const values = collect(answer.values);
  if (values.length > 0) return values;
  const selected = collect(answer.selected);
  if (selected.length > 0) return selected;
  const scalar = answer.value ?? answer.answer ?? answer.label;
  return scalar === undefined || scalar === null || scalar === "" ? [] : [String(scalar)];
}

function getPermissionReply(response: AgentUIResponse): "once" | "always" | "reject" {
  if (response.cancelled === true) return "reject";
  const firstAnswer = Array.isArray(response.answers) ? getUIAnswerValues(response.answers[0])[0] : undefined;
  const value = String(firstAnswer || response.value || response.text || "once").toLowerCase();
  if (value === "always") return "always";
  if (["reject", "deny", "cancel", "cancelled"].includes(value)) return "reject";
  return "once";
}

const OPENCODE_BUILTIN_COMMANDS = new Set(["init", "review"]);

function normalizeOpenCodeCatalog(rawValue: unknown, kind: "skill" | "command"): AgentActionCatalogEntry[] {
  const value = unwrapData(rawValue);
  const source = Array.isArray(value)
    ? value
    : isRecord(value)
      ? Object.entries(value)
        .filter(([name]) => name !== "location")
        .map(([name, item]) => ({ name, ...asRecord(item) }))
      : [];
  return source.flatMap((rawEntry) => {
    const entry = asRecord(rawEntry);
    const name = String(entry.name || entry.id || entry.command || "").trim().replace(/^\//, "");
    if (!name) return [];
    const entrySource = String(entry.source || entry.type || "").trim().toLowerCase();
    if (kind === "command" && (entrySource === "mcp" || OPENCODE_BUILTIN_COMMANDS.has(name.toLowerCase()))) return [];
    const description = String(entry.description || entry.summary || "").trim();
    const argumentHint = String(entry.argumentHint || entry.argument_hint || entry.usage || entry.arguments || "").trim();
    return [{
      kind,
      name,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
    }];
  });
}

function withoutToolDiffPayload<T extends object>(event: T): T {
  const record = event as UnknownRecord;
  const files = Array.isArray(record.files)
    ? record.files.map((rawFile) => {
        const file = { ...asRecord(rawFile) };
        delete file.patch;
        delete file.additions;
        delete file.deletions;
        delete file.status;
        delete file.statusExplicit;
        if (["edited", "modified", "written"].includes(String(file.action || ""))) file.action = undefined;
        return file;
      })
    : record.files;
  const sanitized = { ...record, files } as unknown as T & UnknownRecord;
  delete sanitized.patch;
  delete sanitized.additions;
  delete sanitized.deletions;
  delete sanitized.status;
  delete sanitized.statusExplicit;
  return sanitized;
}

// ============================================================
// OpenCode Agent - communicates with opencode serve via HTTP/SSE
// ============================================================
export class OpenCodeAgent {
  private process: ChildProcess | null = null;
  private processError: Error | null = null;
  private port = 0;
  private host = "127.0.0.1";
  private projectPath = "";
  private sessionId: string | null = null;
  private models: AgentModel[] = [];
  /**
   * 在途的模型目录请求。init 之后 agent-manager 和渲染进程常会同时要目录，
   * 共用一次 HTTP 请求；killProcess 会把它置空并递增 generation 丢掉旧结果。
   */
  private modelsRequest: Promise<AgentModel[]> | null = null;
  private modelsGeneration = 0;
  private currentModelId: string | null = null;
  private currentProviderId: string | null = null;
  /**
   * 最近一条 assistant 消息上报的模型。2.x 的 step 事件只给 tokens、不给窗口，
   * 而 step.started 里带 model —— 记下来，用作 currentModel 缺失时的兜底：
   * 否则「Hpp 没显式切过模型」的会话永远算不出上下文比例，自动压缩静默失效。
   */
  private activeResponseModel: { provider: string; id: string } | null = null;
  /** 压缩进行中：期间上报的用量属于摘要请求，不能当成压缩后的上下文占用。 */
  private compactionInFlight = false;
  /** 缺窗口的日志只打一次，避免每个 token_usage 都刷屏。 */
  private warnedMissingContextWindow = false;
  /** v2 压缩的收尾等待：完成/失败事件从 SSE 回来时唤醒。 */
  private compactionSettle: ((error?: string) => void) | null = null;
  private currentThinkingLevel = "medium";
  private modelVariants = new Map<string, string[]>();
  private eventSource: ReturnType<typeof http.get> | null = null;
  private sseBuffer = "";
  private streamedContent = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleSettlementInFlight = false;
  private idleSettlementRevision = 0;
  private runningToolParts = new Set<string>();
  private completedToolParts = new Set<string>();
  private pendingQuestionToolParts = new Set<string>();
  private partTypes = new Map<string, string>();
  private openCodeSubagentsByToolCallId = new Map<string, OpenCodeSubagentSnapshot>();
  private openCodeSubagentToolCallIdBySessionId = new Map<string, string>();
  // OpenCode 每次模型调用对应一个 step part，tokens 是该次调用用量；
  // 消息级 info.tokens 只反映最后一次调用，不能直接用。按 part id 记差值上报。
  private partTokenUsage = new Map<string, { input: number; output: number; cacheInput: number }>();
  private turnActive = false;
  /** 主回合已结束，但还有后台子任务在跑：SSE 只留给子会话事件。 */
  private backgroundOnlySse = false;
  private turnRevision = 0;
  private idleObservedWhileWaitingForUI = false;
  private activeClientMessageId: string | null = null;
  private activeOpenCodeUserMessageId: string | null = null;
  private activeOpenCodeUserMessageIds = new Set<string>();
  private activeTurnDiffByMessageId = new Map<string, ReturnType<typeof normalizeOpenCodeSessionDiffs>>();
  private activeTurnDiffs: ReturnType<typeof normalizeOpenCodeSessionDiffs> = [];
  private activeToolDiffs: ReturnType<typeof buildDiffsFromToolEvent> = [];
  private activeTurnDiffsAuthoritative = false;
  /**
   * provider 未回报补丁时的自算兜底：tool_start 抓修改前快照，tool_end 出差异。
   * 快照按「本轮最早观测」保留，因此同一文件被连续编辑时得到的是累计差异，
   * 与 OpenCode session diff 的语义一致。
   */
  private readonly toolFileDiffFallback: ToolFileDiffFallback;
  private activeAssistantMessageId: string | null = null;
  private pendingUIRequests = new Map<string, PendingOpenCodeUIRequest>();
  private guidancePendingResponse = false;
  private guidanceUserMessageId: string | null = null;
  // OpenCode encodes a context compaction as ordinary messages (a user message
  // whose parts include a `compaction` part and an assistant message with
  // `info.summary === true`) instead of a dedicated compaction event. Track the
  // native message ids because `message.part.delta` does not repeat the
  // summary flag; a single "currently compacting" boolean would let summary
  // deltas leak into the normal assistant response.
  private compactionMessageIds = new Set<string>();
  private compactionEventIdByMessageId = new Map<string, string>();
  private activeCompactionId: string | null = null;
  private settledCompactionIds = new Set<string>();
  private permissionMode: AgentPermissionMode = "auto";
  private hostSystemPrompt = "";
  // 2.x 的会话级状态（agent/model+variant/instructions）已下发的签名，
  // 没变就不重复发请求；换会话时由 createSession 清空。
  private syncedAgent: string | null = null;
  private syncedModelKey: string | null = null;
  private syncedHostSystemPrompt: string | null = null;

  /** 会话/进程切换后，2.x 的会话级 agent/model/instructions 需要重新下发。 */
  private resetSessionRuntimeSync() {
    this.syncedAgent = null;
    this.syncedModelKey = null;
    this.syncedHostSystemPrompt = null;
  }
  private compactionConfig = normalizeAgentCompactionConfig(undefined);
  private activeCompactionSignature = "";
  private thresholdPercent?: number;
  private pendingThresholdReload?: AbortController;
  private compactionMode?: "background" | "inline";

  get nativeCompactionMode() {
    return this.compactionMode;
  }
  private openCodeConfigSource: string | undefined;
  private runtimeConfigPath: string | null = null;
  private actionKeys = new Set<string>();
  private eventBuffer: AgentEventBuffer;
  /**
   * 协议适配器：默认 V1，init() 里按 `opencode --version` 自动切到 V2。
   * 连接/状态机与协议无关，只有路径、载荷和事件信封随版本变化。
   */
  private protocol: OpenCodeProtocol = getOpenCodeProtocol("v1");
  /** HPP_OPENCODE_PROTOCOL 强制指定时不自动切换协议。 */
  private protocolForced = false;
  /**
   * 2.x 的 server 默认要求认证（Authorization: Basic opencode:<password>）。
   * 我们通过 OPENCODE_PASSWORD 注入固定密码，serve 会直接使用它，避免去解析
   * stdout 里随机生成的密码。
   */
  private serverPassword = randomUUID();

  constructor(
    hppSessionId = "default",
    emit?: (event: UnknownRecord) => void,
    baselineSink?: ReviewBaselineSink,
  ) {
    this.eventBuffer = new AgentEventBuffer(hppSessionId, emit);
    this.toolFileDiffFallback = new ToolFileDiffFallback(baselineSink);
  }

  /** Start opencode serve and wait for it to be ready */
  async init(projectPath: string, existingSessionId?: string, options?: AgentInitOptions): Promise<void> {
    const nextHostSystemPrompt = String(options?.hostSystemPrompt || "").trim();
    const nextCompactionConfig = normalizeAgentCompactionConfig(options?.compaction);
    const nextCompactionSignature = this.getCompactionSignature(nextCompactionConfig);
    if (
      this.process
      && this.projectPath === projectPath
      && this.hostSystemPrompt === nextHostSystemPrompt
      && this.activeCompactionSignature === nextCompactionSignature
    ) {
      if (existingSessionId && existingSessionId !== this.sessionId) {
        this.sessionId = existingSessionId;
        this.resetSessionRuntimeSync();
      }
      return;
    }
    if (this.process && !this.isRuntimeIdle()) {
      throw new Error("OpenCode 会话正在运行，无法立即重载上下文压缩设置");
    }
    const sessionToResume = existingSessionId || this.sessionId || undefined;
    const reloadingSession = !!sessionToResume && sessionToResume === this.sessionId && this.projectPath === projectPath;

    this.projectPath = projectPath;
    this.stopSSEListener();
    await this.killProcess();
    this.hostSystemPrompt = nextHostSystemPrompt;
    this.compactionConfig = nextCompactionConfig;
    this.processError = null;
    this.port = 10000 + Math.floor(Math.random() * 55000);
    this.sessionId = null;
    this.openCodeConfigSource = readOpenCodeConfigContent();
    this.runtimeConfigPath = join(tmpdir(), `hpp-opencode-${process.pid}-${randomUUID()}.json`);

    const opencodeCommand = resolveOpenCodeCommand();
    // 按用户实际安装的 CLI 版本自动选择协议：2.x 走 /api 路由与新事件信封。
    // 必须在写 runtime config 之前确定，1.x/2.x 的渠道配置结构不同。
    const cliVersion = await detectOpenCodeVersion(opencodeCommand);
    const protocolOverride = String(process.env.HPP_OPENCODE_PROTOCOL || "").trim().toLowerCase();
    this.protocolForced = protocolOverride === "v1" || protocolOverride === "1"
      || protocolOverride === "v2" || protocolOverride === "2";
    this.protocol = getOpenCodeProtocol(
      resolveOpenCodeProtocolId(cliVersion, process.env.HPP_OPENCODE_PROTOCOL),
    );
    this.compactionMode = this.protocol.id === "v2"
      ? getOpenCodeCompactionMode(cliVersion, this.openCodeConfigSource)
      : undefined;
    console.log(
      `[opencode] protocol=${this.protocol.id}${cliVersion ? ` (cli ${cliVersion})` : " (cli version unknown)"}`,
    );
    await this.writeRuntimeConfig();
    this.emitEvent({ type: "agent_init", agentId: "opencode" });
    const processEnv = getCommandEnv({
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      // 使用进程专属临时配置，避免污染用户的 OpenCode 配置。
      OPENCODE_CONFIG: this.runtimeConfigPath,
      // 2.x 的 serve 需要认证；固定密码避免解析随机输出。1.x 忽略该变量。
      OPENCODE_PASSWORD: this.serverPassword,
    });
    // 即使父进程设置过内联配置，也必须移除该变量，确保本会话只读取
    // Hpp 生成的进程专属配置。
    delete processEnv.OPENCODE_CONFIG_CONTENT;
    this.process = spawn(opencodeCommand, ["serve", "--port", String(this.port), "--hostname", this.host], {
      cwd: projectPath,
      stdio: ["pipe", "pipe", "pipe"],
      shell: isWindowsShellShim(opencodeCommand),
      env: processEnv,
      windowsHide: true,
    });

    const childProcess = this.process!;
    childProcess.stdout?.on("data", () => undefined);
    childProcess.stderr?.on("data", (chunk: Buffer) => {
      console.log("[opencode]", chunk.toString().trim());
    });

    childProcess.on("error", (error) => {
      if (this.process !== childProcess) return;
      this.processError = error;
      this.process = null;
      if (this.turnActive) this.failActiveTurn("OpenCode process failed", error.message);
      else this.emitEvent({ type: "agent_disconnected", detail: error.message });
    });

    childProcess.on("exit", (code, signal) => {
      if (this.process !== childProcess) return;
      this.process = null;
      const detail = `OpenCode exited${code === null ? "" : ` with code ${code}`}${signal ? ` (${signal})` : ""}`;
      if (this.turnActive) this.failActiveTurn("OpenCode disconnected", detail);
      else this.emitEvent({ type: "agent_disconnected", detail });
    });

    await this.waitForReady(childProcess);

    // If an existing session ID was provided, verify it exists on the server.
    // Otherwise create one now so the renderer can persist the real OpenCode
    // session id before the first prompt is sent.
    if (sessionToResume) {
      const valid = await this.verifySession(sessionToResume);
      if (valid) {
        this.sessionId = sessionToResume;
        console.log("[opencode] Resumed session:", sessionToResume);
      } else if (reloadingSession) {
        // 修改阈值时热重载失败可能回退到重启。原会话无法恢复时禁止静默另开会话。
        this.sessionId = sessionToResume;
        throw new Error("OpenCode 重载后无法恢复原会话，请重试");
      } else {
        console.log("[opencode] Session", sessionToResume, "not found on server, will create new");
      }
    }

    if (!this.sessionId) {
      const createdSessionId = await this.createSession();
      if (createdSessionId) {
        console.log("[opencode] Created session:", createdSessionId);
      }
    }
    this.activeCompactionSignature = nextCompactionSignature;
  }

  /** Verify a session exists on the server */
  private async verifySession(sessionId: string): Promise<boolean> {
    try {
      const result = asRecord(unwrapData(await this.httpGet(this.protocol.sessionPaths(sessionId))));
      return result.id !== undefined;
    } catch {
      return false;
    }
  }

  private async waitForReady(childProcess: ChildProcess): Promise<void> {
    // 自适应轮询：冷启动通常 300–800ms，500ms 的固定粒度平均会白等 ~250ms。
    // 前 1.5 秒用 100ms 粒度尽快命中，之后退到 300ms 减少无谓请求。
    const readyDeadline = Date.now() + 30_000;
    let attempt = 0;
    while (Date.now() < readyDeadline) {
      if (this.process !== childProcess) {
        throw this.processError || new Error("OpenCode exited before becoming ready");
      }
      try {
        // 健康探测必须是短超时：serve 尚未监听时是立即 ECONNREFUSED，
        // 但端口已开却卡在初始化时，默认 10s 超时会吃掉整个启动预算。
        const result = asRecord(await this.httpGet(this.protocol.healthPaths(), 2000));
        // V1: { healthy: true }；V2: /api/info 返回 { version, pid, urls }。
        if (result.healthy || typeof result.version === "string") {
          if (this.protocol.id === "v2" && typeof result.version === "string") {
            this.compactionMode = getOpenCodeCompactionMode(result.version, this.openCodeConfigSource);
          }
          this.emitEvent({ type: "agent_ready", agentId: "opencode", mock: false });
          return;
        }
      } catch (error) {
        // 版本探测失败时默认 V1。如果服务器根本不认 V1 的健康端点（2.x 只有
        // /api/*），就有可能是探测失败选错了协议，这里自愈成 V2 再试。
        if (
          !this.protocolForced
          && this.protocol.id === "v1"
          && isMissingEndpointError(error)
        ) {
          this.protocol = getOpenCodeProtocol("v2");
          console.log("[opencode] V1 health endpoint missing, switching to protocol=v2");
        }
      }
      attempt += 1;
      await new Promise((r) => setTimeout(r, attempt <= 15 ? 100 : 300));
    }
    await this.killProcess();
    throw new Error("OpenCode server did not become ready within 30 seconds");
  }

  /** Create a new opencode session, or reuse existing if session ID is already set */
  async createSession(): Promise<string | null> {
    // Reuse existing session ID if available
    if (this.sessionId) return this.sessionId;

    try {
      const result = asRecord(unwrapData(await this.httpPost(this.protocol.createSessionPaths(), {})));
      const sessionId = result.id;
      if (sessionId !== undefined && sessionId !== null) {
        this.sessionId = String(sessionId);
        // 2.x 的 agent/model/instructions 都是会话级状态：新会话必须重新下发。
        this.resetSessionRuntimeSync();
        return this.sessionId;
      }
    } catch (e) {
      console.error("[opencode] createSession failed:", e);
    }
    return null;
  }

  /**
   * 2.x 的 prompt/command 载荷没有 system/agent/variant 字段（Model.Ref 也只能
   * 带一个默认 variant），这三项都由会话级状态决定，必须在发送前同步：
   * agent → POST /api/session/:id/agent，model+variant → POST /api/session/:id/model，
   * 宿主 system prompt → instructions 条目。
   */
  private async syncSessionRuntime(
    agent: "plan" | "build",
    model: { providerID: string; modelID: string } | undefined,
    variant: string | undefined,
    hostSystemPrompt: string,
  ): Promise<void> {
    if (!this.sessionId) return;
    try {
      if (this.protocol.agentPaths(this.sessionId) && this.syncedAgent !== agent) {
        await this.httpSend("POST", this.protocol.agentPaths(this.sessionId) as string | string[], { agent });
        this.syncedAgent = agent;
      }
    } catch (error) {
      if (!isMissingEndpointError(error)) throw error;
    }
    try {
      if (model && this.protocol.modelPaths(this.sessionId)) {
        const key = `${model.providerID}:${model.modelID}:${variant ?? ""}`;
        if (this.syncedModelKey !== key) {
          const ref: UnknownRecord = { providerID: model.providerID, id: model.modelID };
          if (variant) ref.variant = variant;
          await this.httpSend("POST", this.protocol.modelPaths(this.sessionId) as string | string[], { model: ref });
          this.syncedModelKey = key;
        }
      }
    } catch (error) {
      if (!isMissingEndpointError(error)) throw error;
    }
    try {
      if (this.protocol.hostSystemPromptPaths(this.sessionId) && this.syncedHostSystemPrompt !== hostSystemPrompt) {
        const paths = this.protocol.hostSystemPromptPaths(this.sessionId) as string | string[];
        if (hostSystemPrompt) {
          await this.httpPut(paths, { value: hostSystemPrompt });
        } else {
          // 宿主提示被清空时删除条目，避免复用旧会话遗留的 instructions。
          await this.httpDelete(paths);
        }
        this.syncedHostSystemPrompt = hostSystemPrompt;
      }
    } catch (error) {
      // instructions 是实验端点，同步失败只应退化成“宿主提示缺失”，
      // 不能让整轮对话发送失败。
      if (!isMissingEndpointError(error)) {
        console.warn("[opencode] failed to sync host system prompt:", error);
      }
    }
  }

  /** Send a message to the opencode session */
  async sendMessage(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<void> {
    // 必须在占用回合和打开 SSE 之前重载。只对变更过的有效阈值执行一次。
    if (this.pendingThresholdReload) throw new Error("SESSION_BUSY");
    const percent = options?.contextCompactionThreshold;
    if (this.compactionMode && typeof percent === "number" && Number.isFinite(percent)) {
      const next = Math.min(100, Math.max(10, Math.round(percent)));
      if (this.thresholdPercent !== next) {
        if (!this.isIdle()) throw new Error("SESSION_BUSY");
        const previous = this.thresholdPercent;
        const reload = new AbortController();
        this.pendingThresholdReload = reload;
        this.thresholdPercent = next;
        try {
          await this.restartRuntimeForCompaction();
          if (reload.signal.aborted) return;
        } catch (error) {
          this.thresholdPercent = previous;
          if (reload.signal.aborted) return;
          throw error;
        } finally {
          this.pendingThresholdReload = undefined;
        }
      }
    }
    const turnRevision = ++this.turnRevision;
    this.clearActiveTurn();
    this.turnActive = true;
    this.permissionMode = options?.permissionMode || "auto";
    this.idleObservedWhileWaitingForUI = false;
    this.activeClientMessageId = options?.clientMessageId?.trim() || null;
    if (!this.sessionId) {
      await this.createSession();
    }
    if (!this.isCurrentTurn(turnRevision)) return;
    if (!this.sessionId) {
      this.emitEvent({ type: "stream_start", role: "assistant" });
      this.emitEvent({ type: "stream_delta", delta: "无法创建会话，请检查 opencode 是否已安装。" });
      this.finishTurn(turnRevision);
      return;
    }

    let selectedAction: AgentActionInvocation | null;
    try {
      selectedAction = options?.action ? await this.resolveAction(options.action) : null;
    } catch (error) {
      if (this.isCurrentTurn(turnRevision)) {
        this.turnRevision += 1;
        this.clearTurnRuntime();
      }
      throw error;
    }
    if (!this.isCurrentTurn(turnRevision)) return;

    this.emitEvent({ type: "stream_start", role: "assistant" });
    try {
      if (!this.isCurrentTurn(turnRevision)) return;
      await this.startSSEListener();
      if (!this.isCurrentTurn(turnRevision)) return;
      if (!this.eventSource) throw new Error("OpenCode event stream closed before the prompt was sent");
      const parts: OpenCodePromptPart[] = [{ type: "text", text: message }];
      if (images?.length) {
        images.forEach((image, index) => {
          const mimeType = image.mimeType || "image/png";
          parts.push({
            type: "file",
            mime: mimeType,
            filename: `image-${index + 1}.${imageExtension(mimeType)}`,
            url: `data:${mimeType};base64,${image.data}`,
          });
        });
      }
      const body: OpenCodePromptBody = {
        parts,
      };
      const hostSystemPrompt = String(options?.hostSystemPrompt ?? this.hostSystemPrompt).trim();
      this.hostSystemPrompt = hostSystemPrompt;
      if (hostSystemPrompt) body.system = hostSystemPrompt;
      this.activeAssistantMessageId = null;
      if (options?.planModeEnabled) {
        body.agent = "plan";
      } else {
        body.agent = "build";
      }
      if (this.currentModelId && this.currentProviderId) {
        body.model = { providerID: this.currentProviderId, modelID: this.currentModelId };
        const variants = this.modelVariants.get(`${this.currentProviderId}:${this.currentModelId}`) || [];
        const variant = selectThinkingVariant(this.currentThinkingLevel, variants);
        if (variant) body.variant = variant;
      }
      // 2.x 的 system/agent/model 都落到会话级状态上，发送前同步。
      await this.syncSessionRuntime(body.agent, body.model, body.variant, hostSystemPrompt);
      if (selectedAction) {
        // OpenCode's native /command payload has no system field. Keep native
        // command/skill expansion intact instead of lowering host policy into
        // user arguments; ordinary and Plan prompts use PromptInput.system.
        const commandParts = parts.filter((part) => part.type === "file");
        const commandBody: OpenCodeCommandBody = {
          command: selectedAction.name,
          arguments: message,
          ...(commandParts.length > 0 ? { parts: commandParts } : {}),
          ...(body.agent ? { agent: body.agent } : {}),
          ...(body.model ? { model: body.model } : {}),
          ...(body.variant ? { variant: body.variant } : {}),
        };
        await this.httpPost(this.protocol.commandPaths(this.sessionId), this.protocol.commandBody(commandBody as unknown as UnknownRecord));
      } else {
        const result = unwrapData(await this.httpPost(
          this.protocol.promptPaths(this.sessionId),
          this.protocol.promptBody(body as unknown as UnknownRecord),
        ));
        // 2.x 不再广播 user 的 message.updated；prompt 响应里的 inbox user 就是
        // 本轮 user 消息 id，diff 回读和 turn 元数据都依赖它。
        const userMessageId = asRecord(result).id;
        if (!this.guidancePendingResponse && typeof userMessageId === "string" && userMessageId) {
          this.activeOpenCodeUserMessageIds.add(userMessageId);
          this.activeOpenCodeUserMessageId = userMessageId;
        }
      }
    } catch (e) {
      if (!this.isCurrentTurn(turnRevision)) return;
      console.error("[opencode] sendMessage failed:", e);
      this.emitEvent({ type: "stream_delta", delta: `\n\n发送失败: ${e}` });
      this.finishTurn(turnRevision);
    }
  }

  /**
   * Inject a steer message into the currently running opencode turn. Requires
   * opencode >= 1.18.18 where prompts admitted while the session is running are
   * steered into the current turn at the next safe provider-turn boundary
   * instead of being rejected or deferred.
   */
  async sendGuidance(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<void> {
    if (!this.turnActive) throw new Error("SESSION_NOT_RUNNING");
    if (!this.sessionId) throw new Error("SESSION_NOT_READY");
    if (!this.eventSource) await this.startSSEListener();
    this.permissionMode = options?.permissionMode || "auto";
    const parts: OpenCodePromptPart[] = [{ type: "text", text: message }];
    if (images?.length) {
      images.forEach((image, index) => {
        const mimeType = image.mimeType || "image/png";
        parts.push({
          type: "file",
          mime: mimeType,
          filename: `image-${index + 1}.${imageExtension(mimeType)}`,
          url: `data:${mimeType};base64,${image.data}`,
        });
      });
    }
    const body: OpenCodePromptBody = { parts };
    const hostSystemPrompt = String(options?.hostSystemPrompt ?? this.hostSystemPrompt).trim();
    this.hostSystemPrompt = hostSystemPrompt;
    if (hostSystemPrompt) body.system = hostSystemPrompt;
    body.agent = options?.planModeEnabled ? "plan" : "build";
    if (this.currentModelId && this.currentProviderId) {
      body.model = { providerID: this.currentProviderId, modelID: this.currentModelId };
      const variants = this.modelVariants.get(`${this.currentProviderId}:${this.currentModelId}`) || [];
      const variant = selectThinkingVariant(this.currentThinkingLevel, variants);
      if (variant) body.variant = variant;
    }
    this.guidancePendingResponse = true;
    this.guidanceUserMessageId = null;
    try {
      // 引导可能带着新的 plan/模型选择，先同步会话级状态（失败不阻断引导）。
      await this.syncSessionRuntime(body.agent, body.model, body.variant, hostSystemPrompt)
        .catch((error) => console.warn("[opencode] guidance session sync failed:", error));
      const result = unwrapData(await this.httpPost(
        this.protocol.promptPaths(this.sessionId),
        this.protocol.promptBody(body as unknown as UnknownRecord),
      ));
      // 2.x 的引导确认靠 session.inbox.delivered，这里先记住 prompt 响应里的
      // inbox user id（1.x 由 message.updated 事件给出）。
      const userMessageId = asRecord(result).id;
      if (this.guidancePendingResponse && !this.guidanceUserMessageId && typeof userMessageId === "string" && userMessageId) {
        this.guidanceUserMessageId = userMessageId;
      }
    } catch (error) {
      this.guidancePendingResponse = false;
      this.guidanceUserMessageId = null;
      throw error;
    }
  }

  async listActions(_options?: AgentActionListOptions): Promise<AgentActionCatalogEntry[]> {
    // 动作目录只用于填充命令/技能面板和校验一次调用；端点挂起时不该让 UI
    // 等到默认的 10s，5s 足够本地服务返回。
    const [skillsResult, commandsResult] = await Promise.allSettled([
      this.httpGet(this.protocol.skillsPaths(), 5000),
      this.httpGet(this.protocol.commandsPaths(), 5000),
    ]);
    const actions = [
      ...(skillsResult.status === "fulfilled" ? normalizeOpenCodeCatalog(skillsResult.value, "skill") : []),
      ...(commandsResult.status === "fulfilled" ? normalizeOpenCodeCatalog(commandsResult.value, "command") : []),
    ];
    if (skillsResult.status === "rejected" && commandsResult.status === "rejected") {
      throw skillsResult.reason instanceof Error ? skillsResult.reason : new Error(String(skillsResult.reason));
    }
    const unique = actions.filter((entry, index) =>
      actions.findIndex((candidate) => candidate.kind === entry.kind && candidate.name === entry.name) === index
    );
    this.actionKeys = new Set(unique.map((entry) => `${entry.kind}:${entry.name}`));
    return unique;
  }

  private async resolveAction(action: AgentActionInvocation): Promise<AgentActionInvocation> {
    const kind = action.kind === "skill" || action.kind === "command" ? action.kind : null;
    const name = String(action.name || "").trim().replace(/^\//, "");
    if (!kind || !name) throw new Error("ACTION_NOT_SUPPORTED: Invalid OpenCode action");
    const key = `${kind}:${name}`;
    // 命令面板通常刚拉过目录，缓存命中时不必为每条命令再走两次 HTTP。
    // 缓存由 listActions 填充（面板刷新/重载配置都会更新），命中即可信。
    if (!this.actionKeys.has(key)) {
      await this.listActions();
      if (!this.actionKeys.has(key)) throw new Error(`ACTION_NOT_FOUND: ${name}`);
    }
    return { kind, name };
  }

  isIdle(): boolean {
    return !this.pendingThresholdReload && this.isRuntimeIdle();
  }

  private isRuntimeIdle(): boolean {
    return (
      !this.turnActive &&
      !this.eventSource &&
      !this.idleTimer &&
      this.runningToolParts.size === 0 &&
      this.pendingQuestionToolParts.size === 0
    );
  }

  /** Listen to SSE events for streaming responses */
  private startSSEListener(): Promise<void> {
    this.stopSSEListener();
    this.sseBuffer = "";
    this.streamedContent = false;
    this.idleObservedWhileWaitingForUI = false;
    this.runningToolParts.clear();
    this.completedToolParts.clear();
    this.pendingQuestionToolParts.clear();
    this.partTypes.clear();
    // 保留还在跑的后台子任务；新回合仍可能收到它们的后续事件。
    for (const [toolCallId, snapshot] of this.openCodeSubagentsByToolCallId) {
      if (snapshot.background !== true) {
        this.openCodeSubagentsByToolCallId.delete(toolCallId);
        if (snapshot.sessionId) this.openCodeSubagentToolCallIdBySessionId.delete(snapshot.sessionId);
      }
    }
    this.backgroundOnlySse = false;
    this.partTokenUsage.clear();

    const configuredEventPaths = this.protocol.eventPaths();
    const eventPaths = Array.isArray(configuredEventPaths) ? configuredEventPaths : [configuredEventPaths];
    return new Promise((resolve, reject) => {
      let connected = false;
      const attempt = (remaining: string[]) => {
        const [path, ...rest] = remaining;
        if (!path) {
          reject(new Error("OpenCode event stream failed for every candidate path"));
          return;
        }
        const req = http.get(
          `http://${this.host}:${this.port}${path}`,
          { timeout: 10000, headers: this.authHeaders() },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              req.destroy();
              // V2 的 /api/event 未落地时回退到 V1 的 /event。
              if (!connected && rest.length > 0) {
                attempt(rest);
                return;
              }
              reject(new Error(`OpenCode event stream failed (${res.statusCode || 0})`));
              return;
            }
            connected = true;
            req.setTimeout(0);
            res.setEncoding("utf-8");
            res.on("data", (chunk: string) => {
              if (this.eventSource !== req) return;
              this.sseBuffer += chunk;
              this.processSSEBuffer();
            });
            res.on("end", () => this.handleSSEDisconnect(req, "OpenCode event stream ended"));
            res.on("aborted", () => this.handleSSEDisconnect(req, "OpenCode event stream was aborted"));
            res.on("close", () => this.handleSSEDisconnect(req, "OpenCode event stream closed"));
            res.on("error", (error) => this.handleSSEDisconnect(req, error.message));
            resolve();
          }
        );

        req.on("error", (error) => {
          if (this.eventSource === req) this.eventSource = null;
          if (!connected && rest.length > 0) {
            attempt(rest);
            return;
          }
          if (!connected) reject(error);
          else this.handleSSEDisconnect(req, error.message);
        });
        req.on("timeout", () => {
          if (this.eventSource === req) this.eventSource = null;
          req.destroy();
          if (!connected && rest.length > 0) {
            attempt(rest);
            return;
          }
          if (!connected) reject(new Error("OpenCode event stream timed out"));
        });
        this.eventSource = req;
      };
      attempt(eventPaths);
    });
  }

  private handleSSEDisconnect(request: ReturnType<typeof http.get>, detail: string) {
    if (this.eventSource !== request) return;
    this.eventSource = null;
    // 压缩期间断流：结果无从得知，别让调用方干等到超时。
    if (this.compactionSettle) this.settleCompaction(`OpenCode 事件流断开：${detail}`);
    if (this.turnActive) this.failActiveTurn("OpenCode event stream disconnected", detail);
  }

  private processSSEBuffer() {
    const lines = this.sseBuffer.split("\n");
    this.sseBuffer = lines.pop() || "";

    for (const line of lines) {
      // OpenCode SSE format: each line is "data: {json}"
      // Event type is inside the JSON "type" field
      if (line.startsWith("data:")) {
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(jsonStr); } catch { continue; }
        // V1 事件是 { type, properties }，V2 是 { id, type, time, context, payload }；
        // 统一在协议适配层还原成 V1 形状，事件处理逻辑对两个版本共用。
        const normalized = this.protocol.normalizeEvent(parsed);
        if (normalized) {
          if (process.env.HPP_OPENCODE_DEBUG_EVENTS) {
            console.log(
              "[opencode:event]",
              normalized.type,
              JSON.stringify(normalized.properties).slice(0, 400),
            );
          }
          this.handleSSEEvent(normalized.type, {
            type: normalized.type,
            properties: normalized.properties,
          });
        }
      }
    }
  }

  private normalizeCompactionMessageId(value: unknown): string | undefined {
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const normalized = String(value).trim();
    return normalized || undefined;
  }

  private isCompactionMessageId(value: unknown): boolean {
    const messageId = this.normalizeCompactionMessageId(value);
    return !!messageId && this.compactionMessageIds.has(messageId);
  }

  private getCompactionEventId(messageId: unknown, parentId?: unknown): string | undefined {
    const normalizedMessageId = this.normalizeCompactionMessageId(messageId);
    const normalizedParentId = this.normalizeCompactionMessageId(parentId);
    return (normalizedMessageId && this.compactionEventIdByMessageId.get(normalizedMessageId))
      || (normalizedParentId && this.compactionEventIdByMessageId.get(normalizedParentId))
      || this.activeCompactionId
      || normalizedParentId
      || normalizedMessageId;
  }

  private rememberCompactionMessage(messageId: unknown, eventId?: unknown) {
    const normalizedMessageId = this.normalizeCompactionMessageId(messageId);
    const normalizedEventId = this.normalizeCompactionMessageId(eventId) || normalizedMessageId;
    if (!normalizedMessageId) return;
    this.compactionMessageIds.add(normalizedMessageId);
    if (normalizedEventId) this.compactionEventIdByMessageId.set(normalizedMessageId, normalizedEventId);
  }

  private emitCompactionStarted(value: unknown) {
    const id = this.normalizeCompactionMessageId(value);
    if (!id || this.settledCompactionIds.has(id) || this.activeCompactionId === id) return;
    this.activeCompactionId = id;
    this.compactionInFlight = true;
    this.emitEvent({ type: "context_compaction", id, phase: "started" });
  }

  private emitCompactionFinished(
    value: unknown,
    phase: "completed" | "interrupted" | "failed" = "completed",
    detail?: unknown,
  ) {
    const id = this.normalizeCompactionMessageId(value) || this.activeCompactionId;
    if (!id || this.settledCompactionIds.has(id)) return;
    this.settledCompactionIds.add(id);
    this.compactionInFlight = false;
    this.emitEvent({ type: "context_compaction", id, phase, detail });
    if (this.activeCompactionId === id) this.activeCompactionId = null;
  }

  private isOpenCodeMessageFinished(info: UnknownRecord): boolean {
    const time = asRecord(info.time);
    return info.finish !== undefined
      || info.error !== undefined && info.error !== null
      || info.completed === true
      || time.completed !== undefined;
  }

  private handleSSEEvent(eventType: string, data: unknown) {
    const dataRecord = asRecord(data);
    const props = asRecord(dataRecord.properties || dataRecord);
    const part = asRecord(props.part || props);
    const info = asRecord(props.info);
    const eventSessionId = String(props.sessionID || part.sessionID || info.sessionID || "");
    const isForeignSessionEvent = !!(
      this.sessionId
      && eventSessionId
      && eventSessionId !== this.sessionId
    );
    if (isForeignSessionEvent) {
      const isTrackedSubagent = this.handleOpenCodeSubagentSessionEvent(eventType, props, eventSessionId);
      if (!isTrackedSubagent || !isOpenCodeSubagentInteractionEvent(eventType)) return;
    }
    // 主回合结束后 SSE 只为后台子任务保留：子会话事件已经在上面处理，
    // 父会话的正文/工具/状态不能再走下面的回合逻辑。
    if (!this.turnActive && this.backgroundOnlySse) return;
    if (eventType === "session.compacted") {
      // v2 的压缩结束（session.compaction.ended / failed）走这里：
      // 失败会带上 { type, message }，必须一起收尾，否则那条分隔线会一直转。
      const failure = readCompactionFailure(props.error);
      this.compactionInFlight = false;
      // 空闲压缩是独立 execution：结束之后后端就该是空闲的。先断开事件流，
      // 这样紧接着发出的 context_compaction 终态能让注册表的 idle 探测
      // 立刻看到 true，渲染层那条分隔线才会收尾；等到 compact() 的 finally
      // 才断，探测先看到「仍在忙」，就没人补 backend_idle 了。
      if (!this.turnActive) this.stopSSEListener();
      this.emitCompactionFinished(this.activeCompactionId, failure ? "failed" : "completed", failure);
      this.settleCompaction(failure);
      return;
    }
    if (
      !eventType.startsWith("message.")
      && isContextCompactionLike(
        eventType,
        props.type,
        props.name,
        props.title,
        props.message,
        props.status,
        part.type,
        part.name,
        part.title,
        part.message
      )
    ) {
      const messageId = part.messageID || props.messageID || props.messageId || info.id;
      const rawPhase = normalizeEventName(props.phase || part.phase || props.status || part.status);
      const compactionId = this.getCompactionEventId(
        messageId,
        part.id || props.partID || props.partId || props.id || dataRecord.id,
      );
      this.rememberCompactionMessage(messageId, compactionId);
      if (["started", "starting", "running", "begin", "began"].some((value) => rawPhase.includes(value))) {
        this.emitCompactionStarted(compactionId);
      } else if (["interrupted", "error", "failed", "aborted"].some((value) => rawPhase.includes(value))) {
        this.emitCompactionFinished(compactionId, "interrupted", props.error || part.error || props.message);
      } else {
        this.emitCompactionFinished(compactionId);
      }
      return;
    }

    switch (eventType) {
      case "question.asked":
      case "question.v2.asked":
        if (typeof props.id === "string") {
          if (this.cancelIdleTimer()) this.idleObservedWhileWaitingForUI = true;
          this.pendingUIRequests.set(props.id, { kind: "question", sessionId: eventSessionId || undefined });
          this.emitEvent(normalizeQuestionProcessEvent({
            type: eventType,
            requestId: props.id,
            method: "opencode.question",
            questions: props.questions,
            detail: props,
          }));
        }
        break;
      case "permission.asked":
      case "permission.v2.asked":
        if (typeof props.id === "string") {
          if (this.cancelIdleTimer()) this.idleObservedWhileWaitingForUI = true;
          const action = String(props.action || props.permission || "requested action");
          const resources = Array.isArray(props.resources)
            ? props.resources.map(String)
            : Array.isArray(props.patterns)
              ? props.patterns.map(String)
              : [];
          const shouldApproveAutomatically = this.permissionMode === "full-access"
            || (this.permissionMode === "auto" && !isHighRiskAgentPermissionRequest(action, resources));
          if (shouldApproveAutomatically) {
            const requestId = props.id;
            const turnRevision = this.turnRevision;
            this.pendingUIRequests.set(requestId, { kind: "permission", sessionId: eventSessionId || undefined });
            void this.httpPost(
              this.protocol.permissionReplyPaths(eventSessionId || this.sessionId || "", String(props.id)),
              this.protocol.permissionReplyBody("once"),
            )
              .then(() => this.completePendingUIRequest(requestId, turnRevision))
              .catch((error) => {
                if (this.turnRevision !== turnRevision || !this.pendingUIRequests.has(requestId)) return;
                this.failActiveTurn(
                  "OpenCode permission response failed",
                  error instanceof Error ? error.message : String(error)
                );
              });
            break;
          }
          this.pendingUIRequests.set(props.id, { kind: "permission", sessionId: eventSessionId || undefined });
          this.emitEvent(normalizeQuestionProcessEvent({
            type: eventType,
            requestId: props.id,
            method: "opencode.permission",
            title: "OpenCode 请求权限",
            message: resources.length > 0 ? `${action}\n\n${resources.join("\n")}` : action,
            questions: [{
              header: "权限",
              question: resources.length > 0 ? `${action}: ${resources.join(", ")}` : action,
              options: [
                { label: "允许一次", value: "once" },
                { label: "始终允许", value: "always" },
                { label: "拒绝", value: "reject" },
              ],
            }],
            detail: props,
          }));
        }
        break;
      case "question.replied":
      case "question.rejected":
        {
          const requestId = typeof props.id === "string" ? props.id : typeof props.requestID === "string" ? props.requestID : "";
          if (requestId) this.completePendingUIRequest(requestId);
        }
        break;
      case "session.inbox.enqueued":
        // prompt 响应与事件存在竞态：如果 enqueued 先到，先用它记住引导的
        // user 消息 id（inboxID 就是该 user 消息 id）。
        if (
          this.guidancePendingResponse
          && !this.guidanceUserMessageId
          && typeof props.inboxID === "string"
          && props.inboxID
        ) {
          this.guidanceUserMessageId = props.inboxID;
        }
        break;
      case "session.inbox.delivered":
        // 2.x 真正开始处理引导消息的信号（prompt 响应只表示已入队）。
        if (
          this.guidancePendingResponse
          && this.guidanceUserMessageId
          && props.inboxID === this.guidanceUserMessageId
        ) {
          this.confirmGuidanceDelivered();
        }
        break;
      case "token_usage": {
        // 2.x 的 session.step.ended/failed 由协议层翻译成这个事件。
        const inputTokens = Math.max(0, Number(props.inputTokens) || 0);
        const outputTokens = Math.max(0, Number(props.outputTokens) || 0);
        const cacheInputTokens = Math.max(0, Number(props.cacheInputTokens) || 0);
        const contextTokens = Math.max(0, Number(props.contextTokens) || 0);
        if (inputTokens <= 0 && outputTokens <= 0 && contextTokens <= 0) break;
        // 事件本身不带窗口大小，按当前模型补一份：Hpp 的自动压缩判定
        // 需要 usedTokens / contextWindow 才能算比例，缺了就会静默不触发。
        const contextWindow = this.resolveContextWindow();
        this.emitEvent({
          type: "token_usage",
          inputTokens,
          outputTokens,
          cacheInputTokens,
          ...(contextTokens > 0 ? { contextTokens } : {}),
          ...(contextWindow ? { contextWindow } : {}),
          contextPrecision: "official",
          // 摘要请求自己的用量：计入 Token 统计，但不能刷新上下文占用。
          ...(this.compactionInFlight ? { compaction: true } : {}),
        });
        break;
      }
      case "message.updated":
        if (info.role === "assistant") {
          // 2.x 的 session.step.started 被协议层翻译成这条事件并带上 model，
          // 用来兜底缺失的 currentModel（见 resolveContextWindow）。
          this.rememberResponseModel(info);
          if (info.summary) {
            // OpenCode 先创建 summary 消息，再流式写入摘要，最后才补上
            // finish/time.completed。创建阶段只能标记“开始”，不能提前发
            // completed，否则前端会结束压缩状态并把后续摘要当普通正文处理。
            const summaryId = this.normalizeCompactionMessageId(info.id);
            const parentId = this.normalizeCompactionMessageId(info.parentID);
            const compactionId = this.getCompactionEventId(summaryId, parentId);
            this.rememberCompactionMessage(summaryId, compactionId);
            this.rememberCompactionMessage(parentId, compactionId);
            this.emitCompactionStarted(compactionId);
            if (this.isOpenCodeMessageFinished(info)) {
              this.emitCompactionFinished(compactionId, info.error ? "interrupted" : "completed", info.error);
            }
            break;
          }
          this.recordAssistantMessageId(info.id);
          if (
            this.guidancePendingResponse
            && this.guidanceUserMessageId
            && info.parentID === this.guidanceUserMessageId
          ) {
            // prompt_async 会立刻创建并发布 steer 的 user 消息；这只表示消息已
            // 入队，不能据此移动引导气泡。OpenCode 真正开始处理该引导时会创建
            // 一条 parentID 指向该 user 消息的新 assistant 消息，这才与 Pi 的
            // guidance_delivered / message_start(user) 时机等价。
            this.confirmGuidanceDelivered();
          }
        } else if (info.role === "user") {
          const summaryDiff = normalizeOpenCodeSessionDiffResult(asRecord(info.summary).diffs);
          if (typeof info.id === "string" && summaryDiff.recognized) {
            this.activeOpenCodeUserMessageIds.add(info.id);
            this.activeTurnDiffByMessageId.set(info.id, summaryDiff.diffs);
            this.activeTurnDiffs = this.mergeTurnDiffs();
            this.activeTurnDiffsAuthoritative = true;
          }
          const parts = Array.isArray(props.parts) ? props.parts : [];
          if (parts.some((part) => asRecord(part).type === "compaction")) {
            // 压缩触发消息本身不是用户正文。它标志着压缩开始，摘要
            // assistant message 完成后才会发出 completed。
            const messageId = this.normalizeCompactionMessageId(info.id);
            if (messageId === this.activeOpenCodeUserMessageId) this.activeOpenCodeUserMessageId = null;
            if (messageId) {
              this.activeOpenCodeUserMessageIds.delete(messageId);
              this.activeTurnDiffByMessageId.delete(messageId);
              this.activeTurnDiffs = this.mergeTurnDiffs();
            }
            this.rememberCompactionMessage(messageId, messageId);
            this.emitCompactionStarted(messageId);
            break;
          }
          if (!this.guidancePendingResponse && typeof info.id === "string") {
            this.activeOpenCodeUserMessageIds.add(info.id);
            this.activeOpenCodeUserMessageId = info.id;
          }
          if (this.guidancePendingResponse && !this.guidanceUserMessageId && typeof info.id === "string") {
            // 这里只记录 prompt_async 立即创建的引导 user 消息。必须继续等待它
            // 对应的新 assistant 消息，旧 assistant 的尾部输出不能触发确认。
            this.guidanceUserMessageId = info.id;
          }
        }
        break;
      case "message.part.added":
      case "message.part.updated": {
        this.rememberPartType(part);
        const partMessageId = part.messageID || props.messageID || props.messageId || info.id;
        // 摘要消息（compaction）也在流式产出 part，它的用量是「把整段历史发给模型做摘要」的输入，
        // 不等于压缩后的上下文占用。打上标记，让上层只累计 Token 统计、不刷新上下文圆环。
        this.emitPartTokenUsageDelta(part, this.isCompactionMessageId(partMessageId));
        if (process.env.HPP_OPENCODE_DEBUG_PARTS) {
          const dbgPart = asRecord(props.part || props);
          console.log("[opencode:debug-part]", JSON.stringify({
            eventType,
            type: dbgPart.type,
            tool: dbgPart.tool,
            toolName: dbgPart.toolName,
            name: dbgPart.name,
            partKeys: Object.keys(dbgPart),
          }));
        }
        if (normalizeEventName(part.type || props.type) === "compaction") {
          const normalizedPartMessageId = this.normalizeCompactionMessageId(partMessageId);
          if (normalizedPartMessageId === this.activeOpenCodeUserMessageId) this.activeOpenCodeUserMessageId = null;
          if (normalizedPartMessageId) {
            this.activeOpenCodeUserMessageIds.delete(normalizedPartMessageId);
            this.activeTurnDiffByMessageId.delete(normalizedPartMessageId);
            this.activeTurnDiffs = this.mergeTurnDiffs();
          }
          const compactionId = this.getCompactionEventId(partMessageId);
          this.rememberCompactionMessage(partMessageId, compactionId);
          this.emitCompactionStarted(compactionId);
          break;
        }
        if (info.summary === true) {
          const compactionId = this.getCompactionEventId(partMessageId, info.parentID);
          this.rememberCompactionMessage(partMessageId, compactionId);
          this.emitCompactionStarted(compactionId);
          break;
        }
        if (this.isCompactionMessageId(partMessageId)) break;
        if (isToolLikePart(props)) {
          const tool = summarizeToolPart(props);
          if (isOpenCodeSubagentToolPart(props)) {
            this.emitOpenCodeSubagentToolPart(props, tool.toolCallId);
            if (isToolPartComplete(props)) {
              this.runningToolParts.delete(tool.toolCallId);
              this.completedToolParts.add(tool.toolCallId);
            } else {
              this.runningToolParts.add(tool.toolCallId);
            }
            break;
          }
          if (this.completedToolParts.has(tool.toolCallId)) break;

          if (isAskUserName(tool.toolName)) {
            if (!this.pendingQuestionToolParts.has(tool.toolCallId)) {
              this.pendingQuestionToolParts.add(tool.toolCallId);
              this.runningToolParts.add(tool.toolCallId);
              this.emitEvent(normalizeQuestionProcessEvent({
                ...tool,
                id: tool.toolCallId,
                requestId: tool.toolCallId,
                method: tool.toolName,
                args: tool.args,
                detail: tool.args || tool.detail,
              }));
            }
            break;
          }

          if (!this.runningToolParts.has(tool.toolCallId)) {
            this.runningToolParts.add(tool.toolCallId);
            const startEvent = normalizeToolEvent("tool_start", tool);
            // 工具尚未完成，此刻文件通常还是修改前的状态——抓快照的最佳时机。
            this.toolFileDiffFallback.onToolStart(this.projectPath, startEvent);
            this.emitEvent(startEvent);
          } else if (tool.detail) {
            const startEvent = normalizeToolEvent("tool_start", tool);
            this.toolFileDiffFallback.onToolStart(this.projectPath, startEvent);
            this.emitEvent(startEvent);
          }

          if (isToolPartComplete(props)) {
            const toolEvent = normalizeToolEvent("tool_end", tool);
            const fallback = this.toolFileDiffFallback.resolve(this.projectPath, toolEvent);
            const toolDiffs = buildDiffsFromToolEvent(toolEvent, fallback);
            this.activeToolDiffs = this.toolFileDiffFallback.mergeDiffs(
              this.activeToolDiffs, toolDiffs, fallback,
            );
            this.emitEvent(withoutToolDiffPayload(toolEvent));
            // 立即把兜底差异发出去：用户从 AI 回复完毕到 OpenCode delayed idle
            // 触发之间常会立刻打开审核弹窗，这段时间里若不主动发，弹窗拿到的
            // 就只有 provider 的过期快照——那正是「无法安全撤销」的成因。
            // turn 结束时会再发一次，但 frontend 按 patch 字符串去重，不会重复计数。
            if (fallback && toolDiffs.length > 0) {
              this.emitEvent({ type: "diff_update", diffs: toolDiffs });
            }
            // OpenCode 的工具结果 patch 与 message-scoped session diff 是同一
            // 改动的不同表示。只保留 idle 时的最终快照，避免增量+累计混入
            // 通用审核事务后重复计数或无法重建。
            this.runningToolParts.delete(tool.toolCallId);
            this.completedToolParts.add(tool.toolCallId);
          }
        } else if (props.delta) {
          this.emitPartDelta(part.type, props.delta);
        }
        break;
      }
      case "message.part.done":
      case "message.part.removed": {
        const partId = String(part.id || props.partID || props.partId || "");
        const partType = part.type || props.type || this.partTypes.get(partId);
        const partMessageId = part.messageID || props.messageID || props.messageId || info.id;
        if (this.isCompactionMessageId(partMessageId) || info.summary === true) {
          this.emitPartTokenUsageDelta(part, true);
          if (partId) {
            this.partTypes.delete(partId);
            this.partTokenUsage.delete(partId);
          }
          break;
        }
        if (this.isReasoningPartType(partType)) {
          this.emitEvent({ type: "thinking_end" });
        } else if (isToolLikePart(props)) {
          const tool = summarizeToolPart(props);
          if (isOpenCodeSubagentToolPart(props)) {
            this.emitOpenCodeSubagentToolPart(props, tool.toolCallId);
            this.runningToolParts.delete(tool.toolCallId);
            this.completedToolParts.add(tool.toolCallId);
          } else if (this.completedToolParts.has(tool.toolCallId)) {
            break;
          } else if (isAskUserName(tool.toolName)) {
            this.runningToolParts.delete(tool.toolCallId);
            this.pendingQuestionToolParts.delete(tool.toolCallId);
            this.completedToolParts.add(tool.toolCallId);
            break;
          } else {
            const toolEvent = normalizeToolEvent("tool_end", tool);
            // 这里不走 onToolStart：part.done 时文件早已写盘，此刻抓到的快照
            // 是改后内容，当基线用只会算出空差异。没有 tool_start 快照时
            // resolve 直接返回 null，宁可不出 diff 也不编造。
            const fallback = this.toolFileDiffFallback.resolve(this.projectPath, toolEvent);
            const toolDiffs = buildDiffsFromToolEvent(toolEvent, fallback);
            this.activeToolDiffs = this.toolFileDiffFallback.mergeDiffs(
              this.activeToolDiffs, toolDiffs, fallback,
            );
            this.emitEvent(withoutToolDiffPayload(toolEvent));
            // part.done 时文件早已写盘，工具事件里若没有 patch 就直接走 tool_end
            // 路径：兜底同样能算（如果 baseline 是在 message.part.updated 流里
            // 抓到的），还是立即发出去避免 idle 延迟窗口里弹窗拿不到。
            if (fallback && toolDiffs.length > 0) {
              this.emitEvent({ type: "diff_update", diffs: toolDiffs });
            }
            this.runningToolParts.delete(tool.toolCallId);
            this.completedToolParts.add(tool.toolCallId);
          }
        }
        if (partId) this.partTypes.delete(partId);
        // part 结束时再对齐一次最终用量，随后清理追踪记录。
        this.emitPartTokenUsageDelta(part, this.isCompactionMessageId(partMessageId));
        if (partId) this.partTokenUsage.delete(partId);
        break;
      }
      case "message.part.delta": {
        // session.idle can be followed by one or more trailing deltas. Treat
        // the timer as a debounce: restart it after the delta instead of
        // cancelling the only terminal signal and leaving the turn busy.
        const idleEndWasPending = this.idleTimer !== null || this.idleSettlementInFlight;
        this.cancelIdleTimer();
        const partId = String(props.partID || props.partId || part.id || "");
        const partType = props.field === "thinking"
          ? "thinking"
          : part.type || this.partTypes.get(partId);
        const partMessageId = part.messageID || props.messageID || props.messageId || info.id;
        this.emitPartDelta(partType, props.delta, partMessageId);
        if (idleEndWasPending) this.scheduleIdleEnd();
        break;
      }
      case "session.status": {
        // 2.x 的 status 只是 UI 状态，turn 收尾由 session.execution.* 决定；
        // 透传给 idle 定时器会在工具执行中途误判结束。
        if (this.protocol.executionLifecycle) break;
        const status = asRecord(props.status);
        const statusType = status.type || props.status;
        if (statusType === "busy") {
          // Session is busy - cancel pending idle timer (sub-agent done but main agent continues)
          this.cancelIdleTimer();
          this.idleObservedWhileWaitingForUI = false;
        } else if (statusType === "idle") {
          // Session is truly idle - schedule stream end with a small delay
          // to catch trailing message.part.delta events
          this.scheduleIdleEnd();
        }
        break;
      }
      case "session.error": {
        this.cancelIdleTimer();
        const err = asRecord(props.error);
        const errData = asRecord(err.data);
        const message =
          typeof errData.message === "string" ? errData.message :
          typeof err.message === "string" ? err.message :
          "OpenCode request failed";
        this.emitEvent({
          type: "process_event",
          entryType: "error",
          title: "OpenCode 错误",
          detail: message,
          state: "error",
        });
        this.emitEvent({ type: "stream_delta", delta: `\n\n错误: ${message || "未知错误"}` });
        this.finishTurn();
        break;
      }
      case "session.diff": {
        // 新版 OpenCode 在 summarize 开始时先发布空 session.diff，最终的
        // per-turn diff 保存在 user message summary 中；SSE 事件本身可能不再
        // 携带结果。非空事件仍兼容旧版服务，并缓存到 idle 前统一发出，避免
        // 同一累计快照被工具事件和 REST fallback 重复附加。
        const diffs = normalizeOpenCodeSessionDiffs(props.diff);
        if (diffs.length > 0 && !this.activeTurnDiffsAuthoritative) this.activeTurnDiffs = diffs;
        break;
      }
      case "aborted": {
        // 2.x 的 execution.interrupted（inactivity/user/shutdown 等）翻译成 aborted。
        // 用户主动 abort 时 turn 已经结束，这里靠 revision 做幂等。
        const turnRevision = this.turnRevision;
        if (!this.isCurrentTurn(turnRevision) || !this.turnActive) break;
        const detail = typeof props.detail === "string" && props.detail.trim()
          ? props.detail
          : undefined;
        this.emitCachedTurnDiffs();
        this.turnRevision += 1;
        this.clearTurnRuntime();
        this.emitEvent({ type: "aborted", detail });
        break;
      }
      case "session.idle": {
        if (this.protocol.executionLifecycle) {
          // 2.x：session.execution.succeeded/failed/interrupted 是权威收尾信号，
          // 立即走一次 idle 收尾（抓 diff、结束 turn）。
          if (!this.turnActive || this.idleSettlementInFlight) break;
          const turnRevision = this.turnRevision;
          const settlementRevision = this.idleSettlementRevision;
          const userMessageId = this.activeOpenCodeUserMessageId;
          this.idleSettlementInFlight = true;
          void this.finishIdleTurn(turnRevision, settlementRevision, userMessageId)
            .finally(() => {
              if (this.idleSettlementRevision === settlementRevision) this.idleSettlementInFlight = false;
            });
          break;
        }
        // Don't end immediately - sub-agent may have finished but main agent continues
        // Schedule a delayed end; if session.status becomes "busy" again, the timer is cancelled
        this.scheduleIdleEnd();
        break;
      }
    }
  }

  private emitOpenCodeSubagentToolPart(props: UnknownRecord, toolCallId: string) {
    const part = asRecord(props.part || props);
    const state = asRecord(part.state);
    const metadata = asRecord(state.metadata || part.metadata || props.metadata);
    const input = asRecord(state.input || part.input || props.input);
    const previous = this.openCodeSubagentsByToolCallId.get(toolCallId);
    const sessionId = getOpenCodeSubagentSessionId(part, state, metadata, input) || previous?.sessionId;
    const taskId = getFirstNonEmptyString(input, ["task_id", "taskId", "session_id", "sessionId"]);
    const action: OpenCodeSubagentAction = taskId || previous?.action === "resumeAgent"
      ? "resumeAgent"
      : "spawnAgent";
    const detail = getFirstNonEmptyString(input, ["prompt", "assignment", "task"])
      || previous?.detail;
    const prompt = getFirstNonEmptyString(input, ["prompt", "assignment", "task"])
      || previous?.prompt;
    const label = getOpenCodeSubagentLabel(input, metadata)
      || previous?.label
      || "Subagent";
    const background = input.background === true
      || input.run_in_background === true
      || input.runInBackground === true
      || metadata.background === true
      || metadata.run_in_background === true
      || metadata.runInBackground === true;
    const model = formatOpenCodeSubagentModel(metadata.model ?? state.model ?? part.model)
      || previous?.model;
    const stopReason = normalizeNativeSubagentStopReason(
      metadata.stopReason ?? state.stopReason ?? part.stopReason,
    );
    const usage = getOpenCodeSubagentUsage(part, state, metadata);
    const parsedStatus = stopReason === "timeout" ? "error" : getOpenCodeSubagentStatus(part);
    const status = previous && isTerminalOpenCodeSubagentStatus(previous.status)
      && !isTerminalOpenCodeSubagentStatus(parsedStatus)
      ? previous.status
      : parsedStatus;
    const errorMessage = status === "error" || status === "interrupted"
      ? formatProcessDetail(state.error ?? part.error)
      : undefined;
    const resultMessage = status === "completed" && !background
      ? formatProcessDetail(state.output ?? part.output ?? state.result ?? part.result)
      : undefined;
    const snapshot: OpenCodeSubagentSnapshot = {
      toolCallId,
      subagentId: sessionId || previous?.subagentId || `opencode-subagent-${toolCallId}`,
      sessionId,
      label,
      status,
      action,
      model,
      detail,
      prompt,
      message: errorMessage || resultMessage || previous?.message,
      startedAt: getOpenCodePartTime(part, "start") ?? previous?.startedAt,
      stopReason: stopReason || previous?.stopReason,
      background: background || previous?.background === true,
      ...(usage ? { usage } : {}),
    };

    if (previous?.sessionId && previous.sessionId !== sessionId) {
      this.openCodeSubagentToolCallIdBySessionId.delete(previous.sessionId);
    }
    this.openCodeSubagentsByToolCallId.set(toolCallId, snapshot);
    if (sessionId) this.openCodeSubagentToolCallIdBySessionId.set(sessionId, toolCallId);
    this.emitOpenCodeSubagentSnapshot(snapshot, getOpenCodePartTime(part, "end"));
  }

  private handleOpenCodeSubagentSessionEvent(
    eventType: string,
    props: UnknownRecord,
    eventSessionId: string,
  ): boolean {
    const toolCallId = this.openCodeSubagentToolCallIdBySessionId.get(eventSessionId);
    if (!toolCallId) return false;
    const previous = this.openCodeSubagentsByToolCallId.get(toolCallId);
    if (!previous) return false;

    let status: OpenCodeSubagentStatus | undefined;
    let message: string | undefined;
    if (eventType === "message.part.updated") {
      const part = asRecord(props.part || props);
      if (part.type === "text") {
        const fullText = getNonEmptyString(part.text);
        const delta = getNonEmptyString(props.delta);
        message = fullText || (delta ? `${previous.message || ""}${delta}` : undefined);
        if (message) {
          this.openCodeSubagentsByToolCallId.set(toolCallId, { ...previous, message });
        }
      }
      return true;
    }
    if (eventType === "session.status") {
      const statusType = normalizeEventName(asRecord(props.status).type || props.status);
      if (["busy", "running", "retry"].includes(statusType)) status = "running";
      if (statusType === "idle") {
        const isWaitingForUI = Array.from(this.pendingUIRequests.values())
          .some((request) => request.sessionId === eventSessionId);
        if (!isWaitingForUI) status = "completed";
      }
    } else if (eventType === "session.idle") {
      const isWaitingForUI = Array.from(this.pendingUIRequests.values())
        .some((request) => request.sessionId === eventSessionId);
      if (!isWaitingForUI) status = "completed";
    } else if (eventType === "session.error") {
      const error = asRecord(props.error);
      const errorData = asRecord(error.data);
      message = getNonEmptyString(errorData.message)
        || getNonEmptyString(error.message)
        || "OpenCode subagent failed";
      status = /abort|cancel|interrupt/i.test(message) ? "interrupted" : "error";
    } else if (["session.deleted", "session.interrupted"].includes(eventType)) {
      status = "interrupted";
    }

    if (!status || (isTerminalOpenCodeSubagentStatus(previous.status) && status === "running")) return true;
    if (status === "running") {
      this.cancelIdleTimer();
      this.idleObservedWhileWaitingForUI = false;
    }
    const next = { ...previous, status, message: message || previous.message };
    this.openCodeSubagentsByToolCallId.set(toolCallId, next);
    this.emitOpenCodeSubagentSnapshot(next, isTerminalOpenCodeSubagentStatus(status) ? Date.now() : undefined);
    this.maybeStopBackgroundSseAfterTerminal();
    return true;
  }

  /** 后台任务全部到终态后，收掉仅为它们保留的 SSE 监听。 */
  private maybeStopBackgroundSseAfterTerminal() {
    if (!this.backgroundOnlySse) return;
    const hasRunning = [...this.openCodeSubagentsByToolCallId.values()]
      .some((snapshot) => snapshot.background === true && !isTerminalOpenCodeSubagentStatus(snapshot.status));
    if (hasRunning) return;
    this.backgroundOnlySse = false;
    this.stopSSEListener();
    this.openCodeSubagentsByToolCallId.clear();
    this.openCodeSubagentToolCallIdBySessionId.clear();
  }

  private emitOpenCodeSubagentSnapshot(snapshot: OpenCodeSubagentSnapshot, completedAt?: number) {
    const terminal = isTerminalOpenCodeSubagentStatus(snapshot.status);
    const state = snapshot.status === "pending" || snapshot.status === "running"
      ? "running"
      : snapshot.status;
    const title = snapshot.stopReason === "timeout"
      ? "已超时"
      : snapshot.status === "error"
        ? "工作失败"
        : snapshot.status === "interrupted"
        ? "已中断"
        : snapshot.action === "resumeAgent"
          ? "已继续工作"
          : "已开始工作";
    this.emitEvent({
      type: "subagent_event",
      id: snapshot.toolCallId,
      toolCallId: snapshot.toolCallId,
      phase: terminal ? "completed" : "started",
      action: snapshot.action,
      tool: snapshot.action,
      title,
      detail: snapshot.detail,
      prompt: snapshot.prompt,
      state,
      subagents: [{
        id: snapshot.subagentId,
        label: snapshot.label,
        status: snapshot.status,
        model: snapshot.model,
        message: snapshot.message,
        stopReason: snapshot.stopReason,
        // 监视窗按子任务项判断「主回合结束后是否仍在运行」。
        ...(snapshot.background === true ? { background: true } : {}),
        ...(snapshot.usage ? { usage: snapshot.usage } : {}),
      }],
      timestamp: snapshot.startedAt,
      startedAt: snapshot.startedAt,
      completedAt: terminal ? completedAt : undefined,
      agentThreadId: snapshot.sessionId,
      receiverThreadIds: snapshot.sessionId ? [snapshot.sessionId] : undefined,
      stopReason: snapshot.stopReason,
      ...(snapshot.background === true ? { background: true } : {}),
      source: "opencode",
    });
  }

  private isCurrentTurn(revision: number) {
    return this.turnActive && this.turnRevision === revision;
  }

  private clearTurnRuntime() {
    this.turnActive = false;
    // 还有后台子任务在跑：保留 SSE 监听，等子会话的终态事件到达后再收尾。
    // 否则监视窗会永远停在「运行中」，直到下一次发消息重开 SSE。
    const runningBackground = [...this.openCodeSubagentsByToolCallId.values()]
      .some((snapshot) => snapshot.background === true && !isTerminalOpenCodeSubagentStatus(snapshot.status));
    this.backgroundOnlySse = runningBackground;
    if (!runningBackground) {
      this.stopSSEListener();
    }
    this.toolFileDiffFallback.reset();
    this.sseBuffer = "";
    this.streamedContent = false;
    this.runningToolParts.clear();
    this.completedToolParts.clear();
    this.pendingQuestionToolParts.clear();
    this.pendingUIRequests.clear();
    if (runningBackground) {
      for (const [toolCallId, snapshot] of this.openCodeSubagentsByToolCallId) {
        if (snapshot.background !== true) {
          this.openCodeSubagentsByToolCallId.delete(toolCallId);
          if (snapshot.sessionId) this.openCodeSubagentToolCallIdBySessionId.delete(snapshot.sessionId);
        }
      }
    } else {
      this.openCodeSubagentsByToolCallId.clear();
      this.openCodeSubagentToolCallIdBySessionId.clear();
    }
    this.guidancePendingResponse = false;
    this.guidanceUserMessageId = null;
    this.compactionMessageIds.clear();
    this.compactionEventIdByMessageId.clear();
    this.activeCompactionId = null;
    this.compactionInFlight = false;
    this.settledCompactionIds.clear();
    this.partTokenUsage.clear();
    this.idleObservedWhileWaitingForUI = false;
    this.clearActiveTurn();
  }

  private finishTurn(revision = this.turnRevision) {
    if (!this.isCurrentTurn(revision)) return false;
    this.emitCachedTurnDiffs();
    this.turnRevision += 1;
    this.clearTurnRuntime();
    this.emitEvent({ type: "stream_end" });
    this.emitEvent({ type: "agent_end" });
    return true;
  }

  private emitCachedTurnDiffs() {
    const base = this.activeTurnDiffs.length > 0 ? this.activeTurnDiffs : this.activeToolDiffs;
    // 自算兜底由磁盘真实内容算出，反向应用必然成功；provider 的累计快照可能因
    // 上下文过期而 apply 不上。同一文件以兜底为准，其余仍用 provider 数据。
    const diffs = this.toolFileDiffFallback.mergeWithProviderDiffs(base);
    if (diffs.length === 0) {
      // 没有待发的差异，但也要把兜底缓存清掉，避免下轮沿用上轮的 baseline。
      this.toolFileDiffFallback.reset();
      return;
    }
    this.emitEvent({ type: "diff_update", diffs });
    this.activeTurnDiffs = [];
    this.activeToolDiffs = [];
    this.activeTurnDiffsAuthoritative = true;
    // 兜底在 tool_end 立即发出过；turn 结束时清空缓存，避免下轮误用上一轮的快照。
    this.toolFileDiffFallback.reset();
  }

  private completePendingUIRequest(requestId: string, turnRevision = this.turnRevision) {
    if (this.turnRevision !== turnRevision) return;
    this.pendingUIRequests.delete(requestId);
    if (this.pendingUIRequests.size === 0 && this.idleObservedWhileWaitingForUI) {
      this.scheduleIdleEnd();
    }
  }

  private cancelIdleTimer() {
    this.idleSettlementRevision += 1;
    const hadTimer = this.idleTimer !== null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return hadTimer;
  }

  private scheduleIdleEnd() {
    // 2.x 有明确的 session.execution.* 收尾信号；空闲 800ms 只代表当前 step
    // 暂未产出增量（工具执行/思考），提前收尾会断开 SSE、丢掉后续输出。
    if (this.protocol.executionLifecycle) return;
    this.cancelIdleTimer();
    if (!this.turnActive) return;
    if (this.pendingUIRequests.size > 0) {
      this.idleObservedWhileWaitingForUI = true;
      return;
    }
    this.idleObservedWhileWaitingForUI = false;
    const turnRevision = this.turnRevision;
    const settlementRevision = this.idleSettlementRevision;
    const userMessageId = this.activeOpenCodeUserMessageId;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.isCurrentIdleSettlement(turnRevision, settlementRevision)) return;
      this.idleSettlementInFlight = true;
      void this.finishIdleTurn(turnRevision, settlementRevision, userMessageId)
        .finally(() => {
          if (this.idleSettlementRevision === settlementRevision) this.idleSettlementInFlight = false;
        });
    }, 800);
  }

  private isCurrentIdleSettlement(turnRevision: number, settlementRevision: number) {
    return this.isCurrentTurn(turnRevision) && this.idleSettlementRevision === settlementRevision;
  }

  private async finishIdleTurn(
    turnRevision: number,
    settlementRevision: number,
    userMessageId: string | null,
  ) {
    await this.fetchTurnDiff(userMessageId, turnRevision, settlementRevision);
    if (!this.isCurrentIdleSettlement(turnRevision, settlementRevision)) return;
    if (this.streamedContent) {
      this.finishTurn(turnRevision);
    } else {
      // Fallback: fetch final message via REST (for older opencode versions)
      await this.fetchAssistantMessage(turnRevision, settlementRevision);
    }
  }

  private captureTurnSummaryDiffs(value: unknown, preferredMessageId?: string | null) {
    if (!Array.isArray(value)) return false;
    const messageIds = new Set(this.activeOpenCodeUserMessageIds);
    if (preferredMessageId) messageIds.add(preferredMessageId);
    let foundSummary = false;
    for (const rawMessage of value) {
      const message = asRecord(rawMessage);
      const info = asRecord(message.info);
      const messageId = typeof info.id === "string" ? info.id : "";
      if (!messageId || info.role !== "user" || !messageIds.has(messageId)) continue;
      const summaryDiff = normalizeOpenCodeSessionDiffResult(asRecord(info.summary).diffs);
      if (!summaryDiff.recognized) continue;
      foundSummary = true;
      this.activeOpenCodeUserMessageIds.add(messageId);
      this.activeTurnDiffByMessageId.set(messageId, summaryDiff.diffs);
    }
    if (foundSummary) {
      this.activeTurnDiffs = this.mergeTurnDiffs();
      this.activeTurnDiffsAuthoritative = true;
    }
    return foundSummary;
  }

  private async fetchTurnDiff(
    userMessageId: string | null,
    turnRevision: number,
    settlementRevision = this.idleSettlementRevision,
  ) {
    if (!this.isCurrentIdleSettlement(turnRevision, settlementRevision)) return;
    if (this.activeTurnDiffsAuthoritative) {
      this.emitCachedTurnDiffs();
      return;
    }
    if (!this.sessionId || !userMessageId) return;
    try {
      const result = await this.httpGet(
        this.protocol.diffPaths(this.sessionId, userMessageId),
        2000,
      );
      if (!this.isCurrentIdleSettlement(turnRevision, settlementRevision)) return;
      const normalized = normalizeOpenCodeSessionDiffResult(result);
      if (normalized.recognized && normalized.diffs.length > 0) {
        this.activeTurnDiffs = normalized.diffs;
        this.activeTurnDiffsAuthoritative = true;
        this.emitCachedTurnDiffs();
        return;
      }
      if (this.activeTurnDiffs.length > 0 || this.activeToolDiffs.length > 0) {
        // OpenCode 1.18 在 summary 计算完成前也返回 []；已有非空 SSE
        // 快照比这个暧昧空值更可靠。
        this.emitCachedTurnDiffs();
        return;
      }
      if (!normalized.recognized) return;

      // 空的 message-scoped diff 既可能表示确实没有改动，也可能只是
      // summary 尚未写回。再读取一次消息列表，从已持久化的 user summary
      // 获取权威补丁，避免在 SSE 顺序稍晚时过早结束并丢失 diff。
      const messages = this.protocol.normalizeMessages(unwrapList(await this.httpGet(
        this.protocol.messagesPaths(this.sessionId),
        2000,
      )));
      if (!this.isCurrentIdleSettlement(turnRevision, settlementRevision)) return;
      if (this.captureTurnSummaryDiffs(messages, userMessageId)) {
        this.emitCachedTurnDiffs();
      }
    } catch {
      // OpenCode 旧版本没有 message-scoped diff endpoint；使用此前非空
      // session.diff SSE 的快照，不能因 REST 获取失败丢弃正常回复。
      if (this.isCurrentIdleSettlement(turnRevision, settlementRevision)) {
        this.emitCachedTurnDiffs();
      }
    }
  }

  /** Fetch the latest assistant message content via REST after session.idle */
  private async fetchAssistantMessage(
    turnRevision = this.turnRevision,
    settlementRevision?: number,
  ) {
    const isCurrent = () => settlementRevision === undefined
      ? this.isCurrentTurn(turnRevision)
      : this.isCurrentIdleSettlement(turnRevision, settlementRevision);
    if (!isCurrent()) return;
    if (!this.sessionId) {
      this.finishTurn(turnRevision);
      return;
    }

    try {
      const messages = this.protocol.normalizeMessages(
        unwrapList(await this.httpGet(this.protocol.messagesPaths(this.sessionId))),
      );
      if (!isCurrent()) return;
      {
        const records = messages.map((message) => asRecord(message));
        // A summary assistant message is the persisted result of compaction,
        // not the response that should be copied into the chat bubble. Older
        // OpenCode versions may not stream the final message.updated event, so
        // recognize and settle it here as a fallback.
        const summaryIndex = records.findLastIndex((message) => (
          asRecord(message.info).role === "assistant" && asRecord(message.info).summary === true
        ));
        const summaryMsg = summaryIndex >= 0 ? records[summaryIndex] : undefined;
        const summaryInfo = asRecord(summaryMsg?.info);
        if (summaryMsg) {
          const summaryId = this.normalizeCompactionMessageId(summaryInfo.id);
          const parentId = this.normalizeCompactionMessageId(summaryInfo.parentID);
          const compactionId = this.getCompactionEventId(summaryId, parentId);
          this.rememberCompactionMessage(summaryId, compactionId);
          this.rememberCompactionMessage(parentId, compactionId);
          this.emitCompactionStarted(compactionId);
          this.emitCompactionFinished(compactionId, summaryInfo.error ? "interrupted" : "completed", summaryInfo.error);
        } else if (this.activeCompactionId) {
          // session.idle is authoritative when the native summary event was
          // lost; do not leave the renderer in an endless "压缩中" state.
          this.emitCompactionFinished(this.activeCompactionId);
        }

        // Find the last non-summary assistant message after the summary. A
        // pre-compaction response must not be replayed merely because the
        // summary is the latest assistant message.
        const visibleAssistantCandidates = summaryIndex >= 0
          ? records.slice(summaryIndex + 1)
          : records;
        const assistantMsg = [...visibleAssistantCandidates]
          .reverse()
          .find((message) => {
            const info = asRecord(message.info);
            return info.role === "assistant" && info.summary !== true;
          });
        this.recordAssistantMessageId(asRecord(assistantMsg?.info).id);
        const assistantParts = Array.isArray(assistantMsg?.parts) ? assistantMsg.parts : [];
        if (assistantParts.length > 0) {
          for (const rawPart of assistantParts) {
            const part = asRecord(rawPart);
            if (part.type === "text" && typeof part.text === "string") {
              this.emitEvent({ type: "stream_delta", delta: part.text });
            } else if (part.type === "thinking" && typeof part.text === "string") {
              this.emitEvent({ type: "thinking_delta", delta: part.text });
              this.emitEvent({ type: "thinking_end" });
            }
          }
        } else if (asRecord(assistantMsg?.info).error) {
          // Message completed with error
          const error = asRecord(asRecord(assistantMsg?.info).error);
          const errorData = asRecord(error.data);
          const errMsg =
            typeof errorData.message === "string" ? errorData.message :
            typeof error.message === "string" ? error.message :
            "请求失败";
          this.emitEvent({ type: "stream_delta", delta: `\n\n错误: ${errMsg}` });
        } else if (!summaryMsg) {
          this.emitEvent({ type: "stream_delta", delta: "\n\n(无响应内容)" });
        }
      }
    } catch (e) {
      if (!isCurrent()) return;
      this.emitEvent({ type: "stream_delta", delta: `\n\n获取响应失败: ${e}` });
    }

    if (!isCurrent()) return;
    this.finishTurn(turnRevision);
  }

  private stopSSEListener() {
    this.cancelIdleTimer();
    const request = this.eventSource;
    this.eventSource = null;
    request?.destroy();
  }

  /** Abort the current response */
  async abort() {
    // 重载期间还没有发出 prompt，不能让一次迟到的重载成功把已取消的消息发送出去。
    if (this.pendingThresholdReload) {
      this.pendingThresholdReload.abort();
      this.emitEvent({ type: "aborted" });
      return;
    }
    const turnRevision = this.turnRevision;
    let errorMessage = "";
    if (this.sessionId) {
      try {
        // 2.x 没有 abort，只有 POST /api/session/:id/interrupt。停止按钮的
        // 反馈不该被卡住的 interrupt 请求拖到 30s，5s 足够本地服务应答。
        await this.httpPost(this.protocol.abortPaths(this.sessionId), {}, 5000);
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    }
    // A slow abort reply must never settle a newer turn that started after an
    // independent disconnect/error already completed this one.
    if (turnRevision !== this.turnRevision) return;
    this.emitCachedTurnDiffs();
    this.turnRevision += 1;
    this.clearTurnRuntime();
    this.emitEvent({ type: "aborted", detail: errorMessage || undefined });
  }

  async forkSession(target: AgentForkTarget): Promise<AgentForkResult> {
    const sourceSessionId = target.sourceSessionFilePath || this.sessionId;
    if (!sourceSessionId) {
      return {
        supported: true,
        success: false,
        reason: "OpenCode source session is unavailable",
      };
    }

    if (!target.targetTurnId && (target.rollbackUserMessageCount || 0) > 0) {
      return {
        supported: true,
        success: false,
        reason: "OpenCode native message id is unavailable for this historical turn",
      };
    }

    try {
      // 2.x 的 fork 载荷是 { before: messageId }，1.x 是 { messageID }。
      const body = target.targetTurnId
        ? this.protocol.forkBody(target.targetTurnId)
        : {};
      const result = asRecord(unwrapData(await this.httpPost(this.protocol.forkPaths(sourceSessionId), body)));
      const forkedSessionId = typeof result.id === "string" ? result.id : "";
      if (!forkedSessionId) {
        return {
          supported: true,
          success: false,
          reason: "OpenCode did not return a forked session id",
        };
      }

      return {
        supported: true,
        success: true,
        sessionFilePath: forkedSessionId,
        nativeEntryId: target.targetTurnId,
      };
    } catch (error) {
      return {
        supported: true,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Get available models from providers */
  async getModels(): Promise<AgentModel[]> {
    if (this.models.length > 0) return this.models;
    if (this.modelsRequest) return this.modelsRequest;
    const generation = this.modelsGeneration;
    let request: Promise<AgentModel[]>;
    request = this.fetchModels(generation).finally(() => {
      if (this.modelsRequest === request) this.modelsRequest = null;
    });
    this.modelsRequest = request;
    return request;
  }

  private async fetchModels(generation: number): Promise<AgentModel[]> {
    this.modelVariants.clear();
    this.actionKeys.clear();
    try {
      const payload = unwrapData(await this.httpGet(this.protocol.modelsPaths()));
      const result = asRecord(payload);
      if (Array.isArray(payload)) {
        const flatModels: AgentModel[] = [];
        for (const rawModel of payload) {
          const model = asRecord(rawModel);
          if (model.enabled === false) continue;
          const modelId = model.modelID ?? model.id;
          const providerId = model.providerID ?? model.provider;
          if (modelId === undefined || modelId === null || providerId === undefined || providerId === null) continue;
          const variants = Array.isArray(model.variants)
            ? model.variants.flatMap((variant) => {
              // 2.x 的 Model.Variant 是对象（{ id, settings? }），不是字符串。
              if (typeof variant === "string") return [variant];
              const variantId = asRecord(variant).id;
              return typeof variantId === "string" && variantId ? [variantId] : [];
            })
            : getModelVariants(model);
          this.modelVariants.set(`${String(providerId)}:${String(modelId)}`, variants);
          const thinkingLevels = normalizeOpenCodeThinkingLevels(variants);
          const capabilities = asRecord(model.capabilities);
          const input = capabilities.input;
          const compatibility = asRecord(model.compatibility);
          flatModels.push({
            id: String(modelId),
            name: String(model.name || modelId),
            provider: String(providerId),
            reasoning: capabilities.reasoning === true
              || model.reasoning === true
              || typeof compatibility.reasoningField === "string"
              || thinkingLevels.some((level) => level !== "off"),
            contextWindow: getOpenCodeContextWindow(model),
            supportsImages: Array.isArray(input) ? input.includes("image") : modelSupportsImages(model),
            supportedThinkingLevels: thinkingLevels,
          });
        }
        if (flatModels.length > 0) {
          if (generation === this.modelsGeneration) this.models = flatModels;
          return this.models;
        }
      }
      if (Array.isArray(result.providers)) {
        const models: AgentModel[] = [];
        for (const rawProvider of result.providers) {
          const provider = asRecord(rawProvider);
          const providerIdValue = provider.id || provider.name;
          if (providerIdValue === undefined || providerIdValue === null) continue;
          const providerId = String(providerIdValue);
          if (
            providerId.startsWith(HPP_OPENCODE_COMPACTION_PROVIDER)
            && String(provider.name || "") === HPP_OPENCODE_COMPACTION_PROVIDER_NAME
          ) continue;
          if (Array.isArray(provider.models)) {
            for (const rawModel of provider.models) {
              const model = asRecord(rawModel);
              const modelId = model.id || model.name;
              if (modelId === undefined || modelId === null) continue;
              const normalizedModelId = String(modelId);
              const variants = getModelVariants(model);
              this.modelVariants.set(`${providerId}:${normalizedModelId}`, variants);
              models.push({
                id: normalizedModelId,
                name: String(model.name || model.id || modelId),
                provider: providerId,
                reasoning: modelSupportsReasoning(model),
                contextWindow: getOpenCodeContextWindow(model),
                supportsImages: modelSupportsImages(model),
                supportedThinkingLevels: normalizeOpenCodeThinkingLevels(variants),
              });
            }
          } else if (isRecord(provider.models)) {
            // models may be a record: { modelId: modelInfo }
            for (const [modelId, modelInfo] of Object.entries(provider.models)) {
              const model = asRecord(modelInfo);
              const variants = getModelVariants(modelInfo);
              this.modelVariants.set(`${providerId}:${modelId}`, variants);
              models.push({
                id: modelId,
                name: typeof model.name === "string" ? model.name : modelId,
                provider: providerId,
                reasoning: modelSupportsReasoning(modelInfo),
                contextWindow: getOpenCodeContextWindow(modelInfo),
                supportsImages: modelSupportsImages(modelInfo),
                supportedThinkingLevels: normalizeOpenCodeThinkingLevels(variants),
              });
            }
          } else {
            const defaults = asRecord(result.default);
            const defaultModel = defaults[providerId];
            if (defaultModel === undefined || defaultModel === null) continue;
            models.push({
              id: String(defaultModel),
              name: String(defaultModel),
              provider: providerId,
              reasoning: false,
              contextWindow: undefined,
              supportsImages: false,
            });
          }
        }
        if (models.length > 0) {
          if (generation === this.modelsGeneration) this.models = models;
          return this.models;
        }
      }
    } catch (e) {
      console.error("[opencode] getModels failed:", e);
    }

    return this.models;
  }

  /** 目录里查某个模型的上下文窗口；没加载过就是没数据。 */
  private lookupContextWindow(provider?: string | null, modelId?: string | null): number | undefined {
    if (!provider || !modelId) return undefined;
    const model = this.models.find((item) => item.provider === provider && item.id === modelId);
    const value = Number(model?.contextWindow);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }

  /**
   * 解析「这次请求的上下文窗口」。
   *
   * Hpp 的自动压缩要靠 usedTokens / contextWindow 算比例，而 OpenCode 的
   * 用量事件（1.x 的 part.tokens、2.x 的 step.ended）都不带窗口，只能自己补。
   * 依次尝试：显式设置过的模型 → 最近一条 assistant 消息上报的模型。
   * 都没有就顺手补一次目录（不阻塞上报），下一次事件就能算出来。
   */
  private resolveContextWindow(): number | undefined {
    return this.lookupContextWindow(this.currentProviderId, this.currentModelId)
      ?? this.lookupContextWindow(this.activeResponseModel?.provider, this.activeResponseModel?.id)
      ?? this.refreshModelsForContextWindow();
  }

  private refreshModelsForContextWindow(): undefined {
    // 没有运行时就没有可问的服务端（离线断言/测试里也会走这个分支）。
    if (!this.process) return undefined;
    if (this.models.length === 0) {
      // 目录还没加载：补一次，下一次用量就能带上窗口。
      if (!this.modelsRequest) void this.getModels().catch(() => undefined);
      return undefined;
    }
    // 目录有了却找不到这个模型：窗口彻底无从得知，留一条日志，
    // 免得以后又出现「用量在涨、压缩永远不触发」却查不到原因。
    if (!this.warnedMissingContextWindow) {
      this.warnedMissingContextWindow = true;
      console.warn(
        "[opencode] 模型目录中找不到当前模型的上下文窗口，智能压缩阈值无法判定:",
        this.currentProviderId,
        this.currentModelId,
        this.activeResponseModel,
      );
    }
    return undefined;
  }

  /** 记录 assistant 消息上报的模型（1.x 的 info、2.x step.started 翻译后都走这里）。 */
  private rememberResponseModel(info: UnknownRecord): void {
    const provider = typeof info.providerID === "string"
      ? info.providerID
      : typeof info.provider === "string"
        ? info.provider
        : "";
    const id = typeof info.modelID === "string"
      ? info.modelID
      : typeof info.model === "string"
        ? info.model
        : "";
    if (!provider || !id) return;
    if (this.activeResponseModel?.provider === provider && this.activeResponseModel.id === id) return;
    this.activeResponseModel = { provider, id };
  }

  /**
   * 等一次压缩收尾（session.compaction.ended / failed）。
   * 超时不算异常：压缩可能仍在服务端跑，只是这次没等到回执。
   */
  private waitCompactionSettled(timeoutMs: number): Promise<string | undefined> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (error?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.compactionSettle === finish) this.compactionSettle = null;
        resolve(error);
      };
      const timer = setTimeout(() => finish("压缩超时：OpenCode 未在预期时间内返回结果"), timeoutMs);
      this.compactionSettle = finish;
    });
  }

  /** 唤醒压缩等待。 */
  private settleCompaction(detail?: string): void {
    this.compactionSettle?.(detail);
  }

  /** Set model for the session - stored and applied per-message */
  async setModel(provider: string, modelId: string) {
    const modelChanged = this.currentModelId !== modelId || this.currentProviderId !== provider;
    this.currentModelId = modelId;
    this.currentProviderId = provider;
    if (
      modelChanged
      && this.process
      && this.compactionConfig.thinkingLevel !== "inherit"
    ) {
      await this.restartRuntimeForCompaction();
    }
    this.emitEvent({ type: "model_changed", model: { id: modelId, provider } });
  }

  /**
   * 手动/自动压缩。
   *
   * 1.x 的 summarize 是同步的：HTTP 返回即压缩完成。
   * 2.x 的 /compact 只是「受理」（durably admit），真正执行是一次独立
   * execution，结束信号（session.compaction.ended / failed）只走 SSE。
   * 而 Hpp 的 SSE 是随回合开关的 —— 空闲时早就断了，所以必须在这里自己
   * 开一条流并等它收尾，否则：请求发出去了、压缩也真跑了，但 Hpp 永远
   * 收不到结束事件，那条「压缩中」分隔线就一直挂着，看起来像「没用」。
   */
  async compact(): Promise<void> {
    if (!this.process || !this.sessionId) throw new Error("OpenCode is not running");
    if (!this.isIdle()) throw new Error("SESSION_BUSY");
    const compactionId = `opencode-compact-${Date.now()}`;

    if (this.protocol.id !== "v2") {
      this.emitCompactionStarted(compactionId);
      try {
        await this.httpPost(
          this.protocol.summarizePaths(this.sessionId),
          this.protocol.summarizeBody(this.currentProviderId, this.currentModelId),
          180_000,
        );
      } catch (error) {
        this.emitCompactionFinished(
          compactionId,
          "failed",
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      this.emitCompactionFinished(compactionId);
      return;
    }

    // 先把等待挂上：事件可能在 POST 的响应回来之前就到达。
    const settled = this.waitCompactionSettled(175_000);
    try {
      let monitored = true;
      try {
        await this.startSSEListener();
      } catch (error) {
        // 连不上事件流也要把压缩请求发出去：压缩本身是有用的，
        // 只是这次拿不到进度。退化成「受理即完成」，别让分隔线空转。
        monitored = false;
        console.warn("[opencode] compaction event stream unavailable:", error);
      }
      const response = await this.httpPost(
        this.protocol.summarizePaths(this.sessionId),
        this.protocol.summarizeBody(this.currentProviderId, this.currentModelId),
        180_000,
      );
      // POST 返回的就是这条压缩消息本身（{ data: { id, type: "compaction" } }），
      // 用它当分隔线 id，SSE 之后的事件就能接着同一个 id 收尾。
      const responseId = this.normalizeCompactionMessageId(asRecord(asRecord(response).data).id);
      const dividerId = responseId || compactionId;
      this.emitCompactionStarted(dividerId);
      if (!monitored) {
        this.settleCompaction("未建立事件流，无法跟踪压缩进度");
        this.emitCompactionFinished(dividerId);
        return;
      }
      const failure = await settled;
      // 超时/异常不能当成功：交给下面的 catch 补一条真实的失败终态。
      // 否则「压缩中」永远收不掉，主进程也会一直把这个会话的用量读数当成压缩期数据忽略。
      if (failure) throw new Error(failure);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 让等待立刻结束：否则那个 175s 的兜底定时器会一直挂着，
      // 期间万一来个别的压缩事件还会去唤醒一个已经没人等的 Promise。
      this.settleCompaction(message);
      this.emitCompactionFinished(this.activeCompactionId || compactionId, "failed", message);
      throw error;
    } finally {
      // 压缩是独立 execution，跑完（或失败/超时）就把流关掉，恢复「空闲」。
      this.stopSSEListener();
    }
  }

  async setCompactionConfig(value: AgentCompactionConfig): Promise<void> {
    const normalized = normalizeAgentCompactionConfig(value);
    const previousSignature = this.getCompactionSignature(this.compactionConfig);
    this.compactionConfig = normalized;
    if (this.process && this.getCompactionSignature(normalized) !== previousSignature) {
      await this.restartRuntimeForCompaction();
    }
  }

  /** Set the OpenCode model variant used by subsequent prompts. */
  async setThinkingLevel(level: string) {
    const variants = this.modelVariants.get(`${this.currentProviderId}:${this.currentModelId}`) || [];
    const variant = selectThinkingVariant(level, variants);
    if (!variant) throw new Error("UNSUPPORTED_THINKING_LEVEL");
    const effectiveLevel = normalizeOpenCodeThinkingLevel(variant);
    this.currentThinkingLevel = effectiveLevel;
    this.emitEvent({ type: "thinking_level_changed", level: effectiveLevel });
  }

  async sendUIResponse(response: AgentUIResponse): Promise<void> {
    await this.respondToUIRequest(response);
  }

  /** For OpenCode, the session ID serves as the session file path equivalent */
  get sessionFilePath(): string | null { return this.sessionId; }

  /** Dispose and clean up */
  async dispose() {
    this.pendingThresholdReload?.abort();
    this.cancelIdleTimer();
    this.stopSSEListener();
    this.eventBuffer.flush();
    await this.killProcess();
  }

  private async killProcess() {
    const childProcess = this.process;
    this.process = null;
    childProcess?.stdin?.end();
    if (!this.finishTurn()) {
      this.turnRevision += 1;
      this.clearTurnRuntime();
    }
    this.sessionId = null;
    this.resetSessionRuntimeSync();
    this.activeCompactionSignature = "";
    // 运行时要没了：还在等压缩结果的调用方不能干等到超时。
    this.compactionInFlight = false;
    this.warnedMissingContextWindow = false;
    this.settleCompaction("OpenCode 运行时已重启，压缩被中断");
    this.models = [];
    this.modelsRequest = null;
    this.modelsGeneration += 1;
    this.activeResponseModel = null;
    this.modelVariants.clear();
    if (childProcess) await this.killProcessTree(childProcess);
    const runtimeConfigPath = this.runtimeConfigPath;
    this.runtimeConfigPath = null;
    this.openCodeConfigSource = undefined;
    if (runtimeConfigPath) await rm(runtimeConfigPath, { force: true }).catch(() => undefined);
  }

  private getCompactionSignature(config: AgentCompactionConfig): string {
    const pinnedCurrentModel = config.thinkingLevel !== "inherit"
      ? { provider: this.currentProviderId, id: this.currentModelId }
      : null;
    return JSON.stringify({ config, pinnedCurrentModel, threshold: this.thresholdPercent });
  }

  private async restartRuntimeForCompaction(): Promise<void> {
    if (!this.process || !this.projectPath) return;
    if (!this.isRuntimeIdle()) throw new Error("OpenCode 会话正在运行，无法立即重载上下文压缩设置");
    // 2.x 的 POST /api/location/reload 会原地重建配置，改压缩模型/思考等级
    // 不必杀掉 serve 再冷启动；只有 1.x（无该端点）或热重载失败时才重启。
    if (await this.reloadRuntimeConfig()) return;
    if (this.pendingThresholdReload?.signal.aborted) throw new Error("已取消本次发送");
    const sessionId = this.sessionId || undefined;
    try {
      await this.init(this.projectPath, sessionId, {
        hostSystemPrompt: this.hostSystemPrompt,
        compaction: this.compactionConfig,
      });
    } catch (error) {
      // 冷启动失败也可能发生在 verifySession 之前，此时 killProcess 已清空 ID。
      if (sessionId && !this.sessionId) this.sessionId = sessionId;
      throw error;
    }
    await this.getModels();
  }

  /**
   * 把新的 runtime config 写盘后让 OpenCode 热重载，成功返回 true。
   * 端点缺失（1.x）或服务端拒绝时返回 false，由调用方回退到进程重启。
   */
  private async reloadRuntimeConfig(): Promise<boolean> {
    const paths = this.protocol.reloadPaths();
    if (!paths) return false;
    const startedAt = Date.now();
    try {
      // 与重启路径保持一致：用户可能在 HPP 外改过 opencode.json，
      // 热重载前重新读取，否则新加的 provider 要等下次完整重启才生效。
      this.openCodeConfigSource = readOpenCodeConfigContent();
      await this.writeRuntimeConfig();
      await this.httpSend("POST", paths);
    } catch (error) {
      console.warn("[opencode] config reload failed, restarting runtime:", error);
      return false;
    }
    // reload 会重建 location，会话级 agent/model/instructions 需要重新下发。
    this.resetSessionRuntimeSync();
    this.activeCompactionSignature = this.getCompactionSignature(this.compactionConfig);
    console.log(`[opencode] config reloaded in ${Date.now() - startedAt}ms`);
    return true;
  }

  private async writeRuntimeConfig(): Promise<void> {
    if (!this.runtimeConfigPath) return;
    const content = buildOpenCodeConfigContent(
      this.openCodeConfigSource,
      this.compactionConfig,
      this.currentProviderId && this.currentModelId
        ? { provider: this.currentProviderId, id: this.currentModelId }
        : null,
      this.protocol.id,
      this.compactionMode && this.thresholdPercent !== undefined
        ? { mode: this.compactionMode, percent: this.thresholdPercent }
        : undefined,
    );
    await writeFile(this.runtimeConfigPath, `${content}\n`, "utf8");
  }

  private async killProcessTree(childProcess: ChildProcess) {
    if (process.platform !== "win32" || !childProcess.pid) {
      childProcess.kill("SIGKILL");
      return;
    }
    await new Promise<void>((resolve) => {
      // taskkill 自己也可能挂住；5s 后无论如何继续，避免阻塞重启流程。
      execFile("taskkill", ["/pid", String(childProcess.pid), "/t", "/f"], { windowsHide: true, timeout: 5000 }, () => resolve());
    });
  }

  // ---- HTTP helpers ----

  /**
   * 协议路径可以是候选列表：V2 优先 `/api/...`，个别端点未按 spec 落地时回退到
   * V1 路径。只有 404/405 才继续尝试下一个候选，其它错误直接上抛。
   */
  private async httpGet(paths: string | string[], timeoutMs = 10000): Promise<unknown> {
    const candidates = Array.isArray(paths) ? paths : [paths];
    let lastError: unknown = new Error("OpenCode GET failed");
    for (let index = 0; index < candidates.length; index += 1) {
      const path = candidates[index];
      try {
        return await this.httpGetOnce(path, timeoutMs);
      } catch (error) {
        lastError = error;
        if (index >= candidates.length - 1 || !isMissingEndpointError(error)) break;
      }
    }
    throw lastError;
  }

  /** 2.x 的 server 认证头；1.x 没有该机制，带上也无害。 */
  private authHeaders(): Record<string, string> {
    const password = String(this.serverPassword || "");
    if (!password) return {};
    return {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    };
  }

  private httpGetOnce(path: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        `http://${this.host}:${this.port}${path}`,
        { timeout: timeoutMs, headers: this.authHeaders() },
        (res) => {
          // 不设编码时每个 chunk 会各自 Buffer.toString()，UTF-8 多字节字符
          // 恰好跨 chunk 边界时会被截成乱码（中文模型名/回复内容都会中招）。
          res.setEncoding("utf-8");
          let body = "";
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => {
            const statusCode = res.statusCode || 0;
            if (statusCode < 200 || statusCode >= 300) {
              reject(createHttpError("GET", path, statusCode, body));
              return;
            }
            resolve(parseHttpBody(body));
          });
        }
      );
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    });
  }

  private async httpPost(paths: string | string[], data: unknown, timeoutMs = 30000): Promise<unknown> {
    return this.httpSend("POST", paths, data, timeoutMs);
  }

  private async httpDelete(paths: string | string[], data?: unknown, timeoutMs = 30000): Promise<unknown> {
    return this.httpSend("DELETE", paths, data, timeoutMs);
  }

  private async httpPut(paths: string | string[], data?: unknown, timeoutMs = 30000): Promise<unknown> {
    return this.httpSend("PUT", paths, data, timeoutMs);
  }

  private async httpSend(
    method: HttpMethod,
    paths: string | string[],
    data?: unknown,
    timeoutMs = 30000,
  ): Promise<unknown> {
    const candidates = Array.isArray(paths) ? paths : [paths];
    let lastError: unknown = new Error(`OpenCode ${method} failed`);
    for (let index = 0; index < candidates.length; index += 1) {
      const path = candidates[index];
      try {
        return await this.httpSendOnce(method, path, data, timeoutMs);
      } catch (error) {
        lastError = error;
        if (index >= candidates.length - 1 || !isMissingEndpointError(error)) break;
      }
    }
    throw lastError;
  }

  private httpSendOnce(
    method: HttpMethod,
    path: string,
    data?: unknown,
    timeoutMs = 30000,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const hasBody = data !== undefined;
      const body = hasBody ? JSON.stringify(data) : "";
      const req = http.request(
        `http://${this.host}:${this.port}${path}`,
        {
          method,
          headers: {
            ...(hasBody
              ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
              : {}),
            ...this.authHeaders(),
          },
          timeout: timeoutMs,
        },
        (res) => {
          // 同 httpGetOnce：先锁定 UTF-8，避免多字节字符被 chunk 边界截坏。
          res.setEncoding("utf-8");
          let resBody = "";
          res.on("data", (chunk: string) => (resBody += chunk));
          res.on("end", () => {
            const statusCode = res.statusCode || 0;
            if (statusCode < 200 || statusCode >= 300) {
              reject(createHttpError(method, path, statusCode, resBody));
              return;
            }
            resolve(parseHttpBody(resBody));
          });
        }
      );
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
      if (hasBody) req.write(body);
      req.end();
    });
  }

  private emitEvent(data: unknown) {
    this.eventBuffer.send(data);
  }

  private failActiveTurn(title: string, detail: string) {
    const turnRevision = this.turnRevision;
    this.emitEvent({
      type: "process_event",
      entryType: "error",
      title,
      detail,
      state: "error",
    });
    if (!this.finishTurn(turnRevision)) this.clearTurnRuntime();
  }

  private async respondToUIRequest(response: AgentUIResponse) {
    const requestId = typeof response.id === "string"
      ? response.id
      : typeof response.requestId === "string"
        ? response.requestId
        : "";
    if (!requestId) throw new Error("OpenCode UI response is missing request id");
    const pending = this.pendingUIRequests.get(requestId);
    if (!pending) throw new Error(`Unknown OpenCode UI request: ${requestId}`);
    const kind = pending.kind;
    const turnRevision = this.turnRevision;

    // 2.x 的回复路由挂在 session 下，需要请求所属会话；子 Agent 的交互用事件里的
    // sessionID，普通交互回落到当前会话。
    const requestSessionId = pending.sessionId || this.sessionId || "";
    if (kind === "permission") {
      await this.httpPost(
        this.protocol.permissionReplyPaths(requestSessionId, requestId),
        this.protocol.permissionReplyBody(getPermissionReply(response)),
      );
    } else if (response.cancelled === true) {
      // 2.x 取消问卷是 DELETE /form/:id，1.x 是 POST /question/:id/reject。
      const reject = this.protocol.questionRejectRequest(requestSessionId, requestId);
      await this.httpSend(reject.method, reject.paths, reject.data);
    } else {
      const rawAnswers = Array.isArray(response.answers) ? response.answers : [];
      const answers = rawAnswers.length > 0
        ? rawAnswers.map(getUIAnswerValues)
        : [[String(response.text || response.value || "")].filter(Boolean)];
      await this.httpPost(
        this.protocol.questionReplyPaths(requestSessionId, requestId),
        this.protocol.questionReplyBody(requestSessionId, requestId, answers),
      );
    }
    this.completePendingUIRequest(requestId, turnRevision);
  }

  /**
   * 引导消息真正被处理的时刻：1.x 看 parentID 指向该 user 消息的新 assistant
   * 消息，2.x 看 session.inbox.delivered（inboxID 就是该 user 消息 id）。
   * 两者都在「已入队」之后，因此可以用来移动引导气泡。
   */
  private confirmGuidanceDelivered() {
    if (!this.guidanceUserMessageId) return;
    this.activeOpenCodeUserMessageIds.add(this.guidanceUserMessageId);
    this.activeOpenCodeUserMessageId = this.guidanceUserMessageId;
    this.guidancePendingResponse = false;
    this.guidanceUserMessageId = null;
    this.emitEvent({ type: "guidance_response_started" });
  }

  // step part 的 tokens（input/output/reasoning/cache）随流式输出可能多次更新，
  // 只在差值为正时上报，渲染端按回合累加即为全部调用的总消耗。
  //
  // `fromCompaction` 标记摘要（压缩）请求自己的用量：它照常计入 Token 统计，
  // 但上层不能把它当成「当前上下文占用」——摘要请求的输入是压缩前的整段历史，
  // 拿它刷新上下文圆环会让人误以为压缩没生效。
  private emitPartTokenUsageDelta(part: UnknownRecord, fromCompaction = false) {
    const partId = typeof part.id === "string" ? part.id : "";
    if (!partId) return;
    const tokens = asRecord(part.tokens);
    // tokens.input 不含缓存部分，缓存命中/写入的输入一并计入总消耗；
    // 缓存命中单独记 cacheInput（写入不算命中）。
    const cache = asRecord(tokens.cache);
    const cacheRead = Number(cache.read) || 0;
    const cacheWrite = Number(cache.write) || 0;
    const input = (Number(tokens.input) || 0) + cacheRead + cacheWrite;
    const output = Number(tokens.output) || 0;
    if (input <= 0 && output <= 0) return;
    const previous = this.partTokenUsage.get(partId) || { input: 0, output: 0, cacheInput: 0 };
    const deltaInput = input - previous.input;
    const deltaOutput = output - previous.output;
    const deltaCacheInput = cacheRead - previous.cacheInput;
    if (deltaInput <= 0 && deltaOutput <= 0) return;
    this.partTokenUsage.set(partId, { input, output, cacheInput: cacheRead });
    // 1.x 的 part.tokens 同样没有窗口：不补这一份，主进程的压缩控制器
    // 就没有分母，阈值永远不会被判定为「到达」。
    const contextWindow = this.resolveContextWindow();
    this.emitEvent({
      type: "token_usage",
      inputTokens: Math.max(0, deltaInput),
      outputTokens: Math.max(0, deltaOutput),
      cacheInputTokens: Math.max(0, deltaCacheInput),
      // input 是该 part 当前请求的总上下文；上报它而不是 deltaInput，
      // 否则通用剩余上下文会随着每个 part 累加而失真。
      contextTokens: input,
      contextPrecision: "official",
      ...(contextWindow ? { contextWindow } : {}),
      ...(fromCompaction ? { compaction: true } : {}),
    });
  }

  private recordAssistantMessageId(value: unknown) {
    if (!this.activeClientMessageId || typeof value !== "string" || !value.startsWith("msg")) return;
    if (value === this.activeAssistantMessageId) return;
    this.activeAssistantMessageId = value;
    this.emitEvent({
      type: "turn_metadata",
      nativeTurnId: value,
      clientUserMessageId: this.activeClientMessageId,
    });
  }

  private rememberPartType(part: UnknownRecord) {
    const partId = typeof part.id === "string" ? part.id : "";
    const partType = typeof part.type === "string" ? part.type : "";
    if (partId && partType) this.partTypes.set(partId, partType);
  }

  private isReasoningPartType(value: unknown) {
    const normalized = normalizeEventName(value);
    return normalized === "reasoning" || normalized === "thinking";
  }

  private emitPartDelta(partType: unknown, delta: unknown, messageId?: unknown) {
    if (delta === undefined || delta === null || delta === "") return;
    // Summary text is an internal compaction artifact. OpenCode's delta event
    // does not carry `info.summary`, so filter by messageID before marking the
    // turn as having visible streamed content.
    if (this.isCompactionMessageId(messageId)) return;
    this.streamedContent = true;
    if (this.isReasoningPartType(partType)) {
      this.emitEvent({ type: "thinking_delta", delta: String(delta) });
      return;
    }
    this.emitEvent({ type: "stream_delta", delta: String(delta) });
  }

  private mergeTurnDiffs() {
    // 每条 user message 的 summary.diff 是一段独立的增量补丁。不能按文件
    // last-write-wins，也不能把两个完整 unified patch 拼成一个字符串：后者
    // 会丢失前一段改动，或让审核事务把多个文件头误判为不安全补丁。
    return [...this.activeOpenCodeUserMessageIds].flatMap((messageId) => (
      this.activeTurnDiffByMessageId.get(messageId) || []
    ));
  }

  private clearActiveTurn() {
    this.activeClientMessageId = null;
    this.activeOpenCodeUserMessageId = null;
    this.activeOpenCodeUserMessageIds.clear();
    this.activeTurnDiffByMessageId.clear();
    this.activeTurnDiffs = [];
    this.activeToolDiffs = [];
    this.activeTurnDiffsAuthoritative = false;
    this.idleSettlementInFlight = false;
    this.activeAssistantMessageId = null;
    this.partTypes.clear();
  }
}
