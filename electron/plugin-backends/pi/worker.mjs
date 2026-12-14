import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPiMessageText, resolvePiForkEntryId } from "./pi-fork-utils.mjs";
import {
  buildShellEnvironmentContract,
  detectShellFamily,
  POWERSHELL_UTF8_COMMAND_PREFIX,
  rewritePowerShellPackageManagerCommand,
  validateShellCommand,
} from "./shell-environment.mjs";
import { findBlockedPlanCommand } from "./plan-mode-policy.mjs";
import { createHppSubagentExtension, normalizeHppSubagentConfig } from "./subagent-extension.mjs";
import { createHppPresentExtension } from "./present-extension.mjs";
import { createHppTodoExtension, TODO_GUIDANCE, TODO_TOOL_NAME } from "./todo-extension.mjs";
import { installTransientProviderRetry } from "./transient-provider-retry.mjs";
import { createShellSessions } from "./shell-sessions.mjs";
import {
  createModelMaxOutputIndex,
  loadHppContextWindowIndex,
  resolveHppContextWindow,
  resolveModelMaxOutput,
} from "./model-context-window.mjs";
import { createPiCompactionSettings } from "./compaction-threshold.mjs";

// stdout 是协议通道（一行一个 JSON）。第三方 Pi 扩展或依赖的 console.log 会
// 和协议行混在一起，宿主只能当「非协议输出」丢掉，排查非常困难。
// 把这些日志统一改到 stderr（console.error 本来就是 stderr）。
for (const method of ["log", "info", "debug", "warn"]) {
  console[method] = (...args) => {
    const text = args.map((value) => {
      if (typeof value === "string") return value;
      try { return JSON.stringify(value); } catch { return String(value); }
    }).join(" ");
    try { process.stderr.write(`${text}\n`); } catch { /* ignore */ }
  };
}

const ASK_USER_PROMPT_EVENT = "rpiv:ask-user:prompt";
const DISCOVERY_TOOL_NAMES = ["grep", "find", "ls"];
const QUESTIONNAIRE_TOOLS = new Set(["ask_user_question", "questionnaire", "question"]);
const BUILTIN_SUBAGENT_PROMPT_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "subagent-prompts");
// present_files 只把路径登记给宿主，不读写文件内容；放进只读集合，
// 否则每次任务收尾都会弹一次权限确认。工作区外的路径仍然走下面的
// outsideProject 判定，由用户决定。
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "present_files", TODO_TOOL_NAME, "subagent_wait", "subagent_stop"]);
const MUTATING_TOOLS = new Set(["edit", "write"]);
// 委派型工具不直接读写文件；子任务内部的每个工具还会再走自己的权限桥。
// auto 模式再问一次会让每次派发都弹窗；多个 subagent 调用并行时，这些
// 弹窗还会挤占同一会话唯一的待答 UI 槽位。
const DELEGATION_TOOLS = new Set(["subagent", "subagent_send"]);
const PLAN_READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
// codemode 必须显式拉黑，不能靠「不在只读白名单里」兜底：它在 QuickJS 沙箱里用
// ctx.executeTool() 调工具，脚本内部的写操作是一次新的嵌套 tool_call，绕过对
// 脚本本身的检查。plan 模式只读，所以整个工具都禁掉。
const PLAN_BLOCKED_TOOLS = new Set(["edit", "write", "update_plan", "codemode"]);
// 内置扩展的可选开关。Hpp 不走 CLI 的 main()，不会自动注入 builtInExtensions，
// 只能自己按用户选择把工厂塞进 extensionFactories（需带 builtin: true 才会走
// builtin:<name> 加载路径）。
// 键顺序与 hpp-agent-plugin.json 的 options 顺序保持一致（codemode → mcp → tool_search），
// 方便对读。映射本身无序，顺序只影响可读性。
const OPTIONAL_BUILTIN_EXTENSIONS = {
  codemode: "createCodemodeExtension",
  mcp: "createMcpExtension",
  tool_search: "createToolSearchExtension",
};
// MCP 工具名形如 mcp__<server>__<tool>（server/tool 名里的 - 会被替换成 _）。
const MCP_TOOL_NAME_PATTERN = /^mcp__/;

/**
 * 从工具注册表里读某个工具的 MCP 注解。
 *
 * MCP 是唯一能给宿主提供「这个工具做什么」声明的机制：ToolAnnotations 里的
 * readOnlyHint / destructiveHint 由工具作者提供，pi 自己也在
 * extensions/mcp/tools.js 里原样透传。没有它就只能靠工具名猜，而 MCP 工具名
 * 带server 前缀，猜不出来。
 */
const getToolAnnotations = (toolName) => {
  const tool = (session?.getAllTools?.() || []).find((candidate) => candidate?.name === toolName);
  return isRecord(tool?.annotations) ? tool.annotations : null;
};

/**
 * MCP 工具的权限口径。
 *
 * 按注解分三档而不是一律询问或一律放行：
 * - readOnlyHint:true → 不改环境，与 Hpp 的 read/grep 同级，可免询问；
 * - destructiveHint:true → 可能删改数据，必须询问；
 * - 没声明注解 → 保守询问（作者没说清楚，不替它担保）。
 */
const classifyMcpToolPermission = (toolName) => {
  const annotations = getToolAnnotations(toolName);
  if (!annotations) return "ask";
  // 注解由 MCP server 自己提供；冲突时必须按更保守的 destructiveHint 处理，
  // 不能让 readOnlyHint 把破坏性操作直接放行。
  if (annotations.destructiveHint === true) return "ask";
  if (annotations.readOnlyHint === true) return "allow";
  return "ask";
};

// 工具名 → 是否可放进plan（只读）白名单。MCP 工具看注解，
// 不看名字：注解缺失的一律不进 plan，避免只读模式里混进未知的写操作。
const isReadOnlyToolName = (toolName) => {
  const normalized = normalizeToolName(toolName);
  if (READ_ONLY_TOOLS.has(normalized)) return true;
  if (MCP_TOOL_NAME_PATTERN.test(String(toolName))) {
    const annotations = getToolAnnotations(toolName);
    return annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
  }
  return false;
};
// 从映射表派生，而不是硬编码键名：插件清单里新增选项时这里自动跟上，
// 不会因为漏改而静默失效（那会让 UI 显示已开启但实际没加载）。
const DEFAULT_BUILTIN_EXTENSION_CONFIG = Object.fromEntries(
  Object.keys(OPTIONAL_BUILTIN_EXTENSIONS).map((id) => [id, false]),
);
const normalizeBuiltinExtensionConfig = (value) => {
  const config = isRecord(value) ? value : {};
  const normalized = {};
  for (const id of Object.keys(OPTIONAL_BUILTIN_EXTENSIONS)) {
    normalized[id] = config[id] === true;
  }
  return normalized;
};
const HIGH_RISK_COMMAND_PATTERN = /(?:\brm\s+(?:-[^\s]*r|--recursive)|\bsudo\b|\b(?:chmod|chown)\b|\bgit\s+(?:push|clean|reset\s+--hard)|\b(?:curl|wget|ssh|scp|rsync)\b|\b(?:npm|pnpm|yarn|pip|cargo)\s+(?:install|add|publish)|invoke-webrequest|start-process|\bshutdown\b|\breboot\b|\btaskkill\b)/i;

const FILE_DISCOVERY_GUIDANCE = [
  "当目标文件路径未知时，先使用 ls、find 或 grep 发现文件，再调用 read。",
  "不要猜测多个文件名并逐个试错。",
  "如果 bash 不可用，继续使用 ls、find 和 grep，不要反复重试基于 Shell 的文件发现。",
  // 聊天里的行内代码路径会按项目根解析后点击预览；只写裸文件名会解析到
  // 项目根下不存在的位置，点上去只会提示找不到文件。
  "回答里引用文件时给出相对项目根的完整路径（如 src/lib/foo.ts），不要只写文件名。",
].join(" ");

// 产物声明：不写进提示词的话模型基本不会主动调用 present_files，
// 产物区就只能一直靠写盘推断（临时脚本也会被列出来）。
const PRESENT_FILES_GUIDANCE = [
  "任务里产出了用户要的成品文件（报告、表格、文档、网页、图片、安装包等）时，",
  "在收尾回复前调用一次 present_files，把交付物按绝对路径列出来。",
  "只列真正交付的成品，不要列中间脚本、日志、缓存或调试截图。",
  "代码与工程资源文件（如 .ts/.py/.lua/.prefab/.unity/.json 等源码、配置、场景资源）不算产物，",
  "它们由界面的 diff/改动面板展示，即使这次任务的主要工作就是改它们也不要 present。",
].join("");
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const AGENT_COMPACTION_THINKING_LEVELS = new Set(["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const DEFAULT_AGENT_COMPACTION_CONFIG = {
  enabled: true,
  thinkingLevel: "low",
};
// 压缩模型不可配置：一律走 Agent 当前模型，旧配置里的 modelMode / model 直接忽略。
const normalizeAgentCompactionConfig = (value) => {
  const config = isRecord(value) ? value : {};
  return {
    // 存量配置没有 enabled 字段，缺省视为启用。
    enabled: config.enabled !== false,
    thinkingLevel: AGENT_COMPACTION_THINKING_LEVELS.has(config.thinkingLevel)
      ? config.thinkingLevel
      : DEFAULT_AGENT_COMPACTION_CONFIG.thinkingLevel,
  };
};
// 摘要输出上限 = min(0.8 × settings.reserveTokens, 模型 maxTokens)，而 pi 默认
// reserveTokens=16384 只给摘要 13107 tokens（turn prefix 更只有 8192）：长历史摘要一旦撞上
// 输出上限，SDK 会判定 "generation hit the token cap" 并让整次压缩失败。compact() 只把
// settings.reserveTokens 用于计算这个上限，压缩切点（保留哪些消息）在 prepareCompaction
// 时已用 keepRecentTokens 定稿，抬高它不会改变摘要覆盖的历史范围。
const MIN_COMPACTION_SUMMARY_RESERVE_TOKENS = 32768;
const COMPACTION_THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// pi SDK 的 ThinkingLevel 只到 max（见 @earendil-works/pi-agent-core 的 types.d.ts），
// 而 Hpp 档位表里还有更高的 ultra。渠道配置里的自定义档位要保留给界面
//（否则“关闭 + 超强”在运行时只剩关闭），交给 SDK 前映射到最接近的 max。
const HPP_TO_PI_THINKING_LEVEL = { ultra: "max" };
const toPiThinkingLevel = (level) => HPP_TO_PI_THINKING_LEVEL[level] || level;
// 压缩是“总结”任务：思考内容与被截断的正文共享同一份输出预算。继承聊天档位时
//（常见 max/xhigh）模型会把预算耗在思考上，正文只剩几十个 token 就被截断；显式选择
// 高档位的用户仍按其选择执行，只在“跟随聊天”时套一个保守上限。
const MAX_INHERITED_COMPACTION_THINKING_LEVEL = "medium";
// 连续压缩失败达到阈值后暂停本次会话的自动压缩：每次失败都是一轮十万级 token 的
// 摘要请求，重复失败既昂贵又不会成功。
const MAX_CONSECUTIVE_COMPACTION_FAILURES = 2;

const clampInheritedThinkingLevel = (level) => {
  const index = COMPACTION_THINKING_LEVEL_ORDER.indexOf(level);
  const maxIndex = COMPACTION_THINKING_LEVEL_ORDER.indexOf(MAX_INHERITED_COMPACTION_THINKING_LEVEL);
  if (index < 0 || maxIndex < 0 || index <= maxIndex) return level;
  return MAX_INHERITED_COMPACTION_THINKING_LEVEL;
};

const PLAN_MODE_SYSTEM_PROMPT = `[HPP 计划模式已启用]
当前回合处于计划模式。请在不改变环境的前提下，输出完整、可执行的实施计划。

- 当仓库中的事实可以消除不确定性时，先使用只读工具检查项目，再提问。
- 不要编辑或创建文件、应用补丁、安装依赖、修改配置、提交代码，或执行任何会改变环境的命令。
- 计划模式开启时，把“实施/修复/开发”请求视为“制定计划”请求。
- 只有在无法通过检查项目安全确定的重要产品决策时，才提出简洁的问题。
- 计划应覆盖行为变化、兼容性、测试和明确的假设，并使用简体中文。
- 不要询问用户是否要继续实施；用户关闭计划模式并发送实施请求后，才会进入实施阶段。`;

let sdk = null;
let session = null;
let modelRegistry = null;
let resourceLoader = null;
let uiBridge = null;
let activeSettingsManager = null;
let activeCompactionConfig = normalizeAgentCompactionConfig(undefined);
let nativeCompaction = null;
let activeSubagentConfig = normalizeHppSubagentConfig(undefined);
let activeBuiltinExtensionConfig = normalizeBuiltinExtensionConfig(undefined);
let compactionFailureStreak = 0;
let compactionSuspended = false;
let unsubscribe = null;
let projectPath = "";
let activePromptId = null;
let activePermissionMode = "full-access";
let activePlanMode = false;
let activeHostSystemPrompt = "";
// ---- P2b 宿主发起的回合（后台结果自动唤醒） ----
// 宿主回合的 id 形如 host:<uuid>；它的生命周期与用户 prompt 一样走
// accepted → agent 事件 → prompt_done，只是没有用户气泡。
let hostTurnId = null;
let hostTurnTaskIds = [];
// 后台结果触发前先记下 taskIds，before_agent_start 里再取走。
let pendingHostWakeTaskIds = [];
// 用户主动停止后暂停自动唤醒，直到用户发出下一条消息。
let autoWakePaused = false;
// 没有用户输入时连续自动唤醒的次数；达到上限后退回 nextTurn。
let autoWakeTurnCount = 0;
let autoWakeLimitNotified = false;
// 模型切换/压缩期间不唤醒。
let modelSwitchActive = false;
const isHostPromptId = (id) => typeof id === "string" && id.startsWith("host:");
const prepareHostTurn = ({ taskIds } = {}) => {
  const incoming = Array.isArray(taskIds)
    ? taskIds.map((value) => String(value || "")).filter(Boolean)
    : [];
  // 两批唤醒可能并发（不同任务在同一防抖窗口外先后完成）：合并而不是覆盖，
  // 否则后一批会把前一批的 task id 冲掉，回执确认匹配不到就只能等超时降级。
  pendingHostWakeTaskIds = [...new Set([...pendingHostWakeTaskIds, ...incoming])];
};
/**
 * 自动唤醒护栏。返回 false 时，调用方应把结果降级为 nextTurn。
 * 不含 autoWakeOnResult 开关本身：那是扩展侧的配置。
 */
const canAutoWakeNow = () => {
  if (autoWakePaused) return false;
  if (activePromptId || agentRunActive) return false;
  if (activeCompactionId) return false;
  if (modelSwitchActive) return false;
  // 有待回答的权限确认/问卷时不要拉起新回合。
  if ((uiBridge?.pending?.size || 0) > 0) return false;
  if (pendingSubagentUIRequests.size > 0) return false;
  const maxTurns = Number(activeSubagentConfig.maxAutoWakeTurns) || 3;
  if (autoWakeTurnCount >= maxTurns) {
    if (!autoWakeLimitNotified) {
      autoWakeLimitNotified = true;
      send({
        type: "status",
        id: `hpp-autowake-limit-${randomUUID()}`,
        status: "warning",
        title: "已暂停自动继续",
        detail: `没有用户输入时，后台任务最多连续自动唤醒 ${maxTurns} 次。发送下一条消息后会恢复。`,
      });
    }
    return false;
  }
  return true;
};
// 重建 loader 需要的三样东西。做成模块级而不是 init 的局部闭包，
// 因为 setBuiltinExtensions 要在init 之外复用同一套构造逻辑。
let activeAgentDir = "";
let activeShellEnvironmentContract = "";
let activeHppSubagentExtension = null;
let activeHppPresentExtension = null;
let activeHppTodoExtension = null;
let activeEventBus = null;
const pendingSubagentUIRequests = new Map();
// 同一会话的宿主只维护一个待答 UI。多个子 Agent 并行申请权限时，后到的
// 请求会覆盖先到的，先到的子进程就永远等不到 extension_ui_response。
// 这里在 worker 侧排队，一次只把一个子 Agent 的请求暴露给宿主。
const subagentUIRequestQueue = [];
let activeSubagentUIRequestId = null;
/** 宿主长期无应答时自动按「用户取消」处理，避免子 Agent 挂到任务超时。 */
const SUBAGENT_UI_REQUEST_TIMEOUT_MS = Number(process.env.HPP_PI_SUBAGENT_UI_TIMEOUT_MS) || 30 * 60 * 1000;

const sendNextSubagentUIRequest = () => {
  if (activeSubagentUIRequestId) return;
  while (subagentUIRequestQueue.length > 0) {
    const requestId = subagentUIRequestQueue.shift();
    const pending = pendingSubagentUIRequests.get(requestId);
    if (!pending) continue;
    activeSubagentUIRequestId = requestId;
    send({ type: "extension_ui_request", request: pending.hostRequest });
    return;
  }
};

// 应答处理完后让出一条路径给下一个请求，确保 ui_response_done 先写出去。
const scheduleNextSubagentUIRequest = () => {
  setTimeout(sendNextSubagentUIRequest, 0);
};

const requestSubagentUI = (request, context = {}) => {
  const childRequestId = request?.id !== undefined && request?.id !== null
    ? String(request.id)
    : randomUUID();
  const requestId = `pi-subagent-ui-${randomUUID()}`;
  const hostRequest = {
    ...request,
    id: requestId,
    requestId,
    source: "pi-subagent",
    subagentAgent: context.agent,
    subagentTask: context.task,
    subagentStep: context.step,
  };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingSubagentUIRequests.has(requestId)) return;
      // 窗口被关掉、IPC 丢事件或用户长时间未处理：按取消回复子进程。
      // 子 Agent 会把「需要人工批准」写进结果，不会无限期挂起。
      resolveSubagentUIRequest(requestId, { cancelled: true, reason: "timeout" });
    }, SUBAGENT_UI_REQUEST_TIMEOUT_MS);
    pendingSubagentUIRequests.set(requestId, {
      resolve: (response) => {
        clearTimeout(timer);
        resolve(response);
      },
      childRequestId,
      ownerId: context.ownerId,
      request,
      hostRequest,
    });
    subagentUIRequestQueue.push(requestId);
    sendNextSubagentUIRequest();
  });
};

const resolveSubagentUIRequest = (requestId, response) => {
  const pending = pendingSubagentUIRequests.get(requestId);
  if (!pending) return false;
  pendingSubagentUIRequests.delete(requestId);
  const wasActive = activeSubagentUIRequestId === requestId;
  if (wasActive) activeSubagentUIRequestId = null;
  pending.resolve({
    ...response,
    id: pending.childRequestId,
  });
  if (wasActive) scheduleNextSubagentUIRequest();
  return true;
};

const handleSubagentUIResponse = (response) => {
  const requestId = response?.id !== undefined && response?.id !== null ? String(response.id) : "";
  return requestId ? resolveSubagentUIRequest(requestId, response) : false;
};

const dismissSubagentUIRequests = (ownerId, reason = "dismissed") => {
  let releasedActive = false;
  for (const [requestId, pending] of [...pendingSubagentUIRequests.entries()]) {
    if (ownerId && pending.ownerId !== ownerId) continue;
    pendingSubagentUIRequests.delete(requestId);
    const wasActive = activeSubagentUIRequestId === requestId;
    if (wasActive) {
      activeSubagentUIRequestId = null;
      releasedActive = true;
    }
    pending.resolve({
      id: pending.childRequestId,
      cancelled: true,
      reason,
    });
    // 只有已经暴露给宿主的那个请求需要补一条可见的取消记录；排队中的
    // 请求从未展示过，再发 process_event 只会在聊天里多出空问卷。
    if (wasActive) {
      send({
        type: "process_event",
        id: requestId,
        requestId,
        entryType: "question",
        kind: "question",
        title: "子 Agent 交互已取消",
        detail: {
          ...pending.request,
          source: "pi-subagent",
          reason,
        },
        state: "interrupted",
        phase: "completed",
      });
    }
  }
  if (releasedActive) scheduleNextSubagentUIRequest();
};

// 「已入队、还没真正交付给 agent」的引导统一看 queuedGuidances：
// 它既是 Pi steer 队列的镜像，也是交付事件的来源，不再单独维护计数。
// 每条引导的入队记录，撤回时要靠它把「剩下的」重新压回 steer 队列。
// Pi 只提供 clearQueue()（清空全部），没有按条撤回的公开接口。
let queuedGuidances = [];
let fullAccessToolNames = [];
let planModeToolNames = [];
let shellWarning = "";
let shellNotice = "";
let shellAvailable = false;
let shellSessions = createShellSessions();
let shellWarningEmitted = false;
let shellEnvironment = { platform: process.platform, shellFamily: "unknown", shellPath: "" };
let activeCompactionId = null;
// 模型切换必须等当前压缩完成，否则同一次压缩可能前后使用不同模型。
let compactionWaiters = [];
const waitForCompactionToSettle = () => {
  if (!activeCompactionId) return Promise.resolve();
  return new Promise((resolve) => compactionWaiters.push(resolve));
};
const releaseCompactionWaiters = () => {
  const waiters = compactionWaiters;
  compactionWaiters = [];
  for (const resolve of waiters) resolve();
};
// 本轮 agent run 是否仍在进行中。压缩既可能发生在轮次结束之后（收尾型：压缩完回空闲），
// 也可能发生在运行中（工具循环之间、溢出恢复重试：压缩完对话继续）。
// 只有运行中压缩期间排队的引导，才会在 Pi 继续对话时被消费。
let agentRunActive = false;
const completedPromptIds = new Set();
const actionKeys = new Set();

const MAX_WORKER_EVENT_BYTES = 8 * 1024 * 1024;
/**
 * 写协议行。任何单条事件都不能弄死 worker：
 * - 工具结果含 BigInt / 循环引用时 JSON.stringify 会抛错；
 * - stdout 关闭（宿主退出）会抛 EPIPE。
 * 两者以前都会走到 uncaughtException → process.exit(1)，连同后台子任务一起被带走。
 */
const send = (message) => {
  let serialized;
  try {
    serialized = JSON.stringify(message);
  } catch (error) {
    try {
      serialized = JSON.stringify({
        type: "error",
        ...(message && typeof message === "object" && message.id !== undefined ? { id: message.id } : {}),
        error: `Pi worker event is not serializable: ${error?.message || String(error)}`,
      });
    } catch {
      return;
    }
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_WORKER_EVENT_BYTES) {
    serialized = JSON.stringify({
      type: "error",
      ...(message && typeof message === "object" && message.id !== undefined ? { id: message.id } : {}),
      error: `Pi worker event exceeds ${MAX_WORKER_EVENT_BYTES} bytes`,
    });
  }
  try {
    process.stdout.write(`${serialized}\n`);
  } catch {
    // 宿主已断开：由 readline close 兜底退出。
  }
};

// Pi 1.1.0 的 agent_settled 带 aborted；旧版 SDK 没有这个字段，按「正常结束」处理，
// 调用方据此区分「跑完」与「被取消」。
const finishPrompt = (id, aborted = false) => {
  if (!id || completedPromptIds.has(id)) return;
  completedPromptIds.add(id);
  if (activePromptId === id) activePromptId = null;
  send({ type: "prompt_done", id, ...(aborted ? { aborted: true } : {}) });
  setTimeout(() => completedPromptIds.delete(id), 60000);
};

const readPath = (value, path) => {
  if (!path?.startsWith("$.")) return undefined;
  let current = value;
  for (const part of path.slice(2).split(".").filter(Boolean)) {
    if (!isRecord(current)) return undefined;
    current = current[part];
  }
  return current;
};

const normalizeQuestions = (value) => {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value.questions)) return value.questions;
  return [];
};

const normalizeToolName = (value) => String(value || "").trim().toLowerCase().replace(/-/g, "_");

const normalizeEventToken = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s._:-]+/g, "");

const isContextCompactionLike = (...values) => {
  const normalized = values.map(normalizeEventToken).filter(Boolean);
  return normalized.some((value) =>
    value.includes("contextcompaction") ||
    value.includes("compactedcontext") ||
    value.includes("compactcontext") ||
    value.includes("contextcompact") ||
    value.includes("contextsummary") ||
    value.includes("summarizecontext") ||
    value.includes("contextsummarized") ||
    value.includes("conversationcompaction") ||
    value.includes("conversationcompacted") ||
    value.includes("conversationcompact") ||
    value.includes("memorycompaction") ||
    value.includes("压缩上下文") ||
    value.includes("上下文压缩") ||
    value.includes("上下文已自动压缩")
  );
};

const forkSessionAtMessage = async (command) => {
  if (!sdk || !session) {
    return { supported: true, success: false, error: "Pi SDK session is not initialized" };
  }

  const sourcePath = command.sourceSessionFilePath || session.sessionFile;
  if (!sourcePath) {
    return { supported: true, success: false, reason: "source session is not persisted" };
  }

  const sessionManager = sdk.SessionManager.open(sourcePath, undefined, projectPath);
  const targetEntryId = resolvePiForkEntryId(sessionManager.getBranch(), command);
  if (!targetEntryId) {
    return {
      supported: true,
      success: false,
      reason: "could not map the Hpp message to a completed Pi turn",
    };
  }

  const sessionFilePath = sessionManager.createBranchedSession(targetEntryId);
  if (!sessionFilePath || !existsSync(sessionFilePath)) {
    return {
      supported: true,
      success: false,
      nativeEntryId: targetEntryId,
      reason: "Pi did not persist the forked session file",
    };
  }

  return {
    supported: true,
    success: true,
    sessionFilePath,
    nativeEntryId: targetEntryId,
  };
};

/**
 * P5：给 inheritContext 的子 Agent 生成分叉会话。
 *
 * 不能直接 --fork 主会话文件：派发它的助手消息里正挂着这次 subagent 工具调用，
 * 还没有工具结果。这里只在分支末端确实是「带 subagent 调用的助手消息」时
 * 退到前一条，避免子 Agent 看到孤立的工具调用。
 */
const createInheritedSubagentSession = () => {
  if (!sdk || !session?.sessionFile) return "";
  try {
    const manager = sdk.SessionManager.open(session.sessionFile, undefined, projectPath);
    const branch = manager.getBranch();
    const last = branch[branch.length - 1];
    let targetId = manager.getLeafId?.() || (isRecord(last) ? last.id : "");
    const hasSubagentCall = isRecord(last)
      && last.type === "message"
      && isRecord(last.message)
      && Array.isArray(last.message.content)
      && last.message.content.some((part) => (
        isRecord(part)
        && ["toolCall", "tool_call", "tool_use"].includes(String(part.type || ""))
        && [part.name, part.toolName, isRecord(part.tool) ? part.tool.name : ""]
          .some((name) => normalizeToolName(name) === "subagent")
      ));
    if (hasSubagentCall) targetId = branch[branch.length - 2]?.id || targetId;
    if (!targetId) return "";
    return manager.createBranchedSession(targetId) || "";
  } catch {
    return "";
  }
};

const normalizeQuestionOption = (option) => {
  if (typeof option === "string") return { value: option, label: option };
  if (!isRecord(option)) return { value: String(option), label: String(option) };
  const label = option.label ?? option.value ?? option.text ?? option.title ?? "";
  return {
    ...option,
    value: String(option.value ?? label),
    label: String(label),
  };
};

const buildQuestionFromArgs = (args) => {
  if (!isRecord(args)) return [];
  const options = readPath(args, "$.options");
  if (!Array.isArray(options)) return [];
  const prompt =
    readPath(args, "$.question") ||
    readPath(args, "$.prompt") ||
    readPath(args, "$.message") ||
    readPath(args, "$.title") ||
    "请选择答案";
  return [{
    id: readPath(args, "$.id") || "question",
    label: readPath(args, "$.label"),
    prompt,
    options: options.map(normalizeQuestionOption),
    allowOther: readPath(args, "$.allowOther"),
  }];
};

const buildQuestionResult = (response) => {
  const answer = Array.isArray(response?.answers) ? response.answers[0] : undefined;
  if (response?.cancelled || !answer) return null;
  return {
    answer: String(answer.label ?? answer.answer ?? answer.value ?? ""),
    wasCustom: !!answer.wasCustom || answer.kind === "custom",
    index: typeof answer.index === "number" ? answer.index : undefined,
  };
};

const getTextFromMessage = (message) => {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text" && typeof part.text === "string") return part.text;
      if (part?.type === "thinking") return "";
      if (typeof part?.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("");
};

const getThinkingFromMessage = (message) => {
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .map((part) => (part?.type === "thinking" ? part.text || part.thinking || "" : ""))
    .filter(Boolean)
    .join("");
};

const stringifyErrorValue = (value) => {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value.message === "string") return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const getErrorFromMessage = (message) => {
  if (!message) return "";
  return (
    stringifyErrorValue(message.errorMessage) ||
    stringifyErrorValue(message.error) ||
    stringifyErrorValue(message.info?.error) ||
    stringifyErrorValue(message.metadata?.error) ||
    ""
  );
};

const getTimestamp = (entry, message) => {
  if (typeof message?.timestamp === "number" && Number.isFinite(message.timestamp)) return message.timestamp;
  const parsed = Date.parse(String(entry?.timestamp || ""));
  return Number.isFinite(parsed) ? parsed : Date.now();
};

const buildHistorySnapshot = (sessionManager) => {
  const history = [];
  let activeTurnIndexes = [];
  for (const entry of sessionManager.getBranch()) {
    if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
    const role = entry.message.role;
    if (role === "user") {
      const content = getPiMessageText(entry.message).trim();
      if (!content || typeof entry.id !== "string") continue;
      history.push({
        id: `pi-history-${entry.id}`,
        role: "user",
        content,
        timestamp: getTimestamp(entry, entry.message),
        nativeTurnId: entry.id,
      });
      activeTurnIndexes = [history.length - 1];
      continue;
    }
    if (role !== "assistant" || typeof entry.id !== "string") continue;
    for (const historyIndex of activeTurnIndexes) history[historyIndex].nativeTurnId = entry.id;
    const content = getTextFromMessage(entry.message).trim();
    if (!content) continue;
    history.push({
      id: `pi-history-${entry.id}`,
      role: "assistant",
      content,
      timestamp: getTimestamp(entry, entry.message),
      nativeTurnId: entry.id,
    });
    activeTurnIndexes.push(history.length - 1);
  }
  return history;
};

const emitLatestAssistantTurnMetadata = (promptId, previousLeafId) => {
  queueMicrotask(() => {
    if (!promptId || !session) return;
    const leafEntry = session.sessionManager.getLeafEntry?.();
    if (
      !isRecord(leafEntry) ||
      leafEntry.id === previousLeafId ||
      leafEntry.type !== "message" ||
      !isRecord(leafEntry.message) ||
      leafEntry.message.role !== "assistant"
    ) {
      return;
    }
    send({ type: "turn_metadata", nativeTurnId: leafEntry.id, clientUserMessageId: promptId });
  });
};

const createDialogPromise = (emit, pending, request, parse, defaultValue, opts = {}) => {
  if (opts.signal?.aborted) return Promise.resolve(defaultValue);

  return new Promise((resolve, reject) => {
    let timeoutId;
    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
      opts.signal?.removeEventListener("abort", onAbort);
      pending.delete(request.id);
    };
    const settle = (value) => {
      cleanup();
      resolve(value);
    };
    const onAbort = () => {
      opts.onDismiss?.(request.id, "abort");
      settle(defaultValue);
    };

    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.timeout) {
      timeoutId = setTimeout(() => {
        opts.onDismiss?.(request.id, "timeout");
        settle(defaultValue);
      }, opts.timeout);
    }

    pending.set(request.id, {
      resolve: (response) => settle(parse(response)),
      reject: (error) => {
        cleanup();
        reject(error);
      },
      dismiss: (reason) => {
        opts.onDismiss?.(request.id, reason);
        settle(defaultValue);
      },
    });
    emit(request);
  });
};

class DesktopUIBridge {
  pending = new Map();
  lastAskPayload = null;
  interactArgs = null;
  unsubscribeAsk = null;

  constructor(eventBus) {
    this.unsubscribeAsk = eventBus.on(ASK_USER_PROMPT_EVENT, (payload) => {
      if (isRecord(payload)) this.lastAskPayload = { questions: payload.questions };
    });

    this.uiContext = {
      select: (title, options, opts) =>
        createDialogPromise(
          (request) => send({ type: "extension_ui_request", request }),
          this.pending,
          { id: randomUUID(), method: "select", title, options, timeout: opts?.timeout },
          (response) => (response.cancelled ? undefined : response.value),
          undefined,
          opts
        ),
      confirm: (title, message, opts) =>
        createDialogPromise(
          (request) => send({ type: "extension_ui_request", request }),
          this.pending,
          { id: randomUUID(), method: "confirm", title, message, timeout: opts?.timeout },
          (response) => (response.cancelled ? false : !!response.confirmed),
          false,
          opts
        ),
      input: (title, placeholder, opts) =>
        createDialogPromise(
          (request) => send({ type: "extension_ui_request", request }),
          this.pending,
          { id: randomUUID(), method: "input", title, placeholder, timeout: opts?.timeout },
          (response) => (response.cancelled ? undefined : response.value),
          undefined,
          opts
        ),
      editor: (title, prefill) =>
        createDialogPromise(
          (request) => send({ type: "extension_ui_request", request }),
          this.pending,
          { id: randomUUID(), method: "editor", title, prefill },
          (response) => (response.cancelled ? undefined : response.value),
          undefined
        ),
      notify: (message, notifyType) => {
        send({ type: "extension_ui_request", request: { id: randomUUID(), method: "notify", message, notifyType } });
      },
      custom: async () => {
        const id = randomUUID();
        const questions = this.buildAskQuestions();
        const toolName = this.interactArgs?.toolName;
        const hasAskPayload = normalizeQuestions(this.lastAskPayload?.questions).length > 0;
        this.lastAskPayload = null;
        this.interactArgs = null;
        if ((!QUESTIONNAIRE_TOOLS.has(toolName) && !hasAskPayload) || questions.length === 0) {
          throw new Error(`Pi extension custom UI is not supported by Hpp${toolName ? `: ${toolName}` : ""}`);
        }
        return createDialogPromise(
          (request) => send({ type: "extension_ui_request", request }),
          this.pending,
          { id, method: "custom", kind: "ask_user_question", toolName, questions },
          (response) => {
            if (toolName === "question") return buildQuestionResult(response);
            return response.cancelled ? { cancelled: true, answers: [] } : response.result;
          },
          toolName === "question" ? null : { cancelled: true, answers: [] }
        );
      },
      onTerminalInput: () => () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: () => {},
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported here" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
      get theme() {
        return {};
      },
    };
  }

  cacheInteractArgs(toolName, args) {
    const normalizedToolName = normalizeToolName(toolName);
    if (normalizedToolName !== "ask_user_question" && normalizedToolName !== "questionnaire" && normalizedToolName !== "question") return;
    const questions = readPath(args, "$.questions");
    this.interactArgs = {
      schema: "questions",
      toolName: normalizedToolName,
      args: {
        questions: normalizeQuestions(questions).length > 0 ? questions : buildQuestionFromArgs(args),
        options: readPath(args, "$.options"),
      },
    };
  }

  handleResponse(response) {
    const pending = response?.id ? this.pending.get(response.id) : undefined;
    if (!pending) return false;
    pending.resolve(response);
    return true;
  }

  dismissAll(reason = "dismissed") {
    for (const pending of [...this.pending.values()]) pending.dismiss(reason);
  }

  buildAskQuestions() {
    const eventQuestions = normalizeQuestions(this.lastAskPayload?.questions);
    const toolQuestions = this.interactArgs?.schema === "questions"
      ? normalizeQuestions(this.interactArgs.args.questions)
      : [];

    if (toolQuestions.length === 0) return eventQuestions;
    if (eventQuestions.length === 0) return toolQuestions;

    return eventQuestions.map((eventQuestion, questionIndex) => {
      const toolQuestion = toolQuestions[questionIndex];
      if (!isRecord(eventQuestion) || !isRecord(toolQuestion) || !Array.isArray(toolQuestion.options)) return eventQuestion;
      const eventOptions = Array.isArray(eventQuestion.options) ? eventQuestion.options : [];
      const toolOptions = toolQuestion.options;
      const options = eventOptions.map((eventOption, optionIndex) => {
        const toolOption = toolOptions[optionIndex];
        if (!isRecord(eventOption) || !isRecord(toolOption) || typeof toolOption.preview !== "string") return eventOption;
        return { ...eventOption, preview: toolOption.preview };
      });
      return { ...eventQuestion, options };
    });
  }

  dispose() {
    this.unsubscribeAsk?.();
    for (const pending of [...this.pending.values()]) pending.reject(new Error("UI bridge disposed"));
    this.pending.clear();
  }
}

const buildCommandContextActions = (sess) => ({
  waitForIdle: () => sess.agent.waitForIdle(),
  newSession: async () => ({ cancelled: true }),
  fork: async () => ({ cancelled: true }),
  navigateTree: async (targetId, options) => {
    const result = await sess.navigateTree(targetId, {
      summarize: options?.summarize ?? false,
      customInstructions: options?.customInstructions,
      replaceInstructions: options?.replaceInstructions,
      label: options?.label,
    });
    return { cancelled: result.cancelled };
  },
  switchSession: async () => ({ cancelled: true }),
  reload: async () => {
    await sess.reload();
  },
});

const waitForPromise = (promise, timeoutMs) => new Promise((resolve) => {
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve();
  };
  const timer = setTimeout(finish, timeoutMs);
  Promise.resolve(promise).then(finish, finish);
});

const disposeSession = async () => {
  const disposingSession = session;
  shellSessions.stopAll();
  shellSessions = createShellSessions();
  // 先回收后台子 Agent：它们不挂在 Pi session 上，session.dispose() 管不到。
  try {
    // backend 侧等 disposed ack 的总预算是 4s + 1.5s 进程退出；这里必须
    // 明显小于它，否则每次 dispose 都会走到 taskkill /f，Pi 会话收尾被截断。
    await waitForPromise(activeHppSubagentExtension?.stopAll?.(), 2500);
  } catch {
    // 回收失败不能阻断会话释放；进程退出时还有 abortAll 兜底。
  }
  activeHppSubagentExtension = null;
  activePromptId = null;
  activePermissionMode = "full-access";
  activePlanMode = false;
  activeHostSystemPrompt = "";
  fullAccessToolNames = [];
  planModeToolNames = [];
  agentRunActive = false;
  queuedGuidances = [];
  // 新会话不能继承上一轮的自动唤醒状态（暂停/连续计数/待唤醒 taskIds）。
  autoWakePaused = false;
  autoWakeTurnCount = 0;
  autoWakeLimitNotified = false;
  hostTurnId = null;
  hostTurnTaskIds = [];
  pendingHostWakeTaskIds = [];
  modelSwitchActive = false;
  completedPromptIds.clear();
  dismissSubagentUIRequests(undefined, "dispose");
  unsubscribe?.();
  unsubscribe = null;
  uiBridge?.dismissAll("dispose");
  uiBridge?.dispose();
  uiBridge = null;

  if (disposingSession) {
    // 自动压缩发生在正文结束之后，但仍属于同一个 Pi 会话运行。
    // 退出时先取消压缩并等待异步运行收尾，避免进程在 SDK 尚未完成
    // 会话状态清理时被直接结束，导致下次恢复会话失败。
    try {
      disposingSession.abortCompaction?.();
      await waitForPromise(disposingSession.abort?.(), 800);
    } catch {
      // dispose() 自身仍会执行兜底中止和资源清理。
    }
    disposingSession.dispose();
  }

  if (session === disposingSession) session = null;
  activeCompactionId = null;
  releaseCompactionWaiters();
  modelRegistry = null;
  resourceLoader = null;
  activeSettingsManager = null;
  activeCompactionConfig = normalizeAgentCompactionConfig(undefined);
  nativeCompaction = null;
  activeSubagentConfig = normalizeHppSubagentConfig(undefined);
  compactionFailureStreak = 0;
  compactionSuspended = false;
  actionKeys.clear();
  builtinThinkingLevelMaps = null;
  builtinThinkingLevelMapsFailed = false;
};

const stripUtf8Bom = (filePath) => {
  if (!existsSync(filePath)) return;
  try {
    const content = readFileSync(filePath, "utf8");
    if (content.charCodeAt(0) === 0xfeff) {
      writeFileSync(filePath, content.slice(1), "utf8");
    }
  } catch {
    // Pi will surface the underlying config read error if the file is still invalid.
  }
};

const applyActiveToolMode = () => {
  if (!session?.setActiveToolsByName) return;
  session.setActiveToolsByName(activePlanMode ? planModeToolNames : fullAccessToolNames);
};

const setPermissionMode = (permissionMode) => {
  activePermissionMode = permissionMode;
  applyActiveToolMode();
};

const setPlanMode = (enabled) => {
  activePlanMode = enabled === true;
  applyActiveToolMode();
};

const getToolPaths = (event) => {
  const input = isRecord(event?.input) ? event.input : {};
  return [input.path, input.filePath, input.file_path, input.cwd, input.directory]
    .filter((value) => typeof value === "string" && value.trim())
    .map(String);
};

const isOutsideProject = (filePath) => {
  try {
    const absolutePath = isAbsolute(filePath) ? resolve(filePath) : resolve(projectPath, filePath);
    const projectRelativePath = relative(resolve(projectPath), absolutePath);
    return projectRelativePath === ".." || projectRelativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(projectRelativePath);
  } catch {
    return true;
  }
};

const shouldRequestPiToolPermission = (event) => {
  if (activePermissionMode === "full-access") return false;
  const rawToolName = String(event?.toolName || "");
  const toolName = normalizeToolName(rawToolName);
  if (QUESTIONNAIRE_TOOLS.has(toolName)) return false;
  // MCP 工具按注解判，不按名字猜：没有注解的保守询问（作者未声明清楚）。
  if (MCP_TOOL_NAME_PATTERN.test(rawToolName)) {
    if (activePermissionMode === "ask") return true;
    if (getToolPaths(event).some(isOutsideProject)) return true;
    return classifyMcpToolPermission(rawToolName) === "ask";
  }
  if (toolName === "shell_session") return event.input?.action === "write";
  const outsideProject = getToolPaths(event).some(isOutsideProject);
  if (activePermissionMode === "ask") {
    return outsideProject || !READ_ONLY_TOOLS.has(toolName);
  }
  if (outsideProject) return true;
  if (DELEGATION_TOOLS.has(toolName)) return false;
  if (READ_ONLY_TOOLS.has(toolName) || MUTATING_TOOLS.has(toolName)) return false;
  if (toolName === "bash") {
    const command = String(isRecord(event?.input) ? event.input.command || "" : "");
    return !command.trim() || HIGH_RISK_COMMAND_PATTERN.test(command);
  }
  return true;
};

const describePiToolPermission = (event) => {
  const toolName = String(event?.toolName || "工具");
  const input = isRecord(event?.input) ? event.input : {};
  const detail = toolName === "bash"
    ? String(input.command || "")
    : getToolPaths(event).join("、") || JSON.stringify(input);
  return detail ? `${toolName}: ${detail}` : toolName;
};

const planModeToolBlockReason = (event) => {
  if (!activePlanMode) return "";
  const toolName = normalizeToolName(event?.toolName);
  // codemode 是整体禁用而非「会修改项目」：它能在沙箱里调任意工具，
  // 只读工具集无法靠「允许列表」约束它内部调什么。
  if (toolName === "codemode") {
    return "Plan 模式为只读模式，不能使用 codemode（它可以调用写入类工具）。请关闭 Plan 模式后再实施。";
  }
  if (PLAN_BLOCKED_TOOLS.has(toolName)) {
    return `Plan 模式为只读模式，不能使用 ${toolName} 修改项目。请关闭 Plan 模式后再实施。`;
  }
  if (toolName === "bash") {
    if (event.input?.background === true) return "Plan 模式不能启动后台终端。";
    const command = String(isRecord(event?.input) ? event.input.command || "" : "");
    const blockedSegment = findBlockedPlanCommand(command, shellEnvironment.shellFamily);
    return blockedSegment
      ? `Plan 模式只允许只读 Shell 命令，已阻止：${blockedSegment}`
      : "";
  }
  // 白名单只放行注解声明只读的 MCP 工具；destructiveHint 与无注解的一律拦下
  // （作者没声明清楚不等于安全，按可写处理）。
  if (!PLAN_READ_ONLY_TOOLS.has(toolName) && !isReadOnlyToolName(event?.toolName)) {
    return `Plan 模式未开放工具 ${toolName}，请使用只读检索工具完成规划。`;
  }
  return "";
};

// 模型偶尔漏填 description；给一句基于命令的中文兜底，标题才不会退化成「命令」。
// 动词表与 shared/command-description.ts 保持一致（worker 直接拷贝进产物，不能 import TS）。
const COMMAND_DESCRIPTION_VERBS = {
  grep: "检索内容", rg: "检索内容", find: "查找文件", fd: "查找文件",
  ls: "列出目录", dir: "列出目录", cat: "查看文件",
  "get-content": "读取项目文件", "get-childitem": "列出项目文件",
  "select-string": "搜索文件内容", "test-path": "检查文件路径",
  "get-location": "查看当前目录", "set-content": "写入项目文件",
  "add-content": "追加项目文件内容", "new-item": "创建文件或目录",
  "remove-item": "删除文件或目录", "copy-item": "复制文件", "move-item": "移动文件",
  head: "查看文件开头",
  tail: "查看文件末尾", wc: "统计行数", git: "查看 Git 信息",
  npm: "运行 npm 命令", pnpm: "运行 pnpm 命令", yarn: "运行 yarn 命令",
  node: "运行 Node 脚本", curl: "发起网络请求", sed: "处理文本",
};
const fallbackCommandDescription = (command) => {
  const text = typeof command === "string" ? command.trim() : "";
  if (!text) return "执行命令";
  const head = text.split(/\s+/)[0].replace(/^.*[\\/]/, "").toLowerCase();
  return COMMAND_DESCRIPTION_VERBS[head] || `执行 ${head}`;
};

// tool_execution_start 在 SDK 的 prepareArguments 之前发出，拿到的是未补字段的入参；
// 宿主侧要按同一规则补一次，否则命令条目标题只能是「命令」。
const withCommandDescription = (toolName, args) => {
  if (!isRecord(args)) return args;
  const written = typeof args.description === "string" ? args.description.trim().replace(/\s+/g, " ") : "";
  if (written) return { ...args, description: written };
  const command = typeof args.command === "string" ? args.command : "";
  return {
    ...args,
    description: command
      ? fallbackCommandDescription(command)
      : `执行 ${String(toolName || "工具").trim()}`,
  };
};

const registerHppShellTool = (pi) => {
  if (!shellAvailable || typeof pi?.registerTool !== "function" || typeof sdk?.createBashToolDefinition !== "function") return;
  const isPowerShell = shellEnvironment.platform === "win32" && shellEnvironment.shellFamily === "powershell";
  const shellLabel = shellEnvironment.shellFamily === "powershell"
    ? "PowerShell"
    : shellEnvironment.shellFamily === "cmd"
      ? "Command Prompt"
      : shellEnvironment.shellFamily === "bash" || shellEnvironment.shellFamily === "posix"
        ? "POSIX shell"
        : "configured shell";
  const shellOptions = {
    shellPath: shellEnvironment.shellPath || undefined,
    ...(isPowerShell ? {
      commandPrefix: POWERSHELL_UTF8_COMMAND_PREFIX,
      spawnHook: (context) => ({
        ...context,
        command: rewritePowerShellPackageManagerCommand(context.command),
      }),
    } : {}),
  };
  const definition = sdk.createBashToolDefinition(projectPath, shellOptions);
  definition.label = shellLabel;
  definition.description = `在当前工作目录执行 ${shellLabel} 命令。注册的工具名称仍为 bash，并返回标准输出和标准错误；长构建、服务或交互程序可设 background:true，返回可用 shell_session 继续读写的终端 ID。调用时请填写 description，用一句中文说明这条命令要做什么。`;
  definition.promptSnippet = `使用可用的 bash 工具执行 ${shellLabel} 命令`;
  definition.promptGuidelines = [
    ...(definition.promptGuidelines || []),
    `bash 工具已注册并可用；它实际执行的是 ${shellLabel}，不一定是 GNU Bash。`,
    // 宿主会把 description 当作命令条目标题展示，缺失时只能显示「已运行 bash」。
    "每次调用 bash 都填写 description：一句中文短语说明这条命令要达成什么（动词开头，如「查看空闲时长的渲染位置」），会显示在处理过程里作为标题。",
    ...(isPowerShell ? ["在 Windows PowerShell 中运行 Node 包管理器命令时，请使用 npm.cmd、npx.cmd、pnpm.cmd 和 yarn.cmd。"] : []),
  ];
  // description 必须必填：只当可选项时模型基本不写，命令条目只能显示「命令」。
  // prepareArguments 在 SDK 校验入参之前执行，漏填时补齐，命令不会被校验拒掉。
  const parameters = isRecord(definition.parameters) ? definition.parameters : null;
  const properties = parameters && isRecord(parameters.properties) ? parameters.properties : null;
  if (parameters && properties) {
    definition.parameters = {
      ...parameters,
      properties: {
        ...properties,
        background: { type: "boolean", description: "在独立终端中启动并立即返回会话 ID，适用于长命令与交互程序。" },
        description: {
          type: "string",
          description: "必填。一句话说明这条命令要达成什么，动词开头、中文，例如「查看空闲时长的渲染位置」。会显示在处理过程里作为标题。",
        },
      },
      required: [...(Array.isArray(parameters.required) ? parameters.required : []).filter(
        (key) => key !== "description"
      ), "description"],
    };
    definition.prepareArguments = (args) => {
      const input = isRecord(args) ? args : {};
      const written = typeof input.description === "string" ? input.description.trim().replace(/\s+/g, " ") : "";
      return written
        ? { ...input, description: written }
        : {
            ...input,
            description: fallbackCommandDescription(input.command),
          };
    };
  }
  // 后台终端要自己拼 shell 参数：SDK 的本地执行器只在它自己的 exec 里做这一步，
  // 这里要复用 getShellConfig 的解析结果（PowerShell / cmd / WSL stdin 传输各不相同）。
  const resolveBackgroundShell = () => {
    const config = typeof sdk?.getShellConfig === "function"
      ? sdk.getShellConfig(shellOptions.shellPath)
      : { shell: shellOptions.shellPath || shellEnvironment.shellPath };
    const shell = String(config?.shell || shellEnvironment.shellPath || "").trim();
    if (!shell) throw new Error("没有可用的 Shell，无法启动后台终端。");
    const flags = isPowerShell ? ["-NoProfile", "-Command"]
      : shellEnvironment.shellFamily === "cmd" ? ["/d", "/s", "/c"]
      : config?.commandTransport === "stdin" ? ["-c"]
      : Array.isArray(config?.args) && config.args.length > 0 ? config.args : ["-c"];
    return { shell, flags };
  };
  const executeForeground = definition.execute;
  definition.execute = async (id, input, signal, update, ctx) => {
    if (!input.background) return executeForeground.call(definition, id, input, signal, update, ctx);
    if (activePlanMode) throw new Error("Plan 模式不能启动后台终端。");
    const sessions = shellSessions;
    let started;
    // 让 SDK 准备原有的 PATH、会话环境、工作目录、PowerShell UTF-8 前缀和命令重写。
    const launcher = sdk.createBashToolDefinition(projectPath, {
      ...shellOptions,
      operations: { exec: async (command, cwd, options) => {
        const { shell, flags } = resolveBackgroundShell();
        started = await sessions.start(shell, [...flags, command], cwd, options.env, options.timeout, signal);
        return { exitCode: 0 };
      } },
    });
    try {
      const nativeResult = await launcher.execute(id, input, signal, undefined, ctx);
      return started || nativeResult;
    } catch (error) {
      // 终端已经起来了、SDK 收尾却失败：别把进程留在后台。
      if (started?.details?.sessionId) {
        await sessions.interact({ id: started.details.sessionId, action: "stop", waitMs: 0 }, undefined).catch(() => {});
      }
      throw error;
    }
  };
  pi.registerTool(definition);
  pi.registerTool({
    name: "shell_session", label: "终端会话",
    description: "读写 bash(background:true) 返回的终端。write 原样发送文本，回车用 \\r。read 默认从上次读取处继续，重复读取可指定 cursor。stop 终止该终端。",
    parameters: {
      type: "object", required: ["id", "action"], additionalProperties: false,
      properties: {
        id: { type: "string" }, action: { type: "string", enum: ["read", "write", "stop"] },
        text: { type: "string" }, cursor: { type: "integer", minimum: 0 },
        waitMs: { type: "integer", minimum: 0, maximum: 30000 },
      },
    },
    execute: (_id, input, signal) => shellSessions.interact(input, signal),
  });
};

const hppPermissionExtension = (pi) => {
  registerHppShellTool(pi);
  pi.on("tool_call", async (event, context) => {
    if (normalizeToolName(event?.toolName) === "bash") {
      const input = isRecord(event?.input) ? event.input : {};
      const environmentError = validateShellCommand({
        ...shellEnvironment,
        command: input.command,
      });
      if (environmentError) return { block: true, reason: environmentError };
    }
    // Let the Plan hook reject mutating/unknown tools without first showing a
    // permission dialog. Read-only tools still follow the selected permission
    // mode, for example when a read targets a path outside the project.
    if (activePlanMode && planModeToolBlockReason(event)) return undefined;
    if (!shouldRequestPiToolPermission(event)) return undefined;
    if (!context?.hasUI) {
      return { block: true, reason: "Hpp permission approval is unavailable" };
    }
    const approved = await context.ui.confirm(
      "Pi 请求权限",
      `允许 Pi 执行以下操作？\n\n${describePiToolPermission(event)}`,
    );
    return approved ? undefined : { block: true, reason: "用户拒绝了该操作" };
  });
};

const isCompactionThinkingLevelSupported = (model, level) => {
  if (level === "off") return true;
  if (model?.reasoning !== true) return false;
  const map = isRecord(model?.thinkingLevelMap) ? model.thinkingLevelMap : null;
  if (!map) return level !== "xhigh" && level !== "max";
  const mapped = map[level];
  if (mapped === null) return false;
  if (level === "xhigh" || level === "max") return mapped !== undefined;
  return true;
};

const getCompactionThinkingLevel = (config, model, inheritedLevel) => {
  if (model?.reasoning !== true) return "off";
  const inherited = config.thinkingLevel === "inherit";
  const requested = inherited
    ? clampInheritedThinkingLevel(toPiThinkingLevel(String(inheritedLevel || "off")))
    : config.thinkingLevel;
  if (isCompactionThinkingLevelSupported(model, requested)) return requested;
  return ["minimal", "low", "medium", "high", "xhigh", "max"]
    .find((level) => isCompactionThinkingLevelSupported(model, level)) || "off";
};

const resolveCurrentCompactionTarget = async (context) => {
  const model = context?.model || session?.model;
  if (!model) throw new Error("当前 Agent 没有可用于压缩的模型");
  const registry = context?.modelRegistry || modelRegistry;
  if (!registry?.getApiKeyAndHeaders) {
    throw new Error("当前 Agent 运行时不支持解析模型凭据");
  }
  const auth = await registry.getApiKeyAndHeaders(model);
  if (!auth?.ok) throw new Error(auth?.error || "当前模型认证失败");
  return { model, auth };
};

// 摘要输出预算：只替换 preparation.settings 里的 reserveTokens，其余字段（切点、待
// 摘要的消息集合）都保持 pi 算好的结果，不会让摘要漏掉被丢弃的历史。
const withSummaryBudget = (preparation) => {
  const settings = isRecord(preparation?.settings) ? preparation.settings : null;
  if (!settings) return preparation;
  const reserveTokens = Number(settings.reserveTokens);
  const current = Number.isFinite(reserveTokens) && reserveTokens > 0 ? reserveTokens : 0;
  if (current >= MIN_COMPACTION_SUMMARY_RESERVE_TOKENS) return preparation;
  return {
    ...preparation,
    settings: { ...settings, reserveTokens: MIN_COMPACTION_SUMMARY_RESERVE_TOKENS },
  };
};

const runConfiguredCompaction = async (event, context, target, config, forcedThinkingLevel) => {
  if (typeof sdk?.compact !== "function") {
    throw new Error("当前 Agent 运行时不支持自定义压缩");
  }
  const thinkingLevel = forcedThinkingLevel
    || getCompactionThinkingLevel(config, target.model, context?.thinkingLevel || session?.thinkingLevel);
  return sdk.compact(
    withSummaryBudget(event.preparation),
    target.model,
    target.auth.apiKey,
    target.auth.headers,
    event.customInstructions,
    event.signal,
    thinkingLevel,
    undefined,
    target.auth.env,
    activeSettingsManager?.getRetrySettings?.(),
  );
};

// 摘要被输出上限截断（SDK 文案 "hit the token cap"）时，同一模型改用最低思考档重试
// 一次：正文能拿到全部输出预算，比直接回退到另一个模型更省，也避免长历史摘要因为
// “思考吃光预算”而彻底失败。
const isSummaryTokenCapFailure = (error) => {
  const message = error?.message || String(error);
  return message.includes("hit the token cap");
};

const runCompactionWithRetry = async (event, context, target, config) => {
  try {
    return await runConfiguredCompaction(event, context, target, config);
  } catch (error) {
    if (event.signal?.aborted || !isSummaryTokenCapFailure(error)) throw error;
    return await runConfiguredCompaction(event, context, target, config, "off");
  }
};

const markCompactionSucceeded = () => {
  compactionFailureStreak = 0;
  compactionSuspended = false;
};

// 当前模型无法完成摘要才算一次彻底失败；达到阈值后停止自动压缩，
// 让用户先处理配置或新建会话，而不是每轮交互都重复发起注定失败的摘要请求。
const markCompactionFailed = () => {
  compactionFailureStreak += 1;
  if (compactionSuspended || compactionFailureStreak < MAX_CONSECUTIVE_COMPACTION_FAILURES) return;
  compactionSuspended = true;
  send({
    type: "status",
    id: `hpp-compaction-suspended-${randomUUID()}`,
    status: "warning",
    title: "上下文压缩已暂停",
    detail: `连续 ${compactionFailureStreak} 次压缩失败，本次会话已停止自动压缩以避免重复失败。请新建会话，或检查「渠道配置」里该模型渠道的凭据与额度后重新保存；也可以手动触发一次压缩重试。`,
  });
};

const hppCompactionExtension = (pi) => {
  pi.on("session_before_compact", async (event, context) => {
    const config = normalizeAgentCompactionConfig(activeCompactionConfig);
    if (!config.enabled) {
      // 用户在渠道配置里关闭了上下文压缩：取消本次压缩（含阈值自动触发与
      // 溢出恢复），由 SDK 按未压缩流程继续——上下文超限时会话将直接报错。
      return { cancel: true };
    }
    // 连续失败已达阈值：本次会话不再自动压缩（手动压缩仍放行，便于用户改完配置后
    // 主动重试）。直接取消可以让 pi 跳过之后每一轮的无效尝试。
    if (compactionSuspended && event.reason !== "manual") {
      return { cancel: true };
    }
    try {
      const currentTarget = await resolveCurrentCompactionTarget(context);
      // 压缩会丢掉细节；把未完成任务拼进摘要指令，压缩后模型仍知道该推进什么。
      const todoContext = activeHppTodoExtension?.buildUnfinishedContext?.() || "";
      const customInstructions = [event.customInstructions, todoContext].filter(Boolean).join("\n\n");
      const compaction = await runCompactionWithRetry(
        customInstructions ? { ...event, customInstructions } : event,
        context,
        currentTarget,
        config,
      );
      markCompactionSucceeded();
      return { compaction };
    } catch (error) {
      if (!event.signal?.aborted) {
        send({
          type: "status",
          id: `hpp-compaction-default-fallback-${randomUUID()}`,
          status: "warning",
          title: "压缩失败，已回退 Agent 原生压缩",
          detail: `${error?.message || String(error)}（请检查当前模型渠道的凭据与额度）`,
        });
      }
      // 当前模型也没跑通，这次压缩彻底失败。
      markCompactionFailed();
      // 返回 undefined 让 Agent 的原生压缩流程接管，避免配置错误阻断会话恢复。
      return undefined;
    }
  });
};

/**
 * 识别并登记宿主发起的回合。
 *
 * Pi 1.5.x 的 before_agent_start 带 messageType；custom 表示由扩展
 * `sendMessage(..., { triggerTurn: true })` 拉起。旧版 SDK 没有该字段，
 * 用「此时没有 activePromptId」判定：用户 prompt 会先设置它。
 */
const maybeStartHostTurn = (event) => {
  if (activePromptId) return false;
  if (activeCompactionId || modelSwitchActive) return false;
  const messageType = typeof event?.messageType === "string" ? event.messageType : "";
  if (messageType && messageType !== "custom") return false;
  // 旧版 SDK 没有 messageType：只有确实准备了唤醒任务才认为是宿主触发，
  // 避免把其它内部 before_agent_start 误判成新回合。
  if (!messageType && pendingHostWakeTaskIds.length === 0) return false;
  const id = `host:${randomUUID()}`;
  activePromptId = id;
  hostTurnId = id;
  hostTurnTaskIds = pendingHostWakeTaskIds;
  pendingHostWakeTaskIds = [];
  send({
    type: "host_turn_started",
    id,
    reason: "subagent_result",
    taskIds: hostTurnTaskIds,
    clientUserMessageId: `host:${id}`,
  });
  // 回执：只有走到这里才能确认 triggerTurn 真的拉起了宿主回合。
  // 扩展据此停止 8s 兜底计时器；扩展被回滚/重载时这个调用自然失效。
  try { activeHppSubagentExtension?.confirmHostTurn?.(hostTurnTaskIds); } catch { /* ignore */ }
  return true;
};

const hppRuntimePolicyExtension = (pi) => {
  pi.on("before_agent_start", (event) => {
    maybeStartHostTurn(event);
    const additions = [];
    if (activePlanMode) additions.push(PLAN_MODE_SYSTEM_PROMPT);
    // 未完成任务随每一轮进入系统提示：压缩只保留摘要时，任务列表仍是最新状态。
    const todoContext = activeHppTodoExtension?.buildUnfinishedContext?.();
    if (todoContext) additions.push(todoContext);
    // Keep the language policy last. Pi's base prompt, project context and
    // Plan policy contain substantial English text, so an earlier language
    // hint is too easy for models to mirror over visible reasoning.
    if (activeHostSystemPrompt) additions.push(activeHostSystemPrompt);
    if (additions.length === 0) return undefined;
    let systemPrompt = String(event?.systemPrompt || "").trim();
    for (const addition of additions) {
      // The host policy is also supplied through appendSystemPrompt so it is
      // present even for SDK turns that skip this hook. Move an existing copy
      // to the end instead of duplicating it; the language rule must remain
      // after Pi's English base/Plan instructions.
      if (!addition) continue;
      if (systemPrompt.includes(addition)) {
        systemPrompt = systemPrompt.split(addition).join("\n").trim();
      }
      systemPrompt = [systemPrompt, addition].filter(Boolean).join("\n\n").trim();
    }
    return {
      systemPrompt,
    };
  });
  pi.on("tool_call", (event) => {
    const reason = planModeToolBlockReason(event);
    return reason ? { block: true, reason } : undefined;
  });
};

const getShellEnvironment = (settingsManager) => {
  const configuredPath = settingsManager?.getShellPath?.();
  let shellPath = String(configuredPath || "");
  if (typeof sdk?.getShellConfig === "function") {
    try {
      shellPath = String(sdk.getShellConfig(configuredPath)?.shell || shellPath);
    } catch {
      // The existing shell probe will report an unusable configuration.
    }
  }
  return {
    platform: process.platform,
    shellPath,
    shellFamily: detectShellFamily(shellPath),
  };
};

const getAvailableToolNames = () => new Set(
  (session?.getAllTools?.() || [])
    .map((tool) => String(tool?.name || ""))
    .filter(Boolean),
);

// Hpp 不再在启动 / 新建会话时 spawn 一个 shell 做 `echo` 预检。那一步只为了
// 回答“配置的 shell 还能不能用”，但代价是一次真实的进程启动：冷启动、杀软
// 钩子或企业 profile 下可以拖到数秒，而它挡住了 worker 的初始化。这里改成
// 零进程的静态判定：绝对路径看文件是否存在，裸名（bash、pwsh）走 PATH 查找。
// shell 真的跑不起来时，由 bash 工具第一次执行把错误回报给模型即可。
const splitPathList = (value) => String(value || "")
  .split(process.platform === "win32" ? ";" : ":")
  .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
  .filter(Boolean);

const findShellOnPath = (name) => {
  const extensions = process.platform === "win32"
    ? ["", ...String(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];
  for (const dir of splitPathList(process.env.PATH)) {
    for (const extension of extensions) {
      const candidate = join(dir, `${name}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return "";
};

const shellAvailabilityCache = new Map();

const isShellPathUsable = (shellPath) => {
  const value = String(shellPath || "").trim();
  if (!value) return false;
  if (isAbsolute(value)) return existsSync(value);
  const cached = shellAvailabilityCache.get(value);
  if (cached !== undefined) return cached;
  const usable = Boolean(findShellOnPath(value));
  shellAvailabilityCache.set(value, usable);
  return usable;
};

// 返回 Hpp 能判定的 shell 路径；返回 null 表示 Pi 没给出任何可解析的配置
// （如未安装 / 未指定），此时不对可用性做任何断言，保留 bash 工具。
// 候选回退也用同一套解析，保证“让 Pi 解析这个路径”和“判断这个路径”不会
// 各自走一套逻辑。
const resolveShellPathFor = (configuredPath) => {
  const value = String(configuredPath || "").trim();
  if (typeof sdk?.getShellConfig !== "function") return value || null;
  try {
    const shellPath = String(sdk.getShellConfig(value || undefined)?.shell || value).trim();
    return shellPath || null;
  } catch {
    return value || null;
  }
};

const resolveConfiguredShellPath = (settingsManager) => resolveShellPathFor(settingsManager?.getShellPath?.());

const isShellAvailable = (settingsManager) => {
  const shellPath = resolveConfiguredShellPath(settingsManager);
  return shellPath === null ? true : isShellPathUsable(shellPath);
};

// 返回空字符串表示 shell 可用，否则返回给用户看的原因。
const describeShellUnavailable = (settingsManager) => {
  const shellPath = resolveConfiguredShellPath(settingsManager);
  if (shellPath === null || isShellPathUsable(shellPath)) return "";
  return `配置的 Shell ${shellPath} 不存在，无法执行命令`;
};

const getWindowsShellCandidates = () => {
  if (process.platform !== "win32") return [];
  const candidates = [];
  const add = (path) => {
    const value = String(path || "").trim();
    if (value && existsSync(value)) candidates.push(value);
  };
  add(process.env.ProgramFiles && join(process.env.ProgramFiles, "Git", "bin", "bash.exe"));
  add(process.env.ProgramW6432 && join(process.env.ProgramW6432, "Git", "bin", "bash.exe"));
  add(process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"));
  add(process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  add(process.env.ProgramFiles && join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe"));
  add(process.env.SystemRoot && join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  ));
  return candidates;
};

const overrideShellPath = (settingsManager, shellPath) => new Proxy(settingsManager, {
  get(target, property, receiver) {
    if (property === "getShellPath") return () => shellPath;
    return Reflect.get(target, property, receiver);
  },
});

// Keep the user's configured shell untouched, but fall back to the first
// installed shell when the configured one is missing on disk. This still
// covers the common Windows case (Git uninstalled / Pi pointing at a stale
// path) without spawning anything to verify it.
const resolveShellSettings = (settingsManager) => {
  shellNotice = "";
  if (isShellAvailable(settingsManager)) return settingsManager;
  if (typeof sdk?.getShellConfig !== "function") return settingsManager;

  const configuredPath = String(settingsManager?.getShellPath?.() || "").trim();
  const candidates = [];
  try {
    const fallback = sdk.getShellConfig();
    if (fallback?.shell && Array.isArray(fallback.args)) candidates.push(fallback.shell);
  } catch {
    // An unavailable SDK default must not prevent explicit Windows fallbacks.
  }
  candidates.push(...getWindowsShellCandidates());

  const seen = new Set();
  for (const candidate of candidates) {
    const normalized = process.platform === "win32"
      ? String(candidate).replaceAll("/", "\\").toLowerCase()
      : String(candidate);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (configuredPath && normalized === String(configuredPath).replaceAll("/", "\\").toLowerCase()) continue;
    if (!isShellPathUsable(resolveShellPathFor(candidate) ?? candidate)) continue;
    shellNotice = configuredPath
      ? `已将不可用的 Shell ${configuredPath} 自动切换为 ${candidate}`
      : `已自动使用可用的 Shell ${candidate}`;
    return overrideShellPath(settingsManager, candidate);
  }
  return settingsManager;
};

const configureFullAccessTools = (settingsManager) => {
  const availableToolNames = getAvailableToolNames();
  const supportsTool = (name) => availableToolNames.size === 0 || availableToolNames.has(name);
  // 白名单口径见 collectAllowlistToolNames —— 两处必须共用同一个函数，
  // 否则全量重算和增量刷新会漂移（曾导致 MCP 自动激活的 tool_search 被抹掉）。
  const currentToolNames = collectAllowlistToolNames();
  shellWarning = describeShellUnavailable(settingsManager);
  if (shellNotice) shellWarning = "";
  shellWarningEmitted = false;
  fullAccessToolNames = [...new Set([
    ...currentToolNames.filter((name) => name !== "bash" || !shellWarning),
    ...DISCOVERY_TOOL_NAMES.filter(supportsTool),
  ])];
  // codemode 必须显式拉黑：它在 QuickJS 里能调任意工具，只读白名单管不到脚本内部。
  // tool_search 则可以进 plan（纯检索、无副作用）。
  planModeToolNames = fullAccessToolNames.filter((name) => {
    if (normalizeToolName(name) === "codemode") return false;
    return isReadOnlyToolName(name) || (normalizeToolName(name) === "bash" && !shellWarning);
  });
  applyActiveToolMode();
};

/**
 * 增量补进「中途出现」的工具，不动用户已有的选择。
 *
 * 与 configureFullAccessTools 的区别：后者是全量重算（切换 plan/权限模式时用），
 * 这里只做并集 —— MCP server 在会话中途连上时会带来新工具，但用户之前手动关掉的
 * 工具不该被重新打开。全量重算会把那些决定抹掉。
 */
/**
 * 该进 full-access 白名单的工具名。
 * 口径（`configureFullAccessTools` 与 `refreshToolAllowlists` 必须一致，否则两处会漂移）：
 * - exposure 为 "direct" 的：全要。这是 MCP 工具能被模型看到的唯一途径。
 * - exposure 非 direct的（codemode / deferred 档）：**只在已被激活时**保留。
 *   MCP 扩展会按 server 的 exposure 用 `pi.setActiveTools()` 自动激活
 *   codemode/tool_search（ensureDiscoveryActive，extensions/mcp/index.js:388），
 *   那是用户 mcp.json 配置的直接结果，白名单抹掉它会让 `exposure: "deferred"`
 *   和 `"codemode"` 两个档位形同虚设；但没被激活的也不主动加 —— 那等于替用户
 *   打开默认不激活的能力。
 */
const collectAllowlistToolNames = () => {
  const activeToolNames = new Set(session?.getActiveToolNames?.() || []);
  return (session?.getAllTools?.() || [])
    .filter((tool) => {
      const name = String(tool?.name || "");
      if (!name) return false;
      return (tool?.exposure ?? "direct") === "direct" || activeToolNames.has(name);
    })
    .map((tool) => String(tool.name))
    .filter(Boolean);
};

const refreshToolAllowlists = () => {
  if (!session) return;
  const allowlisted = collectAllowlistToolNames()
    .filter((name) => name !== "bash" || !shellWarning);
  if (allowlisted.length === 0) return;
  const before = fullAccessToolNames.length;
  fullAccessToolNames = [...new Set([...fullAccessToolNames, ...allowlisted])];
  // plan 白名单同样按增量并入，且必须过 isReadOnlyToolName（注解缺失的不进只读）。
  // codemode 显式排除：它在 QuickJS 里能调任意工具，只读白名单管不到脚本内部。
  planModeToolNames = [...new Set([
    ...planModeToolNames,
    ...fullAccessToolNames.filter((name) =>
      name !== "codemode"
      && isReadOnlyToolName(name)
      && !planModeToolNames.includes(name)),
  ])];
  if (fullAccessToolNames.length !== before) applyActiveToolMode();
};

/**
 * Pi 的包同时提供两种入口：package.json 声明的模块树入口（`dist/index.js`）
 * 与预打包入口（`dist/bundle/index.js`）。两者导出完全一致（实测 152 个导出
 * 零差异），但预打包入口只需解析一个大文件：实测 205 ms vs 816 ms，因为模块树
 * 入口的开销几乎全在成干上万个小文件的解析与解析（resolution）上。
 * 优先使用 bundle，缺失或导出不全时回退到 package.json 声明的入口。
 */
const REQUIRED_SDK_EXPORTS = [
  "createAgentSession",
  "ModelRuntime",
  "ModelRegistry",
  "SettingsManager",
  "DefaultResourceLoader",
];

const loadPiSDK = async () => {
  const packageRoot = String(process.env.PI_SDK_PACKAGE_ROOT || "").trim();
  if (!packageRoot) throw new Error("Pi SDK 未安装，请先在 Hpp Agent 设置中安装 Pi");
  const packageDir = join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent");
  try {
    const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    const rootExport = packageJson.exports?.["."];
    const entry = typeof rootExport === "string"
      ? rootExport
      : rootExport?.import || packageJson.main;
    if (!entry) throw new Error("package.json does not define an ESM entry");
    const entryPath = resolve(packageDir, entry);
    const absolutePackageDir = resolve(packageDir);
    const insidePackage = (candidate) => candidate.startsWith(absolutePackageDir) && existsSync(candidate);
    const bundlePath = resolve(packageDir, "dist/bundle/index.js");
    // 先用 bundle：只有确认它完整性才用，否则回退到声明入口（保持原有行为）。
    if (insidePackage(bundlePath)) {
      try {
        const bundleModule = await import(pathToFileURL(bundlePath).href);
        if (REQUIRED_SDK_EXPORTS.every((name) => bundleModule[name])) return bundleModule;
      } catch {
        // bundle 加载失败时继续用声明入口
      }
    }
    if (!insidePackage(entryPath)) {
      throw new Error(`Pi SDK entry does not exist: ${entryPath}`);
    }
    return import(pathToFileURL(entryPath).href);
  } catch {
    throw new Error("Pi SDK 未安装或安装不完整，请在 Hpp Agent 设置中重新安装 Pi");
  }
};

const requireSDKFactory = (name) => {
  const factory = sdk?.[name];
  if (!factory || typeof factory.create !== "function") {
    throw new Error(`Pi SDK 不兼容：缺少 ${name}.create，请在 Hpp Agent 设置中重新安装或更新 Pi`);
  }
  return factory;
};

/**
 * 构造全部可选内置扩展的工厂列表（只创建一次）。
 *
 * 1.5+ 的 ResourceLoader 支持 `disabledBuiltinExtensions`：工厂必须全量交给
 * loader，开关只填 disabled 集合。否则热切换时 packageManager 仍按旧列表
 * 加载 `builtin:<name>`，会出现重复连接 / 未知 builtin。
 *
 * 旧版 SDK 没有这个能力，仍按「只放入启用的工厂」走兼容路径。
 */
let activeBuiltinFactories = null;
const buildOptionalBuiltinFactories = () => {
  if (activeBuiltinFactories) return activeBuiltinFactories;
  const factories = [];
  for (const [name, factoryName] of Object.entries(OPTIONAL_BUILTIN_EXTENSIONS)) {
    const create = sdk?.[factoryName];
    if (typeof create !== "function") continue;
    try {
      factories.push({
        name,
        factory: create(),
        replaceable: true,
        builtin: true,
      });
    } catch {
      // 工厂初始化失败（缺依赖、缺 WASM 等）时按「未启用」处理。
    }
  }
  activeBuiltinFactories = factories;
  return factories;
};

const supportsDisabledBuiltinExtensions = () => {
  const match = String(sdk?.VERSION || "").match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 1 || (major === 1 && minor >= 5);
};

const getEnabledBuiltinFactories = (config) => (
  buildOptionalBuiltinFactories().filter((item) => config[item.name] === true)
);

const getDisabledBuiltinNames = (config) => (
  buildOptionalBuiltinFactories().filter((item) => config[item.name] !== true).map((item) => item.name)
);

/**
 * 权限扩展自检：Hpp 的权限/plan 拦截全靠这个 inline 工厂注册的 tool_call 钩子。
 * 它必须是数组里第一个 inline 工厂（路径恰好 <inline:1>）。内置扩展带builtin:true，
 * 会被 loader 单独分流到 builtinExtensions，不参与 <inline:N> 编号，所以加内置扩展
 * 不会让这个断言错位—— 但工厂顺序仍不要动。
 */
const assertPermissionExtensionLoaded = (loader) => {
  const loadedExtensions = loader.getExtensions?.()?.extensions || [];
  const permissionExtensionLoaded = loadedExtensions.some((extension) =>
    String(extension?.path || "") === "<inline:1>" &&
    typeof extension?.handlers?.get === "function" &&
    (extension.handlers.get("tool_call")?.length || 0) > 0);
  if (!permissionExtensionLoaded) {
    throw new Error("Pi SDK 不支持 Hpp 权限钩子，请在 Hpp Agent 设置中更新 Pi SDK");
  }
};

/**
 * 切换可选内置扩展。
 *
 * 两个必须一起做的动作，缺一则不生效（实测 1.1.0）：
 * 1. 原地改 loader 的 extensionFactories / builtinExtensions —— session 只持有
 *    resourceLoader 的 getter（没有 setter），换实例它看不到。
 * 2. 调 session.reload() —— 它会重建 extensionRunner 并重新读 loader；只调
 *    loader.reload() 的话session 里的工具表不会变。
 *
 * loader 构造函数只在初始化时拆一次 builtinExtensions Map，所以工厂要始终留在
 * extensionFactories 里，开关只决定它们是否被登记。
 */
/**
 * 组装 Hpp 的 inline 扩展工厂。
 *
 * init 与 applyBuiltinExtensionConfig 必须共用这一份列表：以前 init 和热切换各写
 * 一份，热切换漏掉 present_files，导致会话进行中切换 codemode / mcp 后该工具消失。
 * 权限扩展必须排第一（<inline:1> 自检，见 assertPermissionExtensionLoaded）。
 */
const buildHppExtensionFactories = (builtinFactories = []) => [
  hppPermissionExtension,
  hppRuntimePolicyExtension,
  hppCompactionExtension,
  activeHppPresentExtension,
  activeHppTodoExtension,
  activeHppSubagentExtension,
  ...builtinFactories,
].filter(Boolean);

const applyBuiltinExtensionConfig = async (config) => {
  activeBuiltinExtensionConfig = normalizeBuiltinExtensionConfig(config);
  if (!resourceLoader) return;
  if (supportsDisabledBuiltinExtensions()) {
    // 关键：热更新时不要把 builtin 工厂塞回 extensionFactories。
    // 1.5+ 的 loader 只在构造时把 builtin 拆进 builtinExtensions Map；
    // reload 会把 extensionFactories 里的每一项都当成 <inline:name> 再加载一次。
    // 塞回去会导致「开=两套、关=inline 还在跑」。builtin 的开关只由
    // disabledBuiltinExtensions 表达，工厂实例复用构造时那一批。
    resourceLoader.extensionFactories = buildHppExtensionFactories();
    resourceLoader.disabledBuiltinExtensions = new Set(
      getDisabledBuiltinNames(activeBuiltinExtensionConfig),
    );
  } else {
    const factories = getEnabledBuiltinFactories(activeBuiltinExtensionConfig);
    resourceLoader.extensionFactories = buildHppExtensionFactories(factories);
    resourceLoader.builtinExtensions = new Map(factories.map((item) => [item.name, item]));
  }
  await resourceLoader.reload();
  await session?.reload?.();
  // 工具集变了才需要重算白名单，否则新工具进不了 fullAccessToolNames。
  configureFullAccessTools(activeSettingsManager);
};

// 会话启动的分阶段打点。日志走 stderr，由 backend.ts 转发到主进程并落盘到
// `$HPP_DATA_DIR/logs/hpp-timing.log`：正式包（内网机器）里没有 dev 控制台，
// 只能靠日志文件事后分析。格式固定为 `[pi-init] <阶段> +<本阶段 ms> total=<累计 ms>`。
const createInitTimer = () => {
  const startedAt = Date.now();
  let lastAt = startedAt;
  return (label) => {
    const now = Date.now();
    const delta = now - lastAt;
    lastAt = now;
    console.error(`[pi-init] ${label} +${delta}ms total=${now - startedAt}ms`);
  };
};

const init = async ({ id, projectPath: cwd, sessionFilePath, hostSystemPrompt, compactionConfig, subagentConfig, builtinExtensions, subagentDataDir, sessionKey, worktreeBaseDir }) => {
  const mark = createInitTimer();
  console.error(`[pi-init] target project=${cwd} session=${sessionFilePath || "(new)"}`);
  mark("init:start");
  await disposeSession();
  mark("disposeSession");
  activeHostSystemPrompt = String(hostSystemPrompt || "").trim();
  activeCompactionConfig = normalizeAgentCompactionConfig(compactionConfig);
  activeSubagentConfig = normalizeHppSubagentConfig(subagentConfig);
  activeBuiltinExtensionConfig = normalizeBuiltinExtensionConfig(builtinExtensions);
  projectPath = cwd;
  sdk = await loadPiSDK();
  mark("loadPiSDK");
  const eventBus = sdk.createEventBus();
  activeEventBus = eventBus;
  const agentDir = sdk.getAgentDir();
  stripUtf8Bom(join(agentDir, "models.json"));
  stripUtf8Bom(join(agentDir, "auth.json"));
  mark("agentDir+stripUtf8Bom");
  // Pi 0.81+ replaced the public AuthStorage factory with ModelRuntime.
  // Keep compatibility with older SDKs while using the current API when it is
  // available.
  let authStorage;
  let createdModelRegistry;
  let modelRuntime;
  if (sdk.ModelRuntime && typeof sdk.ModelRuntime.create === "function") {
    modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    mark("ModelRuntime.create");
    createdModelRegistry = new sdk.ModelRegistry(modelRuntime);
    try {
      await createdModelRegistry.refresh?.();
    } catch {
      // Offline or network error – fall back to whatever models.json already
      // contains from a previous successful refresh.
    }
    mark("modelRegistry.refresh");
    // Resolve context windows from pi's built-in catalogue before the session
    // starts: Hpp-synced channels only declare id/name/reasoning/input, which
    // would otherwise leave every custom model at pi's 128k default.
    await applyCatalogueContextWindows(modelRuntime);
    mark("applyCatalogueContextWindows");
  } else {
    authStorage = requireSDKFactory("AuthStorage").create(join(agentDir, "auth.json"));
    createdModelRegistry = requireSDKFactory("ModelRegistry").create(authStorage, join(agentDir, "models.json"));
  }
  const settingsManager = requireSDKFactory("SettingsManager").create(cwd, agentDir);
  const shellSettings = resolveShellSettings(settingsManager);
  nativeCompaction = createPiCompactionSettings(shellSettings, sdk.SettingsManager);
  const effectiveSettingsManager = nativeCompaction?.settingsManager ?? shellSettings;
  mark("resolveShellSettings");
  activeSettingsManager = effectiveSettingsManager;
  shellEnvironment = getShellEnvironment(effectiveSettingsManager);
  shellAvailable = isShellAvailable(effectiveSettingsManager);
  const shellEnvironmentContract = buildShellEnvironmentContract({
    ...shellEnvironment,
    cwd,
    shellAvailable,
  });
  const hppSubagentExtension = createHppSubagentExtension({
    packageRoot: process.env.PI_SDK_PACKAGE_ROOT,
    agentDir,
    hostSystemPrompt: activeHostSystemPrompt,
    nodePath: process.env.PI_NODE_PATH || process.execPath,
    getPermissionMode: () => activePermissionMode,
    requestUI: requestSubagentUI,
    dismissUI: dismissSubagentUIRequests,
    // Read through a getter so setSubagentConfig hot updates reach the
    // already-registered subagent tool without restarting this worker.
    getSubagentConfig: () => activeSubagentConfig,
    // 模型池的「能力摘要」来源：模型 id 本身说明不了强弱（自建渠道的别名尤其
    // 没有信息量），这里把 pi 目录里的真值交给 subagent 工具说明。
    //
    // 注意用 createdModelRegistry 而不是模块级的 modelRegistry：工具在
    // resourceLoader.reload() 期间就注册了，那时 modelRegistry 还没赋值，
    // 只有这个在扩展创建之前就 refresh 完的实例才拿得到模型。
    getModelMeta: (provider, modelId) => {
      const registry = createdModelRegistry || modelRegistry;
      const model = registry?.find?.(provider, modelId);
      if (!model) return undefined;
      const thinkingLevelMap = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : {};
      return {
        name: typeof model.name === "string" ? model.name : undefined,
        contextWindow: Number(model.contextWindow) || 0,
        reasoning: model.reasoning === true,
        thinkingLevels: Object.keys(thinkingLevelMap),
        images: Array.isArray(model.input) && model.input.includes("image"),
        cost: model.cost,
      };
    },
    // 后台子任务的进度不走主回合事件通道（那个通道要求 activePromptId），
    // 这里直接写 stdout，由 backend 转成带 background 标记的 subagent_event。
    emitBackgroundEvent: (payload) => send(payload),
    subagentDataDir: subagentDataDir || "",
    sessionKey: sessionKey || (sessionFilePath ? sessionFilePath.replace(/\\/g, "/").split("/").pop()?.replace(/\.[^.]+$/, "") : "") || "default",
    isSessionIdle: () => !activePromptId,
    canAutoWake: () => canAutoWakeNow(),
    prepareHostTurn,
    worktreeBaseDir: worktreeBaseDir || "",
    projectPath: cwd,
    // P4：todo 与子 Agent 共享同一个进程内 store。
    getTodoStore: () => activeHppTodoExtension,
    // 后台状态变更不在任何 tool_call 里，必须主动推给 UI。
    emitPlanUpdate: (tasks) => {
      const steps = (Array.isArray(tasks) ? tasks : []).map((task) => ({
        id: String(task?.id || ""),
        title: String(task?.title || ""),
        status: String(task?.status || "pending"),
      })).filter((step) => step.id && step.title);
      // 后台任务在主回合结束后也会改 todo 状态。没有活跃回合时带 background
      // 标记，渲染层只更新既有消息上的计划，不会为这条事件新开一个助手气泡。
      send({
        type: "plan_update",
        steps,
        ...(activePromptId ? {} : { background: true }),
      });
    },
    createInheritedSession: () => createInheritedSubagentSession(),
  });
  activeHppSubagentExtension = hppSubagentExtension;
  // 产物声明工具：相对路径按会话工作目录解析，和 pi 的其它工具保持一致。
  activeHppPresentExtension = createHppPresentExtension({ getWorkspaceRoot: () => cwd });
  // 任务列表：状态存在工具结果 details 里，worker 侧保留实例以便压缩时读取。
  activeHppTodoExtension = createHppTodoExtension();
  activeAgentDir = agentDir;
  activeShellEnvironmentContract = shellEnvironmentContract;
  // 1.5+ 内置扩展全量交给 loader，用 disabled 集合表达开关；旧版仍只放启用的。
  const useDisabledBuiltinExtensions = supportsDisabledBuiltinExtensions();
  const loaderBuiltinFactories = useDisabledBuiltinExtensions
    ? buildOptionalBuiltinFactories()
    : getEnabledBuiltinFactories(activeBuiltinExtensionConfig);
  resourceLoader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: effectiveSettingsManager,
    eventBus,
    // Keep workflow prompt templates after user/project prompt paths. Pi's
    // prompt loader keeps the first template with a given name, so an explicit
    // user or project /implement prompt overrides this built-in fallback.
    additionalPromptTemplatePaths: existsSync(BUILTIN_SUBAGENT_PROMPT_DIR)
      ? [BUILTIN_SUBAGENT_PROMPT_DIR]
      : [],
    // Pi loads configured extensions before inline factories and resolves
    // duplicate tool names using the first registration. Keep the built-in
    // subagent last so a user/project/installed Pi extension wins.
    extensionFactories: buildHppExtensionFactories(
      // 内置扩展工厂必须带 builtin:true 才会走 builtin:<name> 加载路径；它们不参与
      // <inline:N> 编号，所以插在哪都不影响下面那条 <inline:1> 权限自检。
      loaderBuiltinFactories,
    ),
    ...(useDisabledBuiltinExtensions
      ? { disabledBuiltinExtensions: getDisabledBuiltinNames(activeBuiltinExtensionConfig) }
      : {}),
    appendSystemPrompt: [
      FILE_DISCOVERY_GUIDANCE,
      PRESENT_FILES_GUIDANCE,
      TODO_GUIDANCE,
      shellEnvironmentContract,
      // Put the host policy in Pi's native base prompt as well as the
      // per-turn hook. This mirrors a project SYSTEM.md without creating or
      // mutating one, and covers autonomous/continuation turns.
      activeHostSystemPrompt,
    ].filter(Boolean),
  });
  mark("newResourceLoader");
  await resourceLoader.reload();
  mark("resourceLoader.reload");
  assertPermissionExtensionLoaded(resourceLoader);
  mark("assertPermissionExtensionLoaded");
  const sessionManager = sessionFilePath
    ? sdk.SessionManager.open(sessionFilePath, undefined, cwd)
    : requireSDKFactory("SessionManager").create(cwd);
  mark("SessionManager");
  const result = await sdk.createAgentSession({
    cwd,
    agentDir,
    ...(modelRuntime ? { modelRuntime } : { authStorage, modelRegistry: createdModelRegistry }),
    settingsManager: effectiveSettingsManager,
    resourceLoader,
    sessionManager,
  });
  session = result.session;
  // 恢复历史会话 / fork 后，扩展的 session_start 可能早于这里触发；再按当前
  // 分支显式重建一次，保证压缩和系统提示读到的是这条分支上的任务列表。
  activeHppTodoExtension?.restoreFromSession?.(session.sessionManager);
  mark("createAgentSession");
  // 网关把上游临时故障包装成 400 时，Pi 默认不会重试；这里补上判定，
  // 复用 Pi 自带的退避与 auto_retry 事件，避免一次抖动终结整轮对话。
  installTransientProviderRetry(session);
  mark("installTransientProviderRetry");
  // Re-evaluate a restored setting so the session enforces the current
  // model's supported levels; sessions opened from disk may carry a value
  // the SDK accepted before the model catalogue was known.
  if (typeof session?.thinkingLevel === "string") {
    session?.setThinkingLevel?.(session.thinkingLevel);
  }
  mark("setThinkingLevel");
  modelRegistry = createdModelRegistry || session.modelRegistry || null;
  uiBridge = new DesktopUIBridge(eventBus);
  mark("uiBridge");
  await session.bindExtensions({
    uiContext: uiBridge.uiContext,
    mode: "tui",
    commandContextActions: buildCommandContextActions(session),
  });
  mark("bindExtensions");
  configureFullAccessTools(effectiveSettingsManager);
  mark("configureFullAccessTools");
  activePermissionMode = "full-access";
  activePlanMode = false;
  unsubscribe = session.subscribe(handleSessionEvent);
  send({ type: "history_snapshot", messages: buildHistorySnapshot(session.sessionManager) });
  mark("history_snapshot");
  send({
    type: "ready",
    id,
    sessionFilePath: session.sessionFile,
    nativeAutoCompactionSupported: !!nativeCompaction,
  });
  mark("ready");
};

const actionText = (value) => typeof value === "string" ? value.trim() : "";

// Pi 扩展注册的命令在 SDK 里存成 Map（extension.commands），不是数组；
// 兼容 Map / 数组 / 普通对象三种形态。
const collectionValues = (value) => {
  if (value instanceof Map) return [...value.values()];
  if (Array.isArray(value)) return value;
  if (isRecord(value)) return Object.values(value);
  return [];
};

// Hpp 客户端命令：Pi 的内置斜杠命令（compact/export/...）只在它自己的 TUI 里实现，
// SDK 嵌入模式需要宿主提供入口。这些命令由 worker 直接执行、不经过模型。
const CLIENT_COMMANDS = [
  {
    name: "compact",
    description: "手动压缩当前会话上下文",
    argumentHint: "[补充说明]",
    run: async (message) => {
      if (typeof session?.compact !== "function") {
        throw new Error("ACTION_NOT_SUPPORTED: 当前 Pi SDK 不支持手动压缩");
      }
      await session.compact(message || undefined);
    },
  },
];

const findClientCommand = (name) => CLIENT_COMMANDS.find((command) => command.name === name) || null;

const clientCommandFromAction = (action) => {
  if (!isRecord(action) || action.kind !== "command") return null;
  return findClientCommand(actionText(action.name).replace(/^\//, ""));
};

// 用户在 Pi 扩展里注册了同名命令时以扩展为准（交给 Pi 原生命令分发执行）。
const hasRegisteredPiCommand = (name) => {
  try {
    return typeof session?.extensionRunner?.getCommand === "function"
      && Boolean(session.extensionRunner.getCommand(name));
  } catch {
    return false;
  }
};

const actionEntry = (kind, value) => {
  if (!isRecord(value)) return null;
  const name = actionText(value.name || value.command || value.id).replace(/^\//, "");
  if (!name) return null;
  const description = actionText(value.description || value.summary);
  const argumentHint = actionText(value.argumentHint || value.argument_hint || value.usage || value.arguments);
  return {
    kind,
    name,
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
  };
};

const getActions = async (reload = false) => {
  if (!resourceLoader) throw new Error("Pi SDK resource loader is not initialized");
  if (reload) await resourceLoader.reload();
  const entries = [];
  const skills = resourceLoader.getSkills?.()?.skills;
  if (Array.isArray(skills)) {
    for (const value of skills) {
      const entry = actionEntry("skill", value);
      if (entry) entries.push(entry);
    }
  }
  const prompts = resourceLoader.getPrompts?.()?.prompts;
  if (Array.isArray(prompts)) {
    for (const value of prompts) {
      const entry = actionEntry("command", value);
      if (entry) entries.push(entry);
    }
  }
  const extensions = resourceLoader.getExtensions?.()?.extensions;
  const registeredCommands = typeof session?.extensionRunner?.getRegisteredCommands === "function"
    ? session.extensionRunner.getRegisteredCommands()
    : [];
  if (Array.isArray(registeredCommands) && registeredCommands.length > 0) {
    for (const command of registeredCommands) {
      // invocationName 才是可调用的名字（重名命令为 name:2），与 Pi TUI 一致。
      const entry = actionEntry("command", { ...command, name: command?.invocationName || command?.name });
      if (entry) entries.push(entry);
    }
  } else {
    // 旧版 SDK 没有命令运行器（或尚未注册任何命令）时退回读取扩展对象。
    // 真实 SDK 里 extension.commands 是 Map，按数组读取会永远取空。
    for (const extension of Array.isArray(extensions) ? extensions : []) {
      for (const value of collectionValues(isRecord(extension) ? extension.commands : undefined)) {
        const entry = actionEntry("command", value);
        if (entry) entries.push(entry);
      }
    }
  }
  // 客户端命令排在扩展之后：用户在扩展里注册同名命令时以扩展优先。
  for (const command of CLIENT_COMMANDS) {
    entries.push({
      kind: "command",
      name: command.name,
      ...(command.description ? { description: command.description } : {}),
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    });
  }
  const unique = [];
  const seen = new Set();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  actionKeys.clear();
  for (const key of seen) actionKeys.add(key);
  return unique;
};

const resolveActionPrompt = async (action, message) => {
  if (!action) return message;
  const kind = action.kind === "skill" || action.kind === "command" ? action.kind : "";
  const name = actionText(action.name).replace(/^\//, "");
  if (!kind || !name) throw new Error("ACTION_NOT_SUPPORTED: Invalid Pi action");
  await getActions(false);
  if (!actionKeys.has(`${kind}:${name}`)) throw new Error(`ACTION_NOT_FOUND: ${name}`);
  const command = kind === "skill" ? `/skill:${name}` : `/${name}`;
  return message ? `${command} ${message}` : command;
};

// SDK 在部分版本暴露了精确的上下文计数（getContextUsage）。存在时用真实值，
// 不存在时返回 0，让调用方回退到本次请求的输入 token 估算。
const readPreciseContextTokens = () => {
  try {
    if (typeof session?.getContextUsage !== "function") return 0;
    const usage = session.getContextUsage();
    const tokens = Number(usage?.tokens);
    return Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  } catch {
    return 0;
  }
};

// 上下文构成没有官方接口：SDK 只给出总量。这里按文本体量估算各部分权重，
// 再把权重归一化到实际总量，得到的是构成比例（事件里已标记为估算）。
const estimateTextWeight = (value) => {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
    if (!text) return 0;
    return Math.ceil(text.length / 4);
  } catch {
    return 0;
  }
};

const collectContextBreakdown = (totalTokens) => {
  const total = Number(totalTokens);
  if (!Number.isFinite(total) || total <= 0) return undefined;
  const weights = [
    { id: "messages", label: "对话消息", weight: estimateTextWeight(session?.sessionManager?.getBranch?.() || []) },
    { id: "tools", label: "工具定义", weight: estimateTextWeight(session?.getAllTools?.() || []) },
    {
      id: "skills",
      label: "技能与命令",
      weight: estimateTextWeight(resourceLoader?.getSkills?.() || null)
        + estimateTextWeight(resourceLoader?.getPrompts?.() || null),
    },
  ];
  const known = weights.reduce((sum, item) => sum + item.weight, 0);
  // 估算体量超过实际总量时按比例缩小，避免出现负的系统提示词。
  const scale = known > total && known > 0 ? total / known : 1;
  const entries = [
    ...weights.map((item) => ({ ...item, weight: item.weight * scale })),
    { id: "system", label: "系统提示词", weight: Math.max(0, total - known) },
  ];
  return entries
    .map((entry) => ({ id: entry.id, label: entry.label, tokens: Math.max(0, Math.round(entry.weight)) }))
    .filter((entry) => entry.tokens > 0);
};

const handleSessionEvent = (event) => {
  if (event.type === "compaction_start") {
    activeCompactionId = randomUUID();
    send({
      type: "context_compaction",
      id: activeCompactionId,
      phase: "started",
      // 收尾型压缩没有后续对话，压缩期间的消息无法再作为引导注入；
      // 运行中压缩结束后 Pi 会继续对话并消费排队中的引导。
      postTurn: !agentRunActive,
    });
    return;
  }
  if (event.type === "compaction_end") {
    send({
      type: "context_compaction",
      id: activeCompactionId || randomUUID(),
      phase: event.aborted
        ? "interrupted"
        : event.errorMessage
          ? "failed"
          : "completed",
      error: event.errorMessage,
    });
    activeCompactionId = null;
    releaseCompactionWaiters();
    return;
  }
  if (isContextCompactionLike(event.type, event.name, event.title, event.message)) {
    send({ type: "context_compaction", id: event.id || event.itemId || event.messageId });
    return;
  }

  switch (event.type) {
    case "agent_start":
      agentRunActive = true;
      // 每轮开头重算白名单：MCP server 可能在会话中途连上并注册新工具，
      // 而白名单是 init 时算的，不刷新的话后注册的 MCP 工具模型永远看不到。
      // mcp_servers_change 只在连接完成时发一次、覆盖不了 server 之后再加工具的情况，
      // agent_start 才是每轮都有的信号。
      if (activeBuiltinExtensionConfig.mcp) refreshToolAllowlists();
      send({ type: "agent_start" });
      break;
    case "message_start": {
      // Pi's steer() only queues the message; the agent consumes it right
      // before its next assistant output and emits message_start (user) at
      // that point. Signal the backend so the guidance bubble is placed at
      // the start of the guidance response, not earlier.
      if (queuedGuidances.length > 0 && isRecord(event.message) && event.message.role === "user") {
        // 交付按入队顺序发生，队首就是刚被消费的那条。带上 guidanceId，
        // 宿主按 id 精确匹配，迟到的交付不会记到另一条引导上。
        const delivered = queuedGuidances.shift();
        send({ type: "guidance_delivered", guidanceId: delivered?.id });
      }
      break;
    }
    case "agent_end":
      agentRunActive = false;
      // 注意：这里不能清引导计数。Pi 的 agent_end 在自动重试/压缩恢复之间
      // 也会触发，此时 steer 队列里的引导可能随后才被消费。真正的终态是
      // agent_settled。
      send({ type: "agent_end" });
      break;
    case "agent_settled": {
      agentRunActive = false;
      const settledPromptId = activePromptId;
      // 回合真正结束：没被消费的引导不会再有交付事件，清空队列。
      queuedGuidances = [];
      // 用户主动停止后暂停自动唤醒，直到下一条用户消息（不区分被停的是用户
      // 回合还是宿主回合：按停止就是想让它停）。
      if (event.aborted === true) autoWakePaused = true;
      if (isHostPromptId(settledPromptId)) {
        if (event.aborted !== true) autoWakeTurnCount += 1;
        hostTurnId = null;
        hostTurnTaskIds = [];
        pendingHostWakeTaskIds = [];
      }
      finishPrompt(settledPromptId, event.aborted === true);
      break;
    }
    case "message_update": {
      if (!activePromptId) break;
      const assistantEvent = event.assistantMessageEvent;
      if (assistantEvent?.type === "text_delta") {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: assistantEvent.delta || "" } });
      } else if (assistantEvent?.type === "thinking_delta") {
        send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: assistantEvent.delta || "" } });
      }
      break;
    }
    case "message_end": {
      if (!activePromptId) break;
      const message = event.message;
      if (message?.role === "assistant") {
        const promptId = activePromptId;
        const previousLeafId = session?.sessionManager.getLeafId?.();
        const usage = message.usage && typeof message.usage === "object" ? message.usage : null;
        // Pi 的 usage.input 只是未命中缓存的部分，缓存命中的输入记在 cacheRead；
        // 服务商侧统计的输入 token = input + cacheRead + cacheWrite，这里保持一致。
        const inputTokens = (Number(usage?.input) || 0)
          + (Number(usage?.cacheRead) || 0)
          + (Number(usage?.cacheWrite) || 0);
        // SDK 提供 getContextUsage() 时用它的精确值；否则退回本次请求的输入
        // token 作为估算值，并在事件里如实标记，避免 UI 把估算当精确值展示。
        const preciseContextTokens = readPreciseContextTokens();
        const reportedContextTokens = preciseContextTokens || inputTokens;
        send({
          type: "message_end",
          message: {
            role: "assistant",
            text: getTextFromMessage(message),
            thinking: getThinkingFromMessage(message),
            stopReason: message.stopReason,
            errorMessage: getErrorFromMessage(message),
          },
          inputTokens,
          outputTokens: Number(usage?.output) || 0,
          cacheInputTokens: Number(usage?.cacheRead) || 0,
          contextTokens: preciseContextTokens || inputTokens,
          contextWindow: Number(session?.model?.contextWindow) > 0 ? Number(session.model.contextWindow) : undefined,
          contextPrecision: preciseContextTokens ? "exact" : "estimated",
          contextBreakdown: collectContextBreakdown(reportedContextTokens),
        });
        emitLatestAssistantTurnMetadata(promptId, previousLeafId);
      }
      break;
    }
    case "auto_retry_start":
      send({
        type: "status",
        id: `pi-retry-${event.attempt}`,
        status: "retrying",
        title: `Pi 正在自动重试 (${event.attempt}/${event.maxAttempts})`,
        detail: event.errorMessage,
      });
      break;
    case "auto_retry_end":
      send({
        type: "status",
        id: `pi-retry-${event.attempt}`,
        status: event.success ? "completed" : "error",
        title: event.success ? "Pi 自动重试成功" : "Pi 自动重试失败",
        detail: event.finalError,
      });
      break;
    case "tool_execution_start":
      if (!activePromptId) break;
      uiBridge?.cacheInteractArgs(event.toolName, event.args);
      send({
        type: "tool_execution_start",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        args: withCommandDescription(event.toolName, event.args),
      });
      break;
    case "tool_execution_update":
      if (!activePromptId) break;
      send({
        type: "tool_execution_update",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        args: withCommandDescription(event.toolName, event.args),
        partialResult: event.partialResult,
      });
      break;
    case "tool_execution_end":
      if (!activePromptId) break;
      send({
        type: "tool_execution_end",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        args: event.args,
        result: event.result,
        isError: event.isError,
        // Pi 1.1.0 起提供工具自身的执行耗时（单调时钟测量，工具没跑则为 undefined）。
        // 比宿主侧用事件时间戳相减更准：后者会把工具排队和事件传输算进去。
        ...(Number(event.durationMs) > 0 ? { durationMs: Math.round(Number(event.durationMs)) } : {}),
        // 嵌套工具调用（另一个工具通过 ctx.executeTool() 发起，如 codemode 脚本）带上父调用 id。
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      });
      break;
  }
};

// Mirrors pi-ai's getSupportedThinkingLevels so every registry model (not just
// the active session model) can expose its own thinking levels without
// depending on pi-ai's internal compat entrypoint. Unknown level ids are
// preserved as-is by Hpp's UI label helper.
const PI_STANDARD_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 内置目录的能力 map 是否声明完整（7 个标准档位都有键）。 */
const isCompleteThinkingLevelMap = (map) =>
  PI_STANDARD_THINKING_LEVELS.every((level) => Object.prototype.hasOwnProperty.call(map, level));

/** 能力 map 中显式声明“不支持”(null) 的档位数。 */
const countNullThinkingLevels = (map) =>
  PI_STANDARD_THINKING_LEVELS.filter((level) => map[level] === null).length;

// Lazy index of the SDK's built-in catalogue: context windows and max output
// tokens. Hpp-synced models.json entries for custom channels carry only
// id/name/reasoning/input, so pi reports pi's 128k context default and 16k
// output default for them. When a configured model id also exists in the
// built-in catalogue, adopt the catalogue values so custom channels compact on
// the upstream model's real limit and don't truncate long responses at 16k.
//
// Hpp 自己的统一目录（models.dev，口径取输入上限）优先于 pi 的 catalogue：
// pi 的 catalogue 存的是总窗口且同一 id 跨 provider 取了最大值，比真实可用
// 上限大；界面和 Hpp 的阈值判定都用 Hpp 目录，pi 内部必须跟着同一个分母，
// 否则「显示 272k、内部按 400k 触发」。目录读不到时才退回 pi 的 catalogue。
const CATALOGUE_WINDOW_IGNORED_PROVIDERS = ["cloudflare-workers-ai", "cloudflare-ai-gateway"];
const CATALOGUE_DEFAULT_CONTEXT_WINDOW = 128000;
let builtinContextWindows = null;
let builtinContextWindowsFailed = false;

const getBuiltinContextWindows = async () => {
  if (builtinContextWindows || builtinContextWindowsFailed) return builtinContextWindows;
  // Hpp 目录先读：它不依赖 pi SDK，SDK catalogue 建不起来时仍要能生效。
  // 优先运行时缓存（每日刷新），回退打包时复制到 out/main 的内置快照。
  const hppIndex = loadHppContextWindowIndex({
    dataDir: process.env.HPP_DATA_DIR || "",
    bundledPath: process.env.HPP_MODEL_CONTEXT_CATALOG || "",
  });
  try {
    if (typeof sdk?.ModelRuntime?.create !== "function" || typeof sdk?.ModelRegistry !== "function") {
      // 没有 SDK catalogue 不等于没有窗口：Hpp 目录命中时照样按它压缩。
      builtinContextWindows = hppIndex
        ? { windows: new Map(), maxOutputs: new Map(), providerIds: new Set(), hppIndex }
        : null;
      if (!builtinContextWindows) builtinContextWindowsFailed = true;
      return builtinContextWindows;
    }
    // modelsPath: null keeps only the built-in catalogue (no custom models.json).
    const runtime = await sdk.ModelRuntime.create({ modelsPath: null });
    const registry = new sdk.ModelRegistry(runtime);
    const models = registry.getAll?.() || [];
    const windows = new Map();
    // 输出上限单独建索引：同一模型跨 provider 取最大值，是模型能力。
    const maxOutputs = createModelMaxOutputIndex(models);
    const providerIds = new Set();
    for (const model of models) {
      if (!isRecord(model) || !model.id) continue;
      const provider = String(model.provider || "");
      providerIds.add(provider);
      // Cloudflare entries report a gateway limit rather than the model window.
      if (CATALOGUE_WINDOW_IGNORED_PROVIDERS.includes(provider)) continue;
      const window = Number(model.contextWindow) || 0;
      if (window <= 0) continue;
      const key = String(model.id).toLowerCase();
      if (window > (windows.get(key) || 0)) windows.set(key, window);
    }
    builtinContextWindows = { windows, maxOutputs, providerIds, hppIndex };
    return builtinContextWindows;
  } catch {
    // SDK catalogue 建不起来时，只要 Hpp 目录可用就继续按它压缩。
    builtinContextWindows = hppIndex
      ? { windows: new Map(), maxOutputs: new Map(), providerIds: new Set(), hppIndex }
      : null;
    if (!builtinContextWindows) builtinContextWindowsFailed = true;
    return builtinContextWindows;
  }
};

/** 某个渠道模型最终采用的窗口：Hpp 目录 → pi catalogue → models.json 声明 → 默认。 */
const resolveCatalogueWindow = (catalogue, providerId, modelId) => {
  const fromHpp = resolveHppContextWindow(catalogue.hppIndex, providerId, modelId);
  if (fromHpp) return fromHpp;
  return catalogue.windows.get(String(modelId).toLowerCase()) || 0;
};

/**
 * 某个渠道模型最终采用的输出上限：models.json 声明优先，其次按模型 id
 * （含 `vendor/` 前缀、`:free` 等发布后缀的候选写法）从 pi 内置目录解析。
 * 解析不到返回 0，由调用方决定不要再写死一个默认值。
 */
const resolveCatalogueMaxTokens = (catalogue, modelId) =>
  resolveModelMaxOutput(catalogue.maxOutputs, modelId);

/** Rebuild one channel's model list with catalogue-resolved context windows and output limits. */
const buildCatalogueWindowModels = (providerId, providerConfig, catalogue) => {
  const definitions = isRecord(providerConfig) && Array.isArray(providerConfig.models) ? providerConfig.models : [];
  const overrides = isRecord(providerConfig?.modelOverrides) ? providerConfig.modelOverrides : {};
  const models = [];
  for (const definition of definitions) {
    if (!isRecord(definition) || typeof definition.id !== "string" || !definition.id) continue;
    const override = isRecord(overrides[definition.id]) ? overrides[definition.id] : undefined;
    const declared = Number(definition.contextWindow) || Number(override?.contextWindow) || 0;
    const declaredMaxTokens = Number(definition.maxTokens) || Number(override?.maxTokens) || 0;
    const maxTokens = declaredMaxTokens || resolveCatalogueMaxTokens(catalogue, definition.id);
    const thinkingLevelMap = definition.thinkingLevelMap ?? override?.thinkingLevelMap;
    const samplingParams = definition.samplingParams ?? override?.samplingParams;
    const compat = definition.compat ?? override?.compat;
    models.push({
      id: definition.id,
      name: definition.name ?? definition.id,
      reasoning: definition.reasoning ?? override?.reasoning ?? false,
      input: definition.input ?? override?.input ?? ["text"],
      cost: definition.cost ?? override?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // 目录优先（与 Hpp 界面/阈值分母同一个数），目录没收录的私有模型才用声明值。
      contextWindow: resolveCatalogueWindow(catalogue, providerId, definition.id) || declared || CATALOGUE_DEFAULT_CONTEXT_WINDOW,
      // 输出上限同理：声明值 → 内置目录。目录也没有就不写字段，交给 pi 的模型 schema，
      // 不再由 Hpp 统一兜底成 16K（会把支持 128K/384K 输出的模型提前截断）。
      ...(maxTokens > 0 ? { maxTokens } : {}),
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(samplingParams ? { samplingParams } : {}),
      ...(compat ? { compat } : {}),
    });
  }
  return models;
};

/**
 * Re-register every custom (non built-in) channel from models.json with
 * context windows and output limits resolved from the catalogues (Hpp's
 * unified catalogue first, pi's built-in catalogue as fallback). Runs once per
 * worker start-up, after the registry loaded models.json and before the session
 * is created, so pi's own auto-compaction triggers on the same denominator Hpp
 * displays instead of pi's 128k default, and long responses aren't capped at
 * pi's 16k schema default when the model supports more.
 * Channels and models neither catalogue knows keep the declared values.
 */
const applyCatalogueContextWindows = async (modelRuntime) => {
  try {
    if (!modelRuntime || typeof modelRuntime.registerProvider !== "function") return;
    const catalogue = await getBuiltinContextWindows();
    if (!catalogue) return;
    if (!catalogue.hppIndex && catalogue.windows.size === 0 && catalogue.maxOutputs.size === 0) return;
    const configPath = join(sdk.getAgentDir(), "models.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const providers = isRecord(config?.providers) ? config.providers : null;
    if (!providers) return;
    for (const [providerId, providerConfig] of Object.entries(providers)) {
      // First-party providers already ship correct metadata in the SDK.
      if (catalogue.providerIds.has(providerId)) continue;
      const models = buildCatalogueWindowModels(providerId, providerConfig, catalogue);
      if (models.length === 0) continue;
      modelRuntime.registerProvider(providerId, {
        models,
        // The channel dialog can rewrite models.json while this worker stays
        // alive: re-read it on refresh so new models and windows stay current.
        refreshModels: async () => {
          try {
            const nextConfig = JSON.parse(readFileSync(configPath, "utf8"));
            const nextModels = buildCatalogueWindowModels(providerId, nextConfig?.providers?.[providerId], catalogue);
            return nextModels.length > 0 ? nextModels : models;
          } catch {
            return models;
          }
        },
      });
    }
  } catch {
    // Catalogue resolution must never block worker start-up.
  }
};

// Lazy index of the SDK's built-in catalogue capability maps. Hpp-synced
// models.json entries for custom channels carry only id/name/reasoning/input,
// so pi reports the default 5 levels for them. When a model omits its own
// map, fall back to the built-in entry (provider+id first, then id) so
// well-known models expose their real levels without manual configuration.
let builtinThinkingLevelMaps = null;
let builtinThinkingLevelMapsFailed = false;

const getBuiltinThinkingLevelMaps = async () => {
  if (builtinThinkingLevelMaps || builtinThinkingLevelMapsFailed) return builtinThinkingLevelMaps;
  try {
    if (typeof sdk?.ModelRuntime?.create !== "function" || typeof sdk?.ModelRegistry !== "function") {
      builtinThinkingLevelMapsFailed = true;
      return null;
    }
    // modelsPath: null keeps only the built-in catalogue (no custom models.json).
    const runtime = await sdk.ModelRuntime.create({ modelsPath: null });
    const registry = new sdk.ModelRegistry(runtime);
    const maps = new Map();
    for (const model of registry.getAll?.() || []) {
      if (!isRecord(model) || !model.id) continue;
      const map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : null;
      if (!map || Object.keys(map).length === 0) continue;
      const provider = String(model.provider || "");
      if (!maps.has(`provider:${provider}:${model.id}`)) maps.set(`provider:${provider}:${model.id}`, map);
      // 按 id 兜底时优先采用“声明完整”的能力 map：目录中同一模型可能有多个
      // provider 条目且声明质量不一（例如 azure 条目只写了 off/xhigh/max，其余
      // 档位缺键会被“缺键=支持”误读为全部支持，导致多出本不支持的档位）。
      // 完整声明（7 个标准档都有键）能给出准确的支持列表；完整声明之间优先
      // “显式排除(null)更多”的保守声明，避免向自定义渠道过度承诺其不支持的档位。
      const idKey = `id:${model.id}`;
      const existing = maps.get(idKey);
      if (!existing) {
        maps.set(idKey, map);
      } else if (isCompleteThinkingLevelMap(map) && !isCompleteThinkingLevelMap(existing)) {
        maps.set(idKey, map);
      } else if (
        isCompleteThinkingLevelMap(map)
        && isCompleteThinkingLevelMap(existing)
        && countNullThinkingLevels(map) > countNullThinkingLevels(existing)
      ) {
        maps.set(idKey, map);
      }
    }
    builtinThinkingLevelMaps = maps;
    return maps;
  } catch {
    builtinThinkingLevelMapsFailed = true;
    return null;
  }
};

const getModelSupportedThinkingLevels = async (model) => {
  if (!isRecord(model)) return undefined;
  if (model.reasoning !== true) return { levels: ["off"], hasDeclaredLevels: false };
  let map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : null;
  let hasDeclaredLevels = !!map && Object.keys(map).length > 0;
  if (!map) {
    const builtinMaps = await getBuiltinThinkingLevelMaps();
    if (builtinMaps) {
      map = builtinMaps.get(`provider:${model.provider}:${model.id}`)
        || builtinMaps.get(`id:${model.id}`)
        || null;
      // 目录/条目声明过档位（如 deepseek 的 high/max）才视为“有档位”；
      // 无任何档位声明的模型（如 mimo）只有思考开关，走默认 5 档。
      hasDeclaredLevels = !!map;
    }
  }
  const effectiveMap = map || {};
  if (Object.keys(effectiveMap).length === 0) {
    return { levels: ["off", "minimal", "low", "medium", "high"], hasDeclaredLevels: false };
  }
  return {
    levels: [
      ...PI_STANDARD_THINKING_LEVELS.filter((level) => {
        const mapped = effectiveMap[level];
        if (mapped === null) return false;
        if (level === "xhigh" || level === "max") return mapped !== undefined;
        return true;
      }),
      // 渠道配置里手选的非标准档位（如 ultra）也要上报：否则运行时列表会比
      // 配置少一档，只选「关闭 + 超强」时聊天处就只剩关闭、开不起来。
      ...Object.keys(effectiveMap).filter((level) =>
        level
        && !PI_STANDARD_THINKING_LEVELS.includes(level)
        && effectiveMap[level] !== null
      ),
    ],
    hasDeclaredLevels: true,
  };
};

const getModels = async () => {
  const models = modelRegistry?.getAvailable?.() || [];
  const activeModel = session?.model;
  // Fallback for SDKs whose catalogue records lack a thinkingLevelMap.
  const activeThinkingLevels = typeof session?.getAvailableThinkingLevels === "function"
    ? session.getAvailableThinkingLevels()
    : undefined;
  const results = [];
  for (const model of models) {
    const computed = await getModelSupportedThinkingLevels(model);
    const isActive = activeModel &&
      model.provider === activeModel.provider &&
      (model.id || model.modelId) === (activeModel.id || activeModel.modelId);
    // 思考档位呈现模式：声明了档位且非 off 档位 >1 → 下拉；否则（无声明 / 只 1 档）→ 开关。
    const declaredLevels = (computed?.levels || []).filter((level) => level !== "off");
    const hasMultipleDeclaredLevels = computed?.hasDeclaredLevels === true && declaredLevels.length > 1;
    results.push({
      id: model.id || model.modelId,
      name: model.name || model.id || model.modelId,
      provider: model.provider,
      reasoning: !!model.reasoning,
      contextWindow: Number(model.contextWindow) > 0 ? Number(model.contextWindow) : undefined,
      supportsImages: Array.isArray(model.input) ? model.input.includes("image") : false,
      supportedThinkingLevels: computed?.levels || (isActive ? activeThinkingLevels : undefined),
      thinkingLevelMode: model.reasoning === true
        ? (hasMultipleDeclaredLevels ? "levels" : "toggle")
        : undefined,
    });
  }
  return results;
};

const handleCommand = async (command) => {
  try {
    switch (command.type) {
      case "init":
        await init(command);
        break;
      case "prompt":
        if (!session) throw new Error("Pi SDK session is not initialized");
        if (activePromptId && activePromptId !== command.id) throw new Error("SESSION_BUSY");
        setPermissionMode(["ask", "auto", "full-access"].includes(command.permissionMode)
          ? command.permissionMode
          : "auto");
        setPlanMode(command.planModeEnabled === true);
        if (typeof command.hostSystemPrompt === "string") {
          activeHostSystemPrompt = command.hostSystemPrompt.trim();
        }
        activePromptId = command.id;
        completedPromptIds.delete(command.id);
        nativeCompaction?.setThreshold(session.model, command.contextCompactionThreshold);
        // 用户新的输入把自动唤醒的暂停与连续计数清零，并取消尚未触发的合并唤醒。
        autoWakePaused = false;
        autoWakeTurnCount = 0;
        autoWakeLimitNotified = false;
        hostTurnId = null;
        hostTurnTaskIds = [];
        pendingHostWakeTaskIds = [];
        activeHppSubagentExtension?.cancelPendingAutoWake?.();
        if (shellWarning && !shellWarningEmitted) {
          shellWarningEmitted = true;
          send({
            type: "status",
            id: "pi-shell-unavailable",
            status: "warning",
            title: "Pi Shell 不可用，已改用文件发现工具",
            detail: shellWarning,
          });
        }
        send({ type: "accepted", id: command.id });
        // 客户端命令（如手动压缩）由 worker 直接执行，不发给模型。
        Promise.resolve()
          .then(async () => {
            const clientCommand = clientCommandFromAction(command.action);
            if (clientCommand && !hasRegisteredPiCommand(clientCommand.name)) {
              await clientCommand.run(command.message);
              return;
            }
            await session.prompt(await resolveActionPrompt(command.action, command.message), { images: command.images });
          })
          .then(() => {
            if (activePromptId === command.id) finishPrompt(command.id);
          })
          .catch((error) => {
            if (activePromptId === command.id) activePromptId = null;
            send({ type: "error", id: command.id, error: error?.message || String(error) });
          });
        break;
      case "guidance":
        if (!session) throw new Error("Pi SDK session is not initialized");
        if (typeof session.steer !== "function") {
          throw new Error("Pi SDK session does not support guidance");
        }
        if (typeof command.hostSystemPrompt === "string") {
          activeHostSystemPrompt = command.hostSystemPrompt.trim();
        }
        if (!agentRunActive) {
          // steer() 只是入队。本轮已经结束时没有任何运行的回合会消费它，
          // 消息会一直卡在 Pi 的引导队列里，不如直接拒绝并让用户重新发送。
          throw new Error("当前对话本轮已结束，无法作为引导注入，请直接发送消息");
        }
        await session.steer(command.message, command.images);
        queuedGuidances.push({
          id: typeof command.guidanceId === "string" ? command.guidanceId : command.id,
          message: command.message,
          images: command.images,
        });
        send({ type: "guidance_done", id: command.id });
        break;
      case "cancelGuidance": {
        if (!session) throw new Error("Pi SDK session is not initialized");
        const record = queuedGuidances.find((entry) => entry.id === command.guidanceId);
        if (!record) {
          send({ type: "guidance_cancelled", id: command.id, cancelled: false, reason: "unknown" });
          break;
        }
        if (typeof session.clearQueue !== "function") {
          send({ type: "guidance_cancelled", id: command.id, cancelled: false, reason: "unsupported" });
          break;
        }
        // Pi 没有「按条撤回」的接口，只能全部清空再把剩下的按原顺序压回去。
        session.clearQueue();
        const remaining = queuedGuidances.filter((entry) => entry.id !== command.guidanceId);
        queuedGuidances = [];
        for (const entry of remaining) {
          try {
            await session.steer(entry.message, entry.images);
            queuedGuidances.push(entry);
          } catch {
            // 单条恢复失败就丢掉它：让整批卡在半清理状态更难解释。
          }
        }
        send({
          type: "guidance_cancelled",
          id: command.id,
          cancelled: true,
          restored: queuedGuidances.length,
        });
        break;
      }
      case "forkSession": {
        const result = await forkSessionAtMessage(command);
        send({ type: "fork_session_result", id: command.id, ...result });
        break;
      }
      case "abort": {
        uiBridge?.dismissAll("abort");
        dismissSubagentUIRequests(undefined, "abort");
        const abortedPromptId = activePromptId;
        // 用户按停止通常就是想让它停：暂停自动唤醒，直到下一条用户消息。
        autoWakePaused = true;
        activeHppSubagentExtension?.cancelPendingAutoWake?.({ deliverAs: "nextTurn" });
        await session?.abort();
        // 用户停止时 Pi 的 steer 队列不会自动丢弃；不清掉的话，下一次消息会
        // 把已取消的引导重新注入。clearQueue 只清队列，不影响当前回合。
        try { session?.clearQueue?.(); } catch { /* ignore */ }
        queuedGuidances = [];
        if (activePromptId === abortedPromptId) activePromptId = null;
        hostTurnId = null;
        hostTurnTaskIds = [];
        send({ type: "aborted", id: command.id, promptId: abortedPromptId || undefined });
        break;
      }
      case "getModels":
        send({ type: "models", id: command.id, models: await getModels() });
        break;
      case "listActions":
        send({ type: "actions", id: command.id, actions: await getActions(command.reload === true) });
        break;
      case "setModel": {
        modelSwitchActive = true;
        try {
        await waitForCompactionToSettle();
        if (!session) throw new Error("Pi SDK session is not initialized");
        let registeredModel = modelRegistry?.find?.(command.provider, command.modelId);
        if (!registeredModel) {
          // 渠道弹窗在会话运行期间改写的 models.json 不会自动进入注册表
          //（SDK 只在 registerProvider 等 API 调用时刷新，不 watch 文件），
          // 导致「刚添加/刚修改的模型必须重启会话才能切换」。
          // 宣判不可用之前先重读一次磁盘配置（仅本地，不走网络）。
          try {
            await modelRegistry?.refresh?.({ allowNetwork: false });
          } catch {
            // 刷新失败不覆盖下方原始的「模型不可用」诊断。
          }
          registeredModel = modelRegistry?.find?.(command.provider, command.modelId);
        }
        if (!registeredModel) {
          const loadError = modelRegistry?.getError?.();
          throw new Error(
            loadError
              ? `Pi model config failed to load: ${loadError}`
              : `Pi model is not available: ${command.provider}/${command.modelId}`
          );
        }
        if (!modelRegistry?.hasConfiguredAuth?.(registeredModel)) {
          throw new Error(`No API key found for model: ${command.provider}/${command.modelId}`);
        }
        await session.setModel(registeredModel);
        nativeCompaction?.onModelChanged(session.model);
        // 切换到新模型意味着之前的压缩失败状态不应继续污染后续会话。
        compactionFailureStreak = 0;
        compactionSuspended = false;
        send({ type: "model_changed", id: command.id, model: { id: command.modelId, provider: command.provider } });
        break;
        } finally {
          modelSwitchActive = false;
        }
      }
      case "setThinkingLevel": {
        const requested = String(command.level || "");
        const sdkLevel = toPiThinkingLevel(requested);
        session?.setThinkingLevel(sdkLevel);
        // 映射过的档位（ultra → max）要回显用户选的那个：SDK 只认 max，
        // 回显 max 会让界面在两个标签间抖动。SDK 真降级时仍以 SDK 值为准。
        const effective = session?.thinkingLevel;
        send({
          type: "thinking_level_changed",
          id: command.id,
          level: effective && effective !== sdkLevel ? effective : (requested || sdkLevel),
        });
        break;
      }
      case "compact": {
        // 手动压缩：与 slash 命令共用同一条 session.compact 路径，SDK 会自己发
        // compaction_start/end，前端据此显示「压缩中」并刷新用量。
        if (!session) throw new Error("Pi SDK session is not initialized");
        if (activePromptId) throw new Error("SESSION_BUSY");
        if (typeof session.compact !== "function") {
          throw new Error("ACTION_NOT_SUPPORTED: 当前 Pi SDK 不支持手动压缩");
        }
        await session.compact();
        send({ type: "compacted", id: command.id });
        break;
      }
      case "setCompactionConfig":
        activeCompactionConfig = normalizeAgentCompactionConfig(command.config);
        // 用户改完压缩配置视为重新开始：恢复自动压缩，允许再试一次。
        compactionFailureStreak = 0;
        compactionSuspended = false;
        send({ type: "compaction_config_changed", id: command.id, config: activeCompactionConfig });
        break;
      case "setSubagentConfig":
        activeSubagentConfig = normalizeHppSubagentConfig(command.config);
        send({ type: "subagent_config_changed", id: command.id, config: activeSubagentConfig });
        break;
      case "subagentStop": {
        const taskId = String(command.taskId || "").trim();
        const stopped = activeHppSubagentExtension?.stopTask?.(taskId) === true;
        send({ type: "subagent_stopped", id: command.id, taskId, stopped });
        break;
      }
      case "setBuiltinExtensions": {
        if (!resourceLoader) throw new Error("Pi SDK resource loader is not initialized");
        await waitForCompactionToSettle();
        const next = normalizeBuiltinExtensionConfig(command.config);
        // 开关没变时也要允许重载：mcp.json 改了之后宿主会用同一个开关值来请求重连，
        // 走这个提前返回会让MCP server 连新配置（早返回是给纯开关切换省开销的）。
        const unchanged = JSON.stringify(next) === JSON.stringify(activeBuiltinExtensionConfig);
        if (unchanged && command.force !== true) {
          send({ type: "builtin_extensions_changed", id: command.id, config: next });
          break;
        }
        // session.reload() 在流式回合中会直接抛错，而 resourceLoader 已经
        // 被替换了一半，会留下「工厂已换、runner 没换」的不一致状态。
        // 真正需要 reload 时先拦住，让宿主提示用户等本轮结束。
        if (activePromptId || agentRunActive) {
          throw new Error("SESSION_BUSY: 请等当前回合结束后再切换内置扩展");
        }
        await applyBuiltinExtensionConfig(next);
        send({ type: "builtin_extensions_changed", id: command.id, config: activeBuiltinExtensionConfig });
        break;
      }
      case "uiResponse": {
        const responseId = command.response?.id;
        if (!responseId) throw new Error("Pi UI response is missing request id");
        const handled = uiBridge?.handleResponse(command.response)
          || handleSubagentUIResponse(command.response);
        // 未知 id（双击确认、应答晚到、请求已被 abort 清掉）按幂等处理：
        // 抛错只会让调用方看到一个无意义的失败，request id 还留在 pending 里。
        send({ type: "ui_response_done", id: command.id, ...(handled ? {} : { duplicate: true }) });
        break;
      }
      case "dispose": {
        await disposeSession();
        // 回 ack 再退出：backend 收到它才开始 waitForExit，总预算才对得上。
        // stdout 是管道时 write 是异步的，用回调确保这一行真的刷出去。
        const line = JSON.stringify({ type: "disposed", id: command.id });
        let exited = false;
        const exitOnce = () => {
          if (exited) return;
          exited = true;
          process.exit(0);
        };
        try {
          process.stdout.write(`${line}
`, exitOnce);
        } catch {
          exitOnce();
        }
        // 写回调在管道已关闭时可能不触发，兜底退出。
        setTimeout(exitOnce, 200);
        break;
      }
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
// 宿主崩溃/被 kill 后 stdin 会关闭。不处理的话，worker 和它派生的后台子 Agent
// 会一直常驻（Windows 不会随父进程回收），这里主动回收后退出。
rl.on("close", () => {
  try { activeHppSubagentExtension?.abortAll?.(); } catch { /* ignore */ }
  try { shellSessions.killAll(); } catch { /* ignore */ }
  process.exit(0);
});

process.on("uncaughtException", (error) => {
  send({ type: "error", error: error?.message || String(error) });
  // 崩溃退出也要把后台子 Agent 一起带走：exit handler 不保证能跑到，
  // 这里先做一次同步回收。
  try { activeHppSubagentExtension?.abortAll?.(); } catch { /* ignore */ }
  try { shellSessions.killAll(); } catch { /* ignore */ }
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});
process.on("unhandledRejection", (error) => {
  send({ type: "error", error: error?.message || String(error) });
  try { activeHppSubagentExtension?.abortAll?.(); } catch { /* ignore */ }
  try { shellSessions.killAll(); } catch { /* ignore */ }
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});

// 宿主直接终止 worker（应用退出 / 被 kill）时，后台子 Agent 不会自动消失。
// abort 同步触发 taskkill / kill(-pid)，这里做最后一道回收。
process.once("exit", () => {
  try { activeHppSubagentExtension?.abortAll?.(); } catch { /* ignore */ }
  try { shellSessions.killAll(); } catch { /* ignore */ }
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    try { activeHppSubagentExtension?.abortAll?.(); } catch { /* ignore */ }
    try { shellSessions.killAll(); } catch { /* ignore */ }
    process.exit(0);
  });
}
