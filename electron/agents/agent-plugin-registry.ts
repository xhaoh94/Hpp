import { app, BrowserWindow, shell } from "electron";
import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { accessSync, constants as fsConstants } from "fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "path";
import AdmZip from "adm-zip";
import { AgentPluginProcess, type PluginHostCapabilities } from "./agent-plugin-process";
import {
  commandExists as commandExistsOnPath,
  findCommandsOnPath,
  getCommandEnv,
  getExecFileInvocation,
  getNpmInvocation,
} from "../utils/command-utils";
import { getHppDataDir } from "../utils/hpp-data-dir";
import { getWindowsSystemRoot } from "../utils/windows-paths";
import { getLatestNpmPackageVersion, getNpmPackageVersionInfo } from "../utils/npm-registry";
import type {
  AgentBuiltinExtensionSupport,
  AgentCapabilities,
  AgentCliSelfUpgrade,
  AgentDescriptor,
  AgentPackageStatus,
  AgentPackageVersions,
  AgentPlanModeSupport,
  AgentProviderAuthMode,
  AgentProviderAuthOption,
  AgentProviderConfiguration,
  AgentPluginInstallResult,
  AgentPluginManifest,
} from "../../src/types/ipc";
import { isValidVersion, meetsMinimumVersion } from "../../src/lib/version";
import { sanitizeAgentActionCatalog } from "../../shared/agent-actions";
import { isAgentTurnContinuationEvidence } from "../../shared/agent-event-lifecycle";
import type {
  AgentBackend,
  AgentForkResult,
  AgentInitOptions,
  AgentModel,
  AgentSendOptions,
} from "./agent-backend";
export type {
  AgentBackend,
  AgentForkResult,
  AgentForkTarget,
  AgentInitOptions,
  AgentModel,
  AgentSendOptions,
} from "./agent-backend";
import { asString, getErrorMessage, isRecord } from "../utils/unknown-value";

interface PluginRecord {
  descriptor: AgentDescriptor;
  pluginDir: string;
  entryPath: string;
  process?: AgentPluginProcess;
  processCapabilities?: PluginHostCapabilities;
}

interface PluginProcessEntry {
  entryPath: string;
  process: AgentPluginProcess;
  capabilities: Promise<PluginHostCapabilities>;
}

interface StatusRequestEntry {
  generation: number;
  promise: Promise<AgentPackageStatus>;
}

type RawAgentPluginManifest = Omit<AgentPluginManifest, "schemaVersion" | "minHppVersion"> & {
  schemaVersion: number;
  minHppVersion?: string;
};

interface InstallOptions {
  canReplace?: (agentId: string) => boolean | Promise<boolean>;
  expectedAgentId?: string;
}

interface PluginActivateProviderArgs {
  providerId: string;
  provider: unknown;
  state: unknown;
}

interface PluginActivateProviderResult {
  snapshots?: unknown[];
}

interface AgentHostApi {
  getCliAgentStatus(descriptor: AgentDescriptor): Promise<AgentPackageStatus>;
  updateCliAgent(descriptor: AgentDescriptor, versionSpec?: string): Promise<{ success: boolean; status?: AgentPackageStatus; error?: string }>;
  /** 用系统默认浏览器打开 http(s) 链接（插件做账号登录时用）。 */
  openExternal(url: string): Promise<{ success: boolean; error?: string }>;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

type CommandError = Error & {
  stdout?: string;
  stderr?: string;
  code?: string | number;
  signal?: string;
  killed?: boolean;
  timeoutMs?: number;
};

const MANIFEST_FILE = "hpp-agent-plugin.json";
const DEFAULT_THINKING_LEVEL = "medium";
const MAX_PLUGIN_EVENT_BYTES = 1024 * 1024;
const AGENT_STATUS_CACHE_TTL_MS = 30_000;
const RETIRED_DROID_PLUGIN = {
  id: "droid",
  name: "Droid",
  runtime: "cli",
  command: "droid",
  packageName: "droid",
} as const;
/**
 * CLI 安装的超时。OpenCode 2.x 的 npm 包下载约 100MB、解压后约 200MB，
 * 实测国内网络单是下载就要 5 分钟左右，180s 必然超时。给到 15 分钟，
 * 卸载/探测仍用短超时。
 */
const CLI_INSTALL_TIMEOUT_MS = 20 * 60 * 1000;
const AGENT_STATUS_REQUEST_TIMEOUT_MS = 30_000;
const IDLE_ACTIVITY_RECHECK_MS = 5_000;
const IDLE_RECHECK_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 5_000] as const;
// 空闲宿主回收：某个 agent 已经没有存活的会话后端、且长时间没有任何宿主
// 交互时，关掉它的 plugin host 进程（下次使用时按需冷启动）。否则每个用过
// 一次的 agent 都会留下一个常驻 node 进程，内存占用随 agent 数增长。
const HOST_IDLE_SHUTDOWN_MS = 10 * 60_000;
const HOST_IDLE_REAP_INTERVAL_MS = 60_000;
const DEFAULT_PLUGIN_CAPABILITIES: AgentCapabilities = {
  planMode: "prompt",
  permissions: false,
  guidance: false,
  fork: false,
  actions: false,
  configuration: "none",
  providerActivation: "none",
  compaction: "none",
  providerLogin: false,
  providerCheckin: false,
};

// OpenCode 从 v1.18.18 起，运行中的会话收到新 prompt 默认以 steer 方式在
// 下一个安全 provider-turn 边界注入当前 turn；更早版本不支持运行中注入，
// 引导按钮应保持隐藏（capabilities.guidance 仍为 false）。
const MIN_OPENCODE_GUIDANCE_VERSION = "1.18.18";

function getPluginInstallDir() {
  // dev 模式：源码即真理——agent-plugin 走源码目录，HMR 拉不到 plugin host
  // 子进程，缓存的 manifest 又是只读一次的模块级单例，因此源码改了必须
  // 立即被读到。打包模式仍然走 userData 安装目录（与发布目录一致）。
  if (!app.isPackaged && process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test") {
    return join(app.getAppPath(), "electron", "agent-plugins");
  }
  return join(getHppDataDir(), "agent-plugins");
}

function normalizeVersionSpec(value: unknown): string | undefined {
  const spec = String(value || "").trim();
  if (!spec || spec.length > 120 || /[\r\n\\/]/.test(spec)) return undefined;
  return spec;
}

function isRetiredOfficialDroidPlugin(manifest: RawAgentPluginManifest): boolean {
  return Object.entries(RETIRED_DROID_PLUGIN).every(([key, value]) =>
    manifest[key as keyof RawAgentPluginManifest] === value);
}

function normalizePluginEvent(event: unknown): Record<string, unknown> {
  if (!isRecord(event) || typeof event.type !== "string" || !event.type.trim()) {
    throw new Error("Plugin events must include a non-empty type.");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(event);
  } catch {
    throw new Error("Plugin event must be JSON serializable.");
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_PLUGIN_EVENT_BYTES) {
    throw new Error("Plugin event exceeds the 1 MB size limit.");
  }
  return event;
}

function normalizePlanMode(value: unknown): AgentPlanModeSupport {
  if (value === "native" || value === "prompt" || value === "none") return value;
  if (value === false) return "none";
  return DEFAULT_PLUGIN_CAPABILITIES.planMode;
}

function normalizeProviderConfiguration(value: unknown): AgentProviderConfiguration | "none" {
  if (!isRecord(value) || value.type !== "provider" || !Array.isArray(value.endpoints)) return "none";
  const seenEndpoints = new Set<string>();
  const endpoints = value.endpoints.flatMap((rawEndpoint) => {
    if (!isRecord(rawEndpoint)) return [];
    const id = asString(rawEndpoint.id);
    if (!id || seenEndpoints.has(id)) return [];
    seenEndpoints.add(id);
    return [{ id, label: asString(rawEndpoint.label) || id }];
  });
  if (endpoints.length === 0) return "none";

  const defaultEndpoint = asString(value.defaultEndpoint);
  const seenAuthModes = new Set<AgentProviderAuthMode>();
  const authModes: AgentProviderAuthOption[] = Array.isArray(value.authModes)
    ? value.authModes.flatMap((rawAuthMode) => {
        if (!isRecord(rawAuthMode)) return [];
        const id = asString(rawAuthMode.id);
        if ((id !== "bearer" && id !== "x-api-key") || seenAuthModes.has(id)) return [];
        seenAuthModes.add(id);
        return [{ id, label: asString(rawAuthMode.label) || id }];
      })
    : [];
  const defaultAuthMode = asString(value.defaultAuthMode);
  const modelDefaults = isRecord(value.modelDefaults) ? value.modelDefaults : {};
  const modelListMode = value.modelListMode === "configured" || value.modelListMode === "backend"
    ? value.modelListMode
    : "merge";
  const rawBackendModelVisibility = isRecord(value.backendModelVisibility)
    ? value.backendModelVisibility
    : undefined;
  const backendModelVisibility = modelListMode === "merge" && rawBackendModelVisibility
    ? {
        userConfigurable: rawBackendModelVisibility.userConfigurable === true,
        defaultVisible: rawBackendModelVisibility.defaultVisible !== false,
        label: asString(rawBackendModelVisibility.label) || "显示 Agent 内置模型",
        description: asString(rawBackendModelVisibility.description) || undefined,
      }
    : undefined;
  return {
    type: "provider",
    storage: value.storage === "plugin" ? "plugin" : "hpp",
    endpoints,
    defaultEndpoint: endpoints.some((endpoint) => endpoint.id === defaultEndpoint)
      ? defaultEndpoint
      : endpoints[0].id,
    authModes: authModes.length > 0 ? authModes : undefined,
    defaultAuthMode: authModes.some((mode) => mode.id === defaultAuthMode)
      ? defaultAuthMode as AgentProviderAuthMode
      : authModes[0]?.id,
    pathLabel: asString(value.pathLabel) || undefined,
    hint: asString(value.hint) || undefined,
    modelDefaults: {
      reasoning: modelDefaults.reasoning === true,
      imageInput: modelDefaults.imageInput === true,
      // Thinking levels are model/plugin-defined ids: keep every non-empty
      // string so plugins can expose levels outside the built-in catalogue.
      // Unknown ids are displayed verbatim by the UI label helper.
      supportedThinkingLevels: Array.isArray(modelDefaults.supportedThinkingLevels)
        ? modelDefaults.supportedThinkingLevels.filter((level): level is string =>
            typeof level === "string" && level.trim().length > 0)
        : undefined,
    },
    fixedModelCapabilities: value.fixedModelCapabilities === true,
    modelEndpointOverrides: value.modelEndpointOverrides === true,
    modelListMode,
    backendModelVisibility,
  };
}

function normalizeCompactionCapabilities(value: unknown): AgentCapabilities["compaction"] {
  if (!isRecord(value)) return "none";
  // 旧插件还在声明 customModel（手填 Base URL/Key）与 channelModel（指定压缩模型）；
  // Hpp 已移除这两条路径，读到就忽略，只认思考等级 / 启停开关。
  const thinkingLevel = value.thinkingLevel === true;
  const toggle = value.toggle === true;
  return thinkingLevel || toggle
    ? { thinkingLevel, toggle }
    : "none";
}

function normalizeSubagentCapabilities(value: unknown): AgentCapabilities["subagent"] {
  if (!isRecord(value) || value.supported === false) return "none";
  const modelSelection = value.modelSelection === "inherit"
    || value.modelSelection === "custom"
    || value.modelSelection === "inherit-or-custom"
    ? value.modelSelection
    : "inherit-or-custom";
  return {
    configurable: value.configurable === true,
    modelSelection,
    // 模型池要后端真的能按池调模型才亮出来，缺省 false：老插件不该凭空多出一块设置。
    ...(value.modelPool === true ? { modelPool: true } : {}),
  };
}

function normalizeBuiltinExtensionCapabilities(value: unknown): AgentBuiltinExtensionSupport {
  const input = isRecord(value) ? value : {};
  if (input.userConfigurable !== true) return "none";
  const options = Array.isArray(input.options)
    ? input.options.flatMap((rawOption) => {
        if (!isRecord(rawOption)) return [];
        const id = asString(rawOption.id);
        if (!id || !/^[A-Za-z0-9._:-]+$/.test(id)) return [];
        return [{
          id,
          label: asString(rawOption.label) || id,
          description: asString(rawOption.description) || undefined,
          // 缺省视为不支持热切换：后端没实现热更新时 UI 必须提示重启。
          hotReload: rawOption.hotReload === true,
        }];
      })
    : [];
  if (options.length === 0) return "none";
  const known = new Set(options.map((option) => option.id));
  return {
    userConfigurable: true,
    // 默认值只认已声明的 id，避免插件写错 id 后静默生效。
    defaultEnabled: Array.isArray(input.defaultEnabled)
      ? input.defaultEnabled.map(asString).filter((id) => known.has(id))
      : [],
    options,
  };
}

function normalizeCapabilities(value: unknown): AgentCapabilities {
  const input = isRecord(value) ? value : {};
  return {
    planMode: normalizePlanMode(input.planMode),
    permissions: input.permissions === true,
    guidance: input.guidance === true,
    fork: input.fork === true,
    actions: input.actions === true,
    configuration: normalizeProviderConfiguration(input.configuration),
    providerActivation: input.providerActivation === "single-active" ? "single-active" : "none",
    providerLogin: input.providerLogin === true,
    providerCheckin: input.providerCheckin === true,
    compaction: normalizeCompactionCapabilities(input.compaction),
    subagent: normalizeSubagentCapabilities(input.subagent),
    builtinExtensions: normalizeBuiltinExtensionCapabilities(input.builtinExtensions),
  };
}

function cloneCapabilities(capabilities: AgentCapabilities): AgentCapabilities {
  return {
    ...capabilities,
    compaction: capabilities.compaction && capabilities.compaction !== "none"
      ? { ...capabilities.compaction }
      : "none",
    subagent: capabilities.subagent && capabilities.subagent !== "none"
      ? { ...capabilities.subagent }
      : "none",
    builtinExtensions: capabilities.builtinExtensions && capabilities.builtinExtensions !== "none"
      ? {
          ...capabilities.builtinExtensions,
          defaultEnabled: [...capabilities.builtinExtensions.defaultEnabled],
          options: capabilities.builtinExtensions.options.map((option) => ({ ...option })),
        }
      : "none",
    configuration: capabilities.configuration === "none"
      ? "none"
      : {
          ...capabilities.configuration,
          endpoints: capabilities.configuration.endpoints.map((endpoint) => ({ ...endpoint })),
          authModes: capabilities.configuration.authModes?.map((authMode) => ({ ...authMode })),
          modelDefaults: {
            ...capabilities.configuration.modelDefaults,
            supportedThinkingLevels: capabilities.configuration.modelDefaults.supportedThinkingLevels
              ? [...capabilities.configuration.modelDefaults.supportedThinkingLevels]
              : undefined,
          },
          backendModelVisibility: capabilities.configuration.backendModelVisibility
            ? { ...capabilities.configuration.backendModelVisibility }
            : undefined,
        },
  };
}

// OpenCode 安装版本缓存：首次查询运行一次 `opencode --version`，后续复用，
// 避免 listAgents/getCapabilities 每次被调用都启动子进程。
let opencodeVersionPromise: Promise<string | undefined> | undefined;
function getOpenCodeInstalledVersion(): Promise<string | undefined> {
  if (!opencodeVersionPromise) {
    opencodeVersionPromise = getCommandVersion("opencode")
      .then((result) => result.version)
      .catch(() => undefined);
  }
  return opencodeVersionPromise;
}

// OpenCode 的 steer 支持依赖运行版本，capabilities.guidance 据此动态计算：
// 版本满足门槛才对外暴露引导能力，否则保持插件清单中的 false（隐藏按钮）。
async function resolveEffectiveCapabilities(descriptor: AgentDescriptor): Promise<AgentCapabilities> {
  const capabilities = cloneCapabilities(descriptor.capabilities);
  if (descriptor.id === "opencode") {
    const version = await getOpenCodeInstalledVersion();
    if (version && compareVersions(version, MIN_OPENCODE_GUIDANCE_VERSION) >= 0) {
      capabilities.guidance = true;
    }
  }
  return capabilities;
}

function ensureAgentId(id: string) {
  if (!/^[a-zA-Z0-9._:-]+$/.test(id)) {
    throw new Error("Agent ID 只能包含字母、数字、点、下划线、冒号和短横线。");
  }
}

function ensureRelativePath(value: string, label: string) {
  const normalized = value.replace(/\\/g, "/").trim();
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`${label} 必须是相对路径。`);
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) {
    throw new Error(`${label} 不能包含上级目录。`);
  }
  return parts.join("/");
}

function assertInside(root: string, target: string) {
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("插件路径不能指向安装目录外部。");
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse((await readFile(filePath, "utf8")).replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

const CLI_PACKAGE_LINES = new Set(["v1", "v2"]);

/**
 * 旧版插件（未声明 packages）的内置包映射。
 *
 * OpenCode 1.x/2.x 使用不同 npm 包，但已发布的旧插件只写了 opencode-ai；
 * 没有这层兜底，旧插件用户在版本管理里选 2.x 会被装成 opencode-ai@2.x
 * （npm ETARGET）。插件升级到带 packages 的版本后以此为准。
 */
const BUILTIN_CLI_PACKAGE_FALLBACKS: Record<string, Array<{ line: "v1" | "v2"; name: string }>> = {
  opencode: [
    { line: "v2", name: "@opencode/cli" },
    { line: "v1", name: "opencode-ai" },
  ],
};

function resolveCliPackages(
  descriptor: Pick<AgentDescriptor, "packages" | "packageName"> & { id?: string },
) {
  if (descriptor.packages && descriptor.packages.length > 0) return descriptor.packages;
  const fallback = descriptor.id ? BUILTIN_CLI_PACKAGE_FALLBACKS[descriptor.id] : undefined;
  if (fallback) return fallback;
  return descriptor.packageName ? [{ line: "v1" as const, name: descriptor.packageName }] : [];
}


/**
 * 同一条命令可能有多个 npm 包（例如 OpenCode 1.x 是 opencode-ai、2.x 是
 * @opencode/cli）。插件可以声明 packages，更新/卸载时按已安装的主版本选包，
 * 否则「更新」会把 2.x 静默装回 1.x。
 */
function normalizeCliPackages(value: unknown, fallbackPackageName?: string) {
  const packages = Array.isArray(value)
    ? value.flatMap((raw) => {
      const record = isRecord(raw) ? raw : {};
      const line = asString(record.line).trim().toLowerCase();
      const name = asString(record.name).trim();
      if (!name || !CLI_PACKAGE_LINES.has(line)) return [];
      const label = asString(record.label).trim();
      return [{ line: line as "v1" | "v2", name, ...(label ? { label } : {}) }];
    })
    : [];
  if (packages.length > 0) return packages;
  if (!fallbackPackageName) return undefined;
  return [{ line: "v1" as const, name: fallbackPackageName }];
}

/**
 * 插件可声明的「工具自带升级入口」（如 `opencode upgrade`）。
 * 系统级 npm（prefix 为 /usr，root 所有）或命令行本身不是 npm 装的时，
 * `npm install -g` 必然 EACCES；有自带升级入口就直接改道，
 * 否则用户只会看到一句无法行动的权限错误。
 */
function normalizeCliSelfUpgrade(value: unknown): AgentCliSelfUpgrade | undefined {
  if (!isRecord(value)) return undefined;
  const args = Array.isArray(value.args)
    ? value.args.map((entry) => asString(entry)).filter(Boolean)
    : [];
  if (args.length === 0) return undefined;
  const methodArgs = Array.isArray(value.methodArgs)
    ? value.methodArgs.map((entry) => asString(entry)).filter(Boolean)
    : [];
  const majorFlag = asString(value.majorFlag);
  return {
    args,
    ...(methodArgs.length > 0 ? { methodArgs } : {}),
    ...(majorFlag ? { majorFlag } : {}),
    ...(value.supportsTarget === true ? { supportsTarget: true } : {}),
  };
}

/** npm 全局安装被目录权限拒绕的错误特征（EACCES / EPERM）。 */
export function isNpmPermissionError(message: string): boolean {
  return /EACCES|EPERM|errno:?\s*-1[34]\b|permission denied/i.test(String(message || ""));
}

/**
 * 拼出工具自带升级命令的参数。
 * - 跳大版本（1.x → 2.x）且有 majorFlag 时用开关，比如 opencode 靠 `--major`
 *   才会把 1.x 移除；
 * - 否则在支持 target 时把具体版本交给工具自己处理。
 */
export function buildSelfUpgradeArgs(
  descriptor: Pick<AgentDescriptor, "selfUpgrade">,
  currentVersion?: string,
  requestedVersion?: string,
): string[] | undefined {
  const selfUpgrade = descriptor.selfUpgrade;
  if (!selfUpgrade) return undefined;
  const args = [...selfUpgrade.args, ...(selfUpgrade.methodArgs || [])];
  const currentMajor = parseMajorVersion(currentVersion);
  const targetMajor = parseMajorVersion(requestedVersion);
  if (currentMajor !== null && targetMajor !== null && targetMajor > currentMajor && selfUpgrade.majorFlag) {
    args.push(selfUpgrade.majorFlag);
    return args;
  }
  const version = String(requestedVersion || "").trim();
  if (version && version !== "latest" && selfUpgrade.supportsTarget) args.push(version);
  return args;
}

function parseMajorVersion(version?: string): number | null {
  const match = String(version || "").trim().match(/v?(\d+)/);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : null;
}

/** 按版本主号选择对应的 npm 包；版本未知时用第一条（通常是默认线）。 */
export function getCliPackageForVersion(
  descriptor: Pick<AgentDescriptor, "packages" | "packageName"> & { id?: string },
  version?: string,
) {
  const packages = resolveCliPackages(descriptor);
  if (packages.length === 0) return undefined;
  const major = parseMajorVersion(version);
  if (major !== null) {
    const matched = packages.find((entry) => entry.line === `v${major}`);
    if (matched) return matched;
    // 未知的大版本线：用最高的一条，避免把新版本装回旧包。
    return packages[packages.length - 1];
  }
  return packages[0];
}

/**
 * 插件宿主里的 getStatus/update 会自己拼一份 descriptor，通常只带
 * id/name/command/packageName，manifest 里声明的 `packages` 和 `selfUpgrade`
 * 不会自动跟过来。host 端必须以 registry 加载的完整 descriptor 为准，
 * 否则 OpenCode 会退回 `npm install -g`，在 /usr 属于 root 的系统上直接 EACCES。
 */
export function mergeHostCliDescriptor(
  known: AgentDescriptor | undefined,
  incoming: AgentDescriptor,
): AgentDescriptor {
  if (!known) return incoming;
  return {
    ...known,
    id: incoming.id || known.id,
    name: incoming.name || known.name,
    source: incoming.source || known.source,
    removable: typeof incoming.removable === "boolean" ? incoming.removable : known.removable,
    installedPath: incoming.installedPath || known.installedPath,
    command: incoming.command || known.command,
    packageName: incoming.packageName || known.packageName,
    packages: incoming.packages?.length ? incoming.packages : known.packages,
    selfUpgrade: incoming.selfUpgrade || known.selfUpgrade,
  };
}

function descriptorFromManifest(
  manifest: RawAgentPluginManifest,
  source: AgentDescriptor["source"],
  installedPath?: string,
  allowLegacySchema = false
): AgentDescriptor {
  const legacySchema = manifest.schemaVersion === 2;
  if (manifest.schemaVersion !== 3 && !(allowLegacySchema && legacySchema)) {
    throw new Error("插件 schemaVersion 必须为 3。");
  }
  const id = asString(manifest.id);
  const name = asString(manifest.name);
  const version = asString(manifest.version);
  const minHppVersion = asString(manifest.minHppVersion) || (legacySchema ? "0.0.0-0" : "");
  const entry = asString(manifest.entry);
  if (!id) throw new Error("插件缺少 id。");
  if (!name) throw new Error(`插件 ${id} 缺少 name。`);
  if (!version) throw new Error(`插件 ${id} 缺少 version。`);
  if (!isValidVersion(version)) throw new Error(`插件 ${id} 的 version 无效：${version || "空"}。`);
  if (!minHppVersion) throw new Error(`插件 ${id} 缺少 minHppVersion。`);
  if (!isValidVersion(minHppVersion)) {
    throw new Error(`插件 ${id} 的 minHppVersion 无效：${minHppVersion}。`);
  }
  if (!entry) throw new Error(`插件 ${id} 缺少 entry。`);
  ensureAgentId(id);
  ensureRelativePath(entry, "entry");

  const currentHppVersion = app.getVersion();
  if (!isValidVersion(currentHppVersion)) throw new Error(`当前 Hpp 版本号无效：${currentHppVersion}。`);
  if (!meetsMinimumVersion(currentHppVersion, minHppVersion)) {
    throw new Error(`插件 ${name} 需要 Hpp v${minHppVersion} 或更高版本，当前为 v${currentHppVersion}。`);
  }

  const description = asString(manifest.description);
  const runtime = manifest.runtime === "cli" || manifest.runtime === "sdk" ? manifest.runtime : "plugin";
  const command = asString(manifest.command) || undefined;
  const packageName = asString(manifest.packageName) || undefined;
  const packages = normalizeCliPackages(manifest.packages, packageName);
  const selfUpgrade = normalizeCliSelfUpgrade(manifest.selfUpgrade);
  const capabilities = normalizeCapabilities(manifest.capabilities);
  const order = typeof manifest.order === "number" && Number.isFinite(manifest.order) ? manifest.order : 1000;

  return {
    id,
    name,
    desc: description,
    description,
    version,
    minHppVersion,
    runtime,
    command,
    packageName,
    packages,
    selfUpgrade,
    order,
    capabilities,
    source,
    removable: source === "plugin",
    installedPath,
    installHint: asString(manifest.installHint) || (command ? `请安装或配置 ${command}` : source === "plugin" ? "请检查插件安装目录" : undefined),
    updateCommand: asString(manifest.updateCommand) || (packageName ? `npm install -g ${packageName}@latest` : undefined),
    shortName: asString(manifest.shortName) || id.slice(0, 2).toUpperCase(),
  };
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeout?: number } = {}
): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const env = getCommandEnv();
    const invocation = getExecFileInvocation(command, args, env);
    execFile(
      invocation.command,
      invocation.args,
      {
        cwd: options.cwd,
        env,
        encoding: "utf8",
        timeout: options.timeout ?? 15000,
        maxBuffer: 1024 * 1024 * 4,
      },
      (error, stdout, stderr) => {
        if (error) {
          const commandError = error as CommandError;
          commandError.stdout = stdout;
          commandError.stderr = stderr;
          commandError.timeoutMs = options.timeout ?? 15000;
          reject(commandError);
          return;
        }
        resolvePromise({ stdout, stderr });
      }
    );
  });
}

function runNpmCommand(args: string[], options: { cwd?: string; timeout?: number } = {}): Promise<CommandResult> {
  const env = getCommandEnv();
  const invocation = getNpmInvocation(args, env);
  if (!invocation) return Promise.reject(new Error("未找到可用的 npm CLI，请重新安装 Node.js"));
  return runCommand(invocation.command, invocation.args, options);
}

/** 读取 npm 全局前缀；读不到时返回 undefined（调用方按“可写”处理，保持旧行为）。 */
async function getNpmGlobalPrefix(): Promise<string | undefined> {
  try {
    const result = await runNpmCommand(["config", "get", "prefix"], { timeout: 15000 });
    return result.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** npm 全局包目录：POSIX 是 <prefix>/lib/node_modules，Windows 是 <prefix>/node_modules。 */
function npmGlobalModulesDir(prefix: string): string {
  return process.platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
}

function isDirectoryWritable(dir: string): boolean {
  try {
    accessSync(existsSync(dir) ? dir : dirname(dir), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 用工具自带的升级命令更新（如 `opencode upgrade --major`）。
 * 走这条路径时不碰 npm：系统级 npm 前缀、用独立安装器装的旧版本都不会干扰。
 */
/**
 * 识别自带升级命令“退出码为 0 但实际失败”的输出。
 * 比如 `opencode upgrade` 下载失败时仍以 0 退出，只在输出里写
 * "Upgrade failed for curl (exit code 92)"；不检查就会误报更新成功。
 */
export function looksLikeUpgradeFailure(output: string): boolean {
  const text = String(output || "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  return /upgrade failed|failed for (curl|npm|pnpm|bun|brew|choco|scoop)\b|installation failed/i.test(text);
}

/** 从升级输出里抽出可读的失败原因（去掉 spinner、限行数）。 */
export function summarizeUpgradeFailure(output: string, limit = 4): string {
  const text = String(output || "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  const lines = text
    .split(/[\r\n│●└┌]+/)
    .map((line) => line.trim())
    .filter((line) => line && /fail|error|denied|timed? ?out|exit code/i.test(line));
  return lines.slice(0, limit).join("\n");
}

async function runCliSelfUpgrade(
  descriptor: AgentDescriptor,
  currentVersion: string | undefined,
  requestedVersion: string,
): Promise<{ success: boolean; status?: AgentPackageStatus; error?: string }> {
  const args = buildSelfUpgradeArgs(descriptor, currentVersion, requestedVersion);
  if (!args || !descriptor.command) {
    return {
      success: false,
      error: `${descriptor.name} 未声明可以使用的自带升级命令`,
      status: await getCliAgentStatus(descriptor),
    };
  }
  try {
    const result = await runCommand(descriptor.command, args, { timeout: CLI_INSTALL_TIMEOUT_MS });
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    // 退出码 0 不代表真的成功（opencode 下载失败也是 0），必须看输出。
    if (looksLikeUpgradeFailure(output)) {
      const detail = summarizeUpgradeFailure(output);
      return {
        success: false,
        error: `${descriptor.name} 升级命令报告失败${detail ? `：\n${detail}` : "。"}`
          + `\n可在终端手动执行：${descriptor.command} ${args.join(" ")}`,
        status: await getCliAgentStatus(descriptor),
      };
    }
    return { success: true, status: await getCliAgentStatus(descriptor) };
  } catch (err) {
    return {
      success: false,
      error: `${descriptor.name} 自带升级命令执行失败：${formatError(err)}\n`
        + `可在终端手动执行：${descriptor.command} ${args.join(" ")}`,
      status: await getCliAgentStatus(descriptor),
    };
  }
}

async function terminateOrphanedWindowsCliProcesses(command: string): Promise<number> {
  if (process.platform !== "win32") return 0;
  const commandName = basename(command).replace(/\.(?:cmd|bat|com|exe)$/i, "");
  if (!/^[a-zA-Z0-9._-]+$/.test(commandName)) return 0;
  const powershell = join(
    getWindowsSystemRoot(),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!existsSync(powershell)) return 0;

  const script = [
    "& {",
    "param([string]$TargetName)",
    "$all = @(Get-CimInstance Win32_Process -ErrorAction Stop)",
    "$byId = @{}",
    "foreach ($item in $all) { $byId[[string]$item.ProcessId] = $item }",
    "$stale = @($all | Where-Object {",
    "  if ($_.Name -ine $TargetName) { return $false }",
    "  $parent = $byId[[string]$_.ParentProcessId]",
    "  return $null -eq $parent -or $parent.CreationDate -gt $_.CreationDate",
    "})",
    "foreach ($item in $stale) { Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue }",
    "foreach ($item in $stale) { Wait-Process -Id $item.ProcessId -Timeout 5 -ErrorAction SilentlyContinue }",
    "[pscustomobject]@{ count = $stale.Count; ids = @($stale.ProcessId) } | ConvertTo-Json -Compress",
    "}",
  ].join("\n");

  try {
    const result = await runCommand(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script, `${commandName}.exe`],
      { timeout: 15000 },
    );
    const output = result.stdout.trim();
    if (!output) return 0;
    const parsed = JSON.parse(output) as { count?: unknown; ids?: unknown };
    const count = typeof parsed.count === "number" ? parsed.count : 0;
    if (count > 0) {
      console.info(`[agent-runtime] Removed ${count} orphaned ${commandName} process(es).`);
    }
    return count;
  } catch (error) {
    console.warn(`[agent-runtime] Failed to inspect orphaned ${commandName} processes:`, formatError(error));
    return 0;
  }
}

function parseVersion(version: string): number[] {
  return version
    .replace(/^v/, "")
    .split("-")[0]
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function formatError(error: unknown): string {
  const err = error as CommandError;
  if (err.killed) {
    return `更新命令执行超过 ${Math.ceil((err.timeoutMs || 0) / 1000)} 秒，已终止。`;
  }
  const output = (err.stderr || err.stdout || "").trim();
  if (output) {
    const lines = output.split(/\r?\n/).filter(Boolean);
    if (lines.length <= 8) return lines.join("\n");
    return [...lines.slice(0, 6), "...", ...lines.slice(-2)].join("\n");
  }
  const code = err.code !== undefined ? `（错误码 ${String(err.code)}）` : "";
  return `${err.message || String(error)}${code}`.trim();
}

function extractVersion(output: string): string | undefined {
  return output.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1];
}

async function commandExists(command: string): Promise<boolean> {
  return commandExistsOnPath(command, { excludeNodeModules: true });
}

async function getCommandVersion(command: string): Promise<{ version?: string; error?: string }> {
  const candidates = findCommandsOnPath(command);
  const commandsToTry = candidates.length > 0 ? candidates : [command];
  let lastError: string | undefined;

  for (const candidate of commandsToTry) {
    try {
      const { stdout, stderr } = await runCommand(candidate, ["--version"], { timeout: 5000 });
      const output = `${stdout}\n${stderr}`;
      const version = extractVersion(output);
      if (version) return { version };
      lastError = `无法解析版本输出：${output.trim().split(/\r?\n/).slice(-1)[0] || "(empty)"}`;
    } catch (err) {
      lastError = formatError(err);
    }
  }

  return { error: lastError };
}

async function getNodeRuntimeStatus(): Promise<{ nodeVersion?: string; nodeOk: boolean; error?: string }> {
  if (!(await commandExists("node"))) {
    return { nodeOk: false, error: "未检测到 Node.js，请先安装 Node.js 后再安装 Agent" };
  }
  const versionResult = await getCommandVersion("node");
  return {
    nodeVersion: versionResult.version,
    nodeOk: !!versionResult.version,
    error: versionResult.version ? undefined : `无法检测 Node.js 版本：${versionResult.error || "未知错误"}`,
  };
}

async function getCliAgentStatus(descriptor: AgentDescriptor): Promise<AgentPackageStatus> {
  const command = descriptor.command || descriptor.id;
  const installed = await commandExists(command);
  const nodeStatus = await getNodeRuntimeStatus();
  const npmAvailable = await commandExists("npm");
  // 声明了自带升级入口的 CLI 不依赖 npm/node，只要能跑命令就能自我升级。
  const canSelfUpgrade = !!descriptor.selfUpgrade && !!descriptor.command;
  const canInstall = npmAvailable && nodeStatus.nodeOk;
  if (!installed) {
    return {
      installed: false,
      updateAvailable: false,
      canUpdate: canSelfUpgrade || canInstall,
      nodeVersion: nodeStatus.nodeVersion,
      nodeOk: nodeStatus.nodeOk,
      error: canSelfUpgrade
        ? undefined
        : nodeStatus.error || (npmAvailable ? undefined : "未检测到 npm，请重新安装包含 npm 的 Node.js"),
      source: descriptor.source,
      installedPath: descriptor.installedPath,
      removable: descriptor.removable,
    };
  }

  const versionResult = await getCommandVersion(command);
  const executableReady = !!versionResult.version;
  const currentVersion = versionResult.version;
  let latestVersion: string | undefined;
  let error = !executableReady
    ? `${descriptor.name} 命令无法执行，请点击安装进行修复。${versionResult.error ? `\n${versionResult.error}` : ""}`
    : undefined;

  if (descriptor.packageName || descriptor.packages?.length) {
    try {
      // 1.x/2.x 是不同 npm 包：按已安装版本选包查最新，否则装了 2.x 也会
      // 拿 1.x 的 latest 去比较，更新时还会把 2.x 装回 1.x。
      const currentPackage = getCliPackageForVersion(descriptor, currentVersion);
      latestVersion = await getLatestNpmPackageVersion(currentPackage?.name || descriptor.packageName!);
    } catch (err) {
      const latestVersionError = `无法检查 ${descriptor.name} 最新版本：${formatError(err)}`;
      error = error ? `${error}\n${latestVersionError}` : latestVersionError;
    }
  }

  const updateAvailable = !!(
    executableReady &&
    currentVersion &&
    latestVersion &&
    compareVersions(currentVersion, latestVersion) < 0
  );

  return {
    installed: executableReady,
    currentVersion,
    latestVersion,
    updateAvailable,
    canUpdate: canSelfUpgrade || (!!(descriptor.packageName || descriptor.packages?.length) && canInstall),
    nodeVersion: nodeStatus.nodeVersion,
    nodeOk: nodeStatus.nodeOk,
    source: descriptor.source,
    installedPath: descriptor.installedPath,
    removable: descriptor.removable,
    error,
  };
}

async function updateCliAgent(descriptor: AgentDescriptor, versionSpec?: string): Promise<{ success: boolean; status?: AgentPackageStatus; error?: string }> {
  const canSelfUpgrade = !!descriptor.selfUpgrade && !!descriptor.command;
  if (!canSelfUpgrade && !descriptor.packageName && !descriptor.packages?.length) {
    return { success: false, error: `${descriptor.name} 不支持自动更新`, status: await getCliAgentStatus(descriptor) };
  }
  const requestedVersion = normalizeVersionSpec(versionSpec) || "latest";
  const nodeStatus = await getNodeRuntimeStatus();
  const npmAvailable = await commandExists("npm");

  // 自带升级优先：不写 npm 全局目录，也不受「命令行是独立安装器装的、
  // npm 装一份到 /usr 也压根不在 PATH 上」影响。失败才退回 npm。
  let selfUpgradeError: string | undefined;
  if (canSelfUpgrade) {
    const currentStatus = await getCliAgentStatus(descriptor);
    const selfResult = await runCliSelfUpgrade(descriptor, currentStatus.currentVersion, requestedVersion);
    if (selfResult.success) return selfResult;
    selfUpgradeError = selfResult.error;
  }

  // 系统级 npm（Arch/Debian 默认 prefix=/usr，root 所有）下 `npm install -g`
  // 必然 EACCES。没有自带升级入口时直接给可执行的提示，不要把 EACCES 丢给用户。
  const npmPrefix = npmAvailable ? await getNpmGlobalPrefix() : undefined;
  const npmWritable = npmPrefix ? isDirectoryWritable(npmGlobalModulesDir(npmPrefix)) : true;
  if (!nodeStatus.nodeOk) {
    return {
      success: false,
      error: selfUpgradeError || nodeStatus.error || "未检测到可用的 Node.js",
      status: await getCliAgentStatus(descriptor),
    };
  }
  if (!npmAvailable) {
    return {
      success: false,
      error: selfUpgradeError || "未找到 npm，无法自动更新 CLI agent",
      status: await getCliAgentStatus(descriptor),
    };
  }
  if (!npmWritable && npmPrefix) {
    const fallbackPackage = getCliPackageForVersion(descriptor, requestedVersion)?.name || descriptor.packageName;
    return {
      success: false,
      error: selfUpgradeError || `${descriptor.name} 无法通过 npm 更新：npm 全局目录 ${npmGlobalModulesDir(npmPrefix)} 当前用户不可写（属于 root）。`
        + `\n可把 npm 前缀改到用户目录后重试：npm config set prefix ~/.npm-global`
        + (fallbackPackage ? `\n或直接用系统包管理器安装 ${fallbackPackage}。` : ""),
      status: await getCliAgentStatus(descriptor),
    };
  }

  try {
    const currentStatus = await getCliAgentStatus(descriptor);
    if (!normalizeVersionSpec(versionSpec) &&
      currentStatus.installed &&
      currentStatus.currentVersion &&
      currentStatus.latestVersion &&
      compareVersions(currentStatus.currentVersion, currentStatus.latestVersion) >= 0
    ) {
      return { success: true, status: currentStatus };
    }

    await terminateOrphanedWindowsCliProcesses(descriptor.command || descriptor.id);
    // 显式选版本时按该版本的主号选包（2.x → @opencode/cli，1.x → opencode-ai）；
    // 未指定版本时跟随当前已安装的主版本。
    const targetPackage = getCliPackageForVersion(
      descriptor,
      requestedVersion === "latest" ? currentStatus.currentVersion : requestedVersion,
    );
    const packageName = targetPackage?.name || descriptor.packageName!;
    // 1.x / 2.x 是不同 npm 包但都提供 opencode 命令，npm 不会覆盖已存在的
    // bin shim（EEXIST）。跨包线切换时先卸载当前包，官方迁移文档也是这个顺序。
    const currentPackage = getCliPackageForVersion(descriptor, currentStatus.currentVersion);
    if (currentStatus.installed && currentPackage?.name && currentPackage.name !== packageName) {
      await runNpmCommand(["uninstall", "-g", currentPackage.name], { timeout: 180000 });
    }
    await runNpmCommand(
      ["install", "-g", `${packageName}@${requestedVersion}`, "--no-audit", "--no-fund", "--loglevel=error"],
      { timeout: CLI_INSTALL_TIMEOUT_MS },
    );
    return { success: true, status: await getCliAgentStatus(descriptor) };
  } catch (err) {
    const rawMessage = formatError(err);
    const statusForError = await getCliAgentStatus(descriptor);
    const failedPackageName = getCliPackageForVersion(
      descriptor,
      requestedVersion === "latest" ? statusForError.currentVersion : requestedVersion,
    )?.name || descriptor.packageName || "";
    // npm ETARGET 表示目标版本不在所选包里。最常见的原因是插件还没声明新版本线
    // 的包（OpenCode 2.x 在 @opencode/cli，而旧插件只知道 opencode-ai），
    // 直接抛 npm 原始报错用户看不懂要做什么。
    const commandError = err as CommandError;
    const timedOut = commandError?.killed === true
      || commandError?.signal === "SIGTERM"
      || /timed?\s*out|ETIMEDOUT/i.test(rawMessage);
    if (timedOut) {
      return {
        success: false,
        error: `${descriptor.name} 安装 ${requestedVersion} 超时（${Math.round(CLI_INSTALL_TIMEOUT_MS / 60000)} 分钟未完成）。`
          + `OpenCode 2.x 的 npm 包解压后约 200MB，网络慢时首次安装可能超过 10 分钟。`
          + `可以重试（已下载的部分会走 npm 缓存加速），或手动执行：`
          + `npm install -g ${failedPackageName}@${requestedVersion}`
          + `；国内网络可先把镜像切到 https://registry.npmmirror.com 再重试。`,
        status: statusForError,
      };
    }
    if (/EEXIST/i.test(rawMessage) && /opencode/i.test(rawMessage)) {
      return {
        success: false,
        error: `${descriptor.name} 安装 ${failedPackageName}@${requestedVersion} 失败：已存在的 opencode 命令挡住了覆盖。`
          + `请先卸载当前的 OpenCode 包（npm uninstall -g ${descriptor.packageName || "opencode-ai"} 或 @opencode/cli），再重试安装。`,
        status: statusForError,
      };
    }
    if (/EACCES|EPERM/i.test(rawMessage) && descriptor.selfUpgrade && descriptor.command) {
      // 预检失败或者 npm 自己报权限错误：退回工具自带升级命令。
      const fallback = await runCliSelfUpgrade(descriptor, statusForError.currentVersion, requestedVersion);
      if (fallback.success) return fallback;
      return { ...fallback, error: `${fallback.error || ""}\n（npm 原始报错：${rawMessage}）`.trim() };
    }
    if (/ETARGET|No matching version found for /i.test(rawMessage)) {
      const packageList = (descriptor.packages?.length
        ? descriptor.packages.map((entry) => entry.name)
        : [descriptor.packageName].filter(Boolean) as string[]
      ).join(" / ");
      const hint = requestedVersion === "latest"
        ? "该 npm 包没有可用的 latest 版本。"
        : `要安装 ${requestedVersion}，需要它在某个已声明的 npm 包里；当前插件声明的包：${packageList || "未声明"}。`
          + `如果这是新的大版本线（如 OpenCode 2.x 使用 @opencode/cli），请先在「官方插件」里更新 ${descriptor.name} 插件，再重新选择版本。`;
      return {
        success: false,
        error: `${descriptor.name} 安装 ${requestedVersion} 失败：${hint}`,
        status: statusForError,
      };
    }
    return { success: false, error: rawMessage, status: statusForError };
  }
}

function normalizeThinkingLevel(value: unknown): string | undefined {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "none") return "off";
  return normalized || undefined;
}

function getZipSafeName(entryName: string) {
  const normalized = entryName.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`ZIP 包含非法路径：${entryName}`);
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) {
    throw new Error(`ZIP 包含路径穿越条目：${entryName}`);
  }
  return normalized.endsWith("/") ? `${parts.join("/")}/` : parts.join("/");
}

function findZipManifest(zip: AdmZip): { entryName: string; prefix: string; manifest: RawAgentPluginManifest } {
  const entries = zip.getEntries().filter((entry) => !entry.isDirectory);
  const safeNames = entries.map((entry) => getZipSafeName(entry.entryName));
  const rootIndex = safeNames.findIndex((name) => name === MANIFEST_FILE);
  if (rootIndex >= 0) {
    return {
      entryName: entries[rootIndex].entryName,
      prefix: "",
      manifest: JSON.parse(entries[rootIndex].getData().toString("utf8")) as RawAgentPluginManifest,
    };
  }

  const topLevels = new Set(safeNames.map((name) => name.split("/")[0]).filter(Boolean));
  if (topLevels.size === 1) {
    const prefix = `${Array.from(topLevels)[0]}/`;
    const nestedIndex = safeNames.findIndex((name) => name === `${prefix}${MANIFEST_FILE}`);
    if (nestedIndex >= 0) {
      return {
        entryName: entries[nestedIndex].entryName,
        prefix,
        manifest: JSON.parse(entries[nestedIndex].getData().toString("utf8")) as RawAgentPluginManifest,
      };
    }
  }

  throw new Error(`ZIP 根目录缺少 ${MANIFEST_FILE}。`);
}

/**
 * 会话事件观察者签名：拿到的是发给渲染层之前的归一化事件。
 * 事件里不带 sessionId/agentId，由参数单独给出。
 */
export type AgentSessionEventListener = (
  sessionId: string,
  agentId: string,
  event: Record<string, unknown>,
) => void;

export class AgentPluginRegistry {
  private pluginRecords = new Map<string, PluginRecord>();
  private pluginProcesses = new Map<string, PluginProcessEntry>();
  private pluginProcessLocks = new Map<string, Promise<void>>();
  private blockedPluginProcesses = new Set<string>();
  private pluginProcessGeneration = 0;
  private statusCache = new Map<string, { expiresAt: number; status: AgentPackageStatus }>();
  private statusRequests = new Map<string, StatusRequestEntry>();
  private statusGeneration = 0;
  private backendCounts = new Map<string, number>();
  private hostActivityAt = new Map<string, number>();
  private hostReaper: ReturnType<typeof setInterval> | null = null;
  private loaded = false;
  private stopping = false;
  private permanentShutdown = false;
  private shutdownPromise: Promise<void> | null = null;
  private loadPromise: Promise<AgentDescriptor[]> | null = null;
  private reloadPromise: Promise<AgentDescriptor[]> | null = null;
  private reloading = false;
  /**
   * 会话事件旁路观察者。宿主用它做跨 Agent 的上下文压缩判定，
   * 与发给渲染层的事件是同一份归一化结果。
   */
  private sessionEventListeners = new Set<AgentSessionEventListener>();

  /** 注册会话事件观察者，返回取消订阅函数。 */
  onSessionEvent(listener: AgentSessionEventListener): () => void {
    this.sessionEventListeners.add(listener);
    return () => {
      this.sessionEventListeners.delete(listener);
    };
  }

  async ensureLoaded() {
    // `loaded` 在重载过程中可能仍为 true（旧目录尚未清空），不能只看它。
    // 否则会话初始化会越过正在进行的 shutdown/reload，随后在
    // getPluginProcess() 中收到 "Plugin registry is stopping."。
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }
    if (this.reloadPromise) {
      await this.reloadPromise;
      return;
    }
    if (this.loaded) return;
    // Concurrent callers at app startup (session init, catalog load, config
    // queries) must share one reload: interleaved reloads call shutdown()
    // against each other and can kill freshly spawned plugin host processes.
    this.loadPromise = this.reload().finally(() => {
      this.loadPromise = null;
    });
    await this.loadPromise;
  }

  async reload(): Promise<AgentDescriptor[]> {
    if (!this.reloadPromise) {
      this.reloading = true;
      this.reloadPromise = this.performReload().finally(() => {
        this.reloading = false;
        this.reloadPromise = null;
      });
    }
    return this.reloadPromise;
  }

  private async performReload(): Promise<AgentDescriptor[]> {
    await this.shutdown();
    this.pluginRecords.clear();
    this.invalidateStatus();
    await mkdir(getPluginInstallDir(), { recursive: true });

    const retiredDroidDir = join(getPluginInstallDir(), "droid");
    let retiredDroidManifest: RawAgentPluginManifest | undefined;
    try {
      retiredDroidManifest = await this.readManifestFromDirectory(retiredDroidDir);
    } catch {
      // 插件不存在或清单不可读时无需迁移。
    }
    const isRetiredDroidInstalled = !!retiredDroidManifest && isRetiredOfficialDroidPlugin(retiredDroidManifest);
    if (isRetiredDroidInstalled) {
      try {
        await rm(retiredDroidDir, { recursive: true, force: true });
        console.info("[agent-plugin-registry] 已清理旧版官方 Droid 插件");
      } catch (error) {
        console.warn("[agent-plugin-registry] 无法清理旧版官方 Droid 插件", getErrorMessage(error));
      }
    }

    let entries: string[] = [];
    try {
      entries = await readdir(getPluginInstallDir());
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (entry === "droid" && isRetiredDroidInstalled) continue;
      const pluginDir = join(getPluginInstallDir(), entry);
      try {
        const info = await stat(pluginDir);
        if (!info.isDirectory()) continue;
        const record = await this.readPluginRecord(pluginDir);
        this.pluginRecords.set(record.descriptor.id, record);
      } catch (error) {
        console.warn("[agent-plugin-registry] skip invalid plugin", pluginDir, getErrorMessage(error));
      }
    }

    this.loaded = true;
    this.startHostReaper();
    // performReload() 不能调用 listAgents()：listAgents() 会等待当前
    // reloadPromise，而当前 Promise 正在等待 performReload() 返回，形成自等待。
    return this.listLoadedAgents();
  }

  private async listLoadedAgents(): Promise<AgentDescriptor[]> {
    const plugins = Array.from(this.pluginRecords.values())
      .map((record) => record.descriptor)
      .sort((left, right) => {
        return left.order - right.order || left.name.localeCompare(right.name);
      });
    return Promise.all(plugins.map(async (agent) => ({
      ...agent,
      capabilities: await resolveEffectiveCapabilities(agent),
    })));
  }

  async listAgents(): Promise<AgentDescriptor[]> {
    await this.ensureLoaded();
    return this.listLoadedAgents();
  }

  async getDescriptor(agentId: string): Promise<AgentDescriptor | undefined> {
    await this.ensureLoaded();
    const plugin = this.pluginRecords.get(agentId)?.descriptor;
    if (!plugin) return undefined;
    return { ...plugin, capabilities: await resolveEffectiveCapabilities(plugin) };
  }

  async getCapabilities(agentId: string): Promise<AgentCapabilities> {
    const descriptor = await this.getDescriptor(agentId);
    return descriptor?.capabilities || { ...DEFAULT_PLUGIN_CAPABILITIES };
  }

  async isConfigurable(agentId: string): Promise<boolean> {
    const capabilities = await this.getCapabilities(agentId);
    return capabilities.configuration !== "none";
  }

  async readProviderConfig(agentId: string): Promise<unknown | undefined> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`未安装 agent 插件：${agentId}`);
    const pluginProcess = await this.getPluginProcess(record);
    if (!record.processCapabilities?.readProviderConfig) return undefined;
    return pluginProcess.call("readProviderConfig");
  }

  async writeProviderConfig(agentId: string, state: unknown): Promise<PluginActivateProviderResult> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`未安装 agent 插件：${agentId}`);
    const pluginProcess = await this.getPluginProcess(record);
    if (!record.processCapabilities?.writeProviderConfig) {
      throw new Error(`插件 ${record.descriptor.id} 声明了插件配置存储，但未导出 configProvider.write。`);
    }
    return await pluginProcess.call("writeProviderConfig", { state }) as PluginActivateProviderResult || {};
  }

  async lookupModel(agentId: string, modelId: string): Promise<unknown> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`未安装 agent 插件：${agentId}`);
    const pluginProcess = await this.getPluginProcess(record);
    if (!record.processCapabilities?.lookupModel) return undefined;
    return pluginProcess.call("lookupModel", { modelId });
  }

  async activateProvider(
    agentId: string,
    args: PluginActivateProviderArgs
  ): Promise<PluginActivateProviderResult> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`未安装 agent 插件：${agentId}`);
    if (record.descriptor.capabilities.providerActivation !== "single-active") {
      throw new Error(`${record.descriptor.name} 不支持启用单一渠道。`);
    }

    const pluginProcess = await this.getPluginProcess(record);
    if (!record.processCapabilities?.activateProvider) {
      throw new Error(`插件 ${record.descriptor.id} 声明了 single-active provider，但未导出 configProvider.activateProvider。`);
    }

    return await pluginProcess.call("activateProvider", args) as PluginActivateProviderResult || {};
  }

  /** 渠道账号登录：需要插件导出 configProvider.login。 */
  async loginProvider(agentId: string, args: unknown): Promise<unknown> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`未安装 agent 插件：${agentId}`);
    const pluginProcess = await this.getPluginProcess(record);
    if (!record.processCapabilities?.loginProvider) {
      throw new Error(`插件 ${record.descriptor.id} 未导出 configProvider.login。`);
    }
    return await pluginProcess.call("loginProvider", args);
  }

  /** 每日签到领积分：需要插件导出 configProvider.claimDailyCredit。 */
  async claimDailyCredit(agentId: string, providerId: string): Promise<unknown> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`未安装 agent 插件：${agentId}`);
    const pluginProcess = await this.getPluginProcess(record);
    if (!record.processCapabilities?.claimDailyCredit) {
      return { success: false, error: "当前 Agent 不支持签到领积分。" };
    }
    return await pluginProcess.call("claimDailyCredit", { providerId });
  }

  async getStatus(agentId: string): Promise<AgentPackageStatus> {
    if (this.stopping || this.permanentShutdown) return this.getStoppedStatus(agentId);
    const cached = this.statusCache.get(agentId);
    if (cached?.expiresAt && cached.expiresAt > Date.now()) return cached.status;
    if (cached) this.statusCache.delete(agentId);

    const generation = this.statusGeneration;
    const existingRequest = this.statusRequests.get(agentId);
    if (existingRequest?.generation === generation) return existingRequest.promise;

    let request!: Promise<AgentPackageStatus>;
    request = this.loadStatus(agentId).then((status) => {
      if (!this.stopping && !this.permanentShutdown && this.statusGeneration === generation) {
        this.statusCache.set(agentId, {
          expiresAt: Date.now() + AGENT_STATUS_CACHE_TTL_MS,
          status,
        });
      }
      return status;
    }).finally(() => {
      if (this.statusRequests.get(agentId)?.promise === request) this.statusRequests.delete(agentId);
    });
    this.statusRequests.set(agentId, { generation, promise: request });
    return request;
  }

  private async loadStatus(agentId: string): Promise<AgentPackageStatus> {
    await this.ensureLoaded();
    if (this.stopping || this.permanentShutdown) return this.getStoppedStatus(agentId);
    const record = this.pluginRecords.get(agentId);
    if (!record) {
      return {
        installed: false,
        updateAvailable: false,
        canUpdate: false,
        error: `未安装 agent 插件：${agentId}`,
      };
    }

    const pluginProcess = await this.getPluginProcess(record).catch(() => undefined);
    if (this.stopping || this.permanentShutdown) return this.getStoppedStatus(agentId);
    if (pluginProcess && record.processCapabilities?.getStatus) {
      let status: Partial<AgentPackageStatus>;
      try {
        status = await pluginProcess.call(
          "getStatus",
          undefined,
          AGENT_STATUS_REQUEST_TIMEOUT_MS,
        ) as Partial<AgentPackageStatus>;
      } catch (error) {
        if (this.stopping || this.permanentShutdown) return this.getStoppedStatus(agentId);
        throw error;
      }
      return this.normalizeManagedStatus(record, status);
    }

    if (record.descriptor.command) {
      return getCliAgentStatus(record.descriptor);
    }

    return {
      installed: true,
      currentVersion: record.descriptor.version,
      updateAvailable: false,
      canUpdate: false,
      source: "plugin",
      installedPath: record.pluginDir,
      removable: true,
    };
  }

  async getPackageVersions(agentId: string): Promise<AgentPackageVersions> {
    await this.ensureLoaded();
    const descriptor = this.pluginRecords.get(agentId)?.descriptor;
    const packages = descriptor ? resolveCliPackages(descriptor) : [];
    if (!descriptor || packages.length === 0) {
      return { packageName: "", distTags: {}, versions: [], error: "此 Agent 不支持 npm 版本管理。" };
    }
    const status = await this.getStatus(agentId).catch(() => undefined);
    const currentPackage = getCliPackageForVersion(descriptor, status?.currentVersion);
    const platform = process.platform;
    const architecture = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
    const currentPlatformVersions = new RegExp(`^\\d+\\.\\d+\\.\\d+(?:-${platform}-${architecture})?$`);
    const seen = new Set<string>();
    const versions: string[] = [];
    const distTags: Record<string, string> = {};
    let latestVersion: string | undefined;
    let lastError: unknown;
    for (const pkg of packages) {
      try {
        const info = await getNpmPackageVersionInfo(pkg.name);
        for (const version of info.versions) {
          if (!seen.has(version)) {
            seen.add(version);
            versions.push(version);
          }
        }
        for (const [tag, version] of Object.entries(info.distTags)) {
          if (!(tag in distTags)) distTags[tag] = version;
        }
        if (pkg.name === currentPackage?.name) latestVersion = info.latestVersion;
      } catch (error) {
        lastError = error;
      }
    }
    if (versions.length === 0) {
      return {
        packageName: currentPackage?.name || packages[0].name,
        distTags: {},
        versions: [],
        error: formatError(lastError),
      };
    }
    const stableVersions = versions.filter((version) => currentPlatformVersions.test(version));
    stableVersions.sort((left, right) => {
      try {
        return compareVersions(right, left);
      } catch {
        return 0;
      }
    });
    return {
      packageName: currentPackage?.name || packages[0].name,
      latestVersion: latestVersion ?? distTags.latest,
      distTags,
      versions: stableVersions,
    };
  }

  async updateAgent(agentId: string, versionSpec?: string): Promise<{ success: boolean; error?: string; status?: AgentPackageStatus }> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) return { success: false, error: `未安装 Agent 插件：${agentId}` };
    this.invalidateStatus(agentId);
    const pluginProcess = await this.getPluginProcess(record).catch(() => undefined);
    const normalizedVersion = normalizeVersionSpec(versionSpec);
    let result: { success: boolean; error?: string; status?: AgentPackageStatus };
    if (pluginProcess && record.processCapabilities?.update) {
      result = await pluginProcess.call("update", { versionSpec: normalizedVersion }) as typeof result;
    } else if (record.descriptor.command) {
      result = await updateCliAgent(record.descriptor, normalizedVersion);
    } else {
      result = { success: false, error: "此插件不支持运行时版本更新。" };
    }
    this.invalidateStatus(agentId);
    const status = result.status
      ? await this.normalizeManagedStatus(record, result.status)
      : await this.getStatus(agentId);
    return { ...result, status };
  }

  async getDefaultThinkingLevel(agentId: string): Promise<string> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) return DEFAULT_THINKING_LEVEL;
    const pluginProcess = await this.getPluginProcess(record).catch(() => undefined);
    if (pluginProcess && record.processCapabilities?.getDefaultThinkingLevel) {
      return normalizeThinkingLevel(await pluginProcess.call("getDefaultThinkingLevel"))
        || DEFAULT_THINKING_LEVEL;
    }
    return DEFAULT_THINKING_LEVEL;
  }

  async createBackend(
    agentId: string,
    sessionId: string,
    options: { window?: BrowserWindow | null; getConfigState?: () => Promise<unknown> } = {}
  ): Promise<AgentBackend> {
    await this.ensureLoaded();
    const record = this.pluginRecords.get(agentId);
    if (!record) throw new Error(`Agent 插件未安装：${agentId}`);
    this.acquireBackendSlot(agentId);
    try {
      return await this.createPluginBackend(record, sessionId, {
        ...options,
        releaseSlot: () => this.releaseBackendSlot(agentId),
      });
    } catch (error) {
      this.releaseBackendSlot(agentId);
      throw error;
    }
  }

  async inspectInstallCandidate(pluginPath: string): Promise<AgentDescriptor> {
    const sourcePath = resolve(pluginPath);
    const info = await stat(sourcePath);
    let manifest: RawAgentPluginManifest;

    if (info.isDirectory()) {
      manifest = await this.readManifestFromDirectory(sourcePath);
    } else if (info.isFile() && extname(sourcePath).toLowerCase() === ".zip") {
      manifest = findZipManifest(new AdmZip(sourcePath)).manifest;
    } else {
      throw new Error("请选择插件目录或 .zip 文件。");
    }

    return descriptorFromManifest(manifest, "plugin");
  }

  async installFromPath(pluginPath: string, options: InstallOptions = {}): Promise<AgentPluginInstallResult> {
    let stagingDir = "";
    let backupDir = "";
    let targetDir = "";
    let blockedAgentId = "";
    try {
      const sourcePath = resolve(pluginPath);
      const info = await stat(sourcePath);
      const installDir = getPluginInstallDir();
      await mkdir(installDir, { recursive: true });

      const operationId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      stagingDir = join(installDir, `.install-${operationId}`);
      let manifest: RawAgentPluginManifest;
      let descriptor: AgentDescriptor;

      if (info.isDirectory()) {
        manifest = await this.readManifestFromDirectory(sourcePath);
        descriptor = descriptorFromManifest(manifest, "plugin");
        await this.assertCanInstallDescriptor(descriptor, options);
        await rm(stagingDir, { recursive: true, force: true });
        await cp(sourcePath, stagingDir, { recursive: true });
      } else if (info.isFile() && extname(sourcePath).toLowerCase() === ".zip") {
        const zip = new AdmZip(sourcePath);
        const manifestInfo = findZipManifest(zip);
        manifest = manifestInfo.manifest;
        descriptor = descriptorFromManifest(manifest, "plugin");
        await this.assertCanInstallDescriptor(descriptor, options);
        await rm(stagingDir, { recursive: true, force: true });
        await this.extractZipToDirectory(zip, manifestInfo.prefix, stagingDir);
      } else {
        throw new Error("请选择插件目录或 .zip 文件。");
      }

        const installedRecord = await this.readPluginRecord(stagingDir, false);
      if (installedRecord.descriptor.id !== descriptor.id) {
        throw new Error("插件安装校验失败：复制后的 manifest ID 不一致。");
      }

      targetDir = join(installDir, descriptor.id);
      const replaced = this.pluginRecords.has(descriptor.id) || existsSync(targetDir);
      blockedAgentId = descriptor.id;
      this.blockPluginProcess(blockedAgentId);
      this.invalidateStatus(blockedAgentId);
      await this.releasePluginProcess(blockedAgentId);
      if (existsSync(targetDir)) {
        backupDir = join(installDir, `.backup-${descriptor.id}-${operationId}`);
        await rename(targetDir, backupDir);
      }
      try {
        await rename(stagingDir, targetDir);
        stagingDir = "";
      } catch (error) {
        if (backupDir && existsSync(backupDir) && !existsSync(targetDir)) {
          await rename(backupDir, targetDir).catch(() => undefined);
          backupDir = "";
        }
        throw error;
      }

      const finalRecord = await this.readPluginRecord(targetDir, false);
      this.pluginRecords.set(finalRecord.descriptor.id, finalRecord);
      if (backupDir) {
        await rm(backupDir, { recursive: true, force: true });
        backupDir = "";
      }
      this.loaded = true;
      return {
        success: true,
        agent: finalRecord.descriptor,
        agents: await this.listAgents(),
        installedPath: targetDir,
        replaced,
      };
    } catch (error) {
      return { success: false, error: getErrorMessage(error), agents: await this.listAgents().catch(() => []) };
    } finally {
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (backupDir && targetDir && !existsSync(targetDir) && existsSync(backupDir)) {
        await rename(backupDir, targetDir).catch(() => undefined);
      }
      if (backupDir && existsSync(backupDir) && existsSync(targetDir)) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (blockedAgentId) this.unblockPluginProcess(blockedAgentId);
    }
  }

  async removePlugin(agentId: string, removeRuntime = false): Promise<AgentPluginInstallResult> {
    let processBlocked = false;
    try {
      await this.ensureLoaded();
      const record = this.pluginRecords.get(agentId);
      if (!record) {
        return { success: false, error: `未安装 agent 插件：${agentId}`, agents: await this.listAgents() };
      }

      if (removeRuntime) {
        const pluginProcess = await this.getPluginProcess(record).catch(() => undefined);
        if (pluginProcess && record.processCapabilities?.uninstall) {
          const result = await pluginProcess.call("uninstall") as { success?: boolean; error?: string } | undefined;
          if (result?.success !== true) {
            return { success: false, error: result?.error || `${record.descriptor.name} 运行时卸载失败`, agents: await this.listAgents() };
          }
        } else if (record.descriptor.packageName || record.descriptor.packages?.length) {
          if (!(await commandExists("npm"))) {
            return { success: false, error: "未找到 npm，无法卸载本地 Agent", agents: await this.listAgents() };
          }
          // 同一个命令可能对应多个 npm 包（OpenCode 1.x/2.x），全部卸载，
          // 否则用户装过两条线时会残留另一个包继续占用 opencode 命令。
          const packages = resolveCliPackages(record.descriptor);
          const status = await this.getStatus(agentId).catch(() => undefined);
          const currentPackage = getCliPackageForVersion(record.descriptor, status?.currentVersion);
          const ordered = [...packages].sort((left, right) => (
            left.name === currentPackage?.name ? -1 : right.name === currentPackage?.name ? 1 : 0
          ));
          for (const pkg of ordered) {
            try {
              await runNpmCommand(["uninstall", "-g", pkg.name], { timeout: 180000 });
            } catch (error) {
              if (pkg.name === currentPackage?.name) {
                return { success: false, error: formatError(error), agents: await this.listAgents() };
              }
            }
          }
        }
      }

      this.invalidateStatus(agentId);
      this.blockPluginProcess(agentId);
      processBlocked = true;
      await this.releasePluginProcess(agentId);
      record.process = undefined;
      record.processCapabilities = undefined;
      await rm(record.pluginDir, { recursive: true, force: true });
      this.pluginRecords.delete(agentId);
      return { success: true, agents: await this.listAgents() };
    } catch (error) {
      return { success: false, error: getErrorMessage(error), agents: await this.listAgents().catch(() => []) };
    } finally {
      if (processBlocked) this.unblockPluginProcess(agentId);
    }
  }

  async shutdown(permanent = false): Promise<void> {
    if (permanent) this.permanentShutdown = true;
    this.stopHostReaper();
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    this.pluginProcessGeneration += 1;
    this.invalidateStatus();
    const records = Array.from(this.pluginRecords.values());
    const processes = new Set<AgentPluginProcess>([
      ...this.pluginProcesses.values().map((entry) => entry.process),
      ...records.flatMap((record) => record.process ? [record.process] : []),
    ]);
    this.pluginProcesses.clear();
    this.shutdownPromise = Promise.allSettled(Array.from(processes, (process) => process.shutdown()))
      .then(() => {
        for (const record of records) {
          record.process = undefined;
          record.processCapabilities = undefined;
        }
      })
      .finally(() => {
        if (!this.permanentShutdown) this.stopping = false;
        this.shutdownPromise = null;
      });
    return this.shutdownPromise;
  }

  private getStoppedStatus(agentId: string): AgentPackageStatus {
    const record = this.pluginRecords.get(agentId);
    if (!record) {
      return {
        installed: false,
        updateAvailable: false,
        canUpdate: false,
        error: `未安装 agent 插件：${agentId}`,
      };
    }
    return {
      installed: true,
      currentVersion: record.descriptor.version,
      updateAvailable: false,
      canUpdate: false,
      source: "plugin",
      installedPath: record.pluginDir,
      removable: true,
    };
  }

  private async assertCanInstallDescriptor(descriptor: AgentDescriptor, options: InstallOptions) {
    await this.ensureLoaded();
    if (options.expectedAgentId && descriptor.id !== options.expectedAgentId) {
      throw new Error(`插件 ID 与预期不匹配：期望 ${options.expectedAgentId}，实际 ${descriptor.id}。`);
    }
    if (this.pluginRecords.has(descriptor.id) && options.canReplace) {
      const allowed = await options.canReplace(descriptor.id);
      if (!allowed) {
        throw new Error(`Agent ${descriptor.id} 仍有会话在运行，请先关闭相关会话后再更新插件。`);
      }
    }
  }

  private async readManifestFromDirectory(pluginDir: string): Promise<RawAgentPluginManifest> {
    const manifestPath = join(pluginDir, MANIFEST_FILE);
    const manifest = await readJsonFile<RawAgentPluginManifest>(manifestPath);
    if (!manifest) throw new Error(`插件缺少有效的 ${MANIFEST_FILE}。`);
    return manifest;
  }

  private async readPluginRecord(pluginDir: string, allowLegacySchema = true): Promise<PluginRecord> {
    const manifest = await this.readManifestFromDirectory(pluginDir);
    const descriptor = descriptorFromManifest(manifest, "plugin", pluginDir, allowLegacySchema);
    const entry = ensureRelativePath(manifest.entry, "entry");
    const entryPath = resolve(pluginDir, entry.split("/").join(sep));
    assertInside(pluginDir, entryPath);
    const entryInfo = await stat(entryPath).catch(() => null);
    if (!entryInfo?.isFile()) throw new Error(`插件 ${descriptor.id} 的 entry 文件不存在。`);
    return { descriptor, pluginDir, entryPath };
  }

  private async extractZipToDirectory(zip: AdmZip, prefix: string, targetDir: string) {
    await mkdir(targetDir, { recursive: true });
    for (const entry of zip.getEntries()) {
      const safeName = getZipSafeName(entry.entryName);
      if (prefix && !safeName.startsWith(prefix)) continue;
      const relativeName = prefix ? safeName.slice(prefix.length) : safeName;
      if (!relativeName) continue;
      const normalizedRelative = ensureRelativePath(relativeName, "ZIP 条目");
      const targetPath = resolve(targetDir, normalizedRelative.split("/").join(sep));
      assertInside(targetDir, targetPath);
      if (entry.isDirectory) {
        await mkdir(targetPath, { recursive: true });
      } else {
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, entry.getData());
      }
    }
  }

  private createHostApi(): AgentHostApi {
    // 插件代码只传最小 descriptor；packages/selfUpgrade 这类 CLI 元数据
    // 必须回到 registry 的 manifest descriptor 上补齐，否则自带升级不生效。
    const resolveDescriptor = (incoming: AgentDescriptor) => {
      const known = incoming?.id ? this.pluginRecords.get(incoming.id)?.descriptor : undefined;
      return mergeHostCliDescriptor(known, incoming);
    };
    return {
      getCliAgentStatus: (descriptor) => getCliAgentStatus(resolveDescriptor(descriptor)),
      updateCliAgent: (descriptor, versionSpec) => updateCliAgent(resolveDescriptor(descriptor), versionSpec),
      openExternal: async (url) => {
        const value = String(url || "").trim();
        // 只允许 http(s)：避免插件借这个口子打开本地文件或自定义协议。
        if (!/^https?:\/\//i.test(value)) return { success: false, error: "只允许打开 http(s) 链接。" };
        try {
          await shell.openExternal(value);
          return { success: true };
        } catch (error) {
          return { success: false, error: getErrorMessage(error) };
        }
      },
    };
  }

  private async normalizeManagedStatus(
    record: PluginRecord,
    status: Partial<AgentPackageStatus>,
  ): Promise<AgentPackageStatus> {
    return {
      ...status,
      installed: status.installed !== false,
      updateAvailable: status.updateAvailable === true,
      canUpdate: status.canUpdate === true,
      currentVersion: status.currentVersion || record.descriptor.version,
      source: status.source || "plugin",
      installedPath: status.installedPath || record.pluginDir,
      removable: status.removable !== false,
    };
  }

  private blockPluginProcess(agentId: string): void {
    this.pluginProcessGeneration += 1;
    this.blockedPluginProcesses.add(agentId);
  }

  private unblockPluginProcess(agentId: string): void {
    this.blockedPluginProcesses.delete(agentId);
  }

  private invalidateStatus(agentId?: string): void {
    this.statusGeneration += 1;
    if (agentId) {
      this.statusCache.delete(agentId);
      this.statusRequests.delete(agentId);
      return;
    }
    this.statusCache.clear();
    this.statusRequests.clear();
  }

  private async withPluginProcessLock<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.pluginProcessLocks.get(agentId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.pluginProcessLocks.set(agentId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.pluginProcessLocks.get(agentId) === queued) this.pluginProcessLocks.delete(agentId);
    }
  }

  private async releasePluginProcess(agentId: string): Promise<void> {
    await this.withPluginProcessLock(agentId, () => this.disposePluginProcess(agentId));
  }

  /** 关闭某个 agent 的宿主进程；调用方必须已持有该 agent 的宿主互斥锁。 */
  private async disposePluginProcess(agentId: string, expected?: PluginProcessEntry): Promise<void> {
    const pooled = this.pluginProcesses.get(agentId);
    if (expected && pooled !== expected) return;
    if (pooled && this.pluginProcesses.get(agentId) === pooled) this.pluginProcesses.delete(agentId);
    const record = this.pluginRecords.get(agentId);
    const processes = new Set<AgentPluginProcess>();
    if (pooled) processes.add(pooled.process);
    if (record?.process) processes.add(record.process);
    await Promise.allSettled(Array.from(processes, (process) => process.shutdown()));
    if (record && this.pluginRecords.get(agentId) === record) {
      if (!record.process || processes.has(record.process)) record.process = undefined;
      record.processCapabilities = undefined;
    }
  }

  private startHostReaper() {
    if (this.hostReaper) return;
    const timer = setInterval(() => {
      void this.reapIdlePluginHosts().catch(() => undefined);
    }, HOST_IDLE_REAP_INTERVAL_MS);
    // 回收定时器不应阻止 Electron 主进程退出。
    timer.unref?.();
    this.hostReaper = timer;
  }

  private stopHostReaper() {
    if (!this.hostReaper) return;
    clearInterval(this.hostReaper);
    this.hostReaper = null;
  }

  private acquireBackendSlot(agentId: string) {
    this.backendCounts.set(agentId, (this.backendCounts.get(agentId) || 0) + 1);
    this.hostActivityAt.set(agentId, Date.now());
  }

  private releaseBackendSlot(agentId: string) {
    const count = this.backendCounts.get(agentId) || 0;
    if (count <= 1) {
      this.backendCounts.delete(agentId);
      // 最后一个会话后端消失后才开始计算空闲窗口。
      this.hostActivityAt.set(agentId, Date.now());
      return;
    }
    this.backendCounts.set(agentId, count - 1);
  }

  /**
   * 关闭没有存活会话后端、且长时间没有交互的宿主进程。
   * 会话后端计数在进入宿主互斥锁之前自增，因此这里的复核能保证
   * 刚刚创建的 backend 不会被回收掉宿主。
   */
  async reapIdlePluginHosts(now = Date.now()): Promise<string[]> {
    if (this.stopping || this.permanentShutdown || this.reloading) return [];
    const reaped: string[] = [];
    for (const [agentId, entry] of Array.from(this.pluginProcesses.entries())) {
      if (this.backendCounts.get(agentId)) continue;
      // 插件安装/卸载/重载期间的宿主不能被回收。
      if (this.blockedPluginProcesses.has(agentId)) continue;
      const lastUsed = this.hostActivityAt.get(agentId) || 0;
      if (now - lastUsed < HOST_IDLE_SHUTDOWN_MS) continue;
      const released = await this.withPluginProcessLock(agentId, async () => {
        if (this.stopping || this.permanentShutdown || this.reloading) return false;
        if (this.backendCounts.get(agentId)) return false;
        if (this.blockedPluginProcesses.has(agentId)) return false;
        // 还有未应答的宿主请求（安装、状态探测等）时不动它。
        if (entry.process.pendingRequestCount > 0) return false;
        if (this.pluginProcesses.get(agentId) !== entry) return false;
        await this.disposePluginProcess(agentId, entry);
        return true;
      });
      if (released) reaped.push(agentId);
    }
    return reaped;
  }

  private async getPluginProcess(record: PluginRecord): Promise<AgentPluginProcess> {
    const agentId = record.descriptor.id;
    if (this.stopping || this.permanentShutdown || this.reloading || this.blockedPluginProcesses.has(agentId)) {
      throw new Error("Plugin registry is stopping.");
    }
    // 任何宿主交互（状态、配置、会话后端…）都会刷新空闲回收窗口。
    this.hostActivityAt.set(agentId, Date.now());
    const generation = this.pluginProcessGeneration;
    return this.withPluginProcessLock(agentId, async () => {
      if (
        this.stopping
        || this.permanentShutdown
        || this.reloading
        || this.blockedPluginProcesses.has(agentId)
        || this.pluginProcessGeneration !== generation
        || this.pluginRecords.get(agentId) !== record
      ) {
        throw new Error("Plugin registry is stopping.");
      }
      let pooled = this.pluginProcesses.get(agentId);
      if (pooled && pooled.entryPath !== record.entryPath) {
        if (this.pluginProcesses.get(agentId) === pooled) this.pluginProcesses.delete(agentId);
        await pooled.process.shutdown();
        pooled = undefined;
      }
      if (!pooled) {
        const hostApi = this.createHostApi();
        const process = new AgentPluginProcess(
          record.entryPath,
          {
            agentId,
            pluginDir: record.pluginDir,
            dataDir: getHppDataDir(),
            appVersion: app.getVersion(),
          },
          hostApi as unknown as Record<string, (...args: unknown[]) => unknown>,
        );
        const capabilities = process.ensureLoaded().catch(async (error) => {
          const current = this.pluginProcesses.get(agentId);
          if (current?.process === process) this.pluginProcesses.delete(agentId);
          if (record.process === process) {
            record.process = undefined;
            record.processCapabilities = undefined;
          }
          await process.shutdown();
          throw error;
        });
        pooled = { entryPath: record.entryPath, process, capabilities };
        this.pluginProcesses.set(agentId, pooled);
      }
      record.process = pooled.process;
      record.processCapabilities = await pooled.capabilities;
      return pooled.process;
    });
  }


  private async createPluginBackend(
    record: PluginRecord,
    sessionId: string,
    options: {
      window?: BrowserWindow | null;
      getConfigState?: () => Promise<unknown>;
      releaseSlot?: () => void;
    }
  ): Promise<AgentBackend> {
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      options.releaseSlot?.();
    };
    let currentWindow = options.window || null;
    let idle = true;
    let idleStateRevision = 0;
    let idleRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let backendIdleSupported: boolean | null = null;
    let nativeCompactionMode: AgentBackend["nativeCompactionMode"];
    let sentCompactionLimit = false;
    let disposed = false;
    let turnSequence = 0;
    let backendId = "";
    const lifecycleInstanceScope = randomUUID();
    let activeLifecycleRevision: string | null = null;
    let activeClientMessageId: string | null = null;
    let activeLifecycleTerminalSeen = true;
    let independentCompactionActive = false;
    const backgroundSubagentOwnerByKey = new Map<string, string>();
    let refreshIdleFromBackend: (initialDelayMs?: number) => Promise<boolean | undefined> = async () => undefined;
    const beginLifecycleRevision = (clientMessageId: string | null = null) => {
      activeLifecycleRevision = `${backendId}:${lifecycleInstanceScope}:${++turnSequence}`;
      activeClientMessageId = clientMessageId;
      independentCompactionActive = false;
    };
    const ensureActiveLifecycleRevision = () => {
      if (!activeLifecycleRevision) beginLifecycleRevision();
    };
    const clearIdleRefreshTimer = () => {
      if (!idleRefreshTimer) return;
      clearTimeout(idleRefreshTimer);
      idleRefreshTimer = null;
    };
    const setAuthoritativeIdle = (value: boolean) => {
      clearIdleRefreshTimer();
      idleStateRevision += 1;
      idle = value;
      return idleStateRevision;
    };
    const markBackendBusy = () => {
      setAuthoritativeIdle(false);
      // A plugin that omits its terminal event must still become observable as
      // idle. Treat normal activity as a heartbeat and probe after it goes
      // quiet; each subsequent event moves this probe back.
      if (backendIdleSupported !== false) {
        void refreshIdleFromBackend(IDLE_ACTIVITY_RECHECK_MS).catch(() => undefined);
      }
    };
    const sendEvent = (event: Record<string, unknown>) => {
      const normalizedEvent = normalizePluginEvent(event);
      const isBackgroundSubagent = normalizedEvent.type === "subagent_event"
        && normalizedEvent.background === true;
      if (normalizedEvent.type === "host_turn_started") {
        // 后台结果自动唤醒：这是宿主发起的新回合，必须换一个新的 lifecycle，
        // 否则渲染层会把它当成已结束的上一轮而丢弃。给它一个合成 client
        // message id，后续事件才能在同一轮身份下被接受（而不是回退到已结束
        // 的上一条用户消息）。
        const hostClientId = typeof normalizedEvent.clientUserMessageId === "string"
          && normalizedEvent.clientUserMessageId.trim()
          ? normalizedEvent.clientUserMessageId.trim()
          : null;
        beginLifecycleRevision(hostClientId);
        activeLifecycleTerminalSeen = false;
        markBackendBusy();
      }
      const backgroundSubagentKey = isBackgroundSubagent
        ? String(normalizedEvent.toolCallId || normalizedEvent.id || normalizedEvent.agentThreadId || "").trim()
        : "";
      const backgroundOwner = backgroundSubagentKey
        ? backgroundSubagentOwnerByKey.get(backgroundSubagentKey)
        : undefined;
      // Once a new prompt owns the session lifecycle, an old background task
      // cannot be safely routed into that prompt. Drop it rather than
      // misattributing its progress; it can still be shown by a later
      // independent lifecycle when the session is idle.
      if (
        isBackgroundSubagent &&
        backgroundOwner &&
        activeLifecycleRevision &&
        backgroundOwner !== activeLifecycleRevision &&
        !activeLifecycleTerminalSeen
      ) return;
      if (isBackgroundSubagent) {
        const startsIndependentLifecycle = activeLifecycleTerminalSeen
          || (!!backgroundOwner && backgroundOwner !== activeLifecycleRevision);
        if (startsIndependentLifecycle) {
          beginLifecycleRevision();
        } else {
          ensureActiveLifecycleRevision();
        }
        activeLifecycleTerminalSeen = false;
        if (backgroundSubagentKey && activeLifecycleRevision) {
          backgroundSubagentOwnerByKey.set(backgroundSubagentKey, activeLifecycleRevision);
        }
        markBackendBusy();
      } else if (normalizedEvent.type === "agent_disconnected") {
        ensureActiveLifecycleRevision();
        independentCompactionActive = false;
        activeLifecycleTerminalSeen = true;
        setAuthoritativeIdle(true);
      } else if (
        normalizedEvent.type === "context_compaction"
        && normalizedEvent.phase !== "started"
      ) {
        if (backendIdleSupported === false && independentCompactionActive) {
          independentCompactionActive = false;
          activeLifecycleTerminalSeen = true;
          setAuthoritativeIdle(true);
        } else {
          void refreshIdleFromBackend().catch(() => undefined);
        }
      } else if (normalizedEvent.type === "agent_end") {
        // agent_end is only a hint: some providers emit it between automatic
        // retries while their backend is still busy. Keep the host lifecycle
        // open so the eventual authoritative idle transition emits
        // backend_idle instead of forcing the renderer to wait for its 45s
        // watchdog.
        const explicitTerminalAlreadySeen = activeLifecycleTerminalSeen;
        ensureActiveLifecycleRevision();
        // stream_end/aborted/turn_failed are authoritative for legacy plugins
        // that omit isIdle(). Their customary trailing agent_end must not
        // reopen an already-settled cache forever. Backends with isIdle remain
        // authoritative and may still report post-response work here.
        if (!(backendIdleSupported === false && explicitTerminalAlreadySeen)) {
          activeLifecycleTerminalSeen = false;
          setAuthoritativeIdle(false);
          if (backendIdleSupported !== false) {
            void refreshIdleFromBackend().catch(() => undefined);
          }
        }
      } else if (
        normalizedEvent.type === "stream_end" ||
        normalizedEvent.type === "aborted" ||
        normalizedEvent.type === "turn_failed"
      ) {
        ensureActiveLifecycleRevision();
        independentCompactionActive = false;
        activeLifecycleTerminalSeen = true;
        if (backendIdleSupported === false) setAuthoritativeIdle(true);
        else void refreshIdleFromBackend().catch(() => undefined);
      } else if (
        normalizedEvent.type === "process_event"
        && normalizedEvent.state === "error"
      ) {
        // A failed tool/process entry is not necessarily the end of the
        // agent turn. Probe the backend immediately: an authoritative idle
        // transition will emit backend_idle, while a still-busy backend keeps
        // the renderer turn open for retries or subsequent output.
        // A terminal error record that trails an explicit turn terminal is UI
        // detail, not evidence that the backend resumed. Only an error within
        // an active lifecycle (or the first observable restored event) opens
        // an idle reconciliation.
        if (!activeLifecycleTerminalSeen || !activeLifecycleRevision) {
          ensureActiveLifecycleRevision();
          activeLifecycleTerminalSeen = false;
          // This may be the first observable event of a restored turn, before a
          // host sendMessage has marked the cache busy. Record the activity
          // first so an already-settled backend produces a real busy -> idle
          // transition and therefore an immediate backend_idle event.
          setAuthoritativeIdle(false);
          if (backendIdleSupported !== false) {
            void refreshIdleFromBackend().catch(() => undefined);
          }
        }
      } else if (
        isAgentTurnContinuationEvidence(normalizedEvent)
        || normalizedEvent.type === "context_compaction"
      ) {
        if (normalizedEvent.type === "context_compaction") {
          // A post-turn compaction is its own host lifecycle. Reusing the
          // terminal turn identity would make its later backend_idle look like
          // a stale event in the renderer, leaving the compaction spinner open
          // until the 45-second watchdog. Compaction that starts during an
          // active turn keeps that turn's existing identity.
          if (!activeLifecycleRevision || activeLifecycleTerminalSeen) {
            beginLifecycleRevision();
            independentCompactionActive = true;
          } else {
            independentCompactionActive = false;
          }
          activeLifecycleTerminalSeen = false;
          markBackendBusy();
        } else {
          // Restored/running plugin sessions can emit activity without a
          // host sendMessage call. Give that activity a host-owned identity so
          // a later backend_idle can close exactly this renderer turn.
          const isFirstRestoredActivity = !activeLifecycleRevision;
          ensureActiveLifecycleRevision();
          // Once an explicit terminal has closed a stamped lifecycle, later
          // tail output with that same identity must not reopen the backend
          // cache. A real host send pre-allocates a fresh revision before its
          // first event; independent post-turn compaction does so above.
          if (!activeLifecycleTerminalSeen || isFirstRestoredActivity) {
            activeLifecycleTerminalSeen = false;
            markBackendBusy();
          }
        }
      }
      // 旁路观察者：宿主用它做跨 Agent 的上下文压缩判定，不参与事件转发本身。
      // 观察者出错不能影响渲染层事件，所以逐个隔离。
      for (const listener of this.sessionEventListeners) {
        try {
          listener(sessionId, record.descriptor.id, normalizedEvent);
        } catch (error) {
          console.warn("[agent-plugin-registry] session event listener failed:", error);
        }
      }
      currentWindow?.webContents.send("agent:event", {
        ...normalizedEvent,
        // Lifecycle identity belongs to the host, not to plugin payloads. A
        // conflicting plugin value would make the later host backend_idle use
        // a different revision and strand the renderer turn forever.
        ...(activeLifecycleRevision ? { lifecycleRevision: activeLifecycleRevision } : {}),
        ...(activeClientMessageId ? { clientUserMessageId: activeClientMessageId } : {}),
        sessionId,
        agentId: record.descriptor.id,
      });
    };
    const pluginProcess = await this.getPluginProcess(record);
    const pendingPluginEvents: unknown[] = [];
    const createdBackend = await pluginProcess.createBackend(
      sessionId,
      (event) => {
        // A plugin may emit from createAgentBackend() before createBackend()
        // has returned its id. Buffer those events briefly so lifecycle
        // stamping never observes an uninitialized backend identity.
        if (!backendId) pendingPluginEvents.push(event);
        else sendEvent(event as Record<string, unknown>);
      },
      options.getConfigState,
    );
    backendId = createdBackend.backendId;
    const { capabilities } = createdBackend;
    for (const event of pendingPluginEvents) {
      sendEvent(event as Record<string, unknown>);
    }
    const queryIdleFromBackend = async (expectedRevision: number) => {
      const value = await queryBackendIdle(expectedRevision);
      if (typeof value !== "boolean") {
        backendIdleSupported = false;
        // Missing optional isIdle() is not evidence that an asynchronous turn
        // has finished. Keep the event-derived cache instead of turning every
        // activity heartbeat into a premature backend_idle.
        return idle;
      }
      backendIdleSupported = true;
      const nextIdle = value;
      if (!disposed && expectedRevision === idleStateRevision) {
        const wasIdle = idle;
        idle = nextIdle;
        if (
          nextIdle &&
          !wasIdle &&
          !activeLifecycleTerminalSeen
        ) {
          activeLifecycleTerminalSeen = true;
          // The backend has authoritatively become idle without emitting any
          // terminal event for this host-owned turn. Close the renderer turn
          // immediately instead of waiting for its 45-second safety watchdog.
          sendEvent({ type: "backend_idle" });
        }
      }
      return nextIdle;
    };
    const scheduleIdleRefresh = (expectedRevision: number, attempt: number, delayMs: number) => {
      if (disposed || expectedRevision !== idleStateRevision) return;
      clearIdleRefreshTimer();
      idleRefreshTimer = setTimeout(() => {
        idleRefreshTimer = null;
        void runIdleRefresh(expectedRevision, attempt).catch(() => undefined);
      }, delayMs);
    };
    const runIdleRefresh = async (expectedRevision: number, attempt: number): Promise<boolean> => {
      try {
        const nextIdle = await queryIdleFromBackend(expectedRevision);
        if (
          !nextIdle &&
          backendIdleSupported !== false &&
          !disposed &&
          expectedRevision === idleStateRevision
        ) {
          const retryDelay = IDLE_RECHECK_DELAYS_MS[Math.min(attempt, IDLE_RECHECK_DELAYS_MS.length - 1)];
          scheduleIdleRefresh(expectedRevision, attempt + 1, retryDelay);
        }
        return nextIdle;
      } catch (error) {
        if (!disposed && expectedRevision === idleStateRevision) {
          const retryDelay = IDLE_RECHECK_DELAYS_MS[Math.min(attempt, IDLE_RECHECK_DELAYS_MS.length - 1)];
          scheduleIdleRefresh(expectedRevision, attempt + 1, retryDelay);
        }
        throw error;
      }
    };
    refreshIdleFromBackend = async (initialDelayMs = 0) => {
      clearIdleRefreshTimer();
      const expectedRevision = ++idleStateRevision;
      if (initialDelayMs > 0) {
        scheduleIdleRefresh(expectedRevision, 0, initialDelayMs);
        return undefined;
      }
      return runIdleRefresh(expectedRevision, 0);
    };
    let sessionFilePath: string | null = null;
    let idleQueryPromise: Promise<boolean | undefined> | null = null;
    let idleQueryRevision: number | null = null;
    const queryBackendIdle = (expectedRevision: number) => {
      if (idleQueryPromise && idleQueryRevision === expectedRevision) return idleQueryPromise;
      idleQueryRevision = expectedRevision;
      idleQueryPromise = pluginProcess.backendCall(backendId, "isIdle", [], 5000)
        .then((value) => typeof value === "boolean" ? value : undefined)
        .finally(() => {
          if (idleQueryRevision === expectedRevision) {
            idleQueryPromise = null;
            idleQueryRevision = null;
          }
        });
      return idleQueryPromise;
    };

    const wrapped: AgentBackend = {
      setWindow(win: BrowserWindow) {
        currentWindow = win;
      },
      async init(projectPath, existingSessionFilePath, initOptions) {
        nativeCompactionMode = undefined;
        sentCompactionLimit = false;
        await pluginProcess.backendCall(backendId, "init", [projectPath, existingSessionFilePath, initOptions]);
        const [path, native] = await Promise.all([
          pluginProcess.backendCall(backendId, "sessionFilePath"),
          capabilities.compact && pluginProcess.backendCall(backendId, "nativeCompactionMode"),
        ]);
        sessionFilePath = path as string | null;
        if (native === "background" || native === "inline" || native === "token-limit") nativeCompactionMode = native;
        await refreshIdleFromBackend();
      },
      get nativeCompactionMode() {
        return disposed ? undefined : nativeCompactionMode;
      },
      get prefersNativeAutoCompaction() {
        // 首轮还没有窗口时无法把百分比折成 token，仍须让 Hpp 在回合结束时兜底。
        return !disposed && (nativeCompactionMode === "token-limit" ? sentCompactionLimit : !!nativeCompactionMode);
      },
      isIdle: () => idle,
      async refreshIdle() {
        await refreshIdleFromBackend();
        if (backendIdleSupported === false && !activeLifecycleTerminalSeen) {
          throw new Error("Plugin backend does not implement isIdle().");
        }
        // A newer activity event may have invalidated the query while it was
        // in flight. Return the guarded cache, never the stale raw result.
        return idle;
      },
      async sendMessage(message, images, sendOptions) {
        sentCompactionLimit = !!sendOptions?.contextCompactionTokenLimit;
        activeLifecycleRevision = `${backendId}:${lifecycleInstanceScope}:${++turnSequence}`;
        independentCompactionActive = false;
        activeLifecycleTerminalSeen = false;
        activeClientMessageId = typeof sendOptions?.clientMessageId === "string" && sendOptions.clientMessageId.trim()
          ? sendOptions.clientMessageId.trim()
          : null;
        setAuthoritativeIdle(false);
        // Publish the host-owned turn identity before invoking the plugin.
        // This lets the renderer remember the revision even when sendMessage
        // fails before the adapter can emit message_start/stream_start, so a
        // delayed event from that failed attempt cannot reopen the turn.
        sendEvent({ type: "turn_lifecycle" });
        let sendError: unknown;
        try {
          await pluginProcess.backendCall(backendId, "sendMessage", [message, images, sendOptions]);
        } catch (error) {
          sendError = error;
          // Terminalize the host-owned identity even when the plugin throws
          // before it can emit stream_start/stream_end. The coordinator still
          // owns the user-facing error message; this event only closes the
          // renderer lifecycle barrier so delayed plugin output is ignored.
          sendEvent({ type: "turn_failed" });
        }
        try {
          // Use a fresh revision after sendMessage resolves. Start/activity
          // events may have advanced the state while the call was in flight;
          // querying with the pre-send token would discard this final result.
          await refreshIdleFromBackend();
        } catch (idleError) {
          if (!sendError) throw idleError;
        }
        if (sendError) throw sendError;
      },
      async abort() {
        independentCompactionActive = false;
        setAuthoritativeIdle(false);
        let abortError: unknown;
        try {
          await pluginProcess.backendCall(backendId, "abort");
        } catch (error) {
          abortError = error;
        }
        try {
          await refreshIdleFromBackend();
        } catch (idleError) {
          if (!abortError) throw idleError;
        }
        if (!abortError && backendIdleSupported === false) {
          independentCompactionActive = false;
          activeLifecycleTerminalSeen = true;
          setAuthoritativeIdle(true);
        }
        if (abortError) throw abortError;
      },
      getModels: () => pluginProcess.backendCall(backendId, "getModels") as Promise<AgentModel[]>,
      listActions: async (listOptions) => capabilities.listActions
        ? sanitizeAgentActionCatalog(await pluginProcess.backendCall(backendId, "listActions", [listOptions]))
        : [],
      setModel: (provider, modelId) => pluginProcess.backendCall(backendId, "setModel", [provider, modelId]) as Promise<void>,
      setThinkingLevel: (level) => pluginProcess.backendCall(backendId, "setThinkingLevel", [level]) as Promise<void>,
      async sendUIResponse(response) {
        // A stream_end can arrive while the renderer deliberately keeps a
        // pending question open. Answering that question resumes the same
        // logical turn, so clear the earlier terminal hint and perform a fresh
        // authoritative idle transition after the plugin accepts the answer.
        ensureActiveLifecycleRevision();
        independentCompactionActive = false;
        activeLifecycleTerminalSeen = false;
        setAuthoritativeIdle(false);
        let responseError: unknown;
        try {
          await pluginProcess.backendCall(backendId, "sendUIResponse", [response]);
        } catch (error) {
          responseError = error;
        }
        try {
          // Use a fresh guarded revision because continuation events emitted
          // during the response call may have invalidated the pre-call token.
          await refreshIdleFromBackend();
        } catch (idleError) {
          if (!responseError) throw idleError;
        }
        if (responseError) throw responseError;
      },
      dispose: () => {
        disposed = true;
        // 释放会话后端后，宿主进程的空闲回收窗口从这里开始计时。
        releaseSlot();
        clearIdleRefreshTimer();
        return pluginProcess.disposeBackend(backendId);
      },
      get sessionFilePath() {
        return sessionFilePath;
      },
    };

    if (capabilities.sendGuidance) {
      wrapped.sendGuidance = (message, images, sendOptions) => pluginProcess.backendCall(backendId, "sendGuidance", [message, images, sendOptions]) as Promise<{ guidanceId?: string } | void>;
    }
    if (capabilities.cancelGuidance) {
      wrapped.cancelGuidance = (guidanceId) => pluginProcess.backendCall(
        backendId,
        "cancelGuidance",
        [guidanceId],
      ) as Promise<{ cancelled: boolean; reason?: string }>;
    }
    if (capabilities.compact) {
      wrapped.compact = async () => {
        // 手动压缩本身是一段独立生命周期：它不属于当前回合，也不能让
        // 渲染层误以为用户又发了一轮消息。只把后端从空闲推进到压缩态。
        setAuthoritativeIdle(false);
        try {
          await pluginProcess.backendCall(backendId, "compact");
        } finally {
          try {
            await refreshIdleFromBackend();
          } catch {
            // 空闲查询失败不覆盖压缩本身的错误；渲染层会按压缩事件收尾。
          }
        }
      };
    }
    if (capabilities.forkSession) {
      wrapped.forkSession = async (target) => {
        const result = await pluginProcess.backendCall(backendId, "forkSession", [target]) as AgentForkResult;
        sessionFilePath = await pluginProcess.backendCall(backendId, "sessionFilePath") as string | null;
        return result;
      };
    }

    return wrapped;
  }

}

const registry = new AgentPluginRegistry();

export function getAgentPluginRegistry() {
  return registry;
}
