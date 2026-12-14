import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startOpenAIChatAdapter } from "./openai-anthropic-adapter.mjs";

// Claude Agent SDK 的 effort 只认 low/medium/high/xhigh/max（见 sdk.d.ts 的 EffortLevel）。
// Hpp 的档位表更宽（shared/models.ts 的 THINKING_LEVELS），因此不能直接按 SDK 白名单
// 过滤用户声明的档位：一旦声明的档位全被过滤掉，聊天处就只剩“关闭”，表现为
// 「配置了极高/最高，聊天处却只有关闭、打不开」。这里保留渠道里声明的档位，
// 只在真正请求 SDK 时映射到最接近的一档。
const SDK_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const HPP_TO_SDK_EFFORT = { minimal: "low", ultra: "max" };
const toSdkEffort = (level) => {
  const mapped = HPP_TO_SDK_EFFORT[level] || level;
  // 自定义档位名（配置里手输的任意字符串）按 medium 处理，避免 SDK 报错。
  return SDK_EFFORT_LEVELS.has(mapped) ? mapped : "medium";
};
const isClaudeThinkingLevel = (level) => typeof level === "string" && (level === "off" || level.trim().length > 0);
const DEFAULT_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];
const FORK_DESCRIPTOR_PREFIX = "hpp-claude-fork:v1:";

let sdk;
let projectPath = "";
let sessionFilePath = "";
let actualSessionId = "";
let isNewSession = true;
let deferredFork = null;
let activeProvider = null;
// 切模型只记录、不立即重建 query：切换瞬间不发任何请求（否则 CLI 会在
// setModel 里探测模型，渠道额度耗尽时直接报 Model switch failed）。
// 下一次发消息前才真正应用，失败也就报在聊天里。
let pendingModelRestart = false;
let currentModelId = "";
let thinkingLevel = "medium";
let permissionMode = "auto";
let planModeEnabled = false;
let hostSystemPrompt = "";
let activeQuery = null;
let activeQueryPermissionMode = null;
let compactionPercent;
let queryGeneration = 0;
let inputQueue = null;
let activePromptId = null;
// 手动压缩：Claude SDK 没有 compact 控制接口，只能把 `/compact` 当一条命令
// 推送；这里记住它的 uuid，好把 compact_boundary/结果收尾到同一个压缩事件上。
let manualCompactId = null;
let manualCompactSettle = null;
const finishManualCompaction = (phase = "completed", detail) => {
  if (!manualCompactId) return;
  const id = manualCompactId;
  manualCompactId = null;
  send({ type: "context_compaction", uuid: id, phase, ...(detail ? { detail } : {}) });
  // compact 命令要等压缩真正结束再回，否则宿主会提前把后端判为空闲、
  // 界面在摘要还在生成时就把“压缩中”收掉。
  const settle = manualCompactSettle;
  manualCompactSettle = null;
  settle?.(phase, detail);
};
let lastSettledPromptId = null;
// 恢复会话时 SDK 可能重放历史帧；记录历史消息 uuid，避免把旧的通知
// 误判成新的后台完成事件。
let historicalMessageIds = new Set();
let subagentPromptScopes = new Map();
let retiredSubagentKeys = new Set();
let subagentResultEmittedKeys = new Set();
let activeSDKCommandId = null;
// Claude Code treats streaming-input user messages as asynchronous commands.
// Keep their caller-provided UUIDs until command_lifecycle reports that each
// command has really started, which is the guidance response boundary.
let guidanceCommands = new Map();
let deferredSDKResult = null;
let accumulatedResultUsage = {};
let accumulatedResultCostUsd = 0;
let pendingPermissions = new Map();
let toolUses = new Map();
let subagentToolUseIds = new Set();
// 已经被判定「不是子 Agent」的后台任务（Bash / MCP / 工作流）。它们的 task_* 事件
// 之后还会来（尤其 TaskStop 之后的 task_notification），不记住就会漏进子 Agent 通道。
let nonAgentTaskIds = new Set();
let completedSubagentNotifications = new Map();
let streamBlockTypes = new Map();
let streamBlockToolIds = new Map();
let activeAdapter = null;
let activeAdapterKey = "";
let actionNames = new Set();

// Redact the API key from every outbound message, not only error text. The
// check runs on the serialized line so nested fields (text deltas, tool output)
// are covered too, including the JSON-escaped form of the key.
const redactOutbound = (text) => {
  const secret = activeProvider?.apiKey;
  if (!secret) return text;
  const escaped = JSON.stringify(secret).slice(1, -1);
  return text.split(secret).join("[REDACTED]").split(escaped).join("[REDACTED]");
};
const send = (message) => process.stdout.write(`${redactOutbound(JSON.stringify(message))}\n`);
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const asRecord = (value) => isRecord(value) ? value : {};
const stringValue = (value) => typeof value === "string" ? value : "";
const isSubagentToolName = (value) => [
  "agent", "delegate", "delegate_agent", "delegate_task", "run_agent", "run_subagent",
  "spawn_agent", "spawn_subagent", "spawnagent", "task",
]
  .includes(String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_"));
const redact = (value) => {
  const secret = activeProvider?.apiKey;
  return secret ? String(value || "").split(secret).join("[REDACTED]") : String(value || "");
};

class PushableInput {
  constructor() {
    this.values = [];
    this.waiters = [];
    this.closed = false;
  }

  push(value) {
    if (this.closed) throw new Error("Claude SDK input is closed");
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() { return this; }

  next() {
    if (this.values.length > 0) return Promise.resolve({ value: this.values.shift(), done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolveNext) => this.waiters.push(resolveNext));
  }
}

const getNativePackageName = () => {
  if (!(["x64", "arm64"].includes(process.arch))) return undefined;
  if (process.platform === "win32") return `claude-agent-sdk-win32-${process.arch}`;
  if (process.platform === "darwin") return `claude-agent-sdk-darwin-${process.arch}`;
  if (process.platform === "linux") {
    let musl = false;
    try { musl = !process.report?.getReport?.().header?.glibcVersionRuntime; } catch { /* use glibc default */ }
    return `claude-agent-sdk-linux-${process.arch}${musl ? "-musl" : ""}`;
  }
  return undefined;
};

const loadSDK = async () => {
  const packageRoot = String(process.env.CLAUDE_AGENT_SDK_PACKAGE_ROOT || "").trim();
  if (!packageRoot) throw new Error("Claude Agent SDK 未安装，请先在 Hpp Agent 设置中安装 Claude Code");
  const packageDir = join(packageRoot, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  try {
    const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    if (typeof packageJson.version !== "string" || !packageJson.version.trim()) {
      throw new Error("SDK package.json 缺少有效版本");
    }
    const nativePackageName = getNativePackageName();
    if (!nativePackageName) throw new Error(`不支持当前平台：${process.platform}-${process.arch}`);
    const nativePackageDir = join(packageRoot, "node_modules", "@anthropic-ai", nativePackageName);
    const nativePackageJson = JSON.parse(readFileSync(join(nativePackageDir, "package.json"), "utf8"));
    const nativeExecutable = join(nativePackageDir, process.platform === "win32" ? "claude.exe" : "claude");
    if (nativePackageJson.version !== packageJson.version || !existsSync(nativeExecutable)) {
      throw new Error(`当前平台的 Claude Code 原生运行组件不完整或版本不一致（SDK ${packageJson.version || "未知"}，原生组件 ${nativePackageJson.version || "未知"}）`);
    }
    const rootExport = packageJson.exports?.["."];
    const entry = typeof rootExport === "string" ? rootExport : rootExport?.import || packageJson.module || packageJson.main;
    if (!entry) throw new Error("package.json does not define an ESM entry");
    const entryPath = resolve(packageDir, entry);
    if (!entryPath.startsWith(resolve(packageDir)) || !existsSync(entryPath)) throw new Error("SDK entry is missing");
    return import(pathToFileURL(entryPath).href);
  } catch (error) {
    throw new Error(`Claude Agent SDK 未安装或安装不完整：${error?.message || String(error)}`);
  }
};

const decodeForkDescriptor = (value) => {
  if (typeof value !== "string" || !value.startsWith(FORK_DESCRIPTOR_PREFIX)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value.slice(FORK_DESCRIPTOR_PREFIX.length), "base64url").toString("utf8"));
    if (!parsed.sourceSessionId || !parsed.targetMessageId || !parsed.newSessionId) return null;
    return parsed;
  } catch {
    return null;
  }
};

const normalizeBaseUrl = (rawUrl) => {
  const url = new URL(String(rawUrl || "").trim());
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
};

const normalizeOpenAIBaseUrl = (rawUrl) => {
  const url = new URL(String(rawUrl || "").trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("渠道 URL 仅支持 HTTP 或 HTTPS");
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
};

const normalizeConfig = (value, preferredProviderId, preferredModelId) => {
  const state = asRecord(value);
  const providers = Array.isArray(state.providers) ? state.providers.map(asRecord) : [];
  const provider = providers.find((item) => item.providerId === preferredProviderId)
    || providers.find((item) => Array.isArray(item.models) && item.models.some((model) => asRecord(model).id === preferredModelId))
    || providers[0];
  if (!provider) throw new Error("请先为 Claude Code 配置 Anthropic API 渠道和模型");
  const endpoint = provider.endpoint === "chat-completions" ? "chat-completions" : "anthropic-messages";
  const models = Array.isArray(provider.models) ? provider.models.map(asRecord) : [];
  const model = models.find((item) => item.id === preferredModelId) || models[0];
  if (!model?.id) throw new Error("Claude Code 渠道至少需要配置一个模型");
  if (!provider.apiKey) throw new Error("Claude Code 渠道缺少 API Key");
  return {
    providerId: String(provider.providerId || "anthropic"),
    baseUrl: endpoint === "chat-completions"
      ? normalizeOpenAIBaseUrl(provider.baseUrl)
      : normalizeBaseUrl(provider.baseUrl),
    apiKey: String(provider.apiKey),
    authMode: provider.authMode === "x-api-key" ? "x-api-key" : "bearer",
    endpoint,
    models,
    modelId: String(model.id),
  };
};

const getModels = (provider) => provider.models.map((model) => {
  // 保留渠道配置里声明的档位（含 off），聊天处才能按用户的自定义档位呈现。
  // 不过滤掉 SDK 不认识的档位，否则「关闭 + 最高」这类组合会退化成只有“关闭”。
  const declaredLevels = Array.isArray(model.supportedThinkingLevels)
    ? model.supportedThinkingLevels.filter((level) =>
        typeof level === "string" && isClaudeThinkingLevel(level))
    : [];
  return {
    id: String(model.id || ""),
    name: String(model.name || model.id || ""),
    provider: provider.providerId,
    reasoning: model.reasoning !== false,
    supportsImages: model.imageInput !== false,
    supportedThinkingLevels: declaredLevels.length > 0
      ? declaredLevels
      : DEFAULT_THINKING_LEVELS,
  };
}).filter((model) => model.id);

const buildSDKEnv = (provider) => {
  // 只把 SDK 运行所需的基础变量与代理/证书变量传给子进程，
  // 避免把用户机器上其他服务的令牌、云凭证等密钥一并透传出去。
  const ALLOWED_ENV = new Set([
    "PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "TMPDIR",
    "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
    "USER", "USERNAME", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_GIT_BASH_PATH",
  ]);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name, value]) => value !== undefined && ALLOWED_ENV.has(name.toUpperCase())));
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  env.ANTHROPIC_BASE_URL = provider.baseUrl;
  if (provider.authMode === "x-api-key") env.ANTHROPIC_API_KEY = provider.apiKey;
  else env.ANTHROPIC_AUTH_TOKEN = provider.apiKey;
  // Claude Code only treats 1/true/yes/on as enabled for boolean env flags.
  // This prevents settings.json from overriding the provider managed by Hpp.
  env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = "1";
  if (compactionPercent !== undefined) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(compactionPercent);
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.DISABLE_AUTOUPDATER = "1";
  env.DISABLE_ERROR_REPORTING = "1";
  env.DISABLE_TELEMETRY = "1";
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `hpp/${process.env.HPP_APP_VERSION || "unknown"}`;
  return env;
};

const closeActiveAdapter = async () => {
  const adapter = activeAdapter;
  activeAdapter = null;
  activeAdapterKey = "";
  if (adapter) await adapter.close();
};

const prepareSDKProvider = async (provider) => {
  if (provider.endpoint !== "chat-completions") {
    await closeActiveAdapter();
    return provider;
  }
  const key = [provider.providerId, provider.baseUrl, provider.authMode, provider.apiKey, provider.modelId].join("\u0000");
  if (!activeAdapter || activeAdapterKey !== key) {
    await closeActiveAdapter();
    activeAdapter = await startOpenAIChatAdapter(provider);
    activeAdapterKey = key;
  }
  return {
    ...provider,
    baseUrl: activeAdapter.baseUrl,
    apiKey: activeAdapter.apiKey,
    authMode: "bearer",
  };
};

const getThinkingOptions = (level) => level === "off"
  ? { thinking: { type: "disabled" } }
  : { thinking: { type: "adaptive" }, effort: toSdkEffort(level) };

const extractText = (message) => {
  const content = asRecord(message).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(isRecord).filter((block) => block.type === "text").map((block) => stringValue(block.text)).join("");
};

const extractThinking = (message) => {
  const content = asRecord(message).content;
  if (!Array.isArray(content)) return "";
  return content.filter(isRecord).filter((block) => block.type === "thinking").map((block) => stringValue(block.thinking)).join("");
};

const extractHistoryText = (rawMessage) => {
  const message = asRecord(rawMessage);
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.filter(isRecord).filter((block) => block.type === "text").map((block) => stringValue(block.text)).join("");
};

const buildHistory = async (sessionId, targetMessageId) => {
  historicalMessageIds = new Set();
  if (!sessionId) return [];
  try {
    const entries = await sdk.getSessionMessages(sessionId, { dir: projectPath });
    const messages = [];
    for (const entry of entries) {
      if (entry.uuid) historicalMessageIds.add(String(entry.uuid));
      const role = entry.type === "assistant" ? "assistant" : entry.type === "user" ? "user" : null;
      if (!role) continue;
      const content = extractHistoryText(entry.message);
      if (content) messages.push({
        id: entry.uuid,
        role,
        content,
        timestamp: Date.now() + messages.length,
        nativeTurnId: entry.uuid,
      });
      if (targetMessageId && entry.uuid === targetMessageId) break;
    }
    return messages;
  } catch {
    return [];
  }
};

const nativeSessionExists = async (sessionId) => {
  if (!sessionId) return false;
  try {
    if (typeof sdk.getSessionInfo === "function") {
      const info = await sdk.getSessionInfo(sessionId, { dir: projectPath });
      if (info) return true;
    }
    const messages = await sdk.getSessionMessages(sessionId, { dir: projectPath, limit: 1 });
    return Array.isArray(messages) && messages.length > 0;
  } catch {
    return false;
  }
};

const getAnswerValue = (answer) => {
  const record = asRecord(answer);
  if (record.kind === "multi" && Array.isArray(record.selected)) return record.selected.map(String);
  if (record.wasCustom && typeof record.answer === "string") return record.answer;
  if (typeof record.label === "string") return record.label;
  if (typeof record.answer === "string") return record.answer;
  if (typeof record.value === "string") return record.value;
  if (Array.isArray(record.selected)) return record.selected.map(String);
  return "";
};

const buildQuestionAnswers = (questions, response) => {
  const result = asRecord(response.result);
  const rawAnswers = Array.isArray(result.answers)
    ? result.answers
    : Array.isArray(response.answers) ? response.answers : [];
  return Object.fromEntries(questions.map((question, index) => [
    String(question.question || question.header || `question-${index + 1}`),
    getAnswerValue(rawAnswers[index]),
  ]));
};

const requestPermission = (toolName, input, options) => new Promise((resolvePermission) => {
  const requestId = `claude-ui-${options.toolUseID || Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const questions = toolName === "AskUserQuestion" && Array.isArray(input.questions) ? input.questions : undefined;
  pendingPermissions.set(requestId, { resolve: resolvePermission, toolName, input, questions, suggestions: options.suggestions });
  send({
    type: "ui_request",
    requestId,
    method: questions ? "questionnaire" : "confirm",
    toolName,
    questions,
    title: questions
      ? "Claude Code 正在询问"
      : options.title || (toolName === "ExitPlanMode" ? "Claude Code 请求执行计划" : `Claude Code 请求使用 ${toolName}`),
    description: options.description,
    input,
  });
  options.signal?.addEventListener("abort", () => {
    if (!pendingPermissions.delete(requestId)) return;
    resolvePermission({ behavior: "deny", message: "用户已中止", interrupt: true });
  }, { once: true });
});

const canUseTool = async (toolName, input, options) => {
  if (toolName === "AskUserQuestion" || toolName === "ExitPlanMode") {
    return requestPermission(toolName, input, options);
  }
  if (permissionMode === "full-access") return { behavior: "allow", updatedInput: input };
  if (permissionMode === "auto" && [
    "glob",
    "grep",
    "ls",
    "read",
    "notebookread",
    "todowrite",
    "taskcreate",
    "taskget",
    "tasklist",
    "taskupdate",
  ].includes(String(toolName || "").replace(/[^a-z]/gi, "").toLowerCase())) {
    return { behavior: "allow", updatedInput: input };
  }
  return requestPermission(toolName, input, options);
};

const resolveUIResponse = (response) => {
  const id = String(response?.id || "");
  const pending = pendingPermissions.get(id);
  if (!pending) {
    throw new Error(id
      ? `Unknown Claude UI request: ${id}`
      : "Claude UI response is missing request id");
  }
  pendingPermissions.delete(id);
  if (response.cancelled) {
    pending.resolve({ behavior: "deny", message: "用户取消了操作" });
    return;
  }
  if (pending.questions) {
    pending.resolve({
      behavior: "allow",
      updatedInput: {
        ...pending.input,
        questions: pending.questions,
        answers: buildQuestionAnswers(pending.questions, response),
      },
    });
    return;
  }
  const confirmed = response.confirmed === true
    || ["true", "yes", "允许", "确认", "继续"].includes(String(response.value ?? response.text ?? "").toLowerCase());
  pending.resolve(confirmed
    ? { behavior: "allow", updatedInput: pending.input, updatedPermissions: pending.suggestions }
    : { behavior: "deny", message: "用户拒绝了操作" });
};

const isToolInputEcho = (value, toolInput) => {
  if (!isRecord(toolInput)) return false;
  let candidate = value;
  if (typeof candidate === "string") {
    try { candidate = JSON.parse(candidate); } catch { return false; }
  }
  if (!isRecord(candidate)) return false;
  const prompt = stringValue(candidate.prompt);
  return !!prompt
    && prompt === stringValue(toolInput.prompt)
    && candidate.result == null
    && candidate.output == null
    && candidate.content == null
    && candidate.message == null
    && candidate.summary == null;
};

const mergeToolResultContent = (toolUseResult, blockContent, resultText, toolInput) => {
  const fallbackContent = resultText || (!isToolInputEcho(blockContent, toolInput) ? blockContent : undefined);
  if (!isRecord(toolUseResult)) return toolUseResult || fallbackContent;
  if (toolUseResult.content != null || fallbackContent == null) return toolUseResult;
  return { ...toolUseResult, content: fallbackContent };
};

const sanitizeToolOutput = (value) => {
  if (value == null) return value;
  try {
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, "utf8") <= 500_000) return value;
    const record = asRecord(value);
    return {
      content: stringValue(record.content || record.output || serialized).slice(0, 200_000),
      gitDiff: record.gitDiff,
      structuredPatch: record.structuredPatch,
      truncated: true,
    };
  } catch {
    return String(value).slice(0, 200_000);
  }
};

const handleStreamEvent = (message) => {
  const event = asRecord(message.event);
  const parentToolUseId = stringValue(message.parent_tool_use_id);
  const isSubagentChild = parentToolUseId && subagentToolUseIds.has(parentToolUseId);
  if (event.type === "content_block_start") {
    const block = asRecord(event.content_block);
    streamBlockTypes.set(event.index, block.type);
    if (block.type === "tool_use") {
      const toolUseId = stringValue(block.id);
      const toolName = stringValue(block.name);
      if (isSubagentToolName(toolName)) subagentToolUseIds.add(toolUseId);
      toolUses.set(toolUseId, { toolName, input: {}, isSubagent: isSubagentToolName(toolName) });
      streamBlockToolIds.set(event.index, toolUseId);
      if (!isSubagentChild || isSubagentToolName(toolName)) {
        send({ type: "tool_execution_start", toolUseId, toolName, input: {}, parentToolUseId: parentToolUseId || undefined });
      }
    }
    return;
  }
  if (event.type === "content_block_delta") {
    const delta = asRecord(event.delta);
    if (isSubagentChild) return;
    if (delta.type === "text_delta") send({ type: "text_delta", delta: stringValue(delta.text) });
    else if (delta.type === "thinking_delta") send({ type: "thinking_delta", delta: stringValue(delta.thinking) });
    else if (delta.type === "input_json_delta") {
      const toolUseId = streamBlockToolIds.get(event.index);
      const tool = toolUses.get(toolUseId) || {};
      send({
        type: "tool_execution_update",
        toolUseId,
        toolName: tool.toolName || "工具调用",
        input: tool.input,
        output: stringValue(delta.partial_json),
      });
    }
    return;
  }
  if (event.type === "content_block_stop" && streamBlockTypes.get(event.index) === "thinking") {
    send({ type: "thinking_end" });
  }
  if (event.type === "content_block_stop") {
    streamBlockTypes.delete(event.index);
    streamBlockToolIds.delete(event.index);
  }
};

// 本回合已经上报给界面的用量。回合结束只能补差值，否则同一批 token 会被算两遍。
let reportedAssistantUsage = { input: 0, output: 0, cacheInput: 0 };
// 一条 API 响应会被拆成多帧（thinking / text / tool_use 各一帧），每帧都带同一份
// usage，所以按 message.id 去重 —— 按帧 uuid 去重等于没去重。
let reportedAssistantMessageIds = new Set();
// 最近一条响应的输入长度：它就是当时的上下文占用，比"整回合输入之和"靠谱得多。
let lastAssistantInputTokens = 0;

const getAssistantUsage = (message) => {
  const usage = asRecord(asRecord(message?.message).usage);
  const input = (Number(usage.input_tokens) || 0)
    + (Number(usage.cache_read_input_tokens) || 0)
    + (Number(usage.cache_creation_input_tokens) || 0);
  return {
    input,
    output: Number(usage.output_tokens) || 0,
    cacheInput: Number(usage.cache_read_input_tokens) || 0,
  };
};

const reportAssistantUsage = (message) => {
  // 只在回合进行中记账：启动/resume 时重放的历史帧不能算进本回合。
  if (!activePromptId) return;
  const messageId = stringValue(asRecord(message?.message).id) || stringValue(message?.uuid);
  if (messageId && reportedAssistantMessageIds.has(messageId)) return;
  const { input, output, cacheInput } = getAssistantUsage(message);
  if (messageId) reportedAssistantMessageIds.add(messageId);
  if (input <= 0 && output <= 0) return;
  reportedAssistantUsage.input += input;
  reportedAssistantUsage.output += output;
  reportedAssistantUsage.cacheInput += cacheInput;
  if (input > 0) lastAssistantInputTokens = input;
  // 逐条上报，底部统计不用等 prompt_done 才从"暂无"跳出来。
  // contextTokens 取本次请求的输入长度：它就是当下的上下文占用。
  send({
    type: "token_usage",
    inputTokens: input,
    outputTokens: output,
    cacheInputTokens: cacheInput,
    contextTokens: input,
    contextPrecision: "estimated",
  });
};

const handleAssistant = (message) => {
  const content = asRecord(message.message).content;
  const parentToolUseId = stringValue(message.parent_tool_use_id);
  const isSubagentChild = parentToolUseId && subagentToolUseIds.has(parentToolUseId);
  if (Array.isArray(content)) {
    for (const block of content.filter(isRecord)) {
      if (block.type !== "tool_use") continue;
      const toolUseId = stringValue(block.id);
      const toolName = stringValue(block.name);
      const isSubagent = isSubagentToolName(toolName);
      const tracked = toolUses.get(toolUseId);
      if (isSubagent) subagentToolUseIds.add(toolUseId);
      toolUses.set(toolUseId, { toolName, input: asRecord(block.input), isSubagent });
      if (!tracked && (!isSubagentChild || isSubagent)) {
        send({
          type: "tool_execution_start",
          toolUseId,
          toolName,
          input: block.input,
          parentToolUseId: parentToolUseId || undefined,
        });
      }
    }
  }
  if (isSubagentChild) return;
  reportAssistantUsage(message);
  send({
    type: "message_end",
    text: extractText(message.message),
    thinking: extractThinking(message.message),
    nativeTurnId: message.uuid,
    error: message.error,
  });
};

const readSubagentResult = async (toolUseResult, attempts = 1) => {
  const agentId = stringValue(
    toolUseResult?.agentId || toolUseResult?.agent_id || toolUseResult?.taskId || toolUseResult?.task_id,
  );
  const parentSessionId = actualSessionId || sessionFilePath;
  if (!agentId || !parentSessionId || typeof sdk.getSubagentMessages !== "function") return "";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const scopedMessages = await sdk.getSubagentMessages(parentSessionId, agentId, { dir: projectPath });
      const messages = scopedMessages.length > 0
        ? scopedMessages
        : await sdk.getSubagentMessages(parentSessionId, agentId);
      for (const entry of [...messages].reverse()) {
        if (entry?.type !== "assistant") continue;
        const text = extractHistoryText(entry.message);
        if (text) return text;
      }
    } catch {
      // Older/custom SDKs may not expose persisted subagent transcripts.
      return "";
    }
    if (attempt + 1 < attempts) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
  }
  return "";
};

const emitSubagentResultWhenAvailable = async (
  message,
  status,
  generation = queryGeneration,
  promptId = activePromptId,
  background = message?.run_in_background === true || message?.runInBackground === true
    || message?.background === true
    || message?.is_backgrounded === true || message?.isBackgrounded === true,
) => {
  const resultText = await readSubagentResult(message, 41);
  const resultKey = String(
    message?.agent_id || message?.agentId || message?.task_id || message?.taskId
      || message?.tool_use_id || message?.toolUseId || "",
  );
  const promptStillRelevant = background || (
    !!promptId && (activePromptId === promptId || lastSettledPromptId === promptId)
  );
  if (generation !== queryGeneration || !promptStillRelevant || !resultText) return;
  if (resultKey && subagentResultEmittedKeys.has(resultKey)) return;
  if (resultKey) subagentResultEmittedKeys.add(resultKey);
  send({
    type: "subagent_update",
    taskId: message.task_id || message.taskId,
    toolUseId: message.tool_use_id || message.toolUseId,
    agentId: message.agent_id || message.agentId,
    description: message.description,
    title: message.title || message.description,
    prompt: message.prompt,
    taskType: message.task_type || message.taskType,
    status,
    model: message.model,
    durationMs: message.duration_ms || message.durationMs,
    totalTokens: message.total_tokens || message.totalTokens,
    totalToolUseCount: message.tool_uses || message.totalToolUseCount,
    ...(background ? { background: true } : {}),
    result: mergeToolResultContent(message.result, undefined, resultText, message),
  });
};

const handleUserToolResults = async (message, generation = queryGeneration) => {
  const promptId = activePromptId;
  const content = asRecord(message.message).content;
  if (!Array.isArray(content)) return;
  const parentToolUseId = stringValue(message.parent_tool_use_id);
  if (parentToolUseId && subagentToolUseIds.has(parentToolUseId)) return;
  for (const block of content.filter(isRecord)) {
    if (block.type !== "tool_result") continue;
    const toolUseId = stringValue(block.tool_use_id);
    const tool = toolUses.get(toolUseId) || {};
    const toolUseResult = message.tool_use_result;
    const resultText = isSubagentToolName(tool.toolName)
      ? await readSubagentResult(toolUseResult)
      : "";
    if (generation !== queryGeneration || activePromptId !== promptId) return;
    send({
      type: "tool_execution_end",
      toolUseId,
      toolName: tool.toolName || "工具调用",
      input: tool.input,
      output: sanitizeToolOutput(mergeToolResultContent(toolUseResult, block.content, resultText, tool.input)),
      toolUseResult,
      agentId: toolUseResult?.agentId ?? toolUseResult?.agent_id,
      agentType: toolUseResult?.agentType ?? toolUseResult?.agent_type,
      isError: block.is_error === true,
      parentToolUseId: parentToolUseId || undefined,
    });
    toolUses.delete(toolUseId);
  }
};

const resetCommandTracking = () => {
  activeSDKCommandId = null;
  subagentToolUseIds.clear();
  completedSubagentNotifications.clear();
  for (const [key, scope] of subagentPromptScopes) {
    if (!scope.background) {
      retiredSubagentKeys.add(key);
      subagentPromptScopes.delete(key);
    }
  }
  toolUses.clear();
  streamBlockTypes.clear();
  streamBlockToolIds.clear();
  guidanceCommands.clear();
  deferredSDKResult = null;
  accumulatedResultUsage = {};
  accumulatedResultCostUsd = 0;
  reportedAssistantUsage = { input: 0, output: 0, cacheInput: 0 };
  reportedAssistantMessageIds = new Set();
  lastAssistantInputTokens = 0;
};

const recordResultUsage = (message) => {
  const usage = asRecord(message.usage);
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    accumulatedResultUsage[key] = (Number(accumulatedResultUsage[key]) || 0) + value;
  }
  const cost = Number(message.total_cost_usd);
  if (Number.isFinite(cost)) accumulatedResultCostUsd += cost;
};

const describeChannelRejection = async (detail) => {
  // Claude CLI 对部分渠道失败只抛一句 "Unable to validate model: ..."，把渠道
  // 真正返回的错误（额度耗尽、模型不存在等）吞掉了。这里在失败后主动问一次
  // 渠道，把原文带回聊天；探测失败时保持原有错误不变。
  const text = String(detail || "");
  if (!/unable to validate model|usage\.input_tokens/i.test(text)) return null;
  const provider = activeProvider;
  if (!provider || provider.endpoint === "chat-completions" || !provider.baseUrl) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(`${provider.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(provider.authMode === "x-api-key"
          ? { "x-api-key": provider.apiKey }
          : { authorization: `Bearer ${provider.apiKey}` }),
      },
      body: JSON.stringify({
        model: provider.modelId,
        max_tokens: 16,
        messages: [{ role: "user", content: "ping" }],
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    let body = null;
    try { body = JSON.parse(raw); } catch { /* 非 JSON 响应没有可读的错误字段 */ }
    const error = isRecord(body) ? body.error : null;
    const message = typeof error === "string"
      ? error
      : isRecord(error)
        ? stringValue(error.message) || stringValue(error.type)
        : stringValue(asRecord(body).message);
    const trimmed = message.trim();
    if (!trimmed) return null;
    console.log(`[claude-channel] ${provider.providerId}/${provider.modelId} rejected probe: ${response.status} ${trimmed}`);
    return `渠道返回：${trimmed}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
};

const finishSDKPromptFromResult = () => {
  if (!activePromptId || !deferredSDKResult) return;
  const promptId = activePromptId;
  lastSettledPromptId = promptId;
  const result = deferredSDKResult;
  if (result.subtype !== "success" || result.is_error) {
    const detail = Array.isArray(result.errors) ? result.errors.join("\n") : result.result || result.stop_reason;
    finishManualCompaction("failed", detail);
    const detailText = detail || "Claude Code request failed";
    // 探测渠道可能需要几秒，先把错误发出去会显示成模糊的 SDK 文案，所以这里
    // 等探测（最多 4s）后只发一条最终错误，避免聊天里出现两条重复报错。
    void (async () => {
      const channelError = await describeChannelRejection(detailText);
      send({ type: "error", id: promptId, error: redact(channelError || detailText) });
    })();
  } else {
    finishManualCompaction("completed");
    // 逐条 usage 已经报过绝大部分，这里只补差值（子 Agent 的消耗、没带 usage 的帧）。
    // 全量再发一次会让同一批 token 在统计里翻倍。
    const totalInput = (Number(accumulatedResultUsage.input_tokens) || 0)
      + (Number(accumulatedResultUsage.cache_read_input_tokens) || 0)
      + (Number(accumulatedResultUsage.cache_creation_input_tokens) || 0);
    const totalOutput = Number(accumulatedResultUsage.output_tokens) || 0;
    const totalCacheInput = Number(accumulatedResultUsage.cache_read_input_tokens) || 0;
    send({
      type: "prompt_done",
      id: promptId,
      usage: {
        input_tokens: Math.max(0, totalInput - reportedAssistantUsage.input),
        output_tokens: Math.max(0, totalOutput - reportedAssistantUsage.output),
        cache_read_input_tokens: Math.max(0, totalCacheInput - reportedAssistantUsage.cacheInput),
      },
      totalCostUsd: accumulatedResultCostUsd,
      // 上下文占用用最后一条响应的输入长度，别拿整回合输入之和冒充（那会显示成 100%）。
      ...(lastAssistantInputTokens > 0 ? { contextTokens: lastAssistantInputTokens } : {}),
    });
    void emitPreciseContextUsage();
  }
  activePromptId = null;
  resetCommandTracking();
};
const TASK_NOTIFICATION_TAG = "<task-notification>";

const parseTaskNotificationIds = (text) => {
  const ids = [];
  const pattern = /<task-id>([^<]+)<\/task-id>/g;
  let match;
  while ((match = pattern.exec(text))) {
    const id = match[1].trim();
    if (id) ids.push(id);
  }
  return [...new Set(ids)];
};

/**
 * 后台任务完成后，Claude SDK 会拉起一轮 assistant 输出。此时没有用户
 * prompt，activePromptId 为空；必须先把这轮登记成宿主回合，backend 才会
 * 转发后续 text_delta / message_end。历史 uuid 只用来排除恢复会话时重放的旧帧。
 */
const startHostTurn = (taskIds = []) => {
  if (activePromptId) {
    return false;
  }
  const id = `host:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  activePromptId = id;
  send({
    type: "host_turn_started",
    id,
    reason: "subagent_result",
    taskIds,
    clientUserMessageId: `host:${id}`,
  });
  return true;
};

/**
 * 后台任务完成后，Claude SDK 会自己注入 `<task-notification>` 并拉起一轮
 * assistant 输出。此时没有用户 prompt，activePromptId 为空；必须先把这轮
 * 登记成宿主回合，backend 才会转发后续 text_delta / message_end。
 *
 * 只靠历史 uuid 排除恢复会话时重放的旧帧；不再依赖 result 收尾时序。
 */
const maybeStartHostTurnFromTaskNotification = (message) => {
  if (activePromptId) return false;
  const text = extractText(message.message);
  if (!text.includes(TASK_NOTIFICATION_TAG)) return false;
  const uuid = stringValue(message.uuid);
  if (uuid && historicalMessageIds.has(uuid)) return false;
  return startHostTurn(parseTaskNotificationIds(text));
};

const maybeEmitGuidanceLifecycle = (guidance) => {
  if ((guidance.queued || guidance.started) && !guidance.acceptanceEmitted) {
    guidance.acceptanceEmitted = true;
    send({ type: "guidance_done", id: guidance.id });
  }
  if (guidance.acceptanceEmitted && guidance.started && !guidance.deliveryEmitted) {
    guidance.deliveryEmitted = true;
    send({ type: "guidance_delivered", id: guidance.id });
  }
};

const handleCommandLifecycle = (message) => {
  const commandId = stringValue(message.command_uuid);
  const state = stringValue(message.state);
  if (!commandId || !state) return;
  if (state === "started") activeSDKCommandId = commandId;

  const guidance = guidanceCommands.get(commandId);
  if (!guidance) return;
  if (state === "queued") guidance.queued = true;
  if (state === "started") guidance.started = true;
  maybeEmitGuidanceLifecycle(guidance);

  if (["cancelled", "failed"].includes(state)) {
    guidanceCommands.delete(commandId);
    if (activeSDKCommandId === commandId) activeSDKCommandId = null;
    if (guidanceCommands.size === 0) finishSDKPromptFromResult();
  }
};

// Claude 的 task_* 事件覆盖所有后台任务：Bash 命令、MCP 任务、工作流、子 Agent 都在里面。
// 只有 local_agent 才是子 Agent。一条超过 60s 被挪到后台的 Bash 也会照常走
// task_started/task_notification；要是把它当子 Agent，界面会凭空多一张卡片
// （标题还是 Claude 给命令起的那句描述），主 Agent 用 TaskStop 收尾时还会显示「已中断」。
const NON_AGENT_TASK_TYPES = new Set(["local_bash", "local_shell", "mcp_task", "local_workflow"]);

const isSubagentTaskMessage = (message) => {
  const taskType = String(message?.task_type || message?.taskType || "").trim().toLowerCase();
  const taskId = String(message?.task_id || message?.taskId || "");
  if (taskId && nonAgentTaskIds.has(taskId)) return false;
  const markNonAgent = () => {
    if (!taskId) return false;
    // 上限纯属防泄漏：一条超长会话也不会攒出十万个 id。
    if (nonAgentTaskIds.size > 2000) nonAgentTaskIds.clear();
    nonAgentTaskIds.add(taskId);
    return false;
  };
  if (taskType === "local_agent") return true;
  if (NON_AGENT_TASK_TYPES.has(taskType)) return markNonAgent();
  if (message?.subagent_type || message?.subagentType) return true;
  const toolUseId = String(message?.tool_use_id || message?.toolUseId || "");
  if (toolUseId) {
    if (subagentToolUseIds.has(toolUseId)) return true;
    const tool = toolUses.get(toolUseId);
    if (tool && tool.isSubagent !== true) return markNonAgent();
  }
  // 认不出来（老版本 SDK 不带 task_type）：宁可放过，也别把真的子 Agent 挡在外面。
  return true;
};

const getSubagentPromptScope = (message) => {
  const rawBackground = message?.run_in_background === true
    || message?.runInBackground === true
    || message?.background === true
    // SDK 的 task_started / task_updated 用 is_backgrounded 标记后台任务；
    // 不认这个字段，主回合结束后监视窗会把仍在跑的任务当成已结束过滤掉。
    || message?.is_backgrounded === true
    || message?.isBackgrounded === true
    || message?.patch?.is_backgrounded === true;
  const key = String(
    message?.agent_id || message?.agentId || message?.task_id || message?.taskId
      || message?.tool_use_id || message?.toolUseId || "",
  );
  if (key && retiredSubagentKeys.has(key)) return null;
  const existing = key ? subagentPromptScopes.get(key) : undefined;
  const background = rawBackground || existing?.background === true;
  if (existing && !existing.background && existing.promptId && (
    existing.promptId !== activePromptId && existing.promptId !== lastSettledPromptId
  )) return null;
  if (!existing && !activePromptId && !background) return null;
  const scope = existing || { promptId: activePromptId, background };
  if (existing && background && !existing.background) scope.background = true;
  if (key && !existing) subagentPromptScopes.set(key, scope);
  return scope;
};

const handleSDKResult = async (message, generation = queryGeneration) => {
  if (generation !== queryGeneration) {
    return;
  }
  const promptId = activePromptId;
  recordResultUsage(message);
  const completedSubagents = [...completedSubagentNotifications.values()];
  completedSubagentNotifications.clear();
  const completedCommandId = activeSDKCommandId;
  if (completedCommandId && guidanceCommands.has(completedCommandId)) {
    guidanceCommands.delete(completedCommandId);
  }
  activeSDKCommandId = null;
  deferredSDKResult = message;
  // priority:"now" closes the interrupted model request with a result before
  // the queued guidance command starts. Keep the Hpp turn alive until the last
  // accepted async user command has produced its own result.
  if (guidanceCommands.size === 0) {
    // Foreground task results belong to this prompt and must be delivered
    // before prompt_done/agent_end, otherwise the renderer rejects the late
    // subagent event as output from an already settled turn.
    await Promise.all(completedSubagents
      .filter((completed) => completed.background !== true)
      .map((completed) => emitSubagentResultWhenAvailable(
        completed.message,
        completed.status,
        generation,
        completed.promptId || promptId,
        false,
      )));
    if (generation !== queryGeneration) return;
    finishSDKPromptFromResult();
    for (const completed of completedSubagents) {
      if (completed.background === true) {
        void emitSubagentResultWhenAvailable(
          completed.message,
          completed.status,
          generation,
          completed.promptId || promptId,
          true,
        );
      }
    }
  }
};

const handleSDKMessage = async (message, generation = queryGeneration) => {
  if (generation !== queryGeneration) {
    return;
  }
  if (message?.session_id && (message.session_id !== sessionFilePath || deferredFork || isNewSession)) {
    actualSessionId = message.session_id;
    sessionFilePath = actualSessionId;
    send({ type: "session_file_path", sessionFilePath: actualSessionId });
    // Claude emits its init event before the first user message is persisted.
    // Keep an empty session in create/fork mode so an idle query restart does not
    // try to resume a conversation that does not exist on disk yet.
    if (activePromptId) {
      deferredFork = null;
      isNewSession = false;
    }
  }
  if (message.type === "stream_event") handleStreamEvent(message);
  else if (message.type === "assistant") handleAssistant(message);
  else if (message.type === "user") {
    maybeStartHostTurnFromTaskNotification(message);
    await handleUserToolResults(message, generation);
  }
  else if (message.type === "command_lifecycle") handleCommandLifecycle(message);
  else if (message.type === "system" && ["task_started", "task_notification", "task_progress", "task_completed"].includes(message.subtype)) {
    // 先判 scope（它会登记 background / retired 状态），再按任务类型筛掉非子 Agent 的后台任务。
    const scope = getSubagentPromptScope(message);
    if (!scope) return;
    if (!isSubagentTaskMessage(message)) return;
    const status = message.status || message.state || (message.subtype === "task_started" ? "running" : undefined);
    const terminal = ["completed", "complete", "done", "success", "succeeded"].includes(String(status || "").toLowerCase());
    send({
      type: message.subtype === "task_started" ? "subagent_started" : "subagent_update",
      taskId: message.task_id || message.taskId,
      toolUseId: message.tool_use_id || message.toolUseId,
      agentId: message.agent_id || message.agentId,
      description: message.description,
      // Task 工具没有 title 参数；把 agent 写的简述转发出去当界面标题来源。
      title: message.title || message.description,
      prompt: message.prompt,
      taskType: message.task_type || message.taskType,
      status,
      model: message.model,
      durationMs: message.duration_ms || message.durationMs,
      totalTokens: message.total_tokens || message.totalTokens,
      totalToolUseCount: message.tool_uses || message.totalToolUseCount,
      ...(scope.background ? { background: true } : {}),
      result: message.result,
    });
    if (terminal) {
      const key = String(message.agent_id || message.agentId || message.task_id || message.taskId || message.tool_use_id || message.toolUseId || "");
      if (key) completedSubagentNotifications.set(key, {
        message,
        status,
        background: scope.background === true,
        promptId: scope.promptId,
      });
      if (scope.background) {
        // 后台子任务完成就是宿主新回合的起点：主回合已结束时开 host turn，
        // 否则后续 assistant/text_delta 会被 backend 当成已结束回合的迟到事件丢掉。
        // 这是 Claude SDK 实际走的 system/task_notification 路径，不是兜底。
        if (!activePromptId) {
          const taskId = String(message.task_id || message.taskId || "").trim();
          startHostTurn(taskId ? [taskId] : []);
        }
        void emitSubagentResultWhenAvailable(
          message,
          status,
          generation,
          scope.promptId,
          true,
        );
      }
    }
  } else if (message.type === "system" && message.subtype === "compact_boundary") {
    // Claude Agent SDK exposes the completed compact boundary, but no matching
    // compaction-start notification. Mark it explicitly as a completed event.
    if (manualCompactId) finishManualCompaction("completed");
    else send({ type: "context_compaction", uuid: message.uuid, phase: "completed" });
  } else if (message.type === "system" && message.subtype === "local_command_output") {
    send({ type: "text_delta", delta: String(message.content || "") });
  } else if (message.type === "result") {
    await handleSDKResult(message, generation);
  }
};

// 引导调度 agent 给子任务写极简标题：claude 的 Task 工具没有独立 title 参数，
// description 既做简述也做 Hpp 界面胶囊标题，所以要明确格式。
const SUBAGENT_TITLE_HINT = "调用 Task（子 Agent）工具时，description 填 2~6 字的极简中文标题（如「补齐静态红点」「审查风险」「迁移红点C组」），prompt 填完整任务指令。";

const createQueryOptions = (sdkProvider, queryPermissionMode, queryPlanModeEnabled, queryHostSystemPrompt) => {
  const sdkPermissionMode = queryPlanModeEnabled
    ? "plan"
    : queryPermissionMode === "full-access"
      ? "bypassPermissions"
      : "default";
  const options = {
    cwd: projectPath,
    model: currentModelId,
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      // Task 工具没有 title 参数：引导 agent 把 description 写成极简中文标题，
      // Hpp 用它当子任务胶囊标题（完整指令仍放 prompt）。
      ...({
        append: [queryHostSystemPrompt, SUBAGENT_TITLE_HINT].filter(Boolean).join("\n\n"),
      }),
    },
    tools: { type: "preset", preset: "claude_code" },
    settingSources: ["user", "project", "local"],
    includePartialMessages: true,
    permissionMode: sdkPermissionMode,
    allowDangerouslySkipPermissions: queryPermissionMode === "full-access",
    canUseTool,
    env: buildSDKEnv(sdkProvider),
    ...getThinkingOptions(thinkingLevel),
  };
  if (deferredFork) {
    options.resume = deferredFork.sourceSessionId;
    options.resumeSessionAt = deferredFork.targetMessageId;
    options.forkSession = true;
    options.sessionId = deferredFork.newSessionId;
  } else if (isNewSession) {
    options.sessionId = actualSessionId;
  } else if (actualSessionId) {
    options.resume = actualSessionId;
  }
  return options;
};

const dismissPermissions = (message) => {
  for (const pending of pendingPermissions.values()) {
    pending.resolve({ behavior: "deny", message, interrupt: true });
  }
  pendingPermissions.clear();
};

const querySettingsKey = () => JSON.stringify([
  permissionMode, planModeEnabled ? "plan" : "default", hostSystemPrompt, compactionPercent,
]);

const startQuery = async () => {
  const generation = ++queryGeneration;
  subagentResultEmittedKeys.clear();
  const queryPermissionMode = permissionMode;
  const queryPlanModeEnabled = planModeEnabled;
  const queryHostSystemPrompt = hostSystemPrompt;
  const queryModeKey = querySettingsKey();
  inputQueue = new PushableInput();
  const sdkProvider = await prepareSDKProvider(activeProvider);
  if (generation !== queryGeneration) {
    inputQueue.close();
    inputQueue = null;
    return;
  }
  const queryInstance = sdk.query({
    prompt: inputQueue,
    options: createQueryOptions(
      sdkProvider,
      queryPermissionMode,
      queryPlanModeEnabled,
      queryHostSystemPrompt,
    ),
  });
  if (generation !== queryGeneration) {
    queryInstance.close?.();
    inputQueue.close();
    inputQueue = null;
    return;
  }
  activeQuery = queryInstance;
  activeQueryPermissionMode = queryModeKey;
  void (async () => {
    let terminalError = "";
    try {
      for await (const message of queryInstance) {
        if (generation !== queryGeneration) break;
        await handleSDKMessage(message, generation);
      }
    } catch (error) {
      terminalError = error?.message || String(error);
    }
    if (generation !== queryGeneration) return;

    // The SDK query is a long-lived transport. If its iterator completes
    // without an intentional restart/abort, no future result can arrive for
    // the active prompt. Fail the prompt and terminate the worker so the host
    // emits a definitive disconnect instead of remaining permanently busy.
    const promptId = activePromptId;
    activePromptId = null;
    resetCommandTracking();
    queryGeneration += 1;
    activeQuery = null;
    activeQueryPermissionMode = null;
    const queue = inputQueue;
    inputQueue = null;
    queue?.close();
    dismissPermissions("Claude Agent SDK 连接已断开");
    if (promptId) {
      const channelError = await describeChannelRejection(terminalError);
      send({
        type: "error",
        id: promptId,
        error: redact(channelError || terminalError || "Claude Agent SDK query ended unexpectedly"),
      });
    }
    process.exitCode = 1;
    setImmediate(() => process.exit(1));
  })();
};

const restartQuery = async () => {
  if (activePromptId) throw new Error("SESSION_BUSY");
  queryGeneration += 1;
  subagentPromptScopes.clear();
  retiredSubagentKeys.clear();
  subagentResultEmittedKeys.clear();
  resetCommandTracking();
  dismissPermissions("Claude Code 会话正在重新配置");
  inputQueue?.close();
  activeQuery?.close();
  activeQuery = null;
  activeQueryPermissionMode = null;
  inputQueue = null;
  await startQuery();
};

const abortAndRestartQuery = async () => {
  const query = activeQuery;
  const queue = inputQueue;
  // Invalidate the old reader before interrupting so late deltas/results cannot revive the aborted turn.
  queryGeneration += 1;
  activeQuery = null;
  activeQueryPermissionMode = null;
  inputQueue = null;
  activePromptId = null;
  lastSettledPromptId = null;
  subagentPromptScopes.clear();
  retiredSubagentKeys.clear();
  subagentResultEmittedKeys.clear();
  resetCommandTracking();
  queue?.close();
  if (query) {
    await Promise.race([
      Promise.resolve(query.interrupt()).catch(() => undefined),
      new Promise((resolveTimeout) => setTimeout(resolveTimeout, 3000)),
    ]);
    query.close();
  }
  await startQuery();
};

const buildPromptContent = (message, images) => {
  const content = [];
  if (message) content.push({ type: "text", text: String(message) });
  for (const image of Array.isArray(images) ? images.slice(0, 4) : []) {
    if (!image?.data || !image?.mimeType) continue;
    content.push({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } });
  }
  return content;
};

const listActions = async (reload = false) => {
  if (!activeQuery) throw new Error("Claude Agent SDK session is not initialized");
  const commands = reload
    ? (await activeQuery.reloadSkills()).skills
    : await activeQuery.supportedCommands();
  const actions = [];
  const nextNames = new Set();
  for (const command of Array.isArray(commands) ? commands : []) {
    const name = String(command?.name || "").trim();
    if (!name || nextNames.has(name)) continue;
    nextNames.add(name);
    actions.push({
      kind: "skill",
      name,
      description: String(command?.description || "").trim() || undefined,
      argumentHint: String(command?.argumentHint || "").trim() || undefined,
    });
  }
  actionNames = nextNames;
  return actions;
};

// Claude 的 /context 走这个控制调用：full 逐类调 count_tokens（真计数，SDK 默认档），
// summary 只用最近一次响应的 usage + 本地估算。先取 full 才有"精确"可言，
// full 不可用时退到 summary 并如实降级为估算。
const readContextUsage = async () => {
  const query = activeQuery;
  if (!query || typeof query.getContextUsage !== "function") return null;
  const generation = queryGeneration;
  for (const detail of ["full", "summary"]) {
    try {
      const usage = await query.getContextUsage({ detail });
      if (generation !== queryGeneration) return null;
      if (usage && typeof usage === "object") {
        return { usage, precision: detail === "full" ? "exact" : "estimated" };
      }
    } catch {
      // 旧版 SDK 或不支持该接口的渠道会抛错：换下一档，仍失败就当没有可用读数。
    }
  }
  return null;
};

// 单独发一条，不拖慢 prompt_done：拿不到读数时 backend 仍会沿用 usage 估算。
const emitPreciseContextUsage = async () => {
  const reading = await readContextUsage();
  if (!reading) return;
  const { usage, precision } = reading;
  const breakdown = (Array.isArray(usage.categories) ? usage.categories : [])
    .map((entry, index) => {
      const item = asRecord(entry);
      return {
        id: `claude-context-${index}`,
        label: String(item.name || "").trim(),
        tokens: Number(item.tokens) || 0,
        // free/buffer/deferred 不属于"已占用"，色条上不能算进已用段。
        isUsed: item.kind === "used",
      };
    })
    .filter((entry) => entry.isUsed && entry.label && entry.tokens > 0)
    .map(({ id, label, tokens }) => ({ id, label, tokens }));
  const contextTokens = Number(usage.totalTokens) || 0;
  // maxTokens 是扣掉预留后的有效上限，和 CLI 自己显示的百分比同口径；rawMaxTokens 才是裸窗口。
  const contextWindow = Number(usage.maxTokens) || Number(usage.rawMaxTokens) || 0;
  if (contextTokens <= 0 && contextWindow <= 0) return;
  send({
    type: "context_usage",
    contextTokens,
    contextWindow,
    precision,
    ...(breakdown.length > 0 ? { breakdown } : {}),
  });
};

const buildActionMessage = async (action, message) => {
  if (!action) return message;
  const name = String(action.name || "").trim();
  if (!name || (action.kind !== "skill" && action.kind !== "command")) throw new Error("ACTION_NOT_SUPPORTED");
  await listActions(false);
  if (!actionNames.has(name)) throw new Error("ACTION_NOT_FOUND");
  return `/${name}${String(message || "").trim() ? ` ${message}` : ""}`;
};

const init = async (command) => {
  projectPath = command.projectPath;
  sessionFilePath = command.sessionFilePath;
  deferredFork = decodeForkDescriptor(sessionFilePath);
  actualSessionId = deferredFork?.newSessionId || sessionFilePath;
  sdk = await loadSDK();
  const canResume = !deferredFork
    && command.isNewSession !== true
    && await nativeSessionExists(actualSessionId);
  isNewSession = !deferredFork && !canResume;
  activeProvider = normalizeConfig(command.config);
  currentModelId = activeProvider.modelId;
  compactionPercent = undefined;
  pendingModelRestart = false;
  hostSystemPrompt = String(command.hostSystemPrompt || "").trim();
  subagentPromptScopes.clear();
  retiredSubagentKeys.clear();
  subagentResultEmittedKeys.clear();
  const historySource = deferredFork?.sourceSessionId || (!isNewSession ? actualSessionId : "");
  const history = await buildHistory(historySource, deferredFork?.targetMessageId);
  if (history.length > 0) send({ type: "history_snapshot", messages: history });
  await startQuery();
  send({ type: "ready", id: command.id, sessionFilePath, models: getModels(activeProvider) });
};

const handleCommand = async (command) => {
  try {
    switch (command.type) {
      case "init":
        await init(command);
        break;
      case "prompt":
        if (activePromptId) throw new Error("SESSION_BUSY");
        permissionMode = ["ask", "auto", "full-access"].includes(command.permissionMode)
          ? command.permissionMode
          : "auto";
        planModeEnabled = command.planModeEnabled === true;
        if (typeof command.hostSystemPrompt === "string") {
          hostSystemPrompt = command.hostSystemPrompt.trim();
        }
        // 环境变量只在 CLI 启动时读取。与模型、权限变更合并为一次重建，
        // 通过原会话 ID 恢复历史。100% 移除提前压缩覆盖，保留 CLI 安全上限。
        compactionPercent = Number.isFinite(command.contextCompactionThreshold)
          && command.contextCompactionThreshold < 100
          ? Math.max(10, Math.round(command.contextCompactionThreshold))
          : undefined;
        if (pendingModelRestart || activeQueryPermissionMode !== querySettingsKey()) {
          await restartQuery();
          pendingModelRestart = false;
        }
        if (!activeQuery || !inputQueue) throw new Error("Claude Agent SDK session is not initialized");
        command.message = await buildActionMessage(command.action, command.message);
        resetCommandTracking();
        lastSettledPromptId = null;
        activePromptId = command.id;
        inputQueue.push({
          type: "user",
          message: { role: "user", content: buildPromptContent(command.message, command.images) },
          parent_tool_use_id: null,
          session_id: actualSessionId,
          uuid: command.id,
          origin: { kind: "human" },
        });
        send({ type: "accepted", id: command.id });
        break;
      case "guidance": {
        if (!activeQuery || !inputQueue) throw new Error("Claude Agent SDK session is not initialized");
        if (!activePromptId) throw new Error("SESSION_NOT_RUNNING");
        if (guidanceCommands.size > 0) throw new Error("GUIDANCE_BUSY");
        const guidance = {
          id: command.id,
          queued: false,
          started: false,
          acceptanceEmitted: false,
          deliveryEmitted: false,
        };
        guidanceCommands.set(command.id, guidance);
        try {
          inputQueue.push({
            type: "user",
            message: { role: "user", content: buildPromptContent(command.message, command.images) },
            parent_tool_use_id: null,
            session_id: actualSessionId,
            uuid: command.id,
            priority: "now",
            origin: { kind: "human" },
          });
        } catch (error) {
          guidanceCommands.delete(command.id);
          if (guidanceCommands.size === 0) finishSDKPromptFromResult();
          throw error;
        }
        break;
      }
      case "listActions":
        send({ type: "actions", id: command.id, actions: await listActions(command.reload === true) });
        break;
      case "abort":
        dismissPermissions("用户已中止");
        await abortAndRestartQuery();
        send({ type: "aborted", id: command.id });
        break;
      case "setModel": {
        if (activePromptId) throw new Error("SESSION_BUSY");
        const nextProvider = normalizeConfig(command.config, command.provider, command.modelId);
        const changed = nextProvider.providerId !== activeProvider.providerId
          || nextProvider.baseUrl !== activeProvider.baseUrl
          || nextProvider.endpoint !== activeProvider.endpoint
          || command.modelId !== currentModelId;
        activeProvider = nextProvider;
        currentModelId = command.modelId;
        // 只记录，不调 SDK setModel、也不重建 query：切模型瞬间保持完全本地。
        if (changed) {
          pendingModelRestart = true;
          compactionPercent = undefined;
        }
        send({ type: "model_changed", id: command.id, model: { id: command.modelId, provider: command.provider } });
        break;
      }
      case "setThinkingLevel":
        // 和 setModel 一样只记录、不重建 query：重建会立刻让 CLI 校验模型，
        // 模型失效（下架/额度耗尽）时启动阶段就变成失败，可这时还没发消息。
        // 真正的应用统一推迟到下一次 prompt，渠道错误也就能报在聊天里。
        if (!isClaudeThinkingLevel(command.level)) throw new Error("UNSUPPORTED_THINKING_LEVEL");
        if (command.level !== thinkingLevel) pendingModelRestart = true;
        thinkingLevel = command.level;
        send({ type: "thinking_level_changed", id: command.id, level: thinkingLevel });
        break;
      case "compact": {
        // SDK 没有压缩控制接口，只能发一条 `/compact` 命令；它走正常命令
        // 生命周期，所以必须占用 activePromptId，避免和真实提问交错。
        if (activePromptId) throw new Error("SESSION_BUSY");
        // 切过模型就先应用，压缩必须用用户当前选中的模型。
        if (pendingModelRestart) {
          await restartQuery();
          pendingModelRestart = false;
        }
        if (!activeQuery || !inputQueue) throw new Error("Claude Agent SDK session is not initialized");
        const compactId = command.id;
        manualCompactId = compactId;
        resetCommandTracking();
        lastSettledPromptId = null;
        activePromptId = compactId;
        send({ type: "context_compaction", uuid: compactId, phase: "started" });
        let settledPhase = "completed";
        let settledDetail;
        const settled = new Promise((resolve) => {
          manualCompactSettle = (phase, detail) => {
            settledPhase = phase;
            settledDetail = detail;
            resolve();
          };
        });
        try {
          inputQueue.push({
            type: "user",
            message: { role: "user", content: "/compact" },
            parent_tool_use_id: null,
            session_id: actualSessionId,
            uuid: compactId,
            origin: { kind: "human" },
          });
        } catch (error) {
          manualCompactId = null;
          manualCompactSettle = null;
          activePromptId = null;
          throw error;
        }
        // 兜底：极端情况下 SDK 不发 boundary/result，不能让命令和界面无限挂着。
        // 必须比宿主的 compact 命令超时（180s）更早，否则宿主先报错、这里再补一条
        // 「已完成」，界面就会把一次失败的压缩显示成成功。
        const settleTimeoutMs = 165_000;
        let settleTimer = null;
        const settledInTime = await Promise.race([
          settled.then(() => true),
          new Promise((resolve) => { settleTimer = setTimeout(() => resolve(false), settleTimeoutMs); }),
        ]);
        if (settleTimer) clearTimeout(settleTimer);
        if (!settledInTime) {
          // 等不到 compact_boundary 就是没压缩：如实报失败，别伪造完成。
          finishManualCompaction(
            "failed",
            `压缩超时：Claude Code 未在 ${Math.round(settleTimeoutMs / 1000)} 秒内返回压缩结果`,
          );
        }
        if (settledPhase === "failed") {
          throw new Error(settledDetail || "Claude Code 压缩上下文失败");
        }
        send({ type: "compacted", id: compactId });
        break;
      }
      case "uiResponse":
        resolveUIResponse(command.response);
        send({ type: "ui_response_done", id: command.id });
        break;
      case "dispose":
        queryGeneration += 1;
        subagentPromptScopes.clear();
        retiredSubagentKeys.clear();
        subagentResultEmittedKeys.clear();
        resetCommandTracking();
        dismissPermissions("会话已关闭");
        inputQueue?.close();
        activeQuery?.close();
        await closeActiveAdapter();
        process.exit(0);
        break;
    }
  } catch (error) {
    const message = error?.message || String(error);
    // 切模型/思考档位也会撞上同一类渠道失败：CLI 只抛 "Model switch failed"
    // 或模型校验异常，这里同样把渠道原文带回来。
    const channelError = await describeChannelRejection(message);
    send({ type: "error", id: command.id, error: redact(channelError || message) });
  }
};

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try { void handleCommand(JSON.parse(line)); }
  catch (error) { send({ type: "error", error: redact(error?.message || String(error)) }); }
});

process.on("uncaughtException", (error) => {
  send({ type: "error", error: redact(error?.message || String(error)) });
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});
process.on("unhandledRejection", (error) => {
  send({ type: "error", error: redact(error?.message || String(error)) });
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});
