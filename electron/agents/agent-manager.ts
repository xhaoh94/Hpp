import { ipcMain, BrowserWindow, dialog, app, type OpenDialogOptions, type SaveDialogOptions } from "electron";
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "path";
import { getHppDataDir } from "../utils/hpp-data-dir";
import { getAgentPluginRegistry } from "./agent-plugin-registry";
import { ContextCompactionController } from "./context-compaction-controller";
import {
  downloadOfficialPluginZip,
  listOfficialAgentPlugins,
} from "./official-agent-plugins";
import type {
  AgentImagePayload,
  AgentActionCatalogEntry,
  AgentActionListOptions,
  AgentCompactionSupport,
  AgentUIResponse,
  AgentCodemodeConfig,
  McpConfigScope,
  McpServerConfig,
} from "../../src/types/ipc";
import {
  activateAgentProviderConfig,
  copyAgentProviderConfig,
  deleteAgentProviderConfig,
  claimAgentCredit,
  getCreditCheckinSettings,
  loginAgentProvider,
  runCreditCheckin,
  setCreditCheckinSettings,
  getAgentConfigStateForBackend,
  getAgentBuiltinExtensions,
  getAgentBuiltinExtensionsResult,
  getAgentModelVisibility,
  getConfiguredAgentModels,
  listAgentConfig,
  lookupAgentModel,
  reorderAgentProviderConfigs,
  restoreNativeConfigSnapshots,
  saveAgentProviderConfig,
  setAgentBackendModelsVisible,
  setAgentBuiltinExtensions,
  setActiveAgentProviderConfig,
  shouldShowAgentBackendModels,
  saveAgentSubagentConfig,
} from "./agent-config";
import { fetchProviderModels } from "./agent-model-fetch";
import {
  readMcpConfigSnapshot,
  resolvePiAgentDir,
  writeMcpConfig,
  type McpConfigAgentContext,
} from "./mcp-config";
import { readCodemodeConfig, writeCodemodeConfig } from "./codemode-config";
import { logTiming } from "../utils/timing-log";
import { queueNamedWrite } from "../utils/write-queue";
import { isValidAgentConfigExport } from "../../shared/agent-config-io";
import { combineAgentModels } from "./agent-model-list";
import { agentRuntimeOperationQueue } from "./agent-runtime-operation-queue";
import {
  HPP_AGENT_SYSTEM_PROMPT,
  withHppPlanModePrompt,
} from "./agent-runtime-policy";
import {
  normalizeAgentCompactionConfig,
  resolveStoredAgentCompactionConfig,
  type AgentCompactionConfig,
} from "../../shared/agent-compaction";
import {
  CODEBUDDY_DEFAULT_CONTEXT_COMPACTION_PERCENT,
  CODEX_DEFAULT_CONTEXT_COMPACTION_PERCENT,
  CONTEXT_COMPACTION_THRESHOLDS_KEY,
  contextCompactionThresholdKey,
  defaultContextCompactionThreshold,
  normalizeContextCompactionThreshold,
  normalizeContextCompactionThresholdMap,
  resolveContextCompactionThreshold,
  type ContextCompactionThresholdModel,
  type SessionCompactionPolicies,
  type SessionCompactionPolicy,
} from "../../shared/context-compaction-threshold";
import {
  normalizeAgentSubagentConfig,
  type AgentSubagentConfig,
} from "../../shared/agent-subagent";
import { withCatalogContextWindows, resolveModelContextWindowFor } from "./model-context-catalog";
import { builtinExtensionConfigFromIds } from "../../shared/agent-builtin-extensions";
import { normalizeAgentPermissionMode } from "../../shared/agent-permissions";
import type {
  AgentBackend,
  AgentForkResult,
  AgentForkTarget,
  AgentModel,
  AgentSendOptions,
} from "./agent-backend";
import { getErrorMessage, isRecord } from "../utils/unknown-value";
import {
  clearAllPendingUIEvents,
  clearPendingUIEvents,
  clearPendingUIResponse,
  getPendingUIEventSnapshot,
  hasPendingUIEvents,
  hasStalePendingUIEvents,
  pruneStalePendingUIEvents,
  type PendingUIEventSnapshot,
} from "./pending-ui-events";

interface AgentReloadConfigResult {
  success: boolean;
  error?: string;
  models?: AgentModel[];
  reloadedSessionIds?: string[];
  detachedSessionIds?: string[];
}

interface SuspendedPluginSessions {
  activeSessionId: string | null;
  targets: Array<{
    sessionId: string;
    agentType: string;
    projectPath: string;
    sessionFilePath?: string;
  }>;
}

const AGENT_SESSION_INIT_TIMEOUT_MS = 90_000;
const AGENT_SESSION_STATE_REFRESH_TIMEOUT_MS = 3_000;
// Quick backend roundtrips (model list, model/thinking switches) must never
// stall session initialization: a hung plugin backend call without a timeout
// leaves the renderer waiting on the creation IPC forever, which surfaces as
// an endless "initializing" spinner with no error message.
const AGENT_BACKEND_CALL_TIMEOUT_MS = 15_000;
// 切模型是唯一会同步等待后端收尾的调用：压缩进行中时 pi 会一直等到压缩结束
// 才真正改 session.model。用 15s 会先判「切换模型超时」，而后端随后仍把模型
// 切掉，前端不落盘、不对齐思考等级 —— UI 与运行时模型直接分叉。
const AGENT_MODEL_SWITCH_TIMEOUT_MS = 120_000;
// 手动压缩要跑完整段摘要生成，常态十几秒到一分钟；用普通调用的 15s 会把
// 正常压缩误判为超时，但后端其实还在继续跑，界面就停在“压缩中”。
const AGENT_COMPACT_TIMEOUT_MS = 180_000;
// A host UI request that stays untouched for this long while the backend
// itself reports idle is stale residue from a finished turn. Reuse the
// session instead of reporting busy forever.
const PENDING_UI_STALE_MS = 60_000;
const agentRegistry = getAgentPluginRegistry();

async function mergeModelsWithConfiguredAgentModels(agentId: string | undefined, models: AgentModel[]): Promise<AgentModel[]> {
  const merged = await collectModelsWithConfiguredAgentModels(agentId, models);
  // 上下文窗口统一由 models.dev 目录决定（见 model-context-catalog.ts）：
  // 各插件自己的口径不同（codex 扣预留、claude 用有效上限、pi 用渠道声明），
  // 同一个模型在不同插件里就会显示成不同的上限。目录没有的私有模型保留原值。
  return withCatalogContextWindows(merged);
}

async function collectModelsWithConfiguredAgentModels(agentId: string | undefined, models: AgentModel[]): Promise<AgentModel[]> {
  if (!agentId) return models;
  const capabilities = await agentRegistry.getCapabilities(agentId);
  if (capabilities.configuration === "none") return models;
  // 两次读取互不依赖（渠道配置、设置里的模型来源开关），串行会多等一次磁盘。
  const [configuredModels, backendModelsVisible] = await Promise.all([
    getConfiguredAgentModels(agentId).catch(() => []),
    shouldShowAgentBackendModels(agentId),
  ]);
  return combineAgentModels(
    models,
    configuredModels,
    capabilities.configuration.modelListMode,
    backendModelsVisible,
  );
}

async function supportsGuidance(agentId?: string): Promise<boolean> {
  if (!agentId) return false;
  const capabilities = await agentRegistry.getCapabilities(agentId);
  return capabilities.guidance === true;
}

async function usesSingleActiveProvider(agentId?: string): Promise<boolean> {
  if (!agentId) return false;
  const capabilities = await agentRegistry.getCapabilities(agentId);
  return capabilities.providerActivation === "single-active";
}

function withPromptPlanMode(message: string): string {
  return withHppPlanModePrompt(message);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 等后端真正空闲。
 *
 * 渲染层认为回合结束（收到 agent_end / 界面不再转圈）和后端 `isIdle()`
 * 变成 true 之间常常差一个收尾去抖：OpenCode 的空闲收尾要去读 diff、
 * 数一数还有没有在跑的工具。手动压缩点在这个窗口里就会被一句
 * 「当前回合仍在运行」顶回去，看起来像按钮坏了。
 */
async function waitForAgentIdle(agent: AgentBackend, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (agent.isIdle()) return true;
  }
  return agent.isIdle();
}

function normalizeCompactionForSupport(
  value: unknown,
  support: AgentCompactionSupport | undefined,
): AgentCompactionConfig {
  const normalized = normalizeAgentCompactionConfig(value);
  if (!support || support === "none") return normalized;
  return {
    enabled: normalized.enabled,
    thinkingLevel: support.thinkingLevel ? normalized.thinkingLevel : "inherit",
  };
}

/**
 * MCP 配置所在的 pi agentDir。
 *
 * 主进程不加载 pi SDK，所以用 `~/.pi/agent` 回退 —— 这与 backend.ts 里让 Pi
 * 使用默认配置目录的做法一致（SDK 与 CLI 共用 auth.json/models.json）。
 */
function mcpAgentContext(): McpConfigAgentContext {
  return { agentDir: resolvePiAgentDir() };
}

/**
 * MCP / codemode 的配置在 pi 侧是**全局**的（`~/.pi/agent/mcp.json`、
 * `~/.pi/agent/settings.json`），不随 Agent 变化 —— 所以这几个 handler 不收 agentId，
 * 收了会让人以为配置是按 Agent 存的。要重载的会话也只能是 pi 的。
 */
const PI_AGENT_ID = "pi";

/**
 * settings.json 的唯一路径口径。
 *
 * 必须和 `store:save`（渲染层设置读写）与 `agent-config.ts` 指向同一个文件：
 * 它们都按 `userData/hpp-data` 算，不再看 `HPP_DATA_DIR`。用环境变量拼路径会
 * 在自定义数据目录时变成「写 A 读 B」，而且完全静默。
 */
function getSettingsJsonPath(): string {
  return join(getHppDataDir(), "settings.json");
}

async function loadSavedAgentSubagentConfig(agentId: string): Promise<AgentSubagentConfig | undefined> {
  try {
    const settings = JSON.parse(await readFile(getSettingsJsonPath(), "utf8")) as { subagentConfigs?: unknown };
    if (!isRecord(settings.subagentConfigs) || !isRecord(settings.subagentConfigs[agentId])) return undefined;
    return normalizeAgentSubagentConfig(settings.subagentConfigs[agentId]);
  } catch {
    return undefined;
  }
}

async function loadSavedAgentCompactionConfig(agentId: string): Promise<AgentCompactionConfig | undefined> {
  try {
    const settings = JSON.parse(await readFile(getSettingsJsonPath(), "utf8")) as {
      general?: {
        agentCompaction?: unknown;
        agentCompactionByAgent?: unknown;
      };
    };
    return resolveStoredAgentCompactionConfig(
      agentId,
      settings.general?.agentCompactionByAgent,
      settings.general?.agentCompaction,
    );
  } catch {
    return undefined;
  }
}

/**
 * 智能压缩阈值（%）。这是渲染层「上下文用量」弹窗里的设置。
 *
 * 只按「渠道 + 模型」保存（`contextCompactionThresholds` 映射）；没配置过的
 * 模型根据本次会话的原生能力和上下文窗口计算默认值。
 */
interface SavedCompactionThresholds {
  thresholds: Record<string, number>;
}

/** 已废弃的旧版全局阈值字段：不再读取，读到就从 settings 里清掉。 */
const LEGACY_COMPACTION_THRESHOLD_KEYS = [
  "contextCompactionThreshold",
  "contextCompactionTiers",
] as const;

/** 在 settings 写队列内调用。只有确实没有配置时才从空对象开始。 */
async function readThresholdSettings(settingsPath: string): Promise<Record<string, unknown>> {
  // store:save 轮换备份时如果进程退出，可能只剩 .bak。
  for (const path of [settingsPath, `${settingsPath}.bak`]) {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") continue;
      throw error;
    }
    let settings: unknown;
    try {
      settings = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("设置文件解析失败，已保留原文件。");
    }
    if (!isRecord(settings) || (settings.general !== undefined && !isRecord(settings.general))) {
      throw new Error("设置文件格式异常，已保留原文件。");
    }
    return settings;
  }
  return {};
}

async function writeThresholdSettings(settingsPath: string, settings: Record<string, unknown>) {
  await mkdir(dirname(settingsPath), { recursive: true });
  const tempPath = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    await rename(tempPath, settingsPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function loadSavedCompactionThresholds(): Promise<SavedCompactionThresholds> {
  try {
    // 读也要排进 settings 写队列：写入是「先截断再写」，并发读可能读到半截 JSON，
    // 解析失败会把这个用户配过的阈值全部丢掉 —— 表现是全部退回默认 100%，
    // 自动压缩静默失效，而且没有任何提示。
    return await queueNamedWrite("settings", async () => {
      const settingsPath = getSettingsJsonPath();
      // 与渲染层设置读写共用同一份 settings.json：写在别处等于「拖完就变回默认值」。
      const settings = await readThresholdSettings(settingsPath);
      const general = isRecord(settings.general) ? settings.general : {};
      const thresholds = normalizeContextCompactionThresholdMap(general[CONTEXT_COMPACTION_THRESHOLDS_KEY]);

      // 旧版全局字段已不再生效：顺手删掉，避免 settings 里长期留着一个看不见的
      // 45% 让人误以为它还在参与判定。清理失败不影响本次读取。
      let removedLegacy = false;
      for (const key of LEGACY_COMPACTION_THRESHOLD_KEYS) {
        if (key in general) {
          delete general[key];
          removedLegacy = true;
        }
      }
      if (removedLegacy) {
        try {
          settings.general = general;
          await writeThresholdSettings(settingsPath, settings);
        } catch {
          // 下次启动还会再试。
        }
      }
      return { thresholds };
    });
  } catch {
    return { thresholds: {} };
  }
}

/**
 * 原子写入某个「渠道 + 模型」的阈值。
 *
 * 与其它设置共用 `settings` 写队列。渲染层原来自己 loadData → 改 → saveData，
 * 两个并发写会互相覆盖（拖阈值的同时改别的设置就可能丢字段）；改由主进程
 * 统一读改写后，渲染层只发一条命令。
 */
async function persistCompactionThreshold(key: string, percent: number): Promise<void> {
  await queueNamedWrite("settings", async () => {
    const settingsPath = getSettingsJsonPath();
    const settings = await readThresholdSettings(settingsPath);
    const general = isRecord(settings.general) ? settings.general : {};
    // 顺手清掉旧版全局字段：它们已经不再参与判定，不该继续留在文件里。
    for (const legacyKey of LEGACY_COMPACTION_THRESHOLD_KEYS) delete general[legacyKey];
    const thresholds = normalizeContextCompactionThresholdMap(general[CONTEXT_COMPACTION_THRESHOLDS_KEY]);
    thresholds[key] = percent;
    settings.general = { ...general, [CONTEXT_COMPACTION_THRESHOLDS_KEY]: thresholds };
    await writeThresholdSettings(settingsPath, settings);
  });
}

/** 从事件或 IPC 参数里读 `{ provider, id }`；缺一项就当没有作用域。 */
function readContextCompactionModel(value: unknown): ContextCompactionThresholdModel | undefined {
  if (!isRecord(value)) return undefined;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const id = typeof value.id === "string"
    ? value.id.trim()
    : typeof value.modelId === "string"
      ? value.modelId.trim()
      : "";
  if (!provider || !id) return undefined;
  return { provider, id };
}

// ============================================================
// Agent Manager - manages plugin backends per session.
// ============================================================
export class AgentManager {
  private sessionAgents = new Map<string, AgentBackend>();
  private sessionAgentTypes = new Map<string, string>();
  private sessionFilePaths = new Map<string, string>();
  private sessionProjectPaths = new Map<string, string>();
  private runtimeUpdatingAgentIds = new Set<string>();
  private pluginMutatingAgentIds = new Set<string>();
  private suspendedPluginSessions = new Map<string, SuspendedPluginSessions>();
  private initializingSessionAgentTypes = new Map<string, string>();
  /** 进行中的会话初始化，供并发创建合并等待（见 createSession）。 */
  private sessionInitializations = new Map<string, Promise<void>>();
  private disposingSessionIds = new Set<string>();
  private pluginCatalogMutating = false;
  /** 每次 runtime shutdown 递增，阻止已开始的异步初始化在关闭后重新挂回管理器。 */
  private lifecycleGeneration = 0;
  private activeSessionId: string | null = null;
  private window: BrowserWindow | null = null;
  private compactionThresholdLoad: Promise<void> | null = null;
  /** 按「渠道 + 模型」保存的阈值，settings 映射的进程内副本。 */
  private compactionThresholds: Record<string, number> = {};
  /**
   * 本次运行中由界面显式写过的键：惰性读盘的结果不能把这些值覆盖掉
   * （拖动往往发生在读盘尚未落地的那几毫秒里）。
   */
  private compactionThresholdOverrides = new Set<string>();
  /** 每个会话当前的模型，用来把阈值解析到「渠道 + 模型」这一级。 */
  private sessionModels = new Map<string, ContextCompactionThresholdModel>();
  /**
   * 支持原生压缩的后端自行触发，其余后端在回合结束时由控制器触发。
   */
  private readonly compactionController = new ContextCompactionController({
    getBackend: (sessionId) => this.sessionAgents.get(sessionId),
    getDefaultThreshold: (sessionId, contextWindow) =>
      defaultContextCompactionThreshold(contextWindow, this.getCompactionPolicy(sessionId)),
    onError: (sessionId, message) => {
      // message 是纯原因（如 SESSION_BUSY）：界面会加「上下文压缩失败：」前缀，
      // 日志这边补上前缀便于检索。
      console.warn(`[agent-manager] ${sessionId}: 自动压缩失败：${message}`);
      this.window?.webContents.send("agent:event", {
        type: "auto_compaction_failed",
        sessionId,
        message,
      });
    },
  });

  setWindow(win: BrowserWindow) { this.window = win; }

  private publishPendingUIRevision(sessionId: string, revision: number) {
    this.window?.webContents.send("agent:event", {
      type: "pending_ui_cache_revision",
      sessionId,
      pendingUIRevision: revision,
    });
  }

  /**
   * Drop host UI requests that have been untouched for `maxAgeMs` (stale
   * residue from a finished turn) and publish the updated revision so the
   * renderer never replays an expired question. Returns whether anything was
   * removed.
   */
  pruneStalePendingUI(sessionId: string, maxAgeMs: number): boolean {
    if (pruneStalePendingUIEvents(sessionId, maxAgeMs) === 0) return false;
    this.publishPendingUIRevision(sessionId, getPendingUIEventSnapshot(sessionId).revision);
    return true;
  }

  private async createAgentBackend(agentId: string, sessionId: string): Promise<AgentBackend> {
    return agentRegistry.createBackend(agentId, sessionId, {
      window: this.window,
      getConfigState: () => getAgentConfigStateForBackend(agentId),
    });
  }

  private async initAgentBackend(
    agent: AgentBackend,
    agentId: string,
    projectPath: string,
    existingSessionFilePath?: string
  ): Promise<void> {
    // Capability lookups and saved-config reads run before the backend init
    // and can themselves wait on the plugin registry; bound the whole chain
    // so createSession always settles even if a step other than agent.init
    // hangs.
    await withTimeout(
      (async () => {
        // 启动慢的定位点：能力查词和配置读盘可能阻塞在插件注册表或大文件上，
        // 先把它们和真正的 agent.init 拆开计时。
        const stageStartedAt = Date.now();
        let lastStageAt = stageStartedAt;
        const mark = (label: string) => {
          const now = Date.now();
          logTiming(
            `[Hpp timing] agent:init agent=${agentId} project=${projectPath} ${label} +${now - lastStageAt}ms total=${now - stageStartedAt}ms`,
          );
          lastStageAt = now;
        };
        const capabilities = await agentRegistry.getCapabilities(agentId);
        mark("capabilities");
        const compactionSupport = capabilities.compaction;
        const savedCompaction = compactionSupport && compactionSupport !== "none"
          ? await loadSavedAgentCompactionConfig(agentId)
          : undefined;
        mark("compactionConfig");
        const compaction = savedCompaction
          ? normalizeCompactionForSupport(savedCompaction, compactionSupport)
          : undefined;
        // 智能压缩阈值不再下发给后端：触发统一由主进程的压缩控制器判定，
        // 各家 CLI 的自动压缩配置保持原样（只作为 100% 时的极限兜底）。
        const subagent = capabilities.subagent && capabilities.subagent !== "none"
          ? await loadSavedAgentSubagentConfig(agentId)
          : undefined;
        mark("subagentConfig");
        const builtinExtensionDeclaration = capabilities.builtinExtensions && capabilities.builtinExtensions !== "none"
          ? capabilities.builtinExtensions
          : undefined;
        // 返回 null 表示该 agent 没有内置扩展能力，此时不要下发该字段。
        const builtinExtensions = builtinExtensionDeclaration
          ? await getAgentBuiltinExtensions(agentId)
          : null;
        mark("builtinExtensions");
        await agent.init(projectPath, existingSessionFilePath, {
          hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
          ...(compaction ? { compaction } : {}),
          ...(subagent ? { subagent } : {}),
          ...(builtinExtensions && builtinExtensionDeclaration
            ? {
                builtinExtensions: builtinExtensionConfigFromIds(
                  builtinExtensions,
                  builtinExtensionDeclaration.options.map((option) => option.id),
                ),
              }
            : {}),
        });
        mark("agent.init");
      })(),
      AGENT_SESSION_INIT_TIMEOUT_MS,
      "Agent 会话初始化超时，请检查 Agent 是否已安装、可启动，或稍后重试。"
    );
  }

  /** Create or resume a session */
  async createSession(
    sessionId: string, agentId: string, projectPath: string,
    existingSessionFilePath?: string
  ): Promise<void> {
    // 与后端初始化并行读取，首条消息发出前必须区分自定义值与默认值。
    const thresholdsReady = this.ensureCompactionThresholdLoaded();
    if (this.pluginCatalogMutating) {
      throw new Error("Agent 插件正在安装或刷新，请等待操作完成。");
    }
    if (this.runtimeUpdatingAgentIds.has(agentId)) {
      throw new Error(`${agentId} CLI 正在更新，请等待更新完成。`);
    }
    if (this.pluginMutatingAgentIds.has(agentId)) {
      throw new Error(`${agentId} 正在卸载，请等待操作完成。`);
    }
    if (this.disposingSessionIds.has(sessionId)) {
      throw new Error("Agent 会话正在关闭，请稍后重试。");
    }
    const existingAgent = this.sessionAgents.get(sessionId);
    const existingAgentType = this.sessionAgentTypes.get(sessionId);
    if (existingAgent && existingAgentType && existingAgentType !== agentId) {
      throw new Error(`会话 ${sessionId} 已绑定 Agent ${existingAgentType}，不能复用到 ${agentId}。`);
    }
    const lifecycleGeneration = this.lifecycleGeneration;
    // 同一会话的并发初始化合并到同一次尝试：渲染层在切换/重试时会重复触发，
    // 各自抛「正在初始化」只会让重试瞬间失败、永远拿不到真实结果。后端不同
    // （agentId 不一致）时不能合并 —— 那是真的冲突。
    const inFlight = this.sessionInitializations.get(sessionId);
    if (inFlight) {
      if (this.initializingSessionAgentTypes.get(sessionId) !== agentId) {
        throw new Error("Agent 会话正在初始化，请稍后重试。");
      }
      return inFlight;
    }
    let resolveAttempt!: () => void;
    let rejectAttempt!: (error: unknown) => void;
    const attempt = new Promise<void>((resolve, reject) => {
      resolveAttempt = resolve;
      rejectAttempt = reject;
    });
    // 合并进来的调用方可能一个都没有，先挂兜底 catch 以免 unhandled rejection。
    attempt.catch(() => undefined);
    this.sessionInitializations.set(sessionId, attempt);
    this.initializingSessionAgentTypes.set(sessionId, agentId);
    try {
      console.log("[agent-manager] createSession:", sessionId, "agent:", agentId, "existingSessionFilePath:", existingSessionFilePath);
      let agent = this.sessionAgents.get(sessionId);
      if (!agent) {
        let backendSettled = false;
        const backendStartedAt = Date.now();
        const backendPromise = this.createAgentBackend(agentId, sessionId).finally(() => {
          backendSettled = true;
        });
        try {
          agent = await withTimeout(
            backendPromise,
            AGENT_SESSION_INIT_TIMEOUT_MS,
            "Agent 会话初始化超时，请检查 Agent 是否已安装、可启动，或稍后重试。"
          );
        } catch (error) {
          // withTimeout 不能取消插件宿主 RPC。若 createBackend 晚到，必须马上
          // dispose 这个没有交给 sessionAgents 的 backend，避免宿主内遗留孤儿会话。
          if (!backendSettled) {
            void backendPromise.then((lateAgent) => Promise.resolve().then(() => lateAgent.dispose())).catch(() => undefined);
          }
          throw error;
        }
        if (lifecycleGeneration !== this.lifecycleGeneration) {
          await Promise.resolve().then(() => agent!.dispose()).catch(() => undefined);
          throw new Error("Agent 运行时正在关闭，会话初始化已取消。");
        }
        this.sessionAgents.set(sessionId, agent);
        this.sessionAgentTypes.set(sessionId, agentId);
        logTiming(
          `[Hpp timing] agent:createSession:backend sessionId=${sessionId} agent=${agentId} durationMs=${Date.now() - backendStartedAt}`,
        );
        console.log("[agent-manager] Created new agent:", agent.constructor.name);
      } else {
        console.log("[agent-manager] Reusing existing agent:", agent.constructor.name);
      }
      if (!agent) throw new Error("Agent backend 创建失败。");
      this.sessionProjectPaths.set(sessionId, projectPath);
      if (this.window) agent.setWindow(this.window);
      let initSettled = false;
      const initPromise = this.initAgentBackend(agent, agentId, projectPath, existingSessionFilePath).finally(() => {
        initSettled = true;
      });
      try {
        await Promise.all([initPromise, thresholdsReady]);
        if (lifecycleGeneration !== this.lifecycleGeneration) {
          throw new Error("Agent 运行时正在关闭，会话初始化已取消。");
        }
      } catch (error) {
        if (!initSettled) {
          // 初始化超时后仍可能在 backend 内部启动 CLI/worker。当前调用先做一次
          // 有界清理，底层 init 晚到时再补一次幂等 dispose。
          void initPromise.then(() => Promise.resolve().then(() => agent!.dispose())).catch(() => undefined);
        }
        if (this.sessionAgents.get(sessionId) === agent) {
          await Promise.resolve().then(() => agent!.dispose()).catch(() => undefined);
          this.sessionAgents.delete(sessionId);
          this.sessionAgentTypes.delete(sessionId);
          this.sessionFilePaths.delete(sessionId);
          this.sessionProjectPaths.delete(sessionId);
          this.publishCompactionPolicies();
        }
        clearPendingUIEvents(sessionId);
        if (this.activeSessionId === sessionId) this.activeSessionId = null;
        throw error;
      }

      const fp = agent.sessionFilePath;
      console.log("[agent-manager] After init, sessionFilePath:", fp);
      if (fp) this.sessionFilePaths.set(sessionId, fp);

      this.activeSessionId = sessionId;
      this.publishCompactionPolicies();
      resolveAttempt();
    } catch (error) {
      rejectAttempt(error);
      throw error;
    } finally {
      if (this.initializingSessionAgentTypes.get(sessionId) === agentId) {
        this.initializingSessionAgentTypes.delete(sessionId);
      }
      if (this.sessionInitializations.get(sessionId) === attempt) {
        this.sessionInitializations.delete(sessionId);
      }
    }
  }

  getSessionFilePath(sessionId: string): string | undefined {
    return this.sessionFilePaths.get(sessionId);
  }

  getSessionAgentType(sessionId: string): string | undefined {
    const activeType = this.sessionAgentTypes.get(sessionId);
    if (activeType) return activeType;
    const initializingType = this.initializingSessionAgentTypes.get(sessionId);
    if (initializingType) return initializingType;
    for (const suspended of this.suspendedPluginSessions.values()) {
      const target = suspended.targets.find((candidate) => candidate.sessionId === sessionId);
      if (target) return target.agentType;
    }
    return undefined;
  }

  switchSession(sessionId: string) {
    if (this.sessionAgents.has(sessionId) && !this.disposingSessionIds.has(sessionId)) {
      this.activeSessionId = sessionId;
    }
  }

  getActiveAgent(): AgentBackend | null {
    if (!this.activeSessionId) return null;
    return this.getAgentBySessionId(this.activeSessionId);
  }
  getAgentBySessionId(sessionId: string): AgentBackend | null {
    if (
      this.disposingSessionIds.has(sessionId)
      || this.initializingSessionAgentTypes.has(sessionId)
    ) return null;
    const agentId = this.getSessionAgentType(sessionId);
    if (this.isAgentRuntimeUnavailable(agentId)) return null;
    return this.sessionAgents.get(sessionId) || null;
  }

  getAgentForSession(sessionId?: string): AgentBackend | null {
    return sessionId ? this.getAgentBySessionId(sessionId) : this.getActiveAgent();
  }

  getActiveAgentType(): string | undefined {
    return this.activeSessionId ? this.sessionAgentTypes.get(this.activeSessionId) : undefined;
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  canReloadConfig(agentId: string, sessionId?: string): AgentReloadConfigResult {
    const entries = Array.from(this.sessionAgents.entries());
    const targetEntries = sessionId
      ? entries.filter(([sid]) => sid === sessionId)
      : entries.filter(([sid]) => this.sessionAgentTypes.get(sid) === agentId);

    if (sessionId && targetEntries.length === 0) {
      return { success: false, error: "目标 Agent 会话尚未初始化。", reloadedSessionIds: [] };
    }

    for (const [sid] of targetEntries) {
      if (this.sessionAgentTypes.get(sid) !== agentId) {
        return { success: false, error: "目标会话不是指定 Agent。", reloadedSessionIds: [] };
      }
    }

    const busySession = targetEntries.find(([, agent]) => !agent.isIdle());
    if (busySession) {
      return {
        success: false,
        error: "当前 Agent 会话正在运行，请等待空闲后再重载配置。",
        reloadedSessionIds: [],
      };
    }

    return { success: true, reloadedSessionIds: targetEntries.map(([sid]) => sid) };
  }

  async getModelsBySessionId(sessionId: string, agentIdHint?: string): Promise<AgentModel[]> {
    const agent = this.sessionAgents.get(sessionId);
    const agentType = this.sessionAgentTypes.get(sessionId)
      || this.initializingSessionAgentTypes.get(sessionId)
      || agentIdHint;
    // 模型目录是否依赖 worker 由插件的 modelListMode 决定。Pi / Claude / Codex 用的是
    // "configured"：目录完全来自 Hpp 自己的配置（models.json / settings.json），
    // 和 worker 启动无关。会话还在初始化、backend 尚未就绪时直接返回配置目录，
    // 模型选择器不必等 worker 握手（实测那一步要 ~1s）。
    // 注意 init 进行中时 agent 对象已存在但 worker 还没 ready，此时问 backend
    // 会等到 4s 超时，所以也要走配置目录。
    if (!agent || this.initializingSessionAgentTypes.has(sessionId)) {
      return agentType ? mergeModelsWithConfiguredAgentModels(agentType, []) : [];
    }
    // Model discovery is not part of session creation itself: degrade to an
    // empty list instead of hanging the creation response when the plugin
    // backend does not answer (the renderer refreshes models later).
    let models: AgentModel[];
    try {
      models = await withTimeout(
        agent.getModels(),
        AGENT_BACKEND_CALL_TIMEOUT_MS,
        "获取模型列表超时",
      );
    } catch (error) {
      console.warn("[agent-manager] getModelsBySessionId failed for", sessionId, ":", getErrorMessage(error));
      models = [];
    }
    return mergeModelsWithConfiguredAgentModels(agentType, models);
  }

  async listActions(sessionId?: string, options?: AgentActionListOptions): Promise<AgentActionCatalogEntry[]> {
    const agent = this.getAgentForSession(sessionId);
    if (!agent) return [];
    return agent.listActions(options);
  }

  private async applyBackendConfigToSessions(
    supportedSessions: Array<[string, AgentBackend]>,
    apply: (agent: AgentBackend) => Promise<void>,
  ): Promise<{ success: boolean; error?: string; appliedSessionIds: string[] }> {
    const results = await Promise.allSettled(supportedSessions.map(([, agent]) => apply(agent)));
    const failedIndex = results.findIndex((result) => result.status === "rejected");
    if (failedIndex >= 0) {
      const failure = results[failedIndex] as PromiseRejectedResult;
      return {
        success: false,
        error: getErrorMessage(failure.reason),
        appliedSessionIds: supportedSessions
          .filter((_, index) => results[index]?.status === "fulfilled")
          .map(([sessionId]) => sessionId),
      };
    }
    return {
      success: true,
      appliedSessionIds: supportedSessions.map(([sessionId]) => sessionId),
    };
  }

  /** 兼容旧版全局入口；新界面应使用按 Agent 定向的配置入口。 */
  async setCompactionConfig(value: unknown): Promise<{ success: boolean; error?: string; appliedSessionIds: string[] }> {
    const config = normalizeAgentCompactionConfig(value);
    const supportedSessions = Array.from(this.sessionAgents.entries()).filter(([, agent]) =>
      typeof agent.setCompactionConfig === "function"
    );
    return this.applyBackendConfigToSessions(supportedSessions, (agent) => agent.setCompactionConfig!(config));
  }

  /**
   * 当前会话的压缩阈值（百分比）。
   *
   * Hpp 自己的控制器只在回合结束时判定；长时间不结束的任务需要把这个
   * 阈值下发给支持原生自动压缩的 CLI（如 CodeBuddy），否则用户的阈值
   * 在任务运行中完全不会生效。
   */
  resolveSessionCompactionThreshold(sessionId?: string | null): number {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    return this.compactionController.getThreshold(id || this.activeSessionId || undefined);
  }

  /** 用户是否显式保存过这个会话当前模型的阈值（而不是 Hpp 的默认推算）。 */
  hasCustomCompactionThreshold(sessionId?: string | null): boolean {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    const key = contextCompactionThresholdKey(id ? this.sessionModels.get(id) : undefined);
    return !!key && typeof this.compactionThresholds[key] === "number";
  }

  private getCompactionPolicy(sessionId: string): SessionCompactionPolicy {
    const agent = this.sessionAgents.get(sessionId);
    const mode = agent?.nativeCompactionMode ?? (agent?.compact ? "post-turn" : "unsupported");
    if (mode === "background") {
      switch (this.sessionAgentTypes.get(sessionId)) {
        case "codex": return { mode, defaultThreshold: CODEX_DEFAULT_CONTEXT_COMPACTION_PERCENT };
        case "codebuddy": return { mode, maxDefaultThreshold: CODEBUDDY_DEFAULT_CONTEXT_COMPACTION_PERCENT };
      }
    }
    return { mode };
  }

  /** 同一渠道和模型可能在不同运行时中使用，执行方式由实际会话决定。 */
  getCompactionPolicies(): SessionCompactionPolicies {
    const policies: SessionCompactionPolicies = {};
    for (const id of this.sessionAgents.keys()) policies[id] = this.getCompactionPolicy(id);
    return policies;
  }

  private publishCompactionPolicies() {
    if (this.window && !this.window.isDestroyed?.()) {
      this.window.webContents.send("agent:compactionPolicies", this.getCompactionPolicies());
    }
  }

  getCompactionSendOptions(sessionId?: string | null) {
    const id = sessionId || this.activeSessionId;
    const percent = this.resolveSessionCompactionThreshold(id);
    const window = id && this.sessionAgents.get(id)?.nativeCompactionMode === "token-limit"
      ? this.compactionController.getSessionContextWindow(id)
      : undefined;
    return {
      contextCompactionThreshold: percent,
      contextCompactionThresholdCustom: this.hasCustomCompactionThreshold(id),
      ...(window && Number.isSafeInteger(window) && percent < 100
        ? { contextCompactionTokenLimit: Math.max(1, Math.round(window * percent / 100)) }
        : {}),
    };
  }

  private applySavedThreshold(sessionId: string, model: ContextCompactionThresholdModel) {
    if (this.hasCustomCompactionThreshold(sessionId)) {
      this.compactionController.setSessionThreshold(
        sessionId,
        resolveContextCompactionThreshold(this.compactionThresholds, model),
      );
    }
  }

  /**
   * 把智能压缩阈值（%）热更新到压缩控制器。
   *
   * 阈值只按「渠道 + 模型」保存：同一个模型可能开着多个会话，一起切换。
   * 没有模型作用域的调用直接拒绝，避免再退化成全局设置。
   * 下次发送时把最新值交给支持原生压缩的后端，其余会话由 Hpp 在回合结束后判定。
   */
  async setCompactionThreshold(
    percent: unknown,
    target?: { sessionId?: string; model?: { provider?: unknown; id?: unknown } },
  ): Promise<{ success: boolean; error?: string; appliedSessionIds: string[] }> {
    const normalized = normalizeContextCompactionThreshold(percent);
    const sessionId = typeof target?.sessionId === "string" ? target.sessionId.trim() : "";
    const model = readContextCompactionModel(target?.model);
    if (!model) {
      return { success: false, error: "缺少渠道与模型，无法保存压缩阈值。", appliedSessionIds: [] };
    }

    const key = contextCompactionThresholdKey(model)!;
    if (sessionId && !this.sessionModels.has(sessionId)) this.applySessionModel(sessionId, model);
    // 写成功后才更新内存和界面，避免手机端收到成功响应却读回旧值。
    await persistCompactionThreshold(key, normalized);
    this.compactionThresholds[key] = normalized;
    this.compactionThresholdOverrides.add(key);
    const appliedSessionIds: string[] = [];
    // 同一渠道 + 模型可能开着多个会话：它们应该一起切换阈值。
    for (const [sid, current] of this.sessionModels.entries()) {
      if (current.provider !== model.provider || current.id !== model.id) continue;
      this.compactionController.setSessionThreshold(sid, normalized);
      appliedSessionIds.push(sid);
    }
    return { success: true, appliedSessionIds };
  }

  /**
   * 旁路接收会话事件，交给压缩控制器判定。
   * 模型切换后阈值要跟着换：事件自带 `model: { provider, id }`，
   * 四家后端（pi / claude / codex / opencode）都按这个口径上报。
   */
  observeSessionEvent(sessionId: string, event: Record<string, unknown>): void {
    if (event.type === "model_changed") {
      // 每次发送前都可能重选同一模型。保留已同步的私有模型窗口和触发状态。
      const model = readContextCompactionModel(event.model) ?? this.sessionModels.get(sessionId);
      if (model) this.applySessionModel(sessionId, model);
      else this.compactionController.observeEvent(sessionId, event);
      return;
    }
    this.compactionController.observeEvent(sessionId, event);
    if (event.type === "agent_init") {
      const model = this.sessionModels.get(sessionId);
      if (model) this.applySessionModel(sessionId, model);
    }
  }

  /** 记录会话使用的模型（setModel 调用点用），并按该模型刷新阈值。 */
  rememberSessionModel(sessionId: string | null | undefined, provider: string, modelId: string, contextWindow?: number): void {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) return;
    const model = readContextCompactionModel({ provider, id: modelId });
    if (model) this.applySessionModel(id, model, contextWindow);
  }

  /**
   * 记录会话的上下文窗口（渲染层从模型目录拿到的那份），给压缩判定当兜底。
   *
   * 有的后端上报的用量事件不带窗口（老版本 OpenCode、部分第三方插件），
   * 没有窗口就算不出比例，阈值会静默失效。目录里没有窗口时使用后端上报值。
   * 带 model 时若与会话已知模型不一致就丢弃：切模型的瞬间渲染层可能还在
   * 用上一份目录，那个窗口不能写进新模型的作用域。
   */
  setSessionContextWindow(
    sessionId: string | null | undefined,
    contextWindow: unknown,
    model?: unknown,
  ): { success: boolean } {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) return { success: false };
    const scoped = readContextCompactionModel(model);
    if (scoped) {
      const current = this.sessionModels.get(id);
      if (current && (current.provider !== scoped.provider || current.id !== scoped.id)) {
        return { success: false };
      }
      // 窗口和模型来自同一份目录：没登记过模型时顺手补上，
      // 否则阈值只能退化到缺省值。
      if (!current) this.applySessionModel(id, scoped);
    }
    this.compactionController.setSessionContextWindow(id, contextWindow);
    return { success: true };
  }

  private applySessionModel(sessionId: string, model: ContextCompactionThresholdModel, contextWindow?: number): void {
    const previous = this.sessionModels.get(sessionId);
    if (previous && (previous.provider !== model.provider || previous.id !== model.id)) {
      this.compactionController.forget(sessionId);
    }
    this.sessionModels.set(sessionId, model);
    const resolved = resolveModelContextWindowFor({ provider: model.provider, modelId: model.id });
    const windowSize = resolved?.window ?? contextWindow;
    if (windowSize) this.compactionController.setSessionContextWindow(sessionId, windowSize);
    this.applySavedThreshold(sessionId, model);
    // 首次收到模型时再把 settings 读进来；读到后会对已知会话重算一遍。
    void this.ensureCompactionThresholdLoaded();
  }

  /**
   * 惰性加载已保存的阈值：settings.json 要走 app.getPath，
   * 不能在模块加载阶段（app ready 之前）读。首次建会话时和后端初始化并行。
   */
  private ensureCompactionThresholdLoaded(): Promise<void> {
    if (!this.compactionThresholdLoad) {
      this.compactionThresholdLoad = loadSavedCompactionThresholds()
        .then((saved) => {
          // 读盘期间界面可能已经拖过一个值：那些键以内存为准，不能被旧盘覆盖。
          const merged: Record<string, number> = { ...saved.thresholds };
          for (const key of this.compactionThresholdOverrides) {
            const current = this.compactionThresholds[key];
            if (typeof current === "number") merged[key] = current;
          }
          this.compactionThresholds = merged;
          // 读盘期间可能已经有会话拿着默认阈值在跑：按刚读到的配置重算一次。
          for (const [sessionId, model] of this.sessionModels.entries()) {
            this.applySavedThreshold(sessionId, model);
          }
        })
        .catch(() => undefined);
    }
    return this.compactionThresholdLoad;
  }

  async setAgentCompactionConfig(
    agentId: string,
    value: unknown,
  ): Promise<{ success: boolean; error?: string; appliedSessionIds: string[] }> {
    const capabilities = await agentRegistry.getCapabilities(agentId);
    if (!capabilities.compaction || capabilities.compaction === "none") {
      return { success: false, error: "当前 Agent 未声明上下文压缩配置能力。", appliedSessionIds: [] };
    }
    const config = normalizeCompactionForSupport(value, capabilities.compaction);
    const supportedSessions = Array.from(this.sessionAgents.entries()).filter(([sessionId, agent]) =>
      this.sessionAgentTypes.get(sessionId) === agentId && typeof agent.setCompactionConfig === "function"
    );
    return this.applyBackendConfigToSessions(supportedSessions, (agent) => agent.setCompactionConfig!(config));
  }

  /**
   * 热更新某个 Agent 内置 SubAgent 配置。已初始化的会话会立即收到新配置，
   * 下一次 subagent 调用即使用新模型，无需重载会话；未初始化的会话在
   * 下次初始化时读取最新设置。
   */
  async setAgentSubagentConfig(
    agentId: string,
    value: unknown,
  ): Promise<{ success: boolean; error?: string; appliedSessionIds: string[] }> {
    const capabilities = await agentRegistry.getCapabilities(agentId);
    if (!capabilities.subagent || capabilities.subagent === "none") {
      return { success: false, error: "当前 Agent 未声明 SubAgent 配置能力。", appliedSessionIds: [] };
    }
    const config = normalizeAgentSubagentConfig(value);
    const supportedSessions = Array.from(this.sessionAgents.entries()).filter(([sessionId, agent]) =>
      this.sessionAgentTypes.get(sessionId) === agentId && typeof agent.setSubagentConfig === "function"
    );
    return this.applyBackendConfigToSessions(supportedSessions, (agent) => agent.setSubagentConfig!(config));
  }

  /**
   * 把内置扩展开关热更新给所有已初始化的该agent 会话。
   *
   * 没开会话时不算失败：配置已经落盘，下次 init 会带上。
   * 部分会话应用失败（老后端没有 setBuiltinExtensions）会如实返回失败，
   * UI 需要提示「重启后生效」而不是假装成功。
   */
  async applyBuiltinExtensions(
    agentId: string,
    enabledIds: string[],
    options?: { force?: boolean },
  ): Promise<{ success: boolean; error?: string; appliedSessionIds: string[]; pendingSessions: number }> {
    const capabilities = await agentRegistry.getCapabilities(agentId);
    if (!capabilities.builtinExtensions || capabilities.builtinExtensions === "none") {
      return { success: false, error: "当前 Agent 未声明内置扩展能力。", appliedSessionIds: [], pendingSessions: 0 };
    }
    const config = builtinExtensionConfigFromIds(
      enabledIds,
      capabilities.builtinExtensions.options.map((option) => option.id),
    );
    const supportedSessions = Array.from(this.sessionAgents.entries()).filter(([sessionId, agent]) =>
      this.sessionAgentTypes.get(sessionId) === agentId && typeof agent.setBuiltinExtensions === "function"
    );
    // 已初始化但后端不支持热切换的会话数 —— UI 据此提示需要重启。
    const pendingSessions = Array.from(this.sessionAgents.entries()).filter(([sessionId]) =>
      this.sessionAgentTypes.get(sessionId) === agentId
    ).length - supportedSessions.length;
    const force = options?.force === true;
    const result = await this.applyBackendConfigToSessions(
      supportedSessions,
      (agent) => agent.setBuiltinExtensions!(config, { force }),
    );
    // pendingSessions > 0 表示有会话拿不到热更新：配置已落盘，但要等重启才生效。
    // 这不算失败，UI 据此提示用户。
    return { ...result, pendingSessions };
  }

  async getModelsByAgentId(agentId: string): Promise<AgentModel[]> {
    const preferredSessionId = this.activeSessionId && this.sessionAgentTypes.get(this.activeSessionId) === agentId
      ? this.activeSessionId
      : Array.from(this.sessionAgentTypes.entries()).find(([, type]) => type === agentId)?.[0];
    return preferredSessionId
      ? this.getModelsBySessionId(preferredSessionId)
      : mergeModelsWithConfiguredAgentModels(agentId, []);
  }

  async sendUIResponse(response: AgentUIResponse): Promise<number | undefined> {
    const sessionId = typeof response.sessionId === "string" ? response.sessionId : undefined;
    const targetSessionId = sessionId || this.activeSessionId || undefined;
    const agent = targetSessionId
      ? this.getAgentBySessionId(targetSessionId)
      : this.getActiveAgent();
    if (!agent) throw new Error("No active agent");
    await agent.sendUIResponse(response);
    if (!targetSessionId) return undefined;
    const revision = clearPendingUIResponse(targetSessionId, response);
    this.publishPendingUIRevision(targetSessionId, revision);
    return revision;
  }

  getPendingUIRequests(sessionId: string): PendingUIEventSnapshot {
    if (!this.getAgentBySessionId(sessionId)) return { revision: 0, requests: [] };
    return getPendingUIEventSnapshot(sessionId);
  }

  async abort(sessionId?: string): Promise<void> {
    const targetSessionId = sessionId || this.activeSessionId || undefined;
    const agent = targetSessionId
      ? this.getAgentBySessionId(targetSessionId)
      : this.getActiveAgent();
    if (!agent) throw new Error("No active agent");
    await agent.abort();
    if (targetSessionId) {
      const revision = clearPendingUIEvents(targetSessionId);
      this.publishPendingUIRevision(targetSessionId, revision);
    }
  }

  /** 停止单个后台子任务；后端不支持时返回 stopped:false，不抛错。 */
  async stopSubagent(sessionId: string | undefined, taskId: string): Promise<{ stopped: boolean; error?: string }> {
    const agent = sessionId ? this.getAgentBySessionId(sessionId) : this.getActiveAgent();
    if (!agent) return { stopped: false, error: "No active agent" };
    if (typeof agent.stopSubagent !== "function") {
      return { stopped: false, error: "Agent does not support stopping subagents" };
    }
    return { stopped: await agent.stopSubagent(taskId) };
  }

  async sendGuidance(sessionId: string | undefined, message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<{ guidanceId?: string }> {
    const agent = sessionId ? this.getAgentBySessionId(sessionId) : this.getActiveAgent();
    if (!agent) throw new Error("No active agent");
    const agentType = sessionId ? this.getSessionAgentType(sessionId) : this.getActiveAgentType();
    if (!(await supportsGuidance(agentType)) || typeof agent.sendGuidance !== "function") {
      throw new Error("Guidance is not supported by this agent");
    }
    const result = await agent.sendGuidance(message, images, {
      ...options,
      displayMessage: options?.displayMessage || message,
      hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
    });
    return result && typeof result === "object" ? result : {};
  }

  /** 撤回一条还没交付的引导；后端不支持时抛错，让渲染层保持原状。 */
  async cancelGuidance(sessionId: string | undefined, guidanceId: string): Promise<{ cancelled: boolean; reason?: string }> {
    const agent = sessionId ? this.getAgentBySessionId(sessionId) : this.getActiveAgent();
    if (!agent) throw new Error("No active agent");
    if (typeof agent.cancelGuidance !== "function") {
      throw new Error("Guidance cancel is not supported by this agent");
    }
    return agent.cancelGuidance(guidanceId);
  }

  async forkSession(sessionId: string, target: AgentForkTarget): Promise<AgentForkResult> {
    const agent = this.getAgentBySessionId(sessionId);
    if (!agent) {
      return { supported: false, success: false, reason: "source session is not initialized" };
    }
    if (typeof agent.forkSession !== "function") {
      return { supported: false, success: false, reason: "agent does not support native fork" };
    }
    return agent.forkSession({
      ...target,
      sourceSessionFilePath: target.sourceSessionFilePath || agent.sessionFilePath || undefined,
    });
  }

  async reloadConfig(agentId: string, sessionId?: string): Promise<AgentReloadConfigResult> {
    const entries = Array.from(this.sessionAgents.entries());
    const targetEntries = sessionId
      ? entries.filter(([sid]) => sid === sessionId)
      : entries.filter(([sid]) => this.sessionAgentTypes.get(sid) === agentId);

    if (sessionId && targetEntries.length === 0) {
      return { success: false, error: "目标 Agent 会话尚未初始化。", reloadedSessionIds: [] };
    }

    if (targetEntries.length === 0) {
      return {
        success: true,
        models: await mergeModelsWithConfiguredAgentModels(agentId, []),
        reloadedSessionIds: [],
      };
    }

    const idleCheck = this.canReloadConfig(agentId, sessionId);
    if (!idleCheck.success) return idleCheck;

    for (const [sid] of targetEntries) {
      if (this.sessionAgentTypes.get(sid) !== agentId) {
        return { success: false, error: "目标会话不是指定 Agent。", reloadedSessionIds: [] };
      }
    }

    const busySession = targetEntries.find(([, agent]) => !agent.isIdle());
    if (busySession) {
      return {
        success: false,
        error: "当前 Agent 会话正在运行，请等待空闲后再重载配置。",
        reloadedSessionIds: [],
      };
    }

    const targets = targetEntries.map(([sid, agent]) => {
      const projectPath = this.sessionProjectPaths.get(sid);
      if (!projectPath) {
        throw new Error(`会话 ${sid} 缺少项目路径，无法重载配置。`);
      }
      return {
        sessionId: sid,
        agent,
        agentType: this.sessionAgentTypes.get(sid) || agentId,
        projectPath,
        sessionFilePath: agent.sessionFilePath || this.sessionFilePaths.get(sid),
      };
    });

    const initializedTargets: Array<{
      target: (typeof targets)[number];
      nextAgent: AgentBackend;
      nextSessionFilePath?: string;
    }> = [];

    try {
      for (const target of targets) {
        const nextAgent = await this.createAgentBackend(target.agentType, target.sessionId);
        if (this.window) nextAgent.setWindow(this.window);
        const initializedTarget = {
          target,
          nextAgent,
          nextSessionFilePath: target.sessionFilePath,
        };
        // Track the backend before init so a partially initialized instance is
        // still disposed if init rejects after registering event listeners.
        initializedTargets.push(initializedTarget);
        await this.initAgentBackend(nextAgent, target.agentType, target.projectPath, target.sessionFilePath);
        initializedTarget.nextSessionFilePath = nextAgent.sessionFilePath || target.sessionFilePath;
      }
    } catch (error) {
      await Promise.allSettled(initializedTargets.map(({ nextAgent }) => (
        Promise.resolve().then(() => nextAgent.dispose())
      )));
      throw error;
    }

    for (const { target, nextAgent, nextSessionFilePath } of initializedTargets) {
      this.sessionAgents.set(target.sessionId, nextAgent);
      this.sessionAgentTypes.set(target.sessionId, target.agentType);
      if (nextSessionFilePath) {
        this.sessionFilePaths.set(target.sessionId, nextSessionFilePath);
      } else {
        this.sessionFilePaths.delete(target.sessionId);
      }
    }

    this.publishCompactionPolicies();

    // The replacement is already initialized and authoritative. Quiesce all
    // old listeners before returning, but do not roll back a healthy
    // replacement merely because teardown of its predecessor reports an
    // error. Promise.resolve().then also captures synchronous dispose throws.
    await Promise.allSettled(initializedTargets.map(({ target }) => (
      Promise.resolve().then(() => target.agent.dispose())
    )));

    const reloadedSessionIds = targets.map((target) => target.sessionId);
    const modelSessionId =
      this.activeSessionId && reloadedSessionIds.includes(this.activeSessionId)
        ? this.activeSessionId
        : reloadedSessionIds[0];
    const models = modelSessionId ? await this.getModelsBySessionId(modelSessionId) : [];

    return { success: true, models, reloadedSessionIds };
  }

  hasAgentSessions(agentId: string): boolean {
    return (
      Array.from(this.sessionAgentTypes.values()).includes(agentId)
      || Array.from(this.initializingSessionAgentTypes.values()).includes(agentId)
      || Array.from(this.suspendedPluginSessions.values()).some((suspended) => (
        suspended.targets.some((target) => target.agentType === agentId)
      ))
    );
  }

  hasBusyAgentSessions(agentId: string): boolean {
    if (Array.from(this.initializingSessionAgentTypes.values()).includes(agentId)) return true;
    for (const [sessionId, agent] of this.sessionAgents.entries()) {
      if (this.sessionAgentTypes.get(sessionId) === agentId && !agent.isIdle()) return true;
    }
    return false;
  }

  hasAnyAgentSessions(): boolean {
    return (
      this.sessionAgents.size > 0
      || this.initializingSessionAgentTypes.size > 0
      || Array.from(this.suspendedPluginSessions.values()).some((suspended) => (
        suspended.targets.length > 0
      ))
    );
  }

  beginPluginCatalogMutation(): void {
    this.pluginCatalogMutating = true;
  }

  finishPluginCatalogMutation(): void {
    this.pluginCatalogMutating = false;
  }

  isAgentRuntimeUpdating(agentId?: string): boolean {
    return !!agentId && this.runtimeUpdatingAgentIds.has(agentId);
  }

  isAgentRuntimeUnavailable(agentId?: string): boolean {
    return !!agentId && (
      this.runtimeUpdatingAgentIds.has(agentId)
      || this.pluginMutatingAgentIds.has(agentId)
    );
  }

  async suspendAgentSessionsForPluginRemoval(
    agentId: string,
    operation: "卸载" | "安装或更新" = "卸载",
  ): Promise<{
    success: boolean;
    sessionCount: number;
    error?: string;
    detachedSessionIds?: string[];
  }> {
    if (this.isAgentRuntimeUnavailable(agentId)) {
      return { success: false, sessionCount: 0, error: "该 Agent 已在更新或卸载中。" };
    }
    if (Array.from(this.initializingSessionAgentTypes.values()).includes(agentId)) {
      return {
        success: false,
        sessionCount: 0,
        error: `该 Agent 仍有会话正在初始化，请等待初始化完成后再${operation}插件。`,
      };
    }

    const targets = Array.from(this.sessionAgents.entries())
      .filter(([sessionId]) => this.sessionAgentTypes.get(sessionId) === agentId);
    if (targets.some(([, agent]) => !agent.isIdle())) {
      return {
        success: false,
        sessionCount: targets.length,
        error: `该 Agent 仍有会话正在运行，请等待任务结束后再${operation}插件。`,
      };
    }

    const suspendedTargets: SuspendedPluginSessions["targets"] = [];
    for (const [sessionId, agent] of targets) {
      const projectPath = this.sessionProjectPaths.get(sessionId);
      if (!projectPath) {
        return {
          success: false,
          sessionCount: targets.length,
          error: `会话 ${sessionId} 缺少项目路径，无法安全${operation}插件。`,
        };
      }
      suspendedTargets.push({
        sessionId,
        agentType: this.sessionAgentTypes.get(sessionId) || agentId,
        projectPath,
        sessionFilePath: agent.sessionFilePath || this.sessionFilePaths.get(sessionId),
      });
    }

    this.pluginMutatingAgentIds.add(agentId);
    const results = await Promise.allSettled(
      targets.map(([, agent]) => Promise.resolve().then(() => agent.dispose()))
    );
    const activeSessionId = this.activeSessionId;
    const disposedTargets = suspendedTargets.filter((_, index) => results[index]?.status === "fulfilled");
    for (const [index, [sessionId, agent]] of targets.entries()) {
      if (results[index]?.status !== "fulfilled" || this.sessionAgents.get(sessionId) !== agent) continue;
      this.sessionAgents.delete(sessionId);
      this.sessionAgentTypes.delete(sessionId);
      this.sessionFilePaths.delete(sessionId);
      this.sessionProjectPaths.delete(sessionId);
      if (this.activeSessionId === sessionId) this.activeSessionId = null;
    }

    this.publishCompactionPolicies();
    const failureIndex = results.findIndex((result) => result.status === "rejected");
    if (failureIndex >= 0) {
      this.suspendedPluginSessions.set(agentId, { activeSessionId, targets: disposedTargets });
      const restoration = await this.finishAgentPluginRemoval(agentId, true);
      const detail = getErrorMessage((results[failureIndex] as PromiseRejectedResult).reason);
      return {
        success: false,
        sessionCount: targets.length,
        error: restoration.success
          ? `无法关闭 Agent 空闲会话：${detail}`
          : `无法关闭 Agent 空闲会话：${detail}；会话恢复失败：${restoration.error || "未知错误"}`,
        detachedSessionIds: restoration.detachedSessionIds,
      };
    }

    this.suspendedPluginSessions.set(agentId, {
      activeSessionId,
      targets: disposedTargets,
    });
    return { success: true, sessionCount: targets.length };
  }

  async finishAgentPluginRemoval(agentId: string, restoreSessions: boolean): Promise<AgentReloadConfigResult> {
    const suspended = this.suspendedPluginSessions.get(agentId);
    try {
      if (!suspended || suspended.targets.length === 0) {
        return { success: true, reloadedSessionIds: [], detachedSessionIds: [] };
      }
      const detachedSessionIds = suspended.targets.map((target) => target.sessionId);
      if (!restoreSessions) {
        return { success: true, reloadedSessionIds: [], detachedSessionIds };
      }

      const restored: Array<{
        target: SuspendedPluginSessions["targets"][number];
        agent: AgentBackend;
      }> = [];
      try {
        for (const target of suspended.targets) {
          const agent = await this.createAgentBackend(target.agentType, target.sessionId);
          restored.push({ target, agent });
          if (this.window) agent.setWindow(this.window);
          await this.initAgentBackend(agent, target.agentType, target.projectPath, target.sessionFilePath);
        }
      } catch (error) {
        await Promise.allSettled(restored.map(({ agent }) => (
          Promise.resolve().then(() => agent.dispose())
        )));
        return {
          success: false,
          error: getErrorMessage(error),
          reloadedSessionIds: [],
          detachedSessionIds,
        };
      }

      for (const { target, agent } of restored) {
        this.sessionAgents.set(target.sessionId, agent);
        this.sessionAgentTypes.set(target.sessionId, target.agentType);
        this.sessionProjectPaths.set(target.sessionId, target.projectPath);
        const sessionFilePath = agent.sessionFilePath || target.sessionFilePath;
        if (sessionFilePath) this.sessionFilePaths.set(target.sessionId, sessionFilePath);
      }
      this.publishCompactionPolicies();
      if (
        suspended.activeSessionId
        && suspended.targets.some((target) => target.sessionId === suspended.activeSessionId)
      ) {
        this.activeSessionId = suspended.activeSessionId;
      }
      return {
        success: true,
        reloadedSessionIds: restored.map(({ target }) => target.sessionId),
        detachedSessionIds: [],
      };
    } finally {
      this.suspendedPluginSessions.delete(agentId);
      this.pluginMutatingAgentIds.delete(agentId);
    }
  }

  async suspendAgentSessionsForRuntimeUpdate(agentId: string): Promise<{
    success: boolean;
    sessionCount: number;
    error?: string;
  }> {
    if (this.runtimeUpdatingAgentIds.has(agentId)) {
      return { success: false, sessionCount: 0, error: "该 Agent CLI 已在更新中。" };
    }
    if (Array.from(this.initializingSessionAgentTypes.values()).includes(agentId)) {
      return {
        success: false,
        sessionCount: 0,
        error: "该 Agent 仍有会话正在初始化，请等待初始化完成后再更新。",
      };
    }

    const targets = Array.from(this.sessionAgents.entries())
      .filter(([sessionId]) => this.sessionAgentTypes.get(sessionId) === agentId);
    const busySession = targets.find(([, agent]) => !agent.isIdle());
    if (busySession) {
      return {
        success: false,
        sessionCount: targets.length,
        error: "该 Agent 仍有会话正在运行，请等待任务结束后再更新。",
      };
    }
    this.runtimeUpdatingAgentIds.add(agentId);
    if (targets.length === 0) {
      return { success: true, sessionCount: 0 };
    }
    const results = await Promise.allSettled(
      targets.map(([, agent]) => Promise.resolve().then(() => agent.dispose()))
    );
    const failure = results.find((result) => result.status === "rejected");
    if (!failure || failure.status !== "rejected") {
      return { success: true, sessionCount: targets.length };
    }

    let recoveryError = "";
    try {
      const recovery = await this.resumeAgentSessionsAfterRuntimeUpdate(agentId);
      if (!recovery.success) recoveryError = recovery.error || "会话恢复失败";
    } catch (error) {
      recoveryError = getErrorMessage(error);
    }
    const detail = getErrorMessage(failure.reason);
    return {
      success: false,
      sessionCount: targets.length,
      error: recoveryError
        ? `无法暂停 Agent 空闲会话：${detail}；恢复会话失败：${recoveryError}`
        : `无法暂停 Agent 空闲会话：${detail}`,
    };
  }

  async resumeAgentSessionsAfterRuntimeUpdate(agentId: string): Promise<AgentReloadConfigResult> {
    if (!this.runtimeUpdatingAgentIds.has(agentId)) {
      return { success: true, reloadedSessionIds: [] };
    }
    try {
      return await this.reloadConfig(agentId);
    } finally {
      this.runtimeUpdatingAgentIds.delete(agentId);
    }
  }

  async removeSession(sessionId: string) {
    if (this.initializingSessionAgentTypes.has(sessionId)) {
      throw new Error("Agent 会话正在初始化，请稍后关闭。");
    }
    if (this.disposingSessionIds.has(sessionId)) {
      throw new Error("Agent 会话正在关闭，请稍后重试。");
    }
    const agent = this.sessionAgents.get(sessionId);
    this.disposingSessionIds.add(sessionId);
    try {
      if (agent) {
        await Promise.resolve().then(() => agent.dispose());
      }
    } finally {
      clearPendingUIEvents(sessionId);
      this.compactionController.forget(sessionId);
      this.sessionModels.delete(sessionId);
      this.sessionAgents.delete(sessionId);
      this.publishCompactionPolicies();
      this.sessionAgentTypes.delete(sessionId);
      this.sessionFilePaths.delete(sessionId);
      this.sessionProjectPaths.delete(sessionId);
      if (this.activeSessionId === sessionId) this.activeSessionId = null;
      this.disposingSessionIds.delete(sessionId);
    }
  }

  async shutdown(): Promise<void> {
    this.lifecycleGeneration += 1;
    // 先等待正在进行的初始化自然结束或超时。否则直接清空 map 后，晚到的
    // createBackend/init 可能在 shutdown 返回后重新占用插件宿主资源。
    const initializations = [...this.sessionInitializations.values()];
    await Promise.allSettled(initializations);

    const agents = Array.from(this.sessionAgents.values());
    this.sessionAgents.clear();
    this.sessionAgentTypes.clear();
    this.publishCompactionPolicies();
    this.sessionFilePaths.clear();
    this.sessionProjectPaths.clear();
    this.runtimeUpdatingAgentIds.clear();
    this.pluginMutatingAgentIds.clear();
    this.suspendedPluginSessions.clear();
    this.initializingSessionAgentTypes.clear();
    this.sessionInitializations.clear();
    this.disposingSessionIds.clear();
    this.pluginCatalogMutating = false;
    this.activeSessionId = null;
    // 运行时重载（插件热更新）会复用同一批 sessionId：闩锁与模型映射必须一起作废，
    // 否则新后端会继承旧会话的「已到达阈值」和阈值作用域。
    this.compactionController.reset();
    this.sessionModels.clear();
    clearAllPendingUIEvents();
    await Promise.allSettled(agents.map((agent) => Promise.resolve().then(() => agent.dispose())));
  }
}

const agentManager = new AgentManager();

// 智能压缩：旁路观察所有会话事件，阈值在首次建会话时惰性加载，
// 之后由设置里的拖动（agent:setCompactionThreshold）热更新。
agentRegistry.onSessionEvent((sessionId, _agentId, event) => {
  agentManager.observeSessionEvent(sessionId, event);
});

async function activateProviderAndReload(agentId: string, providerId: string) {
  const idleCheck = agentManager.canReloadConfig(agentId);
  if (!idleCheck.success) return idleCheck;

  let snapshots: Awaited<ReturnType<typeof activateAgentProviderConfig>>["snapshots"] = [];
  try {
    const activation = await activateAgentProviderConfig(agentId, providerId);
    snapshots = activation.snapshots;
    const reloadResult = await agentManager.reloadConfig(agentId);
    if (!reloadResult.success) {
      await restoreNativeConfigSnapshots(snapshots);
      return reloadResult;
    }

    const config = await setActiveAgentProviderConfig(agentId, providerId);
    const models = await mergeModelsWithConfiguredAgentModels(agentId, reloadResult.models || []);
    return { ...reloadResult, models, config };
  } catch (error: unknown) {
    if (snapshots.length > 0) {
      await restoreNativeConfigSnapshots(snapshots).catch(() => undefined);
    }
    return { success: false, error: getErrorMessage(error), reloadedSessionIds: [] };
  }
}

export async function shutdownAgentRuntime(): Promise<void> {
  await agentManager.shutdown();
  await agentRegistry.shutdown(true);
}

// ============================================================
// IPC handlers
// ============================================================
export function registerAgentHandlers(getWindow: () => BrowserWindow | null) {
  const runAgentRuntimeChange = async (
    agentId: string,
    versionSpec?: string,
  ) => agentRuntimeOperationQueue.run(agentId, "update", async () => {
      const suspension = await agentManager.suspendAgentSessionsForRuntimeUpdate(agentId);
      if (!suspension.success) {
        return {
          success: false,
          error: suspension.error,
          status: await agentRegistry.getStatus(agentId),
        };
      }

      let updateResult: Awaited<ReturnType<typeof agentRegistry.updateAgent>> | undefined;
      let updateError = "";
      try {
        updateResult = await agentRegistry.updateAgent(agentId, versionSpec);
      } catch (error) {
        updateError = getErrorMessage(error);
      }

      let resumeError = "";
      try {
        const resumeResult = await agentManager.resumeAgentSessionsAfterRuntimeUpdate(agentId);
        if (!resumeResult.success) resumeError = resumeResult.error || "会话恢复失败";
      } catch (error) {
        resumeError = getErrorMessage(error);
      }

      if (resumeError) {
        const prefix = updateResult?.success
          ? "CLI 已更新，但空闲会话自动恢复失败"
          : updateError || updateResult?.error || "CLI 更新失败";
        return {
          success: false,
          error: `${prefix}：${resumeError}。请重载会话或重启 Hpp。`,
          status: updateResult?.status || await agentRegistry.getStatus(agentId),
        };
      }
      if (updateError) {
        return {
          success: false,
          error: updateError,
          status: await agentRegistry.getStatus(agentId),
        };
      }
      return updateResult!;
  });

  ipcMain.handle("agent:update", async (_event, agentId: string, versionSpec?: string) =>
    runAgentRuntimeChange(agentId, typeof versionSpec === "string" ? versionSpec : undefined));
  ipcMain.handle("agent:versions", async (_event, agentId: string) => agentRegistry.getPackageVersions(agentId));

  ipcMain.handle("agentPlugin:choosePath", async (event, kind?: "zip" | "directory") => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      properties: kind === "directory" ? ["openDirectory"] : ["openFile"],
      filters: kind === "directory"
        ? undefined
        : [
            { name: "Agent plugin ZIP", extensions: ["zip"] },
            { name: "All files", extensions: ["*"] },
          ],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, path: "" };
    }
    return { canceled: false, path: result.filePaths[0] };
  });

  ipcMain.handle("agentPlugin:installFromPath", async (_event, pluginPath: string) => {
    return agentRuntimeOperationQueue.run("local-plugin", "plugin-install", async () => {
      let candidate: Awaited<ReturnType<typeof agentRegistry.inspectInstallCandidate>>;
      try {
        candidate = await agentRegistry.inspectInstallCandidate(pluginPath);
      } catch (error) {
        return {
          success: false,
          error: getErrorMessage(error),
          agents: await agentRegistry.listAgents(),
        };
      }

      const suspension = await agentManager.suspendAgentSessionsForPluginRemoval(candidate.id, "安装或更新");
      if (!suspension.success) {
        return {
          success: false,
          error: suspension.error,
          agents: await agentRegistry.listAgents(),
          detachedSessionIds: suspension.detachedSessionIds,
        };
      }

      let result: Awaited<ReturnType<typeof agentRegistry.installFromPath>>;
      agentManager.beginPluginCatalogMutation();
      try {
        result = await agentRegistry.installFromPath(pluginPath, {
          expectedAgentId: candidate.id,
          canReplace: (agentId) => agentId === candidate.id,
        });
      } catch (error) {
        result = {
          success: false,
          error: getErrorMessage(error),
          agents: await agentRegistry.listAgents(),
        };
      } finally {
        agentManager.finishPluginCatalogMutation();
      }

      const restoration = await agentManager.finishAgentPluginRemoval(candidate.id, true);
      if (!restoration.success) {
        return {
          ...result,
          success: false,
          error: `${result.error || (result.success ? "插件已安装或更新" : "插件安装或更新失败")}；会话恢复失败：${restoration.error || "未知错误"}`,
          detachedSessionIds: restoration.detachedSessionIds,
        };
      }
      return { ...result, detachedSessionIds: restoration.detachedSessionIds };
    });
  });

  ipcMain.handle("agentPlugin:listOfficial", async () => {
    return listOfficialAgentPlugins(app.getVersion());
  });

  ipcMain.handle("agentPlugin:installOfficial", async (_event, agentId: string) => {
    return agentRuntimeOperationQueue.run(agentId, "plugin-install", async () => {
      const catalog = await listOfficialAgentPlugins(app.getVersion());
      if (!catalog.success) {
        return {
          success: false,
          error: catalog.error || "无法获取官方插件列表。",
          agents: await agentRegistry.listAgents(),
        };
      }

      const plugin = catalog.plugins.find((candidate) => candidate.id === agentId);
      if (!plugin) {
        return {
          success: false,
          error: `官方插件列表中不存在 ${agentId}。`,
          agents: await agentRegistry.listAgents(),
        };
      }

      if (!plugin.compatible) {
        return {
          success: false,
          error: plugin.compatibilityError || `${plugin.name} 与当前 Hpp 版本不兼容。`,
          agents: await agentRegistry.listAgents(),
        };
      }

      const suspension = await agentManager.suspendAgentSessionsForPluginRemoval(agentId, "安装或更新");
      if (!suspension.success) {
        return {
          success: false,
          error: suspension.error,
          agents: await agentRegistry.listAgents(),
          detachedSessionIds: suspension.detachedSessionIds,
        };
      }

      let zipPath = "";
      let result: Awaited<ReturnType<typeof agentRegistry.installFromPath>>;
      try {
        zipPath = await downloadOfficialPluginZip(
          plugin,
          join(app.getPath("temp"), "hpp-agent-plugin-downloads")
        );
        agentManager.beginPluginCatalogMutation();
        try {
          result = await agentRegistry.installFromPath(zipPath, {
            expectedAgentId: plugin.id,
            canReplace: (candidateAgentId) => candidateAgentId === agentId,
          });
        } finally {
          agentManager.finishPluginCatalogMutation();
        }
      } catch (error) {
        result = {
          success: false,
          error: getErrorMessage(error),
          agents: await agentRegistry.listAgents(),
        };
      } finally {
        if (zipPath) {
          await rm(zipPath, { force: true }).catch(() => undefined);
        }
      }

      const restoration = await agentManager.finishAgentPluginRemoval(agentId, true);
      if (!restoration.success) {
        return {
          ...result,
          success: false,
          error: `${result.error || (result.success ? "插件已安装或更新" : "插件安装或更新失败")}；会话恢复失败：${restoration.error || "未知错误"}`,
          detachedSessionIds: restoration.detachedSessionIds,
        };
      }
      return { ...result, detachedSessionIds: restoration.detachedSessionIds };
    });
  });

  ipcMain.handle("agentPlugin:remove", async (_event, agentId: string, removeRuntime = false) => {
    return agentRuntimeOperationQueue.run(agentId, "uninstall", async () => {
      const suspension = await agentManager.suspendAgentSessionsForPluginRemoval(agentId);
      if (!suspension.success) {
        return {
          success: false,
          error: suspension.error,
          agents: await agentRegistry.listAgents(),
          detachedSessionIds: suspension.detachedSessionIds,
        };
      }

      let result: Awaited<ReturnType<typeof agentRegistry.removePlugin>>;
      try {
        result = await agentRegistry.removePlugin(agentId, removeRuntime);
      } catch (error) {
        const restoration = await agentManager.finishAgentPluginRemoval(agentId, true);
        const detail = getErrorMessage(error);
        return {
          success: false,
          error: restoration.success
            ? detail
            : `${detail}；会话恢复失败：${restoration.error || "未知错误"}`,
          agents: await agentRegistry.listAgents(),
          detachedSessionIds: restoration.detachedSessionIds,
        };
      }

      const restoration = await agentManager.finishAgentPluginRemoval(agentId, !result.success);
      if (!restoration.success) {
        return {
          ...result,
          success: false,
          error: `${result.error || "插件卸载失败"}；会话恢复失败：${restoration.error || "未知错误"}`,
          detachedSessionIds: restoration.detachedSessionIds,
        };
      }
      return { ...result, detachedSessionIds: restoration.detachedSessionIds };
    });
  });

  ipcMain.handle("agentPlugin:reload", async () => {
    return agentRuntimeOperationQueue.run("plugin-catalog", "plugin-reload", async () => {
      if (agentManager.hasAnyAgentSessions()) {
        return {
          success: false,
          error: "仍有 Agent 会话处于打开或初始化状态，请先关闭后再刷新插件。",
          agents: await agentRegistry.listAgents(),
        };
      }
      agentManager.beginPluginCatalogMutation();
      try {
        return { success: true, agents: await agentRegistry.reload() };
      } catch (error) {
        return { success: false, error: getErrorMessage(error), agents: await agentRegistry.listAgents() };
      } finally {
        agentManager.finishPluginCatalogMutation();
      }
    });
  });

  ipcMain.handle("agent:createSession", async (_event, agentId: string, projectPath: string, sessionId?: string, sessionFilePath?: string) => {
    const sid = sessionId || "default";
    const startedAt = Date.now();
    logTiming(`[Hpp timing] agent:createSession:start sessionId=${sid} agent=${agentId}`);
    try {
      const win = getWindow();
      if (win) agentManager.setWindow(win);
      await agentManager.createSession(sid, agentId, projectPath, sessionFilePath);
      const initDoneAt = Date.now();
      const models = await agentManager.getModelsBySessionId(sid);
      // 把「初始化」和「取模型列表」拆开：模型列表可能触发磁盘/网络刷新，
      // 混在一起时看不出慢在哪儿。
      logTiming(
        `[Hpp timing] agent:createSession:done sessionId=${sid} durationMs=${initDoneAt - startedAt} modelsMs=${Date.now() - initDoneAt} models=${models.length}`,
      );
      return { success: true, sessionFilePath: agentManager.getSessionFilePath(sid), models };
    } catch (err: unknown) {
      console.log(`[Hpp timing] agent:createSession:failed sessionId=${sid} durationMs=${Date.now() - startedAt} error=${getErrorMessage(err)}`);
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:switchSession", async (_event, sessionId: string) => {
    agentManager.switchSession(sessionId);
    return { success: true };
  });

  ipcMain.handle("agent:removeSession", async (_event, sessionId: string) => {
    const agentId = agentManager.getSessionAgentType(sessionId);
    if (!agentId) {
      await agentManager.removeSession(sessionId);
      return { success: true };
    }
    return agentRuntimeOperationQueue.run(agentId, "session-dispose", async () => {
      await agentManager.removeSession(sessionId);
      return { success: true };
    });
  });

  ipcMain.handle("agent:getSessionState", async (_event, sessionId: string) => {
    const agent = agentManager.getAgentBySessionId(sessionId);
    if (!agent) {
      // 渲染层用这个结果判断 turn 是否还能继续；"backend 不存在"会直接让
      // turn 以断连收尾（界面上是「未收到响应结束事件」）。留一条日志便于
      // 区分「会话本来就没初始化」和「turn 期间 backend 被重建/释放」。
      console.warn("[agent] getSessionState: no active agent", {
        sessionId,
        agentType: agentManager.getSessionAgentType(sessionId),
      });
      return { success: false, idle: true, error: "No active agent" };
    }
    const cachedIdle = agent.isIdle();
    const pendingUI = hasPendingUIEvents(sessionId);
    if (typeof agent.refreshIdle !== "function") {
      // A backend that already reports idle cannot still be waiting for a
      // host-rendered answer: UI requests are synchronous inside a turn, so a
      // pending record here is either a live question the user is reading or
      // stale residue from a finished turn (the request was force-closed, the
      // renderer switched sessions without answering, or the answer transport
      // failed). Fresh records still block the session; records untouched for
      // a long time are expired and must not keep every later send queued
      // forever after the conversation has clearly finished.
      if (cachedIdle && pendingUI) {
        agentManager.pruneStalePendingUI(sessionId, PENDING_UI_STALE_MS);
      }
      return { success: true, idle: cachedIdle && !hasPendingUIEvents(sessionId) };
    }
    try {
      const refreshedIdle = await withTimeout(
        agent.refreshIdle(),
        AGENT_SESSION_STATE_REFRESH_TIMEOUT_MS,
        "Agent idle refresh timed out",
      );
      if (refreshedIdle) agentManager.pruneStalePendingUI(sessionId, PENDING_UI_STALE_MS);
      return {
        success: true,
        // Waiting for a host-rendered answer is semantically busy even if a
        // plugin's optional isIdle() implementation reports otherwise.
        idle: refreshedIdle && !hasPendingUIEvents(sessionId),
      };
    } catch (error) {
      // A transport failure must not turn an uncertain live session into an
      // idle one. Return the last revision-guarded cache, but mark it stale so
      // callers do not mistake an old `false` for authoritative busy state.
      const fallbackIdle = agent.isIdle();
      if (fallbackIdle) agentManager.pruneStalePendingUI(sessionId, PENDING_UI_STALE_MS);
      return {
        success: true,
        idle: fallbackIdle && !hasPendingUIEvents(sessionId),
        stale: true,
        error: getErrorMessage(error),
      };
    }
  });

  ipcMain.handle("agent:getPendingUIRequests", async (_event, sessionId: string) => (
    agentManager.getPendingUIRequests(sessionId)
  ));

  ipcMain.handle("agent:sendMessage", async (_event, message: string, images?: AgentImagePayload, sessionId?: string, options?: AgentSendOptions) => {
    try {
      const agentType = sessionId ? agentManager.getSessionAgentType(sessionId) : agentManager.getActiveAgentType();
      if (agentManager.isAgentRuntimeUpdating(agentType)) {
        return { success: false, error: "该 Agent CLI 正在更新，请等待更新完成。" };
      }
      if (agentManager.isAgentRuntimeUnavailable(agentType)) {
        return { success: false, error: "该 Agent 正在卸载，请等待操作完成。" };
      }
      const agent = sessionId ? agentManager.getAgentBySessionId(sessionId) : agentManager.getActiveAgent();
      if (!agent) return { success: false, error: "No active agent" };
      const planModeEnabled = !!options?.planModeEnabled;
      const capabilities = agentType ? await agentRegistry.getCapabilities(agentType) : null;
      const permissionMode = capabilities?.permissions === true
        ? normalizeAgentPermissionMode(options?.permissionMode)
        : "full-access";
      // Pi's Plan enforcement lives in Hpp's built-in worker. Treat older
      // official Pi plugin manifests (which declared prompt mode) as native so
      // an Hpp update fixes Plan mode without requiring a separate plugin
      // reinstall first.
      const nativePlanMode = capabilities?.planMode === "native" ||
        (agentType === "pi" && capabilities?.planMode === "prompt");
      if (agentManager.isAgentRuntimeUpdating(agentType)) {
        return { success: false, error: "该 Agent CLI 正在更新，请等待更新完成。" };
      }
      if (agentManager.isAgentRuntimeUnavailable(agentType)) {
        return { success: false, error: "该 Agent 正在卸载，请等待操作完成。" };
      }
      const currentAgent = sessionId
        ? agentManager.getAgentBySessionId(sessionId)
        : agentManager.getActiveAgent();
      if (currentAgent !== agent) {
        return { success: false, error: "No active agent" };
      }
      const modeAwareMessage = planModeEnabled && !nativePlanMode
        ? withPromptPlanMode(message)
        : message;
      await agent.sendMessage(modeAwareMessage, images, {
        planModeEnabled: planModeEnabled && nativePlanMode,
        permissionMode,
        displayMessage: message,
        hostSystemPrompt: HPP_AGENT_SYSTEM_PROMPT,
        clientMessageId: options?.clientMessageId,
        action: options?.action,
        // 每轮重新解析，下次发送时应用，不中断正在执行的回合。
        ...agentManager.getCompactionSendOptions(sessionId),
      });
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:forkSession", async (_event, sessionId: string, target: AgentForkTarget) => {
    try {
      return await agentManager.forkSession(sessionId, target);
    } catch (err: unknown) {
      return { supported: true, success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:reloadConfig", async (_event, agentId: string, sessionId?: string) => {
    try {
      return await agentManager.reloadConfig(agentId, sessionId);
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err), reloadedSessionIds: [] };
    }
  });

  ipcMain.handle("agent:setCompactionConfig", async (_event, config: unknown) => {
    try {
      return await agentManager.setCompactionConfig(config);
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err), appliedSessionIds: [] };
    }
  });

  ipcMain.handle("agent:setAgentCompactionConfig", async (_event, agentId: string, config: unknown) => {
    try {
      return await agentManager.setAgentCompactionConfig(agentId, config);
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err), appliedSessionIds: [] };
    }
  });

  ipcMain.handle("agent:getCompactionPolicies", () => agentManager.getCompactionPolicies());

  ipcMain.handle("agent:setCompactionThreshold", async (
    _event,
    percent: unknown,
    target?: { sessionId?: unknown; model?: unknown },
  ) => {
    try {
      return await agentManager.setCompactionThreshold(percent, {
        ...(typeof target?.sessionId === "string" ? { sessionId: target.sessionId } : {}),
        ...(isRecord(target?.model)
          ? { model: target.model as { provider?: unknown; id?: unknown } }
          : {}),
      });
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err), appliedSessionIds: [] };
    }
  });

  ipcMain.handle("agent:setAgentSubagentConfig", async (_event, agentId: string, config: unknown) => {
    try {
      return await agentManager.setAgentSubagentConfig(agentId, config);
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err), appliedSessionIds: [] };
    }
  });

  ipcMain.handle("agentConfig:saveSubagent", async (_event, agentId: string, config: unknown) => (
    saveAgentSubagentConfig(agentId, config)
  ));

  ipcMain.handle("agentConfig:list", async (_event, agentId: string) => {
    return listAgentConfig(agentId);
  });

  ipcMain.handle("agentConfig:lookupModel", async (_event, agentId: string, modelId: string) => {
    return lookupAgentModel(agentId, modelId);
  });

  ipcMain.handle("agentConfig:getModelVisibility", async (_event, agentId: string) => {
    return getAgentModelVisibility(agentId);
  });

  ipcMain.handle("agentConfig:setBackendModelsVisible", async (_event, agentId: string, visible: boolean) => {
    const result = await setAgentBackendModelsVisible(agentId, visible);
    if (!result.success) return result;
    return {
      ...result,
      models: await agentManager.getModelsByAgentId(agentId),
    };
  });

  ipcMain.handle("agentConfig:getBuiltinExtensions", async (_event, agentId: string) => {
    return getAgentBuiltinExtensionsResult(agentId);
  });

  ipcMain.handle("agentConfig:setBuiltinExtensions", async (_event, agentId: string, enabledIds: string[]) => {
    // 先记住磁盘上的旧值。热更新是跨多个会话的 best-effort 操作，若其中一个
    // backend 失败，不能让 UI 显示保存失败但重启后又悄悄使用新配置。
    const previousEnabledIds = await getAgentBuiltinExtensions(agentId);
    const result = await setAgentBuiltinExtensions(agentId, enabledIds);
    if (!result.success) return result;
    const applied = await agentManager.applyBuiltinExtensions(agentId, result.enabledIds || []);
    if (!applied.success) {
      let rollbackError = "";
      if (previousEnabledIds !== null) {
        const rollback = await setAgentBuiltinExtensions(agentId, previousEnabledIds);
        if (!rollback.success) {
          rollbackError = rollback.error || "持久化回滚失败";
        } else {
          const restored = await agentManager.applyBuiltinExtensions(agentId, previousEnabledIds);
          if (!restored.success) rollbackError = restored.error || "运行中会话回滚失败";
        }
      }
      return {
        ...result,
        success: false,
        error: `${applied.error || "内置扩展热更新失败"}${rollbackError ? `；${rollbackError}` : "；已恢复旧配置"}`,
      };
    }
    return result;
  });

  ipcMain.handle("agentMcp:readConfig", async (
    _event,
    scope: McpConfigScope,
    projectPath?: string,
  ) => {
    try {
      const snapshot = await readMcpConfigSnapshot(scope, mcpAgentContext(), projectPath);
      return { success: true, snapshot };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("agentMcp:writeConfig", async (
    _event,
    scope: McpConfigScope,
    payload: { servers: Record<string, McpServerConfig> },
    projectPath?: string,
  ) => {
    try {
      const written = await writeMcpConfig(
        { scope, servers: payload?.servers || {}, projectPath },
        mcpAgentContext(),
      );
      // pi 的 MCP 扩展在 bindExtensions 时连接 server，没有「重连」API。
      // applyBuiltinExtensions 会走 worker 的 applyBuiltinExtensionConfig —— 原地改 loader
      // 字段 + session.reload()，session_shutdown/startup 会让扩展重新走一遍连接流程。
      // force 必须为 true：开关值可能没变（mcp.json 改了而已），worker 的「未变化就提前
      // 返回」优化会跳过 reload，server 连的还是旧配置。
      const enabledIds = (await getAgentBuiltinExtensions(PI_AGENT_ID)) || [];
      const applied = await agentManager.applyBuiltinExtensions(PI_AGENT_ID, enabledIds, { force: true });
      // 「已重连」要看**实际重载了几个会话**：没开着的会话时 applyBuiltinExtensions 也返回
      // success（配置已落盘，下次 init 生效），拿 success 当重连成功会让 UI 谎报。
      const reconnected = applied.appliedSessionIds.length > 0;
      const notice = !applied.success
        ? `配置已保存，但让运行中的会话重连失败：${applied.error || "未知原因"}`
        : applied.pendingSessions > 0
          ? `配置已保存，但有 ${applied.pendingSessions} 个会话不支持热重连，需重启会话后生效。`
          : undefined;
      return {
        success: true,
        snapshot: written.snapshot,
        reconnected,
        ...(notice ? { error: notice } : {}),
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("agentCodemode:getConfig", async () => {
    try {
      const result = await readCodemodeConfig();
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("agentCodemode:setConfig", async (_event, config: AgentCodemodeConfig) => {
    try {
      const saved = await writeCodemodeConfig(config);
      // codemode 的 mode / inlineBudget 是在扩展定义时读进工具的
      // （extensions/codemode/index.js:18-19），改完必须重载才生效。
      const enabledIds = (await getAgentBuiltinExtensions(PI_AGENT_ID)) || [];
      const applied = await agentManager.applyBuiltinExtensions(PI_AGENT_ID, enabledIds, { force: true });
      // 同 agentMcp:writeConfig：只有真的重载了会话才算「已生效」。
      const notice = !applied.success
        ? `配置已保存，但让运行中的会话重载失败：${applied.error || "未知原因"}`
        : applied.pendingSessions > 0
          ? `配置已保存，但有 ${applied.pendingSessions} 个会话不支持热重载，需重启会话后生效。`
          : undefined;
      return {
        success: true,
        config: saved,
        stored: true,
        reconnected: applied.appliedSessionIds.length > 0,
        ...(notice ? { error: notice } : {}),
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("agentConfig:fetchModels", async (
    _event,
    baseUrl: string,
    apiKey: string,
    endpoint?: string,
    authMode?: "bearer" | "x-api-key",
  ) => {
    try {
      const models = await fetchProviderModels(baseUrl, apiKey, endpoint, authMode);
      return { success: true, models };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error), models: [] };
    }
  });

  ipcMain.handle("agentConfig:save", async (_event, agentId: string, config: unknown) => {
    const saveResult = await saveAgentProviderConfig(agentId, config);
    if (!saveResult.success || !saveResult.config) {
      return saveResult;
    }
    if (await usesSingleActiveProvider(agentId)) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
      return { ...saveResult, models };
    }

    const idleCheck = agentManager.canReloadConfig(agentId);
    if (!idleCheck.success) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
      return {
        ...saveResult,
        models,
        error: `配置已保存到本地文件；${idleCheck.error || "当前 Agent 会话不是空闲状态，暂未重载。"}`,
        reloadedSessionIds: [],
      };
    }

    try {
      const reloadResult = await agentManager.reloadConfig(agentId);
      return { ...reloadResult, config: saveResult.config };
    } catch (err: unknown) {
      // 配置已成功落盘，只是会话重载失败：不能把整次保存判为失败，否则
      // 渲染端会误报“保存失败”且不再刷新模型列表。与 copy/delete/reorder
      // 的重载失败分支保持一致的降级语义。
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []).catch(() => []);
      return {
        ...saveResult,
        models,
        error: `配置已保存到本地文件；Agent 会话重载失败：${getErrorMessage(err)}`,
        reloadedSessionIds: [],
      };
    }
  });

  ipcMain.handle("agentConfig:copy", async (
    _event,
    sourceAgentId: string,
    sourceProviderId: string,
    targetAgentId: string,
  ) => {
    const copyResult = await copyAgentProviderConfig(sourceAgentId, sourceProviderId, targetAgentId);
    if (!copyResult.success || !copyResult.config) return copyResult;
    if (await usesSingleActiveProvider(targetAgentId)) {
      const models = await mergeModelsWithConfiguredAgentModels(targetAgentId, []);
      return { ...copyResult, models };
    }

    const idleCheck = agentManager.canReloadConfig(targetAgentId);
    if (!idleCheck.success) {
      const models = await mergeModelsWithConfiguredAgentModels(targetAgentId, []);
      return {
        ...copyResult,
        models,
        error: `渠道已复制，但${idleCheck.error || "目标 Agent 会话当前不为空闲状态，暂未重载。"}`,
        reloadedSessionIds: [],
      };
    }

    try {
      const reloadResult = await agentManager.reloadConfig(targetAgentId);
      return { ...copyResult, ...reloadResult, config: copyResult.config };
    } catch (error: unknown) {
      const models = await mergeModelsWithConfiguredAgentModels(targetAgentId, []);
      return {
        ...copyResult,
        models,
        error: `渠道已复制，但目标 Agent 重载失败：${getErrorMessage(error)}`,
        reloadedSessionIds: [],
      };
    }
  });

  ipcMain.handle("agentConfig:delete", async (_event, agentId: string, providerId: string) => {
    const deleteResult = await deleteAgentProviderConfig(agentId, providerId);
    if (!deleteResult.success || !deleteResult.config) {
      return deleteResult;
    }
    if (await usesSingleActiveProvider(agentId)) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
      return { ...deleteResult, models };
    }

    const idleCheck = agentManager.canReloadConfig(agentId);
    if (!idleCheck.success) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
      return {
        ...deleteResult,
        models,
        error: `渠道已从本地配置删除；${idleCheck.error || "当前 Agent 会话不是空闲状态，暂未重载。"}`,
        reloadedSessionIds: [],
      };
    }

    try {
      const reloadResult = await agentManager.reloadConfig(agentId);
      if (!reloadResult.success) {
        const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
        return {
          ...deleteResult,
          models,
          error: `渠道已从本地配置删除；${reloadResult.error || "Agent 重载失败。"}`,
          reloadedSessionIds: [],
        };
      }
      return { ...reloadResult, config: deleteResult.config };
    } catch (err: unknown) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []).catch(() => []);
      return {
        ...deleteResult,
        models,
        error: `渠道已从本地配置删除；Agent 重载失败：${getErrorMessage(err)}`,
        reloadedSessionIds: [],
      };
    }
  });

  ipcMain.handle("agentConfig:reorder", async (_event, agentId: string, providerIds: unknown) => {
    const reorderResult = await reorderAgentProviderConfigs(agentId, providerIds);
    if (!reorderResult.success || !reorderResult.config) {
      return reorderResult;
    }
    if (await usesSingleActiveProvider(agentId)) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
      return { ...reorderResult, models };
    }

    const idleCheck = agentManager.canReloadConfig(agentId);
    if (!idleCheck.success) {
      const models = await mergeModelsWithConfiguredAgentModels(agentId, []);
      return {
        ...reorderResult,
        models,
        error: `渠道顺序已保存到本地配置，${idleCheck.error || "当前 Agent 会话不是空闲状态，暂未重载。"}`,
        reloadedSessionIds: [],
      };
    }

    try {
      const reloadResult = await agentManager.reloadConfig(agentId);
      return { ...reloadResult, config: reorderResult.config };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err), config: reorderResult.config, reloadedSessionIds: [] };
    }
  });

  ipcMain.handle("agentConfig:export", async (_event, payload: unknown) => {
    try {
      if (!isValidAgentConfigExport(payload)) {
        return { success: false, error: "导出数据格式无效。" };
      }
      const win = BrowserWindow.getFocusedWindow();
      const options: SaveDialogOptions = {
        title: "导出渠道配置",
        defaultPath: `hpp-agent-config-${new Date().toISOString().slice(0, 10)}.json`,
        filters: [{ name: "HPP 渠道配置", extensions: ["json"] }],
      };
      const { canceled, filePath } = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options);
      if (canceled || !filePath) return { success: false, canceled: true };
      await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      return { success: true, filePath };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agentConfig:importRead", async () => {
    try {
      const win = BrowserWindow.getFocusedWindow();
      const options: OpenDialogOptions = {
        title: "导入渠道配置",
        properties: ["openFile"],
        filters: [{ name: "HPP 渠道配置", extensions: ["json"] }],
      };
      const { canceled, filePaths } = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options);
      if (canceled || !filePaths?.length) return { success: false, canceled: true };
      const raw = await readFile(filePaths[0], "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
      } catch {
        return { success: false, error: "导入文件不是有效的 JSON。" };
      }
      if (!isValidAgentConfigExport(parsed)) {
        return { success: false, error: "导入文件不是有效的 HPP 渠道配置导出文件。" };
      }
      return { success: true, data: parsed };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agentConfig:activate", async (_event, agentId: string, providerId: string) => {
    return activateProviderAndReload(agentId, providerId);
  });

  // 渠道账号登录：可能阻塞到用户在授权窗口里完成 OAuth（插件自己控制超时）。
  ipcMain.handle("agentConfig:claimCredit", async (_event, agentId: string, providerId: string) => {
    return claimAgentCredit(agentId, providerId);
  });

  ipcMain.handle("agentConfig:getCreditCheckin", async () => getCreditCheckinSettings());

  ipcMain.handle("agentConfig:setCreditCheckin", async (_event, value: unknown) => setCreditCheckinSettings(value));

  ipcMain.handle("agentConfig:runCreditCheckin", async () => runCreditCheckin());

  ipcMain.handle("agentConfig:login", async (
    _event,
    agentId: string,
    options?: { force?: boolean; timeoutMs?: number; newAccount?: boolean },
  ) => {
    return loginAgentProvider(agentId, options);
  });

  ipcMain.handle("agent:sendGuidance", async (_event, message: string, images?: AgentImagePayload, sessionId?: string, options?: AgentSendOptions) => {
    try {
      const result = await agentManager.sendGuidance(sessionId, message, images, options);
      return { success: true, ...(result.guidanceId ? { guidanceId: result.guidanceId } : {}) };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:cancelGuidance", async (_event, sessionId: string | undefined, guidanceId: string) => {
    try {
      const result = await agentManager.cancelGuidance(sessionId, guidanceId);
      return { success: true, ...result };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:abort", async (_event, sessionId?: string) => {
    const agent = sessionId ? agentManager.getAgentBySessionId(sessionId) : agentManager.getActiveAgent();
    if (!agent) return { success: false };
    await agentManager.abort(sessionId);
    return { success: true };
  });

  ipcMain.handle("agent:stopSubagent", async (_event, sessionId: string | undefined, taskId: string) => {
    try {
      const result = await agentManager.stopSubagent(sessionId, taskId);
      return { success: true, ...result };
    } catch (err: unknown) {
      return { success: false, stopped: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:getModels", async (_event, sessionId?: string, agentIdHint?: string) => {
    const startedAt = Date.now();
    const agent = sessionId
      ? agentManager.getAgentBySessionId(sessionId)
      : agentManager.getActiveAgent();
    console.log(`[Hpp timing] agent:getModels:start sessionId=${sessionId || "active"} agent=${agent ? agent.constructor.name : "null"}`);
    if (!agent) {
      // 没有 backend 时仍能给出 Hpp 配置里的模型目录（见 getModelsBySessionId），
      // 这样新会话在 worker 启动期间就能显示模型。
      const configuredModels = await agentManager.getModelsBySessionId(sessionId || "", agentIdHint);
      logTiming(
        `[Hpp timing] agent:getModels:done sessionId=${sessionId || "active"} durationMs=${Date.now() - startedAt} models=${configuredModels.length} configured-only`,
      );
      return configuredModels;
    }
    let models: AgentModel[];
    try {
      models = await withTimeout(
        agent.getModels(),
        AGENT_BACKEND_CALL_TIMEOUT_MS,
        "获取模型列表超时",
      );
    } catch (error) {
      console.warn("[agent-manager] getModels failed:", getErrorMessage(error));
      console.log(`[Hpp timing] agent:getModels:failed sessionId=${sessionId || "active"} durationMs=${Date.now() - startedAt} error=${getErrorMessage(error)}`);
      return [];
    }
    const agentType = sessionId ? agentManager.getSessionAgentType(sessionId) : agentManager.getActiveAgentType();
    const mergedModels = await mergeModelsWithConfiguredAgentModels(agentType, models);
    console.log(`[Hpp timing] agent:getModels:done sessionId=${sessionId || "active"} durationMs=${Date.now() - startedAt} models=${mergedModels.length}`);
    return mergedModels;
  });

  ipcMain.handle("agent:listActions", async (_event, sessionId?: string, options?: AgentActionListOptions) => {
    try {
      return await agentManager.listActions(sessionId, options);
    } catch (err: unknown) {
      console.error("[agent-manager] listActions failed:", getErrorMessage(err));
      return [];
    }
  });

  ipcMain.handle("agent:setModel", async (_event, provider: string, modelId: string, sessionId?: string, contextWindow?: number) => {
    try {
      const agentType = sessionId ? agentManager.getSessionAgentType(sessionId) : agentManager.getActiveAgentType();
      if (agentType) {
        const capabilities = await agentRegistry.getCapabilities(agentType);
        if (capabilities.configuration !== "none" && capabilities.configuration.modelListMode === "configured") {
          const configuredModels = await getConfiguredAgentModels(agentType);
          if (
            configuredModels.length > 0 &&
            !configuredModels.some((model) => model.provider === provider && model.id === modelId)
          ) {
            return { success: false, error: "所选模型不属于已配置渠道，请刷新模型列表后重试。" };
          }

          if (capabilities.providerActivation === "single-active" && configuredModels.length > 0) {
            const configState = await getAgentConfigStateForBackend(agentType);
            if (configState.activeProviderId !== provider) {
              const activationResult = await activateProviderAndReload(agentType, provider);
              if (!activationResult.success) return activationResult;
            }
          }
        }
      }
      const agent = agentManager.getAgentForSession(sessionId);
      if (!agent) return { success: false, error: "No active agent" };
      await withTimeout(
        agent.setModel(provider, modelId),
        AGENT_MODEL_SWITCH_TIMEOUT_MS,
        "切换模型超时，插件未响应，请重试。",
      );
      // 压缩阈值按「渠道 + 模型」解析：确认切换成功后立刻换到新模型的阈值。
      agentManager.rememberSessionModel(sessionId ?? agentManager.getActiveSessionId(), provider, modelId, contextWindow);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  /**
   * 只登记「这个会话在用哪个模型」，不切换后端模型。
   *
   * 会话复用已有后端运行时（createdRuntime === false）时渲染层不会重发 setModel，
   * 主进程就拿不到模型 —— 阈值只能退化成缺省值，和界面按「渠道 + 模型」显示的
   * 值对不上。这个入口专门补这次登记。
   */
  ipcMain.handle("agent:syncSessionModel", (_event, sessionId: string, provider: string, modelId: string) => {
    try {
      agentManager.rememberSessionModel(sessionId, provider, modelId);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  /**
   * 同步模型目录里的上下文窗口。
   *
   * 压缩判定要「用量 / 窗口」两个数，而有的后端上报用量时不带窗口，
   * 界面却已经从模型目录拿到了。这个入口只补窗口，不改变任何阈值。
   */
  ipcMain.handle("agent:syncSessionContextWindow", (
    _event,
    sessionId: string,
    contextWindow: unknown,
    model?: unknown,
  ) => {
    try {
      return agentManager.setSessionContextWindow(sessionId, contextWindow, model);
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:setThinkingLevel", async (_event, level: string, sessionId?: string) => {
    const agent = agentManager.getAgentForSession(sessionId);
    if (!agent) return { success: false };
    try {
      await withTimeout(
        agent.setThinkingLevel(level),
        AGENT_BACKEND_CALL_TIMEOUT_MS,
        "设置思考等级超时，插件未响应，请重试。",
      );
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });

  ipcMain.handle("agent:compactSession", async (_event, sessionId?: string) => {
    const agent = agentManager.getAgentForSession(sessionId);
    if (!agent) return { success: false, error: "No active agent" };
    if (typeof agent.compact !== "function") {
      return { success: false, error: "当前 Agent 不支持手动压缩上下文。" };
    }
    // 界面上的「回合已结束」和后端真正的 idle 之间可能差一个收尾去抖
    // （OpenCode 的 idle settlement、diff 回读等）。直接判「仍在运行」会让
    // 用户点了压缩却只看到一句报错，像是功能坏了 —— 先等一小会儿。
    if (!agent.isIdle() && !(await waitForAgentIdle(agent, 2000))) {
      return { success: false, error: "当前回合仍在运行，请等待完成后再压缩。" };
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("压缩上下文超时，插件未响应，请重试。"));
        }, AGENT_COMPACT_TIMEOUT_MS);
        agent.compact!().then(resolve, reject);
      });
      return { success: true };
    } catch (err: unknown) {
      // 超时不能只拒绝 IPC：后端的 compact() 还在等 CLI 进程，必须 abort
      // 把进程杀掉，否则这个会话会一直 SESSION_BUSY。
      if (timedOut) {
        try {
          await agent.abort();
        } catch {
          // abort 失败不覆盖原始超时错误。
        }
      }
      return { success: false, error: getErrorMessage(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  ipcMain.handle("agent:sendUIResponse", async (_event, response: AgentUIResponse) => {
    try {
      const pendingUIRevision = await agentManager.sendUIResponse(response);
      return { success: true, pendingUIRevision };
    } catch (err: unknown) {
      return { success: false, error: getErrorMessage(err) };
    }
  });
}
