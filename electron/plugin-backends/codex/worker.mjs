import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import {
  getRollbackTurnCountForIndex,
  getRollbackTurnCountForTarget,
  normalizeCodexTurns,
} from "./fork-utils.mjs";
import { getCodexCommandInvocation } from "./command-invocation.mjs";

const DEFAULT_MODEL_ID = "default";
const CODEX_PROVIDER = "codex";
const DEFAULT_CODEX_MODEL = {
  id: DEFAULT_MODEL_ID,
  name: "Codex Default",
  provider: CODEX_PROVIDER,
  reasoning: true,
  supportsImages: true,
};
const PLAN_MODE_INSTRUCTIONS = [
  "<plan_mode>",
  "当前回合已启用计划模式。",
  "不要修改文件、应用补丁、运行写入命令，或以其他方式改变工作区状态。",
  "可以检查制定计划所需的上下文。",
  "请用简体中文输出简洁的实施计划，并等待用户明确确认后再实施。",
  "</plan_mode>",
].join("\n");

const DEFAULT_THINKING_LEVEL = "medium";

const normalizeDefaultThinkingLevel = (level) => {
  const normalized = String(level || "").trim().toLowerCase();
  if (normalized === "none") return "off";
  return normalized || undefined;
};

const getTopLevelConfigValue = (content, key) => {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;

    const match = line.match(new RegExp(`^${key}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s#]+))`));
    if (match) return match[1] || match[2] || match[3];
  }
  return undefined;
};

const getDefaultThinkingLevel = () => {
  try {
    const configPath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
    const content = readFileSync(configPath, "utf8");
    return normalizeDefaultThinkingLevel(getTopLevelConfigValue(content, "model_reasoning_effort")) || DEFAULT_THINKING_LEVEL;
  } catch {
    return DEFAULT_THINKING_LEVEL;
  }
};

let projectPath = "";
let threadId = null;
// 独立压缩也占用原生回合，不能把它当作可接收输入的普通 turn。
let manualCompaction = null;
let appServer = null;
// stdout/stdin 断管不等于 app-server 已退出；保留最近 child 供 disposeSession 回收。
let appServerForCleanup = null;
let appServerReady = null;
let nextRpcId = 0;
let pendingRpc = new Map();
let currentModelId = null;
let thinkingLevel = getDefaultThinkingLevel();
let activePlanModeEnabled = false;
let activeHostSystemPrompt = "";
// undefined 表示不覆盖 CLI 配置，true 用原生默认值，false 关闭，数字指定百分比。
let activeAsyncCompaction;
let activeCompactionTokenLimit;
let nativeCompactionMode;
let loadedThreadCompaction = null;
let reloadingThreadId = null;
let configuredDeveloperInstructions = "";
let configuredDeveloperInstructionsLoaded = false;
let activePermissionMode = "auto";
let activePromptId = null;
let activeTurnId = null;
let activeThreadId = null;
// Correlate the queued steer input with Codex's delayed userMessage item.
// Acceptance and delivery are tracked separately because app-server
// notifications may arrive before the turn/steer RPC response.
let pendingSteerGuidanceId = null;
let steerAccepted = false;
let steerResponseStarted = false;
let promptRunning = false;
let aborting = false;
let abortRequested = false;
let abortedPromptId = null;
let interruptedPromptIds = new Set();
let interruptedTurnIds = new Set();
let ignoredTurnIds = new Set();
let streamStarted = false;
let finalResponse = "";
let commandOutputByItemId = new Map();
let reasoningTextByItemId = new Map();
let agentTextByItemId = new Map();
let agentMessagePhaseByItemId = new Map();
let itemStartedAtMsByItemId = new Map();
let subagentMetadataByThreadId = new Map();
let spawnEventIdByThreadId = new Map();
let activityDisplayEventIdByItemId = new Map();
let startedActivityEventIdByThreadId = new Map();
let completedItemIds = new Set();
let fileChangeDiffsByItemId = new Map();
let latestTurnDiffFiles = [];
let diffSourceSequence = 0;
let latestTurnDiffSequence = 0;
let itemFileChangeSequenceByPath = new Map();
let anonymousFileChangeSequence = 0;
// 新协议按 item.id 标识每一次压缩，旧协议只有回合级的 thread/compacted。
let compactionNotice = null;
let pendingUIRequest = null;
let activeImageCleanups = [];
let forkRequestActive = false;
let shuttingDown = false;
let skillPathsByName = new Map();
// tokenUsage.last 是"本 turn 到目前为止"的累计，而渲染端按回合累加 token 数：
// 同一 turn 重复推送时只补差值，换 turn 时重置基线，否则会把同一份用量重复计入。
let tokenUsageTurnId = "";
let tokenUsageTurnBaseline = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const clearPendingSteer = () => {
  pendingSteerGuidanceId = null;
  steerAccepted = false;
  steerResponseStarted = false;
};

const maybeEmitSteerDelivered = () => {
  if (!pendingSteerGuidanceId || !steerAccepted || !steerResponseStarted) return;
  const guidanceId = pendingSteerGuidanceId;
  clearPendingSteer();
  send({ type: "guidance_delivered", id: guidanceId });
};

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const stringifyValue = (value) => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const CODEX_RECONNECT_ENTRY_ID = "codex-reconnect-status";

const getCodexReconnectTitle = (params) => {
  const message = String(params?.message || "").trim();
  const match = message.match(/reconnecting\s*\.{3}\s*(\d+)\s*\/\s*(\d+)/i);
  if (match) return `Reconnecting... ${match[1]}/${match[2]}`;
  return message || "Reconnecting...";
};

const isRetryingCodexError = (params) => {
  if (!isRecord(params)) return false;
  if (params.willRetry === true) return true;
  if (params.willRetry === false) return false;
  return /^reconnecting\s*\.{3}/i.test(String(params.message || ""));
};

const getCodexFinalErrorDetail = (params) => {
  if (!isRecord(params)) return stringifyValue(params);
  const detail = stringifyValue(params);
  if (detail) return detail;
  return String(params.message || params.additionalDetails || "Unknown error");
};

const isCodexTurnFailure = (status) => [
  "failed",
  "error",
  "aborted",
  "interrupted",
  "cancelled",
  "canceled",
].includes(String(status || "").trim().toLowerCase());

// 与 shared/text-limits.ts 的 PROCESS_DETAIL_MAX_CHARS 保持一致。
// 本文件是原样拷贝到 out/main 的 worker，运行时拿不到 shared/，不能 import。
const PROCESS_DETAIL_MAX_CHARS = 1200;

const truncate = (value, maxLength = PROCESS_DETAIL_MAX_CHARS) => {
  const text = String(value || "");
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}...`;
};

const normalizeReasoningEffort = (level) => {
  const normalized = String(level || "").trim().toLowerCase();
  if (normalized === "off" || normalized === "none") return "none";
  // Preserve unknown effort ids returned by the app-server model list so the
  // UI can show exactly what the backend exposes; the server validates them.
  return normalized || undefined;
};

const getSupportedThinkingLevels = (reasoningEfforts) => {
  const levels = [];
  const seen = new Set();
  for (const effort of reasoningEfforts) {
    const value = isRecord(effort) ? effort.reasoningEffort : effort;
    const normalized = normalizeReasoningEffort(value);
    const level = normalized === "none" ? "off" : normalized;
    if (!level || seen.has(level)) continue;
    seen.add(level);
    levels.push(level);
  }
  return levels;
};

const normalizeCodexModel = (model) => {
  if (!isRecord(model) || model.hidden === true) return null;
  const id = String(model.id || model.model || "").trim();
  if (!id) return null;
  const reasoningEfforts = Array.isArray(model.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts
    : [];
  const supportedThinkingLevels = getSupportedThinkingLevels(reasoningEfforts);
  const inputModalities = Array.isArray(model.inputModalities) ? model.inputModalities : [];
  return {
    id,
    name: String(model.displayName || model.name || id),
    provider: CODEX_PROVIDER,
    reasoning: supportedThinkingLevels.some((level) => level !== "off"),
    supportsImages: inputModalities.includes("image"),
    supportedThinkingLevels,
    isDefault: model.isDefault === true,
  };
};

const getModels = async () => {
  try {
    await startAppServer();
    const models = [];
    let cursor = null;
    do {
      const result = await rpcRequest("model/list", { cursor, limit: 100 }, 15000);
      const page = Array.isArray(result?.data) ? result.data : [];
      models.push(...page.map(normalizeCodexModel).filter(Boolean));
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
    } while (cursor && models.length < 1000);
    if (models.length > 0) {
      return models
        .sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
        .map(({ isDefault: _isDefault, ...model }) => model);
    }
  } catch (error) {
    process.stderr.write(`[codex-models] ${error?.message || String(error)}\n`);
  }
  return [DEFAULT_CODEX_MODEL];
};

const getActions = async (forceReload = false) => {
  await startAppServer();
  const result = await rpcRequest("skills/list", {
    cwds: projectPath ? [projectPath] : [],
    forceReload,
  }, 30000);
  const entries = Array.isArray(result?.data) ? result.data : [];
  const nextPaths = new Map();
  const actions = [];
  const seen = new Set();
  for (const entry of entries) {
    for (const skill of Array.isArray(entry?.skills) ? entry.skills : []) {
      const name = String(skill?.name || "").trim();
      const path = String(skill?.path || "").trim();
      if (!name || !path || skill?.enabled === false || seen.has(name)) continue;
      seen.add(name);
      nextPaths.set(name, path);
      actions.push({
        kind: "skill",
        name,
        description: String(skill?.interface?.shortDescription || skill?.shortDescription || skill?.description || "").trim() || undefined,
      });
    }
  }
  skillPathsByName = nextPaths;
  return actions;
};

const resolveActionInput = async (action) => {
  if (!action) return null;
  const kind = String(action.kind || "");
  const name = String(action.name || "").trim();
  if (kind !== "skill" || !name) throw new Error("ACTION_NOT_SUPPORTED");
  await getActions(false);
  const path = skillPathsByName.get(name);
  if (!path) throw new Error("ACTION_NOT_FOUND");
  return { type: "skill", name, path };
};

const pathEnvKey = (env, platform = process.platform) => {
  if (platform !== "win32") return "PATH";
  const matchingKeys = Object.keys(env).filter((key) => key.toLowerCase() === "path");
  return matchingKeys.includes("Path") ? "Path" : matchingKeys.at(-1) ?? "PATH";
};

const getWindowsCommandNames = (command) => {
  if (process.platform !== "win32") return [command];
  const supported = new Set([".com", ".exe", ".cmd", ".bat"]);
  const configured = String(process.env.PATHEXT || "")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => supported.has(ext));
  const extensions = [...new Set([...configured, ".com", ".exe", ".cmd", ".bat"])];
  const lower = command.toLowerCase();
  if (extensions.some((ext) => lower.endsWith(ext))) return [command];
  return extensions.map((ext) => `${command}${ext}`);
};

const findCommandsOnPath = (command) => {
  const key = pathEnvKey(process.env);
  const matches = [];
  const seen = new Set();
  const dirs = String(process.env[key] || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of getWindowsCommandNames(command)) {
      const candidate = join(dir, name);
      const cacheKey = process.platform === "win32" ? candidate.toLowerCase() : candidate;
      if (!seen.has(cacheKey) && existsSync(candidate)) {
        seen.add(cacheKey);
        matches.push(candidate);
      }
    }
  }
  return matches;
};

const checkCodexExecutable = (candidate) => {
  const invocation = getCodexCommandInvocation(candidate, ["--version"]);
  const result = spawnSync(invocation.command, invocation.args, {
    env: process.env,
    encoding: "utf8",
    timeout: 5000,
  });
  if (!result.error && result.status === 0) {
    cachedCodexVersion = parseCodexVersion(result.stdout) ?? parseCodexVersion(result.stderr);
    return { usable: true };
  }
  const detail = [
    result.error?.message,
    result.stderr,
    result.stdout,
  ].filter(Boolean).join("\n").trim();
  return { usable: false, error: detail || `exit code ${result.status ?? "unknown"}` };
};

const resolveCodexExecutable = () => {
  if (process.env.CODEX_PATH && existsSync(process.env.CODEX_PATH)) {
    return process.env.CODEX_PATH;
  }

  const candidates = findCommandsOnPath("codex");
  const errors = [];
  for (const candidate of candidates) {
    const check = checkCodexExecutable(candidate);
    if (check.usable) return candidate;
    errors.push(`${candidate}: ${check.error}`);
  }

  if (candidates.length > 0) {
    throw new Error(`Unable to launch Codex CLI. Checked ${candidates.length} candidate(s).\n${errors.slice(0, 3).join("\n")}`);
  }

  if (process.platform === "win32") {
    throw new Error("Unable to locate Codex CLI. Install it from Hpp Agent settings, use `npm install -g @openai/codex`, or set CODEX_PATH to codex.exe.");
  }

  throw new Error("Unable to locate Codex CLI. Install it from Hpp Agent settings, use `npm install -g @openai/codex`, or set CODEX_PATH to the codex executable.");
};

/** Codex 0.163 起才有 features.async_compaction；未知版本宁可不开，避免旧 app-server 拒绝配置。 */
let cachedCodexVersion = undefined;
const parseCodexVersion = (text) => {
  const match = String(text || "").match(/\bv?(\d+)\.(\d+)\.(\d+)\b/i);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

const getCodexVersion = () => {
  if (cachedCodexVersion !== undefined) return cachedCodexVersion;
  cachedCodexVersion = null;
  try {
    const executable = resolveCodexExecutable();
    if (cachedCodexVersion) return cachedCodexVersion;
    const invocation = getCodexCommandInvocation(executable, ["--version"]);
    const result = spawnSync(invocation.command, invocation.args, {
      env: process.env,
      encoding: "utf8",
      timeout: 5000,
    });
    cachedCodexVersion = parseCodexVersion(`${result.stdout || ""}\n${result.stderr || ""}`);
  } catch {
    cachedCodexVersion = null;
  }
  return cachedCodexVersion;
};

const supportsCompactionConfig = () => {
  const version = getCodexVersion();
  if (!version) return false;
  const [major, minor, patch] = version;
  return major > 0 || minor > 163 || (minor === 163 && patch >= 0);
};

// 与 Codex ProviderCapabilities::from_config 一致。仅支持 Responses 并不代表
// 渠道能接收 compaction_trigger。显式声明优先，绝不替第三方渠道强开 V2。
const resolveCompactionMode = (config) => {
  if (!isRecord(config)) return undefined;
  const profile = config.profiles?.[config.profile];
  const budget = profile?.features?.token_budget ?? config.features?.token_budget;
  if (budget === true || budget?.enabled === true) return undefined;
  const providerId = profile?.model_provider || config.model_provider || "openai";
  const provider = config.model_providers?.[providerId];
  const remote = provider?.capabilities?.remote_compaction;
  if (remote != null) return remote === "v2" ? "background" : "token-limit";
  const isAzure = /^azure$/i.test(provider?.name || "")
    || /openai\.azure\.|cognitiveservices\.azure\.|aoai\.azure\.|azure-api\.|azurefd\.|windows\.net\/openai/i.test(provider?.base_url || "");
  return providerId === "openai" || provider?.name === "OpenAI" || isAzure ? "background" : "token-limit";
};

const startAppServer = async () => {
  if (appServerReady) return appServerReady;

  configuredDeveloperInstructions = "";
  configuredDeveloperInstructionsLoaded = false;

  appServerReady = new Promise((resolve, reject) => {
    let settled = false;
    const executablePath = resolveCodexExecutable();
    const env = { ...process.env };
    if (!env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE) {
      env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "codex_sdk_ts";
    }

    const invocation = getCodexCommandInvocation(executablePath, ["app-server", "--stdio"]);
    const child = spawn(invocation.command, invocation.args, {
      cwd: projectPath || process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    });
    appServer = child;
    appServerForCleanup = child;

    const finishInit = async () => {
      try {
        await rpcRequest("initialize", {
          clientInfo: { name: "hpp", title: "HPP", version: "1.0.0" },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            mcpServerOpenaiFormElicitation: true,
          },
        });
        rpcNotify("initialized");
        if (!settled) {
          settled = true;
          resolve();
        }
      } catch (error) {
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    };

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        handleRpcMessage(JSON.parse(line));
      } catch {
        // Ignore non-protocol output.
      }
    });

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString();
      if (text) process.stderr.write(`[codex-app-server] ${text}`);
    });

    let transportTerminated = false;
    const handleTransportTermination = (error) => {
      if (transportTerminated) return;
      transportTerminated = true;
      if (appServer === child) {
        appServer = null;
        appServerReady = null;
      }
      // 只有 disposeSession 才拥有终止该 child 的责任；不能因管道先断就丢引用。
      appServerForCleanup = child;
      failPendingRpc(error);
      if (!settled) {
        settled = true;
        reject(error);
      }
      if (aborting) return;
      if (promptRunning) {
        pendingUIRequest = null;
        abortRequested = false;
        send({
          type: "process_event",
          entryType: "error",
          title: "Codex app-server disconnected",
          detail: error?.message || String(error),
          state: "error",
        });
        finishPrompt();
      }
      send({ type: "agent_disconnected", detail: error?.message || String(error) });
    };

    child.stdout?.on("end", () => {
      handleTransportTermination(new Error("Codex app-server output pipe closed before the process exited"));
    });

    child.stdin?.on("error", (error) => {
      handleTransportTermination(new Error(`Codex app-server input pipe closed: ${error.message}`));
    });

    child.on("error", (error) => {
      handleTransportTermination(error);
    });

    child.on("exit", (code, signal) => {
      handleTransportTermination(new Error(`Codex app-server exited with ${signal || code}`));
    });

    setTimeout(() => void finishInit(), 0);
  });

  return appServerReady;
};

const failPendingRpc = (error) => {
  manualCompaction?.fail(error);
  for (const pending of pendingRpc.values()) {
    clearTimeout(pending.timeout);
    pending.reject(error);
  }
  pendingRpc.clear();
};

const waitForProcessExit = (child, timeoutMs) => {
  if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve(true);
  if (child.signalCode !== null && child.signalCode !== undefined) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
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
};

const killProcessTree = (child) => {
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
    return;
  }
  child.kill("SIGKILL");
};

const writeRpc = (message) => {
  if (!appServer?.stdin?.writable) throw new Error("Codex app-server is not running");
  appServer.stdin.write(`${JSON.stringify(message)}\n`);
};

const rpcRequest = (method, params, timeoutMs = 120000) => {
  const id = ++nextRpcId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`Codex app-server request timed out: ${method}`));
    }, timeoutMs);
    pendingRpc.set(id, { method, resolve, reject, timeout });
    try {
      writeRpc({ id, method, params });
    } catch (error) {
      clearTimeout(timeout);
      pendingRpc.delete(id);
      reject(error);
    }
  });
};

const getThreadIdFromResult = (result) =>
  result?.thread?.id ||
  result?.threadId ||
  result?.id ||
  result?.thread?.threadId ||
  "";

const requestThreadFork = async (sourceThreadId) => {
  const params = buildThreadParams();
  const attempts = [
    { threadId: sourceThreadId, ...params },
    { threadId: sourceThreadId },
  ];
  let lastError = null;
  for (const forkParams of attempts) {
    try {
      const result = await rpcRequest("thread/fork", forkParams, 30000);
      const forkedThreadId = getThreadIdFromResult(result);
      if (forkedThreadId) return forkedThreadId;
      lastError = new Error("Codex app-server did not return a forked thread id");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Codex thread/fork failed");
};

const requestThreadRollback = async (targetThreadId, numTurns) => {
  if (numTurns <= 0) return targetThreadId;
  const result = await rpcRequest("thread/rollback", {
    threadId: targetThreadId,
    numTurns,
  }, 30000);
  return getThreadIdFromResult(result) || targetThreadId;
};

const requestThreadTurns = async (sourceThreadId) => {
  const attempts = [
    ["thread/read", { threadId: sourceThreadId, includeTurns: true }],
    ["thread/turns/list", {
      threadId: sourceThreadId,
      cursor: null,
      limit: THREAD_TURNS_PAGE_LIMIT,
      sortDirection: "asc",
      itemsView: "full",
    }],
    ["thread/turns/list", {
      threadId: sourceThreadId,
      cursor: null,
      limit: THREAD_TURNS_PAGE_LIMIT,
      sortDirection: "asc",
    }],
  ];
  let lastError = null;
  for (const [method, params] of attempts) {
    try {
      const result = await rpcRequest(method, params, 30000);
      const turns = normalizeCodexTurns(result);
      if (turns.length > 0) return turns;
      lastError = new Error(`${method} did not return turns`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Codex app-server did not return thread turns");
};

const getLegacyRollbackTurnCount = (command) =>
  Math.max(0, Number(command.rollbackUserMessageCount || 0));

const resolveRollbackTurnCount = async (command, sourceThreadId) => {
  const legacyRollbackTurnCount = getLegacyRollbackTurnCount(command);
  if (!Number.isInteger(legacyRollbackTurnCount)) {
    throw new Error("source Codex rollback turn count is invalid");
  }

  const targetTurnId = String(command.targetTurnId || "").trim();
  try {
    const turns = await requestThreadTurns(sourceThreadId);
    if (targetTurnId) {
      const rollbackTurnCount = getRollbackTurnCountForTarget(turns, targetTurnId);
      if (rollbackTurnCount !== null) return rollbackTurnCount;
    }

    const sourceTurnIndex = Number(command.sourceUserMessageIndex);
    const rollbackTurnCount = getRollbackTurnCountForIndex(turns, sourceTurnIndex);
    if (rollbackTurnCount !== null) return rollbackTurnCount;
  } catch {
    // Older app-server versions may not expose turn listing. Keep the legacy
    // count path as a fallback so fork remains available.
  }

  return legacyRollbackTurnCount;
};

const forkCodexSession = async (command) => {
  await startAppServer();
  const sourceThreadId = command.sourceSessionFilePath || threadId;
  if (!sourceThreadId) {
    return { supported: true, success: false, reason: "source Codex thread is not initialized" };
  }

  const originalThreadId = threadId;
  const originalActiveThreadId = activeThreadId;
  forkRequestActive = true;
  try {
    const rollbackTurnCount = await resolveRollbackTurnCount(command, sourceThreadId);
    const forkedThreadId = await requestThreadFork(sourceThreadId);
    const sessionFilePath = await requestThreadRollback(forkedThreadId, rollbackTurnCount);
    return {
      supported: true,
      success: true,
      sessionFilePath,
    };
  } catch (error) {
    const message = error?.message || String(error);
    const unsupported = /unknown method|method not found|unsupported|not found/i.test(message);
    return {
      supported: !unsupported,
      success: false,
      reason: unsupported ? "Codex app-server does not expose thread/fork in this version" : undefined,
      error: message,
    };
  } finally {
    forkRequestActive = false;
    threadId = originalThreadId;
    activeThreadId = originalActiveThreadId;
  }
};

const rpcNotify = (method, params) => {
  writeRpc(params === undefined ? { method } : { method, params });
};

const rpcRespond = (id, result) => {
  writeRpc({ id, result });
};

const rpcReject = (id, message, code = -32000) => {
  writeRpc({ id, error: { code, message } });
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const interruptTurn = async (turnId, timeoutMs = 5000) => {
  if (!turnId || interruptedTurnIds.has(turnId)) return;
  const targetThreadId = activeThreadId || threadId;
  if (!targetThreadId) return;
  interruptedTurnIds.add(turnId);
  try {
    await rpcRequest("turn/interrupt", { threadId: targetThreadId, turnId }, timeoutMs);
  } catch {
    // The turn may already have completed or the app-server may be shutting down.
  }
};

const getTurnId = (params) =>
  params?.turn?.id ||
  params?.turnId ||
  params?.item?.turnId ||
  params?.item?.turn?.id ||
  null;

const getTurnClientUserMessageId = (params) =>
  params?.turn?.clientUserMessageId ||
  params?.turn?.client_user_message_id ||
  params?.clientUserMessageId ||
  params?.client_user_message_id ||
  params?.item?.clientUserMessageId ||
  params?.item?.client_user_message_id ||
  "";

const shouldIgnoreTurnNotification = (params) => {
  const turnId = getTurnId(params);
  if (turnId && ignoredTurnIds.has(turnId)) return true;

  const clientUserMessageId = String(getTurnClientUserMessageId(params) || "");
  if (clientUserMessageId && interruptedPromptIds.has(clientUserMessageId)) {
    if (turnId) {
      ignoredTurnIds.add(turnId);
      void interruptTurn(turnId);
    }
    return true;
  }

  if (clientUserMessageId && activePromptId && clientUserMessageId !== activePromptId) {
    if (turnId) {
      ignoredTurnIds.add(turnId);
      void interruptTurn(turnId);
    }
    return true;
  }

  if (turnId && activeTurnId && turnId !== activeTurnId) {
    ignoredTurnIds.add(turnId);
    return true;
  }

  return false;
};

const handleRpcMessage = (message) => {
  if (Object.prototype.hasOwnProperty.call(message, "id") && !message.method) {
    const pending = pendingRpc.get(message.id);
    if (!pending) return;
    pendingRpc.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) {
      pending.reject(new Error(message.error.message || stringifyValue(message.error)));
    } else {
      pending.resolve(message.result);
    }
    return;
  }

  if (message.method && Object.prototype.hasOwnProperty.call(message, "id")) {
    handleServerRequest(message);
    return;
  }

  if (message.method) {
    handleServerNotification(message.method, message.params || {});
  }
};

const getImageExtension = (mimeType) => {
  const normalized = String(mimeType || "").toLowerCase();
  if (normalized.includes("jpeg") || normalized.includes("jpg")) return ".jpg";
  if (normalized.includes("webp")) return ".webp";
  if (normalized.includes("gif")) return ".gif";
  return ".png";
};

const materializeImages = async (images) => {
  if (!Array.isArray(images) || images.length === 0) {
    return { entries: [], cleanup: async () => {} };
  }

  const dir = await mkdtemp(join(tmpdir(), "hpp-codex-images-"));
  const entries = [];

  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const rawData = String(image?.data || "").replace(/^data:.*?;base64,/, "");
    if (!rawData) continue;
    const filePath = join(dir, `image-${index + 1}${getImageExtension(image?.mimeType)}`);
    await writeFile(filePath, Buffer.from(rawData, "base64"));
    entries.push({ type: "localImage", path: filePath });
  }

  return {
    entries,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
};

const cleanupActiveImages = async () => {
  const cleanups = activeImageCleanups;
  activeImageCleanups = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch {
      // Temporary image cleanup should not affect turn state.
    }
  }
};

const registerActiveImageCleanup = (cleanup) => {
  if (typeof cleanup === "function") activeImageCleanups.push(cleanup);
};

const buildInput = (message, images, actionInput) => {
  const text = activePlanModeEnabled ? `${PLAN_MODE_INSTRUCTIONS}\n\n${message || ""}` : (message || "");
  const input = [];
  if (actionInput) input.push(actionInput);
  if (text) input.push({ type: "text", text, text_elements: [] });
  if (input.length === 0 && images.length === 0) {
    input.push({ type: "text", text: "Please continue.", text_elements: [] });
  }
  return [...input, ...images];
};

const combineDeveloperInstructions = (configuredInstructions, hostSystemPrompt) => {
  const configured = String(configuredInstructions || "").trim();
  const host = String(hostSystemPrompt || "").trim();
  if (!host) return "";
  if (!configured || configured === host || configured.endsWith(`\n\n${host}`)) return configured || host;
  return `${configured}\n\n${host}`;
};

const getHostDeveloperInstructions = () => combineDeveloperInstructions(
  configuredDeveloperInstructions,
  activeHostSystemPrompt,
);

// Codex's collaboration mode takes precedence over thread-level developer
// instructions. Include the host policy in the mode payload as well, so Plan
// mode cannot silently drop the language rule. The legacy config key remains
// in buildThreadParams for older app-server versions, while current versions
// consume the native camelCase field.
const getTurnDeveloperInstructions = () => {
  const hostInstructions = getHostDeveloperInstructions();
  if (!activePlanModeEnabled) return hostInstructions;
  return [PLAN_MODE_INSTRUCTIONS, hostInstructions].filter(Boolean).join("\n\n");
};

const loadRuntimeConfig = async () => {
  if (configuredDeveloperInstructionsLoaded) return;
  configuredDeveloperInstructionsLoaded = true;
  configuredDeveloperInstructions = "";
  try {
    const result = await rpcRequest("config/read", {
      cwd: projectPath,
      includeLayers: false,
    }, 5000);
    if (typeof result?.config?.developer_instructions === "string") {
      configuredDeveloperInstructions = result.config.developer_instructions.trim();
    }
    if (supportsCompactionConfig()) nativeCompactionMode = resolveCompactionMode(result?.config);
  } catch {
    // Older app-server versions may not implement config/read. Host guidance
    // must still work, even when existing developer instructions cannot be
    // discovered and merged.
  }
};

const buildThreadParams = () => {
  const askPermissionEnabled = activePermissionMode === "ask";
  const automaticPermissionEnabled = activePermissionMode === "auto";
  const fullAccessEnabled = activePermissionMode === "full-access";
  const developerInstructions = getHostDeveloperInstructions();
  const config = {
    ...(activePlanModeEnabled
      ? {
          collaboration_mode: "Plan",
          include_collaboration_mode_instructions: true,
        }
      : {}),
    ...(activeHostSystemPrompt
      ? {
          // Kept as a compatibility fallback for older app-server builds.
          developer_instructions: developerInstructions,
        }
      : {}),
  };
  if (activeAsyncCompaction !== undefined) {
    config.features = {
      async_compaction: activeAsyncCompaction === false
        ? false
        : {
            enabled: true,
            ...(typeof activeAsyncCompaction === "number"
              ? { model_async_compact_threshold_percent: activeAsyncCompaction }
              : {}),
          },
    };
  }
  if (activeCompactionTokenLimit !== undefined) {
    config.model_auto_compact_token_limit = activeCompactionTokenLimit;
  }
  const params = {
    cwd: projectPath,
    sandbox: askPermissionEnabled
      ? "read-only"
      : automaticPermissionEnabled
        ? "workspace-write"
        : "danger-full-access",
    approvalPolicy: fullAccessEnabled ? "never" : "on-request",
    // This is the native app-server field. `config.developer_instructions`
    // above is not sufficient on current Codex releases.
    developerInstructions: developerInstructions || undefined,
    config: Object.keys(config).length > 0 ? config : undefined,
    serviceName: "HPP",
    threadSource: "hpp",
  };

  const effort = normalizeReasoningEffort(thinkingLevel);
  if (effort) params.config = { ...(params.config || {}), model_reasoning_effort: effort };
  if (currentModelId && currentModelId !== DEFAULT_MODEL_ID) params.model = currentModelId;
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
};

const getRequestModelId = () =>
  currentModelId && currentModelId !== DEFAULT_MODEL_ID ? currentModelId : undefined;

const buildTurnCollaborationMode = () => ({
  mode: activePlanModeEnabled ? "plan" : "default",
  settings: {
    model: getRequestModelId() || "",
    reasoning_effort: normalizeReasoningEffort(thinkingLevel) || null,
    developer_instructions: getTurnDeveloperInstructions() || null,
  },
});

const isMissingThreadRolloutError = (error) =>
  /no rollout found for thread id\b/i.test(error?.message || String(error));

const startThread = async () => {
  const result = await rpcRequest("thread/start", buildThreadParams());
  threadId = result?.thread?.id;
  activeThreadId = threadId;
  if (!threadId) throw new Error("Codex app-server did not return a thread id");
  loadedThreadCompaction = { threadId, setting: activeAsyncCompaction, limit: activeCompactionTokenLimit };
  send({ type: "session_file_path", sessionFilePath: threadId, threadId });
  return threadId;
};

const ensureThread = async () => {
  await startAppServer();
  if (threadId) {
    const target = threadId;
    // 已加载的线程会接受 resume 却忽略 config。仅阈值变化时先释放订阅，
    // 再从同一个 rollout 恢复，等待两次 RPC 完成后才允许发出下一轮输入。
    const reload = loadedThreadCompaction?.threadId === target
      && (loadedThreadCompaction.setting !== activeAsyncCompaction
        || loadedThreadCompaction.limit !== activeCompactionTokenLimit);
    try {
      if (reload) {
        reloadingThreadId = target;
        await rpcRequest("thread/unsubscribe", { threadId: target }, 10000);
      }
      const result = await rpcRequest("thread/resume", {
        threadId: target,
        ...buildThreadParams(),
      });
      threadId = result?.thread?.id || target;
      activeThreadId = threadId;
      loadedThreadCompaction = { threadId, setting: activeAsyncCompaction, limit: activeCompactionTokenLimit };
      send({ type: "session_file_path", sessionFilePath: threadId, threadId });
      return threadId;
    } catch (error) {
      // 重配失败时不能静默切到空白会话，保留原线程供重试。
      if (reload || !isMissingThreadRolloutError(error)) throw error;
      threadId = null;
      activeThreadId = null;
    } finally {
      reloadingThreadId = null;
    }
  }

  return startThread();
};

const startStream = () => {
  if (streamStarted) return;
  streamStarted = true;
  send({ type: "agent_start" });
  send({ type: "stream_start", role: "assistant" });
};

const sendTurnMetadata = (turnId) => {
  const nativeTurnId = String(turnId || "").trim();
  if (!nativeTurnId) return;
  send({
    type: "turn_metadata",
    nativeTurnId,
    turnId: nativeTurnId,
    clientUserMessageId: activePromptId || undefined,
    threadId: activeThreadId || threadId || undefined,
  });
};

const resetTurnState = () => {
  clearPendingSteer();
  streamStarted = false;
  finalResponse = "";
  activeTurnId = null;
  commandOutputByItemId = new Map();
  reasoningTextByItemId = new Map();
  agentTextByItemId = new Map();
  agentMessagePhaseByItemId = new Map();
  itemStartedAtMsByItemId = new Map();
  spawnEventIdByThreadId = new Map();
  activityDisplayEventIdByItemId = new Map();
  startedActivityEventIdByThreadId = new Map();
  completedItemIds = new Set();
  fileChangeDiffsByItemId = new Map();
  latestTurnDiffFiles = [];
  diffSourceSequence = 0;
  latestTurnDiffSequence = 0;
  itemFileChangeSequenceByPath = new Map();
  anonymousFileChangeSequence = 0;
  compactionNotice = null;
  interruptedTurnIds = new Set();
};

const normalizeQuestionOption = (option) => ({
  label: String(option?.label ?? option?.value ?? option ?? ""),
  value: String(option?.label ?? option?.value ?? option ?? ""),
  description: option?.description,
});

const normalizeUserInputQuestions = (questions) => {
  if (!Array.isArray(questions)) return [];
  return questions.map((question, index) => ({
    id: question?.id || `question-${index + 1}`,
    header: question?.header,
    question: String(question?.question || question?.prompt || question?.title || `Question ${index + 1}`),
    options: Array.isArray(question?.options) ? question.options.map(normalizeQuestionOption).filter((option) => option.label) : [],
    multiSelect: false,
    allowOther: !!question?.isOther,
    isSecret: !!question?.isSecret,
  }));
};

const handleServerRequest = (message) => {
  if (abortRequested && Object.prototype.hasOwnProperty.call(message, "id")) {
    rpcReject(message.id, "Turn was interrupted");
    return;
  }

  switch (message.method) {
    case "item/tool/requestUserInput":
      handleRequestUserInput(message);
      break;
    case "mcpServer/elicitation/request":
      handleMcpElicitationRequest(message);
      break;
    case "item/commandExecution/requestApproval":
      handleApprovalRequest(message, "command", "accept", "decline");
      break;
    case "item/fileChange/requestApproval":
      handleApprovalRequest(message, "file", "accept", "decline");
      break;
    case "execCommandApproval":
      handleApprovalRequest(message, "command", "approved", "denied");
      break;
    case "applyPatchApproval":
      handleApprovalRequest(message, "file", "approved", "denied");
      break;
    case "item/permissions/requestApproval":
      if (activePermissionMode === "full-access") {
        rpcRespond(message.id, {
          permissions: message.params?.permissions || {},
          scope: "turn",
        });
      } else {
        handlePermissionsApprovalRequest(message);
      }
      break;
    case "currentTime/read":
      rpcRespond(message.id, { currentTimeAt: Math.floor(Date.now() / 1000) });
      break;
    case "account/chatgptAuthTokens/refresh":
    case "attestation/generate":
      rpcReject(message.id, `${message.method} is not supported by HPP`);
      break;
    default:
      rpcReject(message.id, `Unsupported Codex app-server request: ${message.method}`);
      break;
  }
};

const handleApprovalRequest = (message, approvalKind, acceptDecision, declineDecision) => {
  const params = message.params || {};
  const command = Array.isArray(params.command) ? params.command.join(" ") : params.command;
  const fileChanges = isRecord(params.fileChanges)
    ? Object.keys(params.fileChanges).join("\n")
    : params.grantRoot || "";
  const requestText = approvalKind === "command"
    ? `允许 Codex 执行命令${command ? `: ${command}` : ""}`
    : `允许 Codex 修改文件${fileChanges ? `:\n${fileChanges}` : ""}`;
  const requestId = `codex-request-${message.id}`;
  pendingUIRequest = {
    id: requestId,
    rpcId: message.id,
    params,
    questions: [{
      id: "approval",
      question: requestText,
      options: [
        { label: "允许", value: "accept", description: params.reason || undefined },
        { label: "拒绝", value: "decline" },
      ],
    }],
    approval: { acceptDecision, declineDecision },
  };
  startStream();
  send({
    type: "process_event",
    entryType: "question",
    kind: "question",
    requestId,
    method: "confirm",
    title: "Codex 请求权限",
    message: requestText,
    prompt: "Codex 请求权限",
    state: "running",
  });
};

const handlePermissionsApprovalRequest = (message) => {
  const params = message.params || {};
  const permissions = isRecord(params.permissions) ? params.permissions : {};
  const permissionSummary = Object.keys(permissions).join("、") || "额外能力";
  const requestText = `允许 Codex 使用${permissionSummary}`;
  const requestId = `codex-request-${message.id}`;
  pendingUIRequest = {
    id: requestId,
    rpcId: message.id,
    params,
    questions: [{
      id: "approval",
      question: requestText,
      options: [
        { label: "允许", value: "accept", description: params.reason || undefined },
        { label: "拒绝", value: "decline" },
      ],
    }],
    permissionsApproval: { permissions },
  };
  startStream();
  send({
    type: "process_event",
    entryType: "question",
    kind: "question",
    requestId,
    method: "confirm",
    title: "Codex 请求权限",
    message: requestText,
    prompt: "Codex 请求权限",
    state: "running",
  });
};

const handleRequestUserInput = (message) => {
  const params = message.params || {};
  const questions = normalizeUserInputQuestions(params.questions);
  const requestId = `codex-request-${message.id}`;
  pendingUIRequest = {
    id: requestId,
    rpcId: message.id,
    params,
    questions,
  };
  startStream();
  send({
    type: "process_event",
    entryType: "question",
    kind: "question",
    requestId,
    method: "item/tool/requestUserInput",
    title: questions[0]?.question ? `正在询问用户: ${questions[0].question}` : "正在询问用户",
    questions,
    prompt: questions[0]?.question,
    state: "running",
  });
};

const jsonSchemaToOptions = (schema) => {
  if (!isRecord(schema)) return [];
  const enumValues = Array.isArray(schema.enum) ? schema.enum : [];
  const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : [];
  return enumValues.map((value, index) => ({
    label: String(enumNames[index] || value),
    value: String(value),
  }));
};

const mcpElicitationQuestions = (params) => {
  const schema = params?.requestedSchema;
  if (!isRecord(schema)) {
    return [{
      id: "response",
      question: params?.message || "Please provide input",
      options: [],
    }];
  }

  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const questions = Object.entries(properties).map(([id, property]) => {
    const prop = isRecord(property) ? property : {};
    return {
      id,
      header: required.includes(id) ? "Required" : undefined,
      question: String(prop.title || prop.description || id),
      options: jsonSchemaToOptions(prop),
      allowOther: prop.type !== "boolean" && !Array.isArray(prop.enum),
    };
  });

  return questions.length > 0
    ? questions
    : [{
        id: "response",
        question: params?.message || "Please provide input",
        options: jsonSchemaToOptions(schema),
      }];
};

const handleMcpElicitationRequest = (message) => {
  const params = message.params || {};
  const questions = mcpElicitationQuestions(params);
  const requestId = `codex-request-${message.id}`;
  pendingUIRequest = {
    id: requestId,
    rpcId: message.id,
    params,
    questions,
    mcpElicitation: true,
  };
  startStream();
  send({
    type: "process_event",
    entryType: "question",
    kind: "question",
    requestId,
    method: "mcpServer/elicitation/request",
    title: params.message ? `正在询问用户: ${params.message}` : "正在询问用户",
    questions,
    prompt: params.message || questions[0]?.question,
    state: "running",
  });
};

const responseAnswersToCodex = (response) => {
  const rawAnswers = Array.isArray(response?.answers)
    ? response.answers
    : Array.isArray(response?.result?.answers)
      ? response.result.answers
      : [];
  const answers = {};
  const questions = pendingUIRequest?.questions || [];

  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    const answer = rawAnswers.find((item) => item?.id === question.id || item?.questionIndex === index) || rawAnswers[index];
    if (!answer) continue;
    const values = [];
    if (Array.isArray(answer.values)) values.push(...answer.values);
    if (Array.isArray(answer.answers)) values.push(...answer.answers);
    if (answer.label) values.push(answer.label);
    if (answer.value) values.push(answer.value);
    if (answer.answer) values.push(answer.answer);
    if (answer.custom) values.push(answer.custom);
    const normalizedValues = values.map((value) => String(value)).filter(Boolean);
    if (normalizedValues.length > 0) {
      answers[question.id] = { answers: normalizedValues };
    }
  }

  return { answers };
};

const responseAnswersToMcpElicitation = (response) => {
  const codexShape = responseAnswersToCodex(response);
  const content = {};
  for (const [id, answer] of Object.entries(codexShape.answers || {})) {
    const values = Array.isArray(answer?.answers) ? answer.answers : [];
    content[id] = values.length <= 1 ? values[0] ?? "" : values;
  }
  return { action: "accept", content, _meta: null };
};

const responseToApproval = (response) => {
  const answer = responseAnswersToCodex(response).answers?.approval?.answers?.[0] || "";
  const decision = response?.confirmed === true || String(answer).toLowerCase() === "accept"
    ? pendingUIRequest?.approval?.acceptDecision
    : pendingUIRequest?.approval?.declineDecision;
  return { decision: decision || "decline" };
};

const runUIResponse = (response) => {
  if (!pendingUIRequest || response?.id !== pendingUIRequest.id) {
    throw new Error(response?.id
      ? `Unknown Codex UI request: ${response.id}`
      : "Codex UI response is missing request id");
  }

  const rpcId = pendingUIRequest.rpcId;
  let result;
  if (response?.cancelled) {
    if (pendingUIRequest.approval) {
      result = { decision: pendingUIRequest.approval.declineDecision };
    } else if (pendingUIRequest.permissionsApproval) {
      result = { permissions: {}, scope: "turn" };
    } else if (pendingUIRequest.mcpElicitation) {
      result = { action: "cancel", content: null, _meta: null };
    } else {
      result = { answers: {} };
    }
  } else if (pendingUIRequest.approval) {
    result = responseToApproval(response);
  } else if (pendingUIRequest.permissionsApproval) {
    const accepted = response?.confirmed === true || String(
      responseAnswersToCodex(response).answers?.approval?.answers?.[0] || "",
    ).toLowerCase() === "accept";
    result = {
      permissions: accepted ? pendingUIRequest.permissionsApproval.permissions : {},
      scope: "turn",
    };
  } else if (pendingUIRequest.mcpElicitation) {
    result = responseAnswersToMcpElicitation(response);
  } else {
    result = responseAnswersToCodex(response);
  }

  pendingUIRequest = null;
  rpcRespond(rpcId, result);
};

const emitCommandItem = (item, phase) => {
  const terminal = phase === "completed" || item.status === "completed" || item.status === "failed";
  const outputText = item.aggregatedOutput || commandOutputByItemId.get(item.id) || "";
  const command = item.command || "";
  // 如果命令事件带有意图字段就保留供 Hpp 优先展示，
  // 没有该字段时由界面从命令（包括 PowerShell 包装）生成中文动作标题。
  const description = [item.description, item.commandDescription, item.reason]
    .find((value) => typeof value === "string" && value.trim());
  send({
    type: terminal ? "tool_end" : "tool_start",
    toolName: "shell",
    toolCallId: item.id,
    toolKind: "run_command",
    args: { command, cwd: item.cwd },
    command,
    ...(description ? { description: description.trim().replace(/\s+/g, " ") } : {}),
    result: terminal ? { output: outputText, exit_code: item.exitCode, status: item.status } : undefined,
    outputText,
    detail: truncate([command ? `$ ${command}` : "", outputText].filter(Boolean).join("\n")),
    exitCode: typeof item.exitCode === "number" ? item.exitCode : undefined,
    isError: item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0),
  });
};

const countPatchChanges = (patch) => ({
  additions: (String(patch || "").match(/^\+[^+]/gm) || []).length,
  deletions: (String(patch || "").match(/^-[^-]/gm) || []).length,
});

const normalizeDiffPath = (filePath) => String(filePath || "").replace(/\\/g, "/");

/**
 * 判断一份补丁是否真的表达了变更。
 *
 * provider 有时只回报文件路径 + modified 状态却不给补丁。下游拿到空补丁后会
 * 渲染出「+0 -0」的假改动，而撤销时空补丁无法反向应用，用户看到的就是
 * 「改了但撤不掉」。这类条目一律拦掉：宁可不出 diff，也不编造无法撤销的改动。
 */
const patchDescribesChange = (patch) => {
  if (typeof patch !== "string") return false;
  const trimmed = patch.trim();
  if (!trimmed) return false;
  // 无 hunk 但声明了生命周期 —— 空文件的新建/删除，属于真实变更。
  if (/^(?:new file mode|deleted file mode)\s/m.test(trimmed)) return true;
  if (!trimmed.split("\n").some((line) => line.startsWith("@@"))) return false;
  return /^\+[^+]/m.test(trimmed) || /^-[^-]/m.test(trimmed);
};

const toProjectRelativePath = (filePath) => {
  const value = String(filePath || "");
  if (!value || !projectPath || !isAbsolute(value)) return value;
  try {
    const relativePath = relative(projectPath, value);
    if (relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath)) {
      return relativePath;
    }
  } catch {
    // Fall through to the original path.
  }
  return value;
};

const getChangeFilePath = (change) => toProjectRelativePath(
  change?.path ||
  change?.file ||
  change?.filePath ||
  change?.file_path ||
  change?.move_path ||
  change?.movePath ||
  ""
);

const getChangeKind = (change) => {
  const candidates = [change?.kind, change?.status, change?.type]
    .map((value) => String(value || "").trim().toLowerCase());
  if (candidates.some((value) => ["add", "added", "create", "created", "new"].includes(value))) return "add";
  if (candidates.some((value) => ["delete", "deleted", "remove", "removed"].includes(value))) return "delete";
  return "update";
};

const firstChangeString = (change, keys) => {
  for (const key of keys) {
    const value = change?.[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
};

const splitContentLines = (content) => {
  const lines = String(content || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
};

const buildWholeFilePatch = (filePath, kind, content) => {
  const pathForDiff = normalizeDiffPath(filePath);
  const lines = splitContentLines(content);
  const lineCount = lines.length;
  if (kind === "add") {
    return [
      `diff --git a/${pathForDiff} b/${pathForDiff}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${pathForDiff}`,
      `@@ -0,0 +1,${lineCount} @@`,
      ...lines.map((line) => `+${line}`),
    ].join("\n");
  }
  if (kind === "delete") {
    return [
      `diff --git a/${pathForDiff} b/${pathForDiff}`,
      "deleted file mode 100644",
      `--- a/${pathForDiff}`,
      "+++ /dev/null",
      `@@ -1,${lineCount} +0,0 @@`,
      ...lines.map((line) => `-${line}`),
    ].join("\n");
  }
  return "";
};

const getPatchFromChange = (change, filePath, kind) => {
  const directPatch = firstChangeString(change, [
    "unified_diff",
    "unifiedDiff",
    "patch",
    "diff",
  ]);
  if (directPatch) return directPatch;

  const content = firstChangeString(change, ["content", "old_content", "oldContent", "new_content", "newContent"]);
  if ((kind === "add" || kind === "delete") && content) {
    return buildWholeFilePatch(filePath, kind, content);
  }
  return "";
};

const getFilesFromChanges = (changes) => {
  if (!Array.isArray(changes)) return [];
  return changes
    .map((change) => {
      const filePath = getChangeFilePath(change);
      if (!filePath) return null;
      const kind = getChangeKind(change);
      const patch = getPatchFromChange(change, filePath, kind);
      const stats = countPatchChanges(patch);
      return {
        file: filePath,
        label: basename(filePath),
        action: kind === "add" ? "written" : "edited",
        status: kind === "add" ? "added" : kind === "delete" ? "deleted" : "modified",
        statusExplicit: kind === "add" || kind === "delete",
        patch,
        additions: stats.additions,
        deletions: stats.deletions,
      };
    })
    .filter(Boolean);
};

const parseUnifiedDiffPath = (line, prefix) => {
  if (!line.startsWith(prefix)) return "";
  let value = line.slice(prefix.length).split("\t", 1)[0].trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\([\\"])/g, "$1");
  }
  if (value === "/dev/null") return value;
  return value.replace(/^[ab]\//, "");
};

const getFilesFromUnifiedDiff = (patch) => {
  const lines = String(patch || "").replace(/\r\n?/g, "\n").split("\n");
  const starts = [];
  lines.forEach((line, index) => {
    if (line.startsWith("diff --git ")) starts.push(index);
  });
  const sections = starts.length > 0
    ? starts.map((start, index) => lines.slice(start, starts[index + 1] || lines.length).join("\n"))
    : [lines.join("\n")];
  return sections.flatMap((section) => {
    const sectionLines = section.split("\n");
    const oldPath = parseUnifiedDiffPath(sectionLines.find((line) => line.startsWith("--- ")) || "", "--- ");
    const newPath = parseUnifiedDiffPath(sectionLines.find((line) => line.startsWith("+++ ")) || "", "+++ ");
    const filePath = newPath !== "/dev/null" ? newPath : oldPath !== "/dev/null" ? oldPath : "";
    const counts = countPatchChanges(section);
    // A header-only/mode-only or otherwise empty aggregate is not a usable
    // content snapshot. Keep item-level patches as the fallback instead of
    // allowing this placeholder to erase them.
    if (!filePath || !sectionLines.some((line) => line.startsWith("@@")) || counts.additions + counts.deletions === 0) return [];
    return getFilesFromChanges([{ path: filePath, kind: "update", patch: section }]);
  });
};

const getFileChangeDisplayFiles = (files) => files.map((file) => ({
  file: file.file,
  label: file.label,
}));

const cacheFileChangeDiffs = (itemId, changes) => {
  const files = getFilesFromChanges(changes);
  if (files.length === 0) return;
  const key = String(itemId || `anonymous-file-change-${++anonymousFileChangeSequence}`);
  fileChangeDiffsByItemId.set(key, files);
  const sequence = ++diffSourceSequence;
  for (const file of files) itemFileChangeSequenceByPath.set(normalizeDiffPath(file.file), sequence);
};

const emitCachedFileChangeDiffs = () => {
  const filesByPath = new Map();
  for (const file of [...fileChangeDiffsByItemId.values()].flat()) {
    filesByPath.set(normalizeDiffPath(file.file), file);
  }
  // The turn-level event is the latest aggregate for files it includes, while
  // item snapshots remain necessary for files omitted by partial aggregates
  // (notably empty adds/deletes). Preserve both sources without duplicating a
  // file that appears in the aggregate.
  for (const file of latestTurnDiffFiles) {
    const itemSequence = itemFileChangeSequenceByPath.get(normalizeDiffPath(file.file)) || 0;
    if (itemSequence <= latestTurnDiffSequence) {
      filesByPath.set(normalizeDiffPath(file.file), file);
    }
  }
  const diffs = [...filesByPath.values()].map((file) => ({
    file: file.file,
    patch: file.patch || "",
    additions: file.additions || 0,
    deletions: file.deletions || 0,
    status: file.status,
    statusExplicit: file.statusExplicit === true,
  })).filter((diff) => (
    // 只保留真的表达了变更的条目。statusExplicit 单独放行是危险的：provider
    // 报 modified + 空补丁 + 0/0 时同样会命中它。生命周期（added/deleted）
    // 才允许没有内容增删。
    patchDescribesChange(diff.patch)
    || diff.additions > 0
    || diff.deletions > 0
    || (diff.statusExplicit && (diff.status === "added" || diff.status === "deleted"))
  ));
  fileChangeDiffsByItemId = new Map();
  latestTurnDiffFiles = [];
  diffSourceSequence = 0;
  latestTurnDiffSequence = 0;
  itemFileChangeSequenceByPath = new Map();
  if (diffs.length > 0) send({ type: "diff_update", diffs });
};

const emitFileChangeItem = (item, phase) => {
  const terminal = phase === "completed" || item.status === "completed" || item.status === "failed";
  const files = getFilesFromChanges(item.changes);
  // patchUpdated carries the authoritative, latest snapshot. Keep the tool
  // timeline focused on paths/status and emit the diff once at turn settlement.
  if (terminal && item.status !== "failed") cacheFileChangeDiffs(item.id, item.changes);
  send({
    type: terminal ? "tool_end" : "tool_start",
    toolName: "file_change",
    toolCallId: item.id,
    toolKind: "edit_file",
    args: { changes: item.changes },
    result: terminal ? { status: item.status } : undefined,
    detail: files.map((file) => file.file).join("\n"),
    files: getFileChangeDisplayFiles(files),
    isError: item.status === "failed",
  });
};

const emitMcpToolItem = (item, phase) => {
  const terminal = phase === "completed" || item.status === "completed" || item.status === "failed";
  const toolName = [item.server, item.tool].filter(Boolean).join(".") || item.tool || "mcp_tool";
  const resultText = item.error?.message || stringifyValue(item.result || item.contentItems);
  send({
    type: terminal ? "tool_end" : "tool_start",
    toolName,
    toolCallId: item.id,
    toolKind: "unknown",
    args: item.arguments,
    result: item.result || item.contentItems,
    outputText: resultText,
    errorText: item.error?.message,
    detail: truncate(resultText),
    isError: item.status === "failed" || !!item.error || item.success === false,
  });
};

const emitWebSearchItem = (item, phase) => {
  send({
    type: phase === "completed" ? "tool_end" : "tool_start",
    toolName: "web_search",
    toolCallId: item.id,
    toolKind: "web_search",
    args: { query: item.query },
    result: phase === "completed" ? { query: item.query, action: item.action } : undefined,
    detail: item.query,
    isError: false,
  });
};

const getDelta = (map, id, nextText) => {
  const previous = map.get(id) || "";
  map.set(id, nextText || "");
  if (!nextText) return "";
  if (nextText.startsWith(previous)) return nextText.slice(previous.length);
  return nextText;
};

const getAgentMessagePhase = (item) => {
  const hasExplicitPhase = Object.prototype.hasOwnProperty.call(item, "phase");
  const explicitPhase = typeof item.phase === "string" ? item.phase : null;
  if (hasExplicitPhase || !agentMessagePhaseByItemId.has(item.id)) {
    agentMessagePhaseByItemId.set(item.id, explicitPhase);
  }
  return agentMessagePhaseByItemId.get(item.id) || null;
};

const getTimestampMs = (value) => {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : undefined;
};

const getItemLifecycleTiming = (itemId, phase, lifecycle) => {
  const explicitStartedAt = getTimestampMs(lifecycle?.startedAtMs);
  if (phase === "started" && !itemStartedAtMsByItemId.has(itemId)) {
    itemStartedAtMsByItemId.set(itemId, explicitStartedAt ?? Date.now());
  } else if (explicitStartedAt !== undefined) {
    itemStartedAtMsByItemId.set(itemId, explicitStartedAt);
  }

  const startedAt = itemStartedAtMsByItemId.get(itemId);
  const completedAt = phase === "completed"
    ? getTimestampMs(lifecycle?.completedAtMs) ?? Date.now()
    : undefined;
  return {
    timestamp: startedAt ?? completedAt ?? Date.now(),
    startedAt,
    completedAt,
  };
};

const normalizeSubagentStatus = (status, fallback = "running") => {
  switch (String(status || "")) {
    case "pendingInit":
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "completed":
    case "shutdown":
      return "completed";
    case "errored":
    case "notFound":
    case "error":
    case "failed":
      return "error";
    case "interrupted":
      return "interrupted";
    default:
      return fallback;
  }
};

const getSubagentLabel = (agentPath, threadId) => {
  const segment = String(agentPath || "").split(/[\\/]/).filter(Boolean).pop() || "";
  if (segment && segment !== "root") {
    const label = segment.replace(/[_-]+/g, " ").trim();
    return label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : segment;
  }
  const shortId = String(threadId || "").slice(0, 8);
  return shortId ? `Agent ${shortId}` : "Sub-agent";
};

const rememberSubagentMetadata = (threadId, metadata) => {
  const id = String(threadId || "");
  if (!id) return;
  const previous = subagentMetadataByThreadId.get(id) || {};
  subagentMetadataByThreadId.set(id, {
    ...previous,
    ...(metadata.path ? { path: String(metadata.path) } : {}),
    ...(metadata.model ? { model: String(metadata.model) } : {}),
  });
};

const buildSubagent = (threadId, state, item, fallbackStatus = "running") => {
  const id = String(threadId || "");
  const metadata = subagentMetadataByThreadId.get(id) || {};
  const path = String(metadata.path || "");
  const model = String(item?.model || metadata.model || "");
  const message = typeof state?.message === "string" && state.message ? state.message : undefined;
  const status = normalizeSubagentStatus(state?.status, fallbackStatus);
  return {
    id,
    label: getSubagentLabel(path, id),
    status,
    ...(model ? { model } : {}),
    ...(path ? { path } : {}),
    ...(message ? { message } : {}),
  };
};

const getSubagentEventState = (subagents, fallback = "running") => {
  const statuses = subagents.map((subagent) => subagent.status);
  if (statuses.includes("error")) return "error";
  if (statuses.includes("interrupted")) return "interrupted";
  if (statuses.includes("running") || statuses.includes("pending")) return "running";
  if (statuses.length > 0 && statuses.every((status) => status === "completed")) return "completed";
  return fallback;
};

const getCollabEventTitle = (tool, state) => {
  if (state === "error") return "工作失败";
  if (state === "interrupted") return "已中断";
  switch (tool) {
    case "spawnAgent":
      return "已开始工作";
    case "sendInput":
      return "已更新";
    case "resumeAgent":
      return "已继续工作";
    case "closeAgent":
      return "已停止";
    case "wait":
      return state === "completed" ? "已完成" : "正在工作";
    default:
      return state === "completed" ? "已完成" : "正在工作";
  }
};

const emitCollabAgentItem = (item, phase, lifecycle) => {
  const tool = String(item.tool || "");
  const receiverThreadIds = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.map((id) => String(id || "")).filter(Boolean)
    : [];
  const agentsStates = isRecord(item.agentsStates) ? item.agentsStates : {};
  const targetThreadIds = [...new Set([...receiverThreadIds, ...Object.keys(agentsStates)])];
  const timing = getItemLifecycleTiming(item.id, phase, lifecycle);
  if (targetThreadIds.length === 0) return;
  const fallbackStatus = item.status === "failed"
    ? "error"
    : tool === "closeAgent"
      ? "completed"
      : "running";
  const precedingActivityEventId = tool === "spawnAgent" && targetThreadIds.length === 1
    ? startedActivityEventIdByThreadId.get(targetThreadIds[0])
    : undefined;
  const displayEventId = tool === "spawnAgent" && targetThreadIds.length === 1
    ? precedingActivityEventId || item.id
    : item.id;

  for (const targetThreadId of targetThreadIds) {
    rememberSubagentMetadata(targetThreadId, { model: item.model });
    if (tool === "spawnAgent") spawnEventIdByThreadId.set(targetThreadId, displayEventId);
  }
  const subagents = targetThreadIds.map((targetThreadId) =>
    buildSubagent(targetThreadId, isRecord(agentsStates[targetThreadId]) ? agentsStates[targetThreadId] : null, item, fallbackStatus)
  );
  const fallbackEventState = item.status === "failed"
    ? "error"
    : tool === "closeAgent"
      ? "completed"
      : "running";
  const state = getSubagentEventState(subagents, fallbackEventState);
  send({
    type: "subagent_event",
    id: displayEventId,
    toolCallId: item.id,
    phase,
    action: tool || "collaboration",
    tool: tool || undefined,
    title: getCollabEventTitle(tool, state),
    detail: item.prompt ? truncate(item.prompt) : undefined,
    state,
    subagents,
    timestamp: timing.timestamp,
    startedAt: timing.startedAt,
    completedAt: timing.completedAt,
    senderThreadId: item.senderThreadId,
    receiverThreadIds,
    prompt: item.prompt,
    model: item.model,
    reasoningEffort: item.reasoningEffort,
    collabStatus: item.status,
  });
  if (tool === "spawnAgent" && phase === "completed") {
    for (const targetThreadId of targetThreadIds) {
      startedActivityEventIdByThreadId.delete(targetThreadId);
      if (precedingActivityEventId) spawnEventIdByThreadId.delete(targetThreadId);
    }
  }
};

const emitSubagentActivityItem = (item, phase, lifecycle) => {
  const agentThreadId = String(item.agentThreadId || "");
  const currentThreadId = String(activeThreadId || threadId || "");
  if (!agentThreadId || agentThreadId === currentThreadId) return;
  const activityKind = String(item.kind || "interacted");
  const status = activityKind === "started"
    ? "running"
    : activityKind === "interrupted"
      ? "interrupted"
      : "completed";
  rememberSubagentMetadata(agentThreadId, { path: item.agentPath });
  const subagent = buildSubagent(agentThreadId, { status }, null, status);
  const activityTiming = getItemLifecycleTiming(item.id, phase, lifecycle);
  let displayEventId = activityDisplayEventIdByItemId.get(item.id);
  if (!displayEventId && activityKind === "started") {
    displayEventId = spawnEventIdByThreadId.get(agentThreadId);
    if (displayEventId) activityDisplayEventIdByItemId.set(item.id, displayEventId);
    else startedActivityEventIdByThreadId.set(agentThreadId, item.id);
  }
  const eventId = displayEventId || item.id;
  const relatedStartedAt = displayEventId ? itemStartedAtMsByItemId.get(displayEventId) : undefined;
  send({
    type: "subagent_event",
    id: eventId,
    toolCallId: displayEventId || undefined,
    sourceActivityId: item.id,
    phase,
    action: activityKind,
    activityKind,
    title: activityKind === "started" ? "已开始工作" : activityKind === "interrupted" ? "已中断" : "已更新",
    state: status,
    subagents: [subagent],
    timestamp: relatedStartedAt ?? activityTiming.timestamp,
    startedAt: relatedStartedAt ?? activityTiming.startedAt,
    completedAt: displayEventId ? undefined : activityTiming.completedAt,
    activityTimestamp: activityTiming.timestamp,
    activityStartedAt: activityTiming.startedAt,
    activityCompletedAt: activityTiming.completedAt,
  });
  if (phase === "completed" && displayEventId) {
    activityDisplayEventIdByItemId.delete(item.id);
    spawnEventIdByThreadId.delete(agentThreadId);
  }
};

const handleItem = (item, phase, lifecycle) => {
  if (!promptRunning || abortRequested) return;
  if (!item?.id || !item?.type) return;
  if (phase === "completed" && completedItemIds.has(item.id)) return;

  switch (item.type) {
    case "agentMessage": {
      const text = String(item.text || "");
      const delta = getDelta(agentTextByItemId, item.id, text);
      const messagePhase = getAgentMessagePhase(item);
      if (messagePhase === "commentary") {
        if (delta) send({ type: "commentary_delta", itemId: item.id, delta });
        if (phase === "completed") send({ type: "commentary_end", itemId: item.id, content: text });
      } else {
        if (delta) send({ type: "stream_delta", delta });
        if (phase === "completed") finalResponse = text;
      }
      break;
    }
    case "plan": {
      const text = String(item.text || "");
      const delta = getDelta(agentTextByItemId, item.id, text);
      if (delta) send({ type: "stream_delta", delta });
      if (phase === "completed") finalResponse = text;
      break;
    }
    case "reasoning": {
      const text = [
        ...(Array.isArray(item.summary) ? item.summary : []),
        ...(Array.isArray(item.content) ? item.content : []),
      ].join("\n");
      const delta = getDelta(reasoningTextByItemId, item.id, text);
      if (delta) send({ type: "thinking_delta", delta });
      if (phase === "completed") send({ type: "thinking_end" });
      break;
    }
    case "commandExecution":
      emitCommandItem(item, phase);
      break;
    case "fileChange":
      emitFileChangeItem(item, phase);
      break;
    case "mcpToolCall":
    case "dynamicToolCall":
      emitMcpToolItem(item, phase);
      break;
    case "webSearch":
      emitWebSearchItem(item, phase);
      break;
    case "sleep":
      send({
        type: "process_event",
        entryType: "status",
        title: "Codex is waiting",
        detail: `${item.durationMs || 0}ms`,
        state: phase === "completed" ? "completed" : "running",
      });
      break;
    case "contextCompaction":
      // 生成后台摘要期间仍可继续工作。等新上下文真正就绪再清除用量，
      // 同回合内的多次压缩由 completedItemIds 分别去重。
      if (phase === "completed") {
        if (compactionNotice !== "legacy") {
          send({ type: "context_compaction", id: item.id, phase: "completed" });
        }
        compactionNotice = "item";
      }
      break;
    case "collabAgentToolCall":
      emitCollabAgentItem(item, phase, lifecycle);
      break;
    case "subAgentActivity":
      emitSubagentActivityItem(item, phase, lifecycle);
      break;
    case "imageView":
      send({
        type: phase === "completed" ? "tool_end" : "tool_start",
        toolName: "view_image",
        toolCallId: item.id,
        toolKind: "read_file",
        args: { path: item.path },
        result: phase === "completed" ? { path: item.path } : undefined,
        detail: item.path,
        isError: false,
      });
      break;
    case "imageGeneration":
      send({
        type: phase === "completed" ? "tool_end" : "tool_start",
        toolName: "image_generation",
        toolCallId: item.id,
        toolKind: "unknown",
        args: { revisedPrompt: item.revisedPrompt },
        result: phase === "completed" ? { result: item.result, savedPath: item.savedPath, status: item.status } : undefined,
        detail: item.savedPath || item.result,
        isError: item.status === "failed",
      });
      break;
  }

  if (phase === "completed") completedItemIds.add(item.id);
};

const handleTurnStarted = (params) => {
  if (shouldIgnoreTurnNotification(params)) return;
  activeTurnId = params.turn?.id || params.turnId || activeTurnId;
  activeThreadId = params.threadId || activeThreadId;
  sendTurnMetadata(activeTurnId);
  if (abortRequested) {
    void interruptTurn(activeTurnId);
    return;
  }
  if (!promptRunning) return;
  startStream();
  send({
    type: "process_event",
    entryType: "status",
    title: "Codex is processing",
    state: "running",
  });
};

const handleTurnCompleted = (params) => {
  if (shouldIgnoreTurnNotification(params)) return;
  if (!promptRunning || abortRequested) return;
  const turn = params.turn || {};
  sendTurnMetadata(turn.id || params.turnId || activeTurnId);
  if (Array.isArray(turn.items)) {
    for (const item of turn.items) handleItem(item, "completed");
  }
  const isActiveTurn = !activeTurnId || !turn.id || activeTurnId === turn.id;
  if (!isActiveTurn) return;
  const turnFailed = isCodexTurnFailure(turn.status);
  send({
    type: "process_event",
    entryType: turnFailed ? "error" : "status",
    title: turnFailed ? "Codex turn failed" : "Codex completed",
    detail: turn.error ? stringifyValue(turn.error) : undefined,
    state: turnFailed ? "error" : "completed",
  });
  finishPrompt();
};

// codex 这几类通知的字段名不统一：warning 用 message，configWarning 用 summary。
// 只读 message 会退化成没有信息量的 "Codex warning"（用户看不出要改什么）。
// 首行当标题、其余行进详情；并按文本去重 —— 同一段文本在 initialize 和
// thread/start 会各来一次（configWarning + warning）。
// 注意：会话初始化阶段（没有在跑的回合）的这些提示不进对话流，见下面的分支。
const emittedNoticeKeys = new Set();
const formatCodexNotice = (params) => {
  const raw = params.message || params.summary || params.text || params.description;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { title: "Codex warning", detail: params.details || params.help };
  const [firstLine, ...rest] = text.split(/\r?\n/);
  const detail = [...rest, params.details, params.help]
    .filter((line) => typeof line === "string" && line.trim())
    .join("\n");
  return { title: firstLine.trim(), detail: detail || undefined };
};

const handleServerNotification = (method, params) => {
  const compact = manualCompaction;
  if (compact && ["turn/started", "turn/completed", "thread/compacted"].includes(method)) {
    const turnId = getTurnId(params);
    if (!compact.threadId || params.threadId !== compact.threadId || (compact.turnId && turnId !== compact.turnId)) return;
    if (method === "turn/started") {
      compact.turnId = turnId;
      if (compact.cancelled) void interruptTurn(turnId);
    } else if (method === "turn/completed" && compact.turnId) {
      if (isCodexTurnFailure(params.turn?.status)) compact.fail(new Error(stringifyValue(params.turn.error) || "Codex 压缩回合未完成"));
      else compact.finish();
    } else if (method === "thread/compacted" && !compact.turnId) {
      // 兼容不发独立 turn/started 的旧协议；新版必须等上面的同一 turn 退出。
      compact.finish();
    }
    return;
  }
  switch (method) {
    case "thread/started":
      if (forkRequestActive) break;
      threadId = params.thread?.id || params.threadId || threadId;
      activeThreadId = threadId;
      if (threadId) send({ type: "session_file_path", sessionFilePath: threadId, threadId });
      break;
    case "turn/started":
      handleTurnStarted(params);
      break;
    case "turn/completed":
      handleTurnCompleted(params);
      break;
    case "thread/tokenUsage/updated": {
      // 协议把用量分成 total（会话累计）与 last（最近一个 turn），上下文占用只能取 last：
      // total 会随会话无限增长，拿去和 modelContextWindow 比会超过 100%。
      if (!promptRunning || abortRequested) break;
      const usage = params?.tokenUsage || {};
      const last = usage.last || {};
      const inputTokens = Number(last.inputTokens) || 0;
      const outputTokens = Number(last.outputTokens) || 0;
      const cachedInputTokens = Number(last.cachedInputTokens) || 0;
      const contextWindow = Number(usage.modelContextWindow) || 0;
      const turnId = String(params?.turnId || activeTurnId || "");
      if (turnId !== tokenUsageTurnId) {
        tokenUsageTurnId = turnId;
        tokenUsageTurnBaseline = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      }
      // 回合增量用于累计消耗，contextTokens 取 last.inputTokens 这个绝对值当上下文占用。
      const deltaInputTokens = inputTokens - tokenUsageTurnBaseline.inputTokens;
      const deltaOutputTokens = outputTokens - tokenUsageTurnBaseline.outputTokens;
      const deltaCachedInputTokens = cachedInputTokens - tokenUsageTurnBaseline.cachedInputTokens;
      tokenUsageTurnBaseline = { inputTokens, outputTokens, cachedInputTokens };
      // 原生压缩后同一回合的输入可能骤降，即使没有正增量也要更新上下文圆环。
      if (deltaInputTokens === 0 && deltaOutputTokens <= 0) break;
      send({
        type: "token_usage",
        inputTokens: Math.max(0, deltaInputTokens),
        outputTokens: Math.max(0, deltaOutputTokens),
        cacheInputTokens: Math.max(0, deltaCachedInputTokens),
        contextTokens: inputTokens,
        ...(contextWindow > 0 ? { contextWindow } : {}),
      });
      break;
    }
    case "turn/plan/updated":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      if (Array.isArray(params.plan)) {
        send({
          type: "plan_update",
          steps: params.plan
            .map((step, index) => ({
              id: String(step.id || step.stepId || `codex-plan-${index}`),
              title: String(
                step.step ||
                step.text ||
                step.title ||
                step.description ||
                `Task ${index + 1}: description unavailable`
              ),
              status: step.status || step.state || "pending",
            }))
            .filter((step) => step.title.trim()),
        });
      }
      break;
    case "item/started":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      // turn/steer returns as soon as the input is queued. Codex delays the
      // corresponding userMessage item until the previous model response has
      // finished and it is about to make the next model request. Match the
      // caller-provided client id so old reasoning/tool/assistant items cannot
      // prematurely move the guidance bubble.
      if (
        pendingSteerGuidanceId &&
        params.item?.type === "userMessage" &&
        String(params.item.clientId || params.item.client_id || "") === pendingSteerGuidanceId
      ) {
        steerResponseStarted = true;
        maybeEmitSteerDelivered();
      }
      handleItem(params.item, "started", params);
      break;
    case "item/completed":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      handleItem(params.item, "completed", params);
      break;
    case "item/agentMessage/delta":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      startStream();
      if (params.itemId) {
        const nextText = `${agentTextByItemId.get(params.itemId) || ""}${params.delta || ""}`;
        agentTextByItemId.set(params.itemId, nextText);
      }
      if (params.delta) {
        const messagePhase = agentMessagePhaseByItemId.get(params.itemId) || null;
        send(messagePhase === "commentary"
          ? { type: "commentary_delta", itemId: params.itemId, delta: params.delta }
          : { type: "stream_delta", delta: params.delta });
      }
      break;
    case "item/plan/delta":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      startStream();
      if (params.itemId) {
        const nextText = `${agentTextByItemId.get(params.itemId) || ""}${params.delta || ""}`;
        agentTextByItemId.set(params.itemId, nextText);
      }
      if (params.delta) send({ type: "stream_delta", delta: params.delta });
      break;
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      startStream();
      if (params.itemId) {
        const nextText = `${reasoningTextByItemId.get(params.itemId) || ""}${params.delta || ""}`;
        reasoningTextByItemId.set(params.itemId, nextText);
      }
      if (params.delta) send({ type: "thinking_delta", delta: params.delta });
      break;
    case "item/reasoning/summaryPartAdded":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      startStream();
      if (params.text) send({ type: "thinking_delta", delta: params.text });
      break;
    case "item/commandExecution/outputDelta":
    case "command/exec/outputDelta":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      if (params.itemId) {
        commandOutputByItemId.set(params.itemId, `${commandOutputByItemId.get(params.itemId) || ""}${params.delta || ""}`);
      }
      break;
    case "item/fileChange/patchUpdated":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested) return;
      if (Array.isArray(params.changes)) {
        cacheFileChangeDiffs(params.itemId || params.item?.id, params.changes);
      }
      break;
    case "turn/diff/updated":
      if (shouldIgnoreTurnNotification(params)) return;
      if (!promptRunning || abortRequested || typeof params.diff !== "string") return;
      const turnDiffFiles = getFilesFromUnifiedDiff(params.diff);
      // Some server versions can publish an empty/partial turn-level update
      // before the item-level patch is complete. Do not let an unparseable
      // aggregate erase a valid item snapshot.
      if (turnDiffFiles.length === 0) return;
      const explicitStatuses = new Map(
        [...fileChangeDiffsByItemId.values()]
          .flat()
          .filter((file) => file.statusExplicit === true && (file.status === "added" || file.status === "deleted"))
          .map((file) => [normalizeDiffPath(file.file), file.status]),
      );
      latestTurnDiffSequence = ++diffSourceSequence;
      latestTurnDiffFiles = turnDiffFiles.map((file) => {
        const explicitStatus = explicitStatuses.get(normalizeDiffPath(file.file));
        return explicitStatus
          ? { ...file, status: explicitStatus, statusExplicit: true }
          : file;
      });
      break;
    case "thread/compacted": {
      if (shouldIgnoreTurnNotification(params) || (params.threadId && params.threadId !== threadId)) break;
      const compactionId = `${params.threadId || threadId || "thread"}:${params.turnId || "turn"}`;
      if (!compactionNotice) {
        compactionNotice = "legacy";
        send({ type: "context_compaction", id: compactionId, phase: "completed" });
      }
      break;
    }
    case "warning":
    case "guardianWarning":
    case "deprecationNotice":
    case "configWarning": {
      const notice = formatCodexNotice(params);
      const noticeKey = `${notice.title}\n${notice.detail || ""}`;
      const repeated = emittedNoticeKeys.has(noticeKey);
      emittedNoticeKeys.add(noticeKey);
      // 配置/环境层面的提示不进对话流（只写日志）：configWarning/deprecationNotice 专门报这类问题，
      // 而 codex 还会在 initialize 报完后、thread/start（首次 prompt 时才发生）用 warning 重发同一段文本，
      // 以及回合之外冒出来的提示 —— 这些都不属于本回合内容，塞进对话只会变成噪音。
      const isEnvironmentNotice = !promptRunning
        || abortRequested
        || repeated
        || method === "configWarning"
        || method === "deprecationNotice";
      if (isEnvironmentNotice) {
        process.stderr.write(`[codex-notice] ${method}: ${notice.title}${notice.detail ? ` | ${notice.detail}` : ""}\n`);
        break;
      }
      send({
        type: "process_event",
        entryType: "status",
        title: notice.title,
        detail: notice.detail,
        state: "completed",
      });
      break;
    }
    case "thread/closed":
      if (reloadingThreadId && params.threadId === reloadingThreadId) break;
      if (params.threadId && params.threadId === threadId) {
        threadId = null;
        activeThreadId = null;
        send({ type: "agent_disconnected" });
      }
      break;
    case "error":
      if (!promptRunning || abortRequested) return;
      if (isRetryingCodexError(params)) {
        send({
          type: "process_event",
          id: CODEX_RECONNECT_ENTRY_ID,
          entryType: "status",
          title: getCodexReconnectTitle(params),
          state: "running",
        });
        break;
      }
      send({
        type: "process_event",
        entryType: "error",
        title: "Codex error",
        detail: getCodexFinalErrorDetail(params),
        state: "error",
      });
      pendingUIRequest = null;
      abortRequested = false;
      finishPrompt();
      break;
  }
};

const finishPrompt = () => {
  if (!promptRunning || pendingUIRequest || abortRequested) return;
  const promptId = activePromptId;
  clearPendingSteer();
  emitCachedFileChangeDiffs();
  send({ type: "stream_end", content: finalResponse, force: true });
  send({ type: "agent_end" });
  send({ type: "prompt_done", id: promptId });
  promptRunning = false;
  activePromptId = null;
  activePlanModeEnabled = false;
  activePermissionMode = "auto";
  activeTurnId = null;
  void cleanupActiveImages();
};

const runPrompt = async (command) => {
  if (manualCompaction) throw new Error("CODEX_COMPACTING");
  if (promptRunning) throw new Error("Codex is already running");

  promptRunning = true;
  aborting = false;
  abortRequested = false;
  abortedPromptId = null;
  activePromptId = command.id;
  activePlanModeEnabled = !!command.planModeEnabled;
  if (typeof command.hostSystemPrompt === "string") {
    activeHostSystemPrompt = command.hostSystemPrompt.trim();
  }
  activePermissionMode = ["ask", "auto", "full-access"].includes(command.permissionMode)
    ? command.permissionMode
    : "auto";
  activeAsyncCompaction = undefined;
  activeCompactionTokenLimit = undefined;
  if (nativeCompactionMode === "background") {
    const percent = command.contextCompactionThreshold;
    if (command.contextCompactionThresholdCustom === false) {
      activeAsyncCompaction = true;
    } else if (Number.isFinite(percent)) {
      activeAsyncCompaction = percent >= 100 ? false : Math.max(1, Math.round(percent));
    }
  } else if (nativeCompactionMode === "token-limit"
    && command.contextCompactionThreshold < 100
    && Number.isSafeInteger(command.contextCompactionTokenLimit)
    && command.contextCompactionTokenLimit > 0) {
    activeCompactionTokenLimit = command.contextCompactionTokenLimit;
  }
  resetTurnState();
  send({ type: "accepted", id: command.id });
  startStream();

  try {
    await cleanupActiveImages();
    const imagePayload = await materializeImages(command.images);
    registerActiveImageCleanup(imagePayload.cleanup);
    const actionInput = await resolveActionInput(command.action);
    await startAppServer();
    if (activeHostSystemPrompt) await loadRuntimeConfig();
    const nextThreadId = await ensureThread();
    if (!promptRunning || activePromptId !== command.id) return;
    const result = await rpcRequest("turn/start", {
      threadId: nextThreadId,
      clientUserMessageId: command.id,
      input: buildInput(command.message, imagePayload.entries, actionInput),
      cwd: projectPath,
      approvalPolicy: activePermissionMode === "full-access" ? "never" : "on-request",
      sandboxPolicy: activePermissionMode === "ask"
        ? { type: "readOnly", networkAccess: false }
        : activePermissionMode === "full-access"
          ? { type: "dangerFullAccess" }
          : {
              type: "workspaceWrite",
              writableRoots: [projectPath],
              networkAccess: false,
            },
      model: getRequestModelId(),
      effort: normalizeReasoningEffort(thinkingLevel),
      collaborationMode: buildTurnCollaborationMode(),
    });
    if (abortRequested) {
      const startedTurnId = result?.turn?.id || result?.turnId || activeTurnId;
      if (startedTurnId) {
        ignoredTurnIds.add(startedTurnId);
        void interruptTurn(startedTurnId);
      }
      return;
    }
    if (!promptRunning || activePromptId !== command.id) return;
    activeTurnId = result?.turn?.id || result?.turnId || activeTurnId;
    sendTurnMetadata(activeTurnId);
  } catch (error) {
    if (!aborting && !abortRequested && promptRunning && activePromptId === command.id) {
      send({
        type: "process_event",
        entryType: "error",
        title: "Codex request failed",
        detail: error?.message || String(error),
        state: "error",
      });
      finishPrompt();
    }
  }
};

const waitForActiveTurn = async (timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  while (promptRunning && !activeTurnId && Date.now() < deadline) {
    await sleep(100);
  }
  return activeTurnId;
};

const runGuidance = async (command) => {
  if (manualCompaction) throw new Error("CODEX_COMPACTING");
  if (!promptRunning || abortRequested) {
    throw new Error("Codex has no active turn to guide");
  }

  if (typeof command.hostSystemPrompt === "string") {
    activeHostSystemPrompt = command.hostSystemPrompt.trim();
  }

  const turnId = await waitForActiveTurn();
  const currentThreadId = activeThreadId || threadId;
  if (!promptRunning || abortRequested || !turnId || !currentThreadId) {
    throw new Error("Codex has no active turn to guide");
  }

  const imagePayload = await materializeImages(command.images);
  let cleanupRegistered = false;
  clearPendingSteer();
  pendingSteerGuidanceId = command.id;
  try {
    if (!promptRunning || abortRequested) {
      clearPendingSteer();
      return;
    }
    const result = await rpcRequest("turn/steer", {
      threadId: currentThreadId,
      clientUserMessageId: command.id,
      input: buildInput(command.message, imagePayload.entries),
      expectedTurnId: turnId,
      collaborationMode: buildTurnCollaborationMode(),
    }, 25000);
    registerActiveImageCleanup(imagePayload.cleanup);
    cleanupRegistered = true;
    if (!promptRunning || abortRequested) {
      clearPendingSteer();
      return;
    }
    activeTurnId = result?.turnId || activeTurnId;
    sendTurnMetadata(activeTurnId);
    // Always put acceptance on the worker pipe before delivery. If the
    // matching userMessage notification raced ahead of the RPC response,
    // maybeEmitSteerDelivered flushes the latched delivery immediately after.
    send({ type: "guidance_done", id: command.id });
    steerAccepted = true;
    maybeEmitSteerDelivered();
  } catch (error) {
    if (pendingSteerGuidanceId === command.id) clearPendingSteer();
    throw error;
  } finally {
    if (!cleanupRegistered) await imagePayload.cleanup();
  }
};

const abortPrompt = async (command) => {
  if (manualCompaction) {
    manualCompaction.cancelled = true;
    if (manualCompaction.turnId) void interruptTurn(manualCompaction.turnId);
    send({ type: "aborted", id: command.id });
    return;
  }
  if (abortRequested) {
    send({ type: "aborted", id: command.id, promptId: abortedPromptId });
    return;
  }
  aborting = true;
  abortRequested = true;
  clearPendingSteer();
  abortedPromptId = activePromptId;
  if (abortedPromptId) interruptedPromptIds.add(abortedPromptId);
  const turnId = activeTurnId;
  const pendingRequestRpcId = pendingUIRequest?.rpcId;
  pendingUIRequest = null;

  if (pendingRequestRpcId) rpcReject(pendingRequestRpcId, "Turn was interrupted");
  if (turnId) void interruptTurn(turnId, 5000);

  send({
    type: "process_event",
    entryType: "status",
    title: "Codex interrupted",
    state: "interrupted",
  });
  emitCachedFileChangeDiffs();
  send({ type: "stream_end", content: finalResponse, force: true });
  send({ type: "agent_end" });
  send({ type: "prompt_done", id: abortedPromptId });
  send({ type: "aborted", id: command.id, promptId: abortedPromptId });
  promptRunning = false;
  activePromptId = null;
  activePlanModeEnabled = false;
  activePermissionMode = "auto";
  activeTurnId = null;
  aborting = false;
  await cleanupActiveImages();
};

const init = async ({ projectPath: cwd, sessionFilePath, hostSystemPrompt }) => {
  await disposeSession();
  activeHostSystemPrompt = String(hostSystemPrompt || "").trim();
  projectPath = cwd;
  threadId = sessionFilePath || null;
  activeThreadId = threadId;
  await startAppServer();
  if (supportsCompactionConfig()) await loadRuntimeConfig();
  send({
    type: "ready",
    sessionFilePath: threadId,
    nativeCompactionMode,
    nativeAutoCompactionSupported: nativeCompactionMode === "background",
  });
};

const disposeSession = async () => {
  // A session switch/dispose can race the final file-change notification. Flush
  // the latest observed snapshot before resetTurnState drops turn memory.
  emitCachedFileChangeDiffs();
  promptRunning = false;
  aborting = true;
  activePromptId = null;
  activeTurnId = null;
  activeThreadId = null;
  activePlanModeEnabled = false;
  activeHostSystemPrompt = "";
  configuredDeveloperInstructions = "";
  configuredDeveloperInstructionsLoaded = false;
  activePermissionMode = "auto";
  activeAsyncCompaction = undefined;
  activeCompactionTokenLimit = undefined;
  nativeCompactionMode = undefined;
  loadedThreadCompaction = null;
  reloadingThreadId = null;
  pendingUIRequest = null;
  resetTurnState();
  await cleanupActiveImages();
  failPendingRpc(new Error("Codex worker disposed"));
  const child = appServer || appServerForCleanup;
  appServer = null;
  appServerReady = null;
  appServerForCleanup = null;
  if (child) {
    try {
      child.stdin?.end();
    } catch {}
    if (!(await waitForProcessExit(child, 1500))) {
      try { killProcessTree(child); } catch {}
      await waitForProcessExit(child, 500);
    }
  }
  aborting = false;
};

const shutdownWorker = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await disposeSession();
  } finally {
    process.exit(0);
  }
};

const handleCommand = async (command) => {
  try {
    switch (command.type) {
      case "init":
        await init(command);
        break;
      case "prompt":
        await runPrompt(command);
        break;
      case "guidance":
        await runGuidance(command);
        break;
      case "forkSession": {
        const result = await forkCodexSession(command);
        send({ type: "fork_session_result", id: command.id, ...result });
        break;
      }
      case "abort":
        await abortPrompt(command);
        break;
      case "getModels":
        send({ type: "models", id: command.id, models: await getModels() });
        break;
      case "listActions":
        send({ type: "actions", id: command.id, actions: await getActions(command.reload === true) });
        break;
      case "setModel":
        currentModelId =
          command.modelId !== DEFAULT_MODEL_ID
            ? command.modelId
            : null;
        send({ type: "model_changed", id: command.id, model: { id: command.modelId, provider: command.provider } });
        break;
      case "compact": {
        if (promptRunning || manualCompaction) throw new Error("SESSION_BUSY");
        const compactionId = `codex-compact-${command.id}`;
        const settleTimeoutMs = 165_000;
        const compact = { threadId: null, turnId: null, cancelled: false };
        const terminal = new Promise((resolve, reject) => Object.assign(compact, { finish: resolve, fail: reject }));
        manualCompaction = compact;
        send({ type: "context_compaction", id: compactionId, phase: "started", postTurn: true });
        const timer = setTimeout(() => compact.fail(new Error("压缩超时：Codex 未按时返回压缩终态")), settleTimeoutMs);
        try {
          const start = async () => {
            const target = await ensureThread();
            if (manualCompaction !== compact || compact.cancelled) throw new Error("压缩已中断");
            compact.threadId = target;
            await rpcRequest("thread/compact/start", { threadId: target }, settleTimeoutMs);
          };
          await Promise.all([start(), terminal]);
          if (compact.cancelled) throw new Error("压缩已中断");
          send({ type: "context_compaction", id: compactionId, phase: "completed" });
          send({ type: "compacted", id: command.id });
        } catch (error) {
          const detail = error?.message || String(error);
          send({ type: "context_compaction", id: compactionId, phase: "failed", detail });
          throw error;
        } finally {
          clearTimeout(timer);
          manualCompaction = null;
        }
        break;
      }
      case "setThinkingLevel":
        thinkingLevel = String(command.level || "medium");
        send({ type: "thinking_level_changed", id: command.id, level: thinkingLevel });
        break;
      case "uiResponse":
        runUIResponse(command.response);
        send({ type: "ui_response_done", id: command.id });
        break;
      case "dispose":
        await shutdownWorker();
        break;
    }
  } catch (error) {
    send({ type: "error", id: command.id, error: error?.message || String(error) });
  }
};

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    void handleCommand(JSON.parse(line));
  } catch (error) {
    send({ type: "error", error: error?.message || String(error) });
  }
});

rl.on("close", () => {
  void shutdownWorker();
});

process.on("SIGINT", () => {
  void shutdownWorker();
});

process.on("SIGTERM", () => {
  void shutdownWorker();
});

process.on("uncaughtException", (error) => {
  send({ type: "error", error: error?.message || String(error) });
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});

process.on("unhandledRejection", (error) => {
  send({ type: "error", error: error?.message || String(error) });
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});
