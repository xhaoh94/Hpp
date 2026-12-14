import { randomUUID } from "crypto";
import { ipcMain, dialog } from "electron";
import { mkdir, readFile, stat, writeFile } from "fs/promises";
import { basename, dirname, join } from "path";
import {
  isValidAgentConfigExport,
  type AgentConfigExportData,
} from "../../shared/agent-config-io";
import { getHppDataDir } from "../utils/hpp-data-dir";
import {
  buildChannelSyncServiceUrl,
  CHANNEL_SYNC_DEFAULT_DEPLOY_PATH,
  CHANNEL_SYNC_DEFAULT_IMAGE,
  CHANNEL_SYNC_DEFAULT_PORT,
  CHANNEL_SYNC_SNAPSHOT_PATH,
  CHANNEL_SYNC_SNAPSHOTS_PATH,
  countChannelSyncProviders,
  describeChannelSyncNetworkError,
  describeChannelSyncStatus,
  maskChannelSyncToken,
  validateChannelSyncTargetInput,
  type ChannelSyncActionResult,
  type ChannelSyncBackupResult,
  type ChannelSyncCheckResult,
  type ChannelSyncDeployEvent,
  type ChannelSyncDeployResult,
  type ChannelSyncProbeResult,
  type ChannelSyncPullResult,
  type ChannelSyncSecretStorageStatus,
  type ChannelSyncStatus,
  type ChannelSyncTarget,
  type ChannelSyncTargetActionResult,
  type ChannelSyncTargetStatus,
  type ChannelSyncTargetView,
  type ChannelSyncTestResult,
  type ChannelSyncUndeployOptions,
} from "../../shared/channel-sync";
import { isRecord } from "../utils/unknown-value";
import { queueNamedWrite } from "../utils/write-queue";
import {
  checkChannelSyncTarget,
  createChannelSyncToken,
  deployChannelSyncService,
  openSshTunnel,
  probeChannelSyncTarget,
  readNasServerSource,
  readRemoteChannelSyncToken,
  undeployChannelSyncService,
  type SshCredential,
} from "./nas-deploy";
import { decryptSecret, encryptSecret, getSecretStorageStatus } from "./secret-store";

/**
 * 渠道配置同步的主进程状态管理。
 *
 * 配置（`hpp-data/channel-sync.json`）里可以有多个渠道配置服务器：每个目标带自己的
 * SSH 地址、服务端口和 Token，同一时间只有一个被标为 active，备份/拉取都针对
 * 它。SSH 密码和 Token 用 safeStorage 加密落盘，渲染端只拿得到掩码。
 *
 * 所有远端操作都要求用户显式触发（部署 / 检查 / 备份 / 拉取），没有后台轮询。
 */

const FILE_NAME = "channel-sync.json";
const QUEUE_KEY = "channel-sync";
const REQUEST_TIMEOUT_MS = 20_000;
const STORE_VERSION = 2;

interface StoredState {
  lastBackupAt?: string;
  lastBackupRevision?: number;
  lastPullAt?: string;
  lastError?: string;
}

interface StoredFile {
  version: number;
  activeTargetId?: string;
  targets: ChannelSyncTarget[];
  state: StoredState;
}

interface ServiceEndpoint {
  serviceUrl: string;
  token: string;
}

/** 一次同步操作使用的服务地址：隧道模式会多一个关闭动作。 */
interface ServiceAccess extends ServiceEndpoint {
  close: () => Promise<void>;
}

class ChannelSyncHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(describeChannelSyncStatus(status));
    this.status = status;
  }
}

function emptyFile(): StoredFile {
  return { version: STORE_VERSION, targets: [], state: {} };
}

function getSyncFilePath() {
  return join(getHppDataDir(), FILE_NAME);
}

const TARGET_STATUSES: ChannelSyncTargetStatus[] = [
  "unknown",
  "running",
  "stopped",
  "not_deployed",
  "no_docker",
  "no_sudo",
  "unreachable",
];

function isTargetStatus(value: unknown): value is ChannelSyncTargetStatus {
  return typeof value === "string" && (TARGET_STATUSES as string[]).includes(value);
}

function sanitizeState(value: unknown): StoredState {
  if (!isRecord(value)) return {};
  const state: StoredState = {};
  if (typeof value.lastBackupAt === "string") state.lastBackupAt = value.lastBackupAt;
  if (Number.isInteger(value.lastBackupRevision)) {
    state.lastBackupRevision = Number(value.lastBackupRevision);
  }
  if (typeof value.lastPullAt === "string") state.lastPullAt = value.lastPullAt;
  if (typeof value.lastError === "string" && value.lastError) state.lastError = value.lastError;
  return state;
}

function normalizeTarget(value: unknown): ChannelSyncTarget | undefined {
  if (!isRecord(value)) return undefined;
  const validated = validateChannelSyncTargetInput({
    name: typeof value.name === "string" ? value.name : "",
    host: typeof value.host === "string" ? value.host : "",
    sshPort: Number.isInteger(value.sshPort) ? Number(value.sshPort) : 22,
    sshUser: typeof value.sshUser === "string" ? value.sshUser : "root",
    servicePort: Number.isInteger(value.servicePort)
      ? Number(value.servicePort)
      : CHANNEL_SYNC_DEFAULT_PORT,
    deployPath:
      typeof value.deployPath === "string" ? value.deployPath : CHANNEL_SYNC_DEFAULT_DEPLOY_PATH,
    image: typeof value.image === "string" ? value.image : CHANNEL_SYNC_DEFAULT_IMAGE,
    accessMode: value.accessMode === "tunnel" ? "tunnel" : "http",
  });
  if (!validated.ok) return undefined;
  return {
    id: typeof value.id === "string" && value.id ? value.id : randomUUID(),
    ...validated.value,
    authMethod: value.authMethod === "key" ? "key" : "password",
    encryptedPassword:
      typeof value.encryptedPassword === "string" ? value.encryptedPassword : undefined,
    encryptedPrivateKey:
      typeof value.encryptedPrivateKey === "string" ? value.encryptedPrivateKey : undefined,
    privateKeyPath:
      typeof value.privateKeyPath === "string" ? value.privateKeyPath : undefined,
    privateKeyName:
      typeof value.privateKeyName === "string" ? value.privateKeyName : undefined,
    encryptedPassphrase:
      typeof value.encryptedPassphrase === "string" ? value.encryptedPassphrase : undefined,
    encryptedToken: typeof value.encryptedToken === "string" ? value.encryptedToken : undefined,
    hostFingerprint:
      typeof value.hostFingerprint === "string" ? value.hostFingerprint : undefined,
    lastDeployAt: typeof value.lastDeployAt === "string" ? value.lastDeployAt : undefined,
    lastCheckAt: typeof value.lastCheckAt === "string" ? value.lastCheckAt : undefined,
    lastStatus: isTargetStatus(value.lastStatus) ? value.lastStatus : undefined,
    lastError: typeof value.lastError === "string" ? value.lastError : undefined,
    lastBackupAt: typeof value.lastBackupAt === "string" ? value.lastBackupAt : undefined,
    lastBackupRevision: Number.isInteger(value.lastBackupRevision)
      ? Number(value.lastBackupRevision)
      : undefined,
    lastPullAt: typeof value.lastPullAt === "string" ? value.lastPullAt : undefined,
  };
}

/** 旧版单目标配置（config + state）自动迁移成 targets[0]。 */
function migrateLegacy(parsed: Record<string, unknown>): StoredFile {
  const state = sanitizeState(parsed.state);
  const config = isRecord(parsed.config) ? parsed.config : undefined;
  const baseUrl = typeof config?.baseUrl === "string" ? config.baseUrl : "";
  const token = typeof config?.token === "string" ? config.token : "";
  if (!baseUrl) return { version: STORE_VERSION, targets: [], state };

  let host = "";
  let servicePort = CHANNEL_SYNC_DEFAULT_PORT;
  try {
    const url = new URL(baseUrl);
    host = url.hostname;
    servicePort = Number(url.port || CHANNEL_SYNC_DEFAULT_PORT);
  } catch {
    return { version: STORE_VERSION, targets: [], state };
  }

  const validated = validateChannelSyncTargetInput({
    name: host,
    host,
    sshUser: "root",
    servicePort,
  });
  if (!validated.ok) return { version: STORE_VERSION, targets: [], state };

  const target: ChannelSyncTarget = {
    id: randomUUID(),
    ...validated.value,
    // 旧配置迁移同样允许本地密钥兜底，避免无 keyring 时丢掉已有 Token。
    encryptedToken: token ? encryptSecret(token, { allowLocalFallback: true }) : undefined,
    // 旧版只有一个全局状态，迁移时归到这个目标上。
    lastBackupAt: state.lastBackupAt,
    lastBackupRevision: state.lastBackupRevision,
    lastPullAt: state.lastPullAt,
  };
  return {
    version: STORE_VERSION,
    activeTargetId: target.id,
    targets: [target],
    state,
  };
}

async function readStored(): Promise<StoredFile> {
  let raw: string;
  try {
    raw = await readFile(getSyncFilePath(), "utf8");
  } catch {
    return emptyFile();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return emptyFile();
  }
  if (!isRecord(parsed)) return emptyFile();

  if (parsed.version === STORE_VERSION && Array.isArray(parsed.targets)) {
    const targets = parsed.targets
      .map(normalizeTarget)
      .filter((target): target is ChannelSyncTarget => !!target);
    const activeTargetId =
      typeof parsed.activeTargetId === "string" && targets.some((t) => t.id === parsed.activeTargetId)
        ? parsed.activeTargetId
        : targets[0]?.id;
    // 不能把遗留的全局状态猜给某个目标：真实版本一律以服务器为准
    // （见 fetchServerSnapshotMeta），否则切换目标后会显示别人的备份号。
    return { version: STORE_VERSION, targets, activeTargetId, state: sanitizeState(parsed.state) };
  }

  return migrateLegacy(parsed);
}

async function writeStored(file: StoredFile) {
  const filePath = getSyncFilePath();
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(file, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function mutateStored(update: (current: StoredFile) => StoredFile): Promise<StoredFile> {
  return queueNamedWrite(QUEUE_KEY, async () => {
    const current = await readStored();
    const next = update(current);
    await writeStored(next);
    return next;
  });
}

function activeTarget(file: StoredFile): ChannelSyncTarget | undefined {
  return file.targets.find((target) => target.id === file.activeTargetId) || file.targets[0];
}

function toView(
  target: ChannelSyncTarget,
  activeId: string | undefined,
  activeToken: string | undefined,
): ChannelSyncTargetView {
  const isActive = target.id === activeId;
  return {
    id: target.id,
    name: target.name,
    host: target.host,
    sshPort: target.sshPort,
    sshUser: target.sshUser,
    authMethod: target.authMethod === "key" ? "key" : "password",
    hasPassword: !!target.encryptedPassword,
    hasPrivateKey: !!target.encryptedPrivateKey,
    privateKeyName: target.privateKeyName,
    servicePort: target.servicePort,
    deployPath: target.deployPath,
    image: target.image,
    accessMode: target.accessMode === "tunnel" ? "tunnel" : "http",
    serviceUrl: buildChannelSyncServiceUrl(target.host, target.servicePort),
    hostFingerprint: target.hostFingerprint,
    lastDeployAt: target.lastDeployAt,
    lastCheckAt: target.lastCheckAt,
    lastStatus: target.lastStatus || "unknown",
    lastError: target.lastError,
    lastBackupAt: target.lastBackupAt,
    lastBackupRevision: target.lastBackupRevision,
    lastPullAt: target.lastPullAt,
    isActive,
    tokenPreview: isActive && activeToken ? maskChannelSyncToken(activeToken) : undefined,
  };
}

async function buildViews(file: StoredFile): Promise<ChannelSyncTargetView[]> {
  const active = activeTarget(file);
  const activeToken = active ? decryptSecret(active.encryptedToken) : undefined;
  return file.targets.map((target) => toView(target, file.activeTargetId, activeToken));
}

const MAX_PRIVATE_KEY_BYTES = 256 * 1024;

/** 读取并校验用户选择的私钥文件；只返回内容，不把内容暴露给渲染端。 */
async function readPrivateKeyFile(
  filePath: string,
): Promise<{ ok: true; content: string; name: string } | { ok: false; error: string }> {
  const normalized = filePath.trim();
  if (!normalized) return { ok: false, error: "请选择 SSH 私钥文件。" };
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(normalized);
  } catch {
    return { ok: false, error: "读取私钥失败：文件不存在或不可读。" };
  }
  if (!fileStat.isFile()) return { ok: false, error: "私钥路径不是文件。" };
  if (fileStat.size > MAX_PRIVATE_KEY_BYTES) {
    return { ok: false, error: "私钥文件过大（上限 256 KB）。" };
  }
  try {
    const content = await readFile(normalized, "utf8");
    if (!content.includes("PRIVATE KEY")) {
      return { ok: false, error: "这个文件看起来不是 SSH 私钥（找不到 PRIVATE KEY 标记）。" };
    }
    return { ok: true, content, name: basename(normalized) };
  } catch {
    return { ok: false, error: "读取私钥失败：请确认文件权限。" };
  }
}

interface ResolvedSshCredential {
  credential?: SshCredential;
  error?: string;
}

/**
 * 解析目标的 SSH 凭证。
 *
 * 密码认证：override 里的 password（或已保存密码）用于 SSH 登录；
 * 密钥认证：私钥优先，password 只作为 sudo 密码传给远端提权。
 */
async function resolveCredential(
  target: ChannelSyncTarget,
  override?: unknown,
): Promise<ResolvedSshCredential> {
  const record = isRecord(override) ? override : {};
  const overridePassword = typeof override === "string"
    ? override
    : typeof record.password === "string" ? record.password : undefined;
  const overridePrivateKeyPath = typeof record.privateKeyPath === "string"
    ? record.privateKeyPath.trim()
    : "";
  const overridePassphrase = typeof record.passphrase === "string"
    ? record.passphrase
    : undefined;

  const password = overridePassword || decryptSecret(target.encryptedPassword);
  const authMethod = target.authMethod === "key" ? "key" : "password";
  if (authMethod === "password") {
    if (!password) return { error: "请填写 SSH 密码。" };
    return {
      credential: {
        host: target.host,
        port: target.sshPort,
        username: target.sshUser,
        password,
      },
    };
  }

  let privateKey = decryptSecret(target.encryptedPrivateKey);
  if (!privateKey && target.privateKeyPath) {
    const stored = await readPrivateKeyFile(target.privateKeyPath);
    if (stored.ok) privateKey = stored.content;
  }
  if (overridePrivateKeyPath) {
    const picked = await readPrivateKeyFile(overridePrivateKeyPath);
    if (!picked.ok) return { error: picked.error };
    privateKey = picked.content;
  }
  if (!privateKey) return { error: "请选择 SSH 私钥文件。" };

  const passphrase = overridePassphrase ?? decryptSecret(target.encryptedPassphrase);
  return {
    credential: {
      host: target.host,
      port: target.sshPort,
      username: target.sshUser,
      ...(password ? { password } : {}),
      privateKey,
      ...(passphrase ? { passphrase } : {}),
    },
  };
}

/**
 * 打开一次服务访问。
 *
 * - 公网模式直接用 `http://host:servicePort`；
 * - 隧道模式通过 SSH 本地转发访问容器，不依赖服务器放行任何入站端口。
 *
 * 调用方必须在请求结束后 `close()`，否则 SSH 连接会一直挂着。
 */
async function openServiceAccess(
  target: ChannelSyncTarget,
  options: { token?: string; credential?: SshCredential } = {},
): Promise<{ ok: true; access: ServiceAccess } | { ok: false; error: string }> {
  const token = options.token ?? decryptSecret(target.encryptedToken);
  if (!token) {
    return { ok: false, error: "当前目标还没有服务 Token，请先部署或填写。" };
  }
  if (target.accessMode !== "tunnel") {
    return {
      ok: true,
      access: {
        serviceUrl: buildChannelSyncServiceUrl(target.host, target.servicePort),
        token,
        close: async () => undefined,
      },
    };
  }

  const resolved = options.credential
    ? { credential: options.credential }
    : await resolveCredential(target);
  if (!resolved.credential) {
    return {
      ok: false,
      error: `SSH 隧道模式需要可用的 SSH 凭据：${resolved.error || "请填写并保存 SSH 密码或私钥。"}`,
    };
  }
  try {
    const tunnel = await openSshTunnel(resolved.credential, target.servicePort, {
      expectedFingerprint: target.hostFingerprint,
    });
    return {
      ok: true,
      access: { serviceUrl: tunnel.url, token, close: () => tunnel.close() },
    };
  } catch (error) {
    return {
      ok: false,
      error: `SSH 隧道建立失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function requestJson(
  endpoint: ServiceEndpoint,
  path: string,
  init: { method: string; body?: string } = { method: "GET" },
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${endpoint.serviceUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(describeChannelSyncNetworkError(error));
  }
  const text = await response.text();
  let body: unknown = null;
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body };
}

function requireOk(result: { status: number; body: unknown }) {
  if (result.status < 200 || result.status >= 300) {
    throw new ChannelSyncHttpError(result.status);
  }
}

/**
 * 读服务器上的真实版本号。
 *
 * 界面上的「服务器备份」必须是服务器的事实，而不是本机记忆：本机记录在
 * 多目标/重装/换机场景下都可能过期。
 */
async function fetchServerSnapshotMeta(
  endpoint: ServiceEndpoint,
): Promise<{ revision: number; savedAt?: string } | null> {
  try {
    const response = await fetch(`${endpoint.serviceUrl}${CHANNEL_SYNC_SNAPSHOTS_PATH}`, {
      headers: { Authorization: `Bearer ${endpoint.token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!isRecord(body)) return null;
    const revision = Number.isInteger(body.currentRevision) ? Number(body.currentRevision) : 0;
    let savedAt: string | undefined;
    if (Array.isArray(body.snapshots)) {
      const latest = body.snapshots
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .sort((left, right) => Number(right.revision) - Number(left.revision))[0];
      if (latest && typeof latest.savedAt === "string" && Number(latest.revision) === revision) {
        savedAt = latest.savedAt;
      }
    }
    return { revision, savedAt };
  } catch {
    return null;
  }
}

function extractSnapshotMeta(body: unknown): { revision: number; savedAt: string } | null {
  if (!isRecord(body)) return null;
  if (!Number.isInteger(body.revision) || typeof body.savedAt !== "string") return null;
  return { revision: Number(body.revision), savedAt: body.savedAt };
}

/* ------------------------------------------------------------------ *
 * 目标管理
 * ------------------------------------------------------------------ */

export async function listChannelSyncTargets(): Promise<ChannelSyncTargetView[]> {
  return buildViews(await readStored());
}

/** 供界面判断密码能否落盘（Linux 上没有 keyring 时需要走临时密码）。 */
export function getChannelSyncSecretStorageStatus(): ChannelSyncSecretStorageStatus {
  return getSecretStorageStatus();
}

/**
 * 密码 / Token 无法加密时的提示。
 *
 * Linux 上的「安全存储不可用」几乎都是缺少 Secret Service（gnome-keyring /
 * KWallet）造成的，所以直接把下一步操作写出来，而不是只回一句「不可用」。
 */
function secretStorageUnavailableError(
  what: "SSH 密码" | "sudo 密码" | "SSH 私钥" | "私钥 passphrase" | "服务 Token",
): string {
  const hint =
    process.platform === "linux"
      ? "请安装并启动 gnome-keyring 或 KWallet（Secret Service）后重试。"
      : "请确认系统凭据管理器可用后重试。";
  const fallback =
    what === "服务 Token"
      ? "请检查用户数据目录是否可写。"
      : "可以去掉「仅使用系统密钥环」的限制，或留空、部署时临时填写。";
  return `系统安全存储不可用，无法保存${what}。${hint}${fallback}`;
}

export async function saveChannelSyncTarget(input: unknown): Promise<ChannelSyncTargetActionResult> {
  if (!isRecord(input)) return { success: false, error: "参数无效。" };

  const validated = validateChannelSyncTargetInput({
    name: typeof input.name === "string" ? input.name : "",
    host: typeof input.host === "string" ? input.host : "",
    sshPort: Number.isInteger(input.sshPort) ? Number(input.sshPort) : 22,
    sshUser: typeof input.sshUser === "string" ? input.sshUser : "",
    servicePort: Number.isInteger(input.servicePort)
      ? Number(input.servicePort)
      : CHANNEL_SYNC_DEFAULT_PORT,
    deployPath: typeof input.deployPath === "string" ? input.deployPath : undefined,
    image: typeof input.image === "string" ? input.image : undefined,
    accessMode: input.accessMode === "tunnel"
      ? "tunnel"
      : input.accessMode === "http" ? "http" : undefined,
  });
  if (!validated.ok) return { success: false, error: validated.error };

  const authMethod = input.authMethod === "key" ? "key" : "password";
  const passwordInput = typeof input.password === "string" ? input.password : undefined;
  let encryptedPassword: string | undefined;
  if (passwordInput) {
    // 默认行为与系统安全存储一致：系统可用就用系统，不可用就用 Hpp 本地密钥。
    // 只有调用方显式传 passwordStorage: "system" 时才拒绝降级。
    encryptedPassword = encryptSecret(passwordInput, {
      allowLocalFallback: input.passwordStorage !== "system",
    });
    if (!encryptedPassword) {
      return {
        success: false,
        error: secretStorageUnavailableError(authMethod === "key" ? "sudo 密码" : "SSH 密码"),
      };
    }
  }

  // 密钥认证：私钥内容只在这里读取并加密；keepPrivateKeySessionOnly 时完全不落盘。
  const keepPrivateKeySessionOnly = input.keepPrivateKeySessionOnly === true;
  const privateKeyPathInput = typeof input.privateKeyPath === "string"
    ? input.privateKeyPath.trim()
    : "";
  const passphraseInput = typeof input.passphrase === "string" ? input.passphrase : undefined;
  let encryptedPrivateKey: string | undefined;
  let privateKeyName: string | undefined;
  let encryptedPassphrase: string | undefined;
  if (authMethod === "key" && !keepPrivateKeySessionOnly) {
    const inlineKey = typeof input.privateKey === "string" ? input.privateKey.trim() : "";
    if (inlineKey) {
      if (!inlineKey.includes("PRIVATE KEY")) {
        return { success: false, error: "私钥内容格式不对（找不到 PRIVATE KEY 标记）。" };
      }
      encryptedPrivateKey = encryptSecret(inlineKey, {
        allowLocalFallback: input.privateKeyStorage !== "system",
      });
      privateKeyName = privateKeyPathInput ? basename(privateKeyPathInput) : undefined;
    } else if (privateKeyPathInput) {
      const picked = await readPrivateKeyFile(privateKeyPathInput);
      if (!picked.ok) return { success: false, error: picked.error };
      encryptedPrivateKey = encryptSecret(picked.content, {
        allowLocalFallback: input.privateKeyStorage !== "system",
      });
      privateKeyName = picked.name;
    }
    if (encryptedPrivateKey === undefined && privateKeyPathInput) {
      return { success: false, error: secretStorageUnavailableError("SSH 私钥") };
    }
    if (passphraseInput) {
      encryptedPassphrase = encryptSecret(passphraseInput, {
        allowLocalFallback: input.privateKeyStorage !== "system",
      });
      if (!encryptedPassphrase) {
        return { success: false, error: secretStorageUnavailableError("私钥 passphrase") };
      }
    }
  }

  // 界面上不提供手动填 Token：它会由部署流程写入。数据层保留这个入参，
  // 供将来「导入目标 / 从备份恢复」之类的场景复用。
  const tokenInput = typeof input.token === "string" ? input.token.trim() : undefined;
  let encryptedTokenInput: string | undefined;
  if (tokenInput) {
    // Token 是应用生成的同步服务凭据：没有系统安全存储时允许本地密钥兜底，
    // 否则部署完成后连备份 / 拉取都无法鉴权。
    encryptedTokenInput = encryptSecret(tokenInput, { allowLocalFallback: true });
    if (!encryptedTokenInput) {
      return { success: false, error: secretStorageUnavailableError("服务 Token") };
    }
  }

  const id = typeof input.id === "string" && input.id ? input.id : randomUUID();
  let savedId = id;

  try {
    const next = await mutateStored((current) => {
      const existing = current.targets.find((target) => target.id === id);
      savedId = existing?.id || id;
      // 旧目标没有 authMethod（默认密码），不能因为字段缺省而把已有密码当成“切换过”。
      const existingAuthMethod = existing?.authMethod === "key" ? "key" : "password";
      const target: ChannelSyncTarget = {
        id: savedId,
        ...validated.value,
        // 编辑请求没带访问方式时沿用原值，避免把隧道目标悄悄改回公网。
        accessMode: input.accessMode === "tunnel" || input.accessMode === "http"
          ? input.accessMode
          : existing?.accessMode || "http",
        authMethod,
        // undefined 表示沿用已有密码；空字符串表示显式清除；切换认证方式时清掉旧值。
        encryptedPassword:
          passwordInput === undefined
            ? (existingAuthMethod === authMethod ? existing?.encryptedPassword : undefined)
            : encryptedPassword,
        encryptedPrivateKey:
          authMethod === "key" && !keepPrivateKeySessionOnly
            ? (encryptedPrivateKey ?? (existingAuthMethod === "key" ? existing?.encryptedPrivateKey : undefined))
            : undefined,
        privateKeyPath:
          authMethod === "key" && !keepPrivateKeySessionOnly
            ? (privateKeyPathInput || (existingAuthMethod === "key" ? existing?.privateKeyPath : undefined))
            : undefined,
        privateKeyName:
          authMethod === "key" && !keepPrivateKeySessionOnly
            ? (privateKeyName || (existingAuthMethod === "key" ? existing?.privateKeyName : undefined))
            : undefined,
        encryptedPassphrase:
          authMethod === "key" && !keepPrivateKeySessionOnly
            ? (passphraseInput === undefined
              ? (existingAuthMethod === "key" ? existing?.encryptedPassphrase : undefined)
              : encryptedPassphrase)
            : undefined,
        encryptedToken:
          tokenInput === undefined ? existing?.encryptedToken : encryptedTokenInput,
        hostFingerprint: existing?.hostFingerprint,
        lastDeployAt: existing?.lastDeployAt,
        lastCheckAt: existing?.lastCheckAt,
        lastStatus: existing?.lastStatus,
        lastError: existing?.lastError,
      };
      // SSH 地址变了，旧指纹不再可信；服务地址（host/servicePort）变了，
      // 旧 Token 也不再属于这台服务。单独改 SSH 端口不影响已部署的服务。
      if (
        existing &&
        (existing.host !== target.host ||
          existing.sshPort !== target.sshPort ||
          existing.servicePort !== target.servicePort)
      ) {
        target.hostFingerprint = undefined;
        target.lastStatus = "unknown";
      }
      if (
        existing &&
        tokenInput === undefined &&
        (existing.host !== target.host || existing.servicePort !== target.servicePort)
      ) {
        target.encryptedToken = undefined;
      }
      const targets = existing
        ? current.targets.map((item) => (item.id === savedId ? target : item))
        : [...current.targets, target];
      return {
        ...current,
        targets,
        activeTargetId: current.activeTargetId || savedId,
      };
    });
    const views = await buildViews(next);
    return { success: true, target: views.find((view) => view.id === savedId), targets: views };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function removeChannelSyncTarget(targetId: unknown): Promise<ChannelSyncTargetActionResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  try {
    const next = await mutateStored((current) => {
      const targets = current.targets.filter((target) => target.id !== targetId);
      const activeTargetId =
        current.activeTargetId === targetId ? targets[0]?.id : current.activeTargetId;
      return { ...current, targets, activeTargetId };
    });
    return { success: true, targets: await buildViews(next) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function setActiveChannelSyncTarget(
  targetId: unknown,
): Promise<ChannelSyncTargetActionResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  try {
    const next = await mutateStored((current) => {
      if (!current.targets.some((target) => target.id === targetId)) return current;
      return { ...current, activeTargetId: targetId };
    });
    return { success: true, targets: await buildViews(next) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* ------------------------------------------------------------------ *
 * 状态与连接
 * ------------------------------------------------------------------ */

/** 当前激活目标的同步状态，兼容旧版单目标界面。 */
export async function getChannelSyncStatus(): Promise<ChannelSyncStatus> {
  const file = await readStored();
  const target = activeTarget(file);
  if (!target) {
    return {
      configured: false,
      baseUrl: "",
      tokenSet: false,
      lastBackupAt: file.state.lastBackupAt,
      lastBackupRevision: file.state.lastBackupRevision,
      lastPullAt: file.state.lastPullAt,
      lastError: file.state.lastError,
    };
  }
  const token = decryptSecret(target.encryptedToken);
  // 隧道模式不在这里主动建连：状态卡片刷新频繁，走本地记录即可，
  // 真正的 revision 会在备份 / 拉取时随操作更新。
  const endpoint = token && target.accessMode !== "tunnel"
    ? { serviceUrl: buildChannelSyncServiceUrl(target.host, target.servicePort), token }
    : null;
  // 有 Token 就问一次服务器；问不到（离线/未部署）才退回本地记录。
  const remote = endpoint ? await fetchServerSnapshotMeta(endpoint) : null;
  return {
    configured: !!token,
    activeTargetId: target.id,
    baseUrl: buildChannelSyncServiceUrl(target.host, target.servicePort),
    tokenSet: !!token,
    tokenPreview: token ? maskChannelSyncToken(token) : undefined,
    // 服务器读得到就以服务器为准；0 表示服务器上确实没有备份。
    lastBackupRevision: remote
      ? remote.revision > 0
        ? remote.revision
        : undefined
      : target.lastBackupRevision,
    lastBackupAt: remote
      ? remote.revision > 0
        ? remote.savedAt || target.lastBackupAt
        : undefined
      : target.lastBackupAt,
    lastPullAt: target.lastPullAt,
    lastError: target.lastError || file.state.lastError,
  };
}

/** 测一次服务是否可用；隧道模式会临时建立 SSH 转发。 */
export async function testChannelSyncConnection(): Promise<ChannelSyncTestResult> {
  const file = await readStored();
  const target = activeTarget(file);
  if (!target) return { success: false, error: "还没有添加渠道配置服务器。" };
  const opened = await openServiceAccess(target);
  if (!opened.ok) return { success: false, error: opened.error };
  try {
    const result = await requestJson(opened.access, "/health");
    requireOk(result);
    if (!isRecord(result.body) || result.body.ok !== true) {
      return { success: false, error: "服务响应格式不符合预期，确认地址指向 hpp-channel-sync。" };
    }
    const revision = Number.isInteger(result.body.revision) ? Number(result.body.revision) : 0;
    return { success: true, revision };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await opened.access.close();
  }
}

/**
 * SSH 环境探测：不改远端任何东西，只回报能不能部署。
 * 首次成功探测会记录主机指纹，之后指纹变化会被拒绝。
 */
export async function probeChannelSyncTargetById(
  targetId: unknown,
  overridePassword?: unknown,
): Promise<ChannelSyncProbeResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  const file = await readStored();
  const target = file.targets.find((item) => item.id === targetId);
  if (!target) return { success: false, error: "目标不存在。" };

  const resolved = await resolveCredential(target, overridePassword);
  if (!resolved.credential) return { success: false, error: resolved.error || "SSH 凭证无效。" };

  const result = await probeChannelSyncTarget({
    credential: resolved.credential,
    servicePort: target.servicePort,
    deployPath: target.deployPath,
    image: target.image,
    expectedFingerprint: target.hostFingerprint,
  });

  if (result.hostFingerprint && !target.hostFingerprint) {
    await mutateStored((current) => ({
      ...current,
      targets: current.targets.map((item) =>
        item.id === target.id ? { ...item, hostFingerprint: result.hostFingerprint } : item,
      ),
    }));
  }

  return result;
}

/** 检查「是否已部署 / 是否在跑」，HTTP 优先、失败再 SSH。 */
export async function checkChannelSyncTargetById(
  targetId: unknown,
  overridePassword?: unknown,
): Promise<ChannelSyncCheckResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, status: "unknown", error: "目标不存在。" };
  }
  const file = await readStored();
  const target = file.targets.find((item) => item.id === targetId);
  if (!target) return { success: false, status: "unknown", error: "目标不存在。" };

  const resolved = await resolveCredential(target, overridePassword);
  // 隧道模式先建本地转发：health 检查不再依赖服务器放行业务端口。
  const access = target.accessMode === "tunnel" ? await openServiceAccess(target) : null;
  const result = await checkChannelSyncTarget({
    credential: resolved.credential,
    serviceUrl: access?.ok
      ? access.access.serviceUrl
      : buildChannelSyncServiceUrl(target.host, target.servicePort),
    expectedFingerprint: target.hostFingerprint,
    image: target.image,
    servicePort: target.servicePort,
    deployPath: target.deployPath,
  });
  if (access?.ok) await access.access.close();

  await mutateStored((current) => ({
    ...current,
    targets: current.targets.map((item) =>
      item.id === target.id
        ? {
            ...item,
            lastCheckAt: result.checkedAt || new Date().toISOString(),
            lastStatus: result.status,
            lastError: result.error,
          }
        : item,
    ),
  }));

  return result;
}

/* ------------------------------------------------------------------ *
 * 部署
 * ------------------------------------------------------------------ */

export type ChannelSyncDeployListener = (event: ChannelSyncDeployEvent) => void;

type ExistingDeploymentInspection =
  | { kind: "not_deployed" }
  | { kind: "adopted"; token: string; fingerprint?: string }
  | { kind: "invalid"; error: string };

/** 保存接管到的 Token：系统安全存储优先，本地密钥兜底。 */
async function persistAdoptedToken(
  targetId: string,
  token: string,
  fingerprint?: string,
): Promise<ChannelSyncTargetActionResult> {
  const encryptedToken = encryptSecret(token, { allowLocalFallback: true });
  if (!encryptedToken) {
    return { success: false, error: "系统安全存储和本地密钥都不可用，无法保存 Token。" };
  }
  const next = await mutateStored((current) => ({
    ...current,
    activeTargetId: current.activeTargetId || targetId,
    targets: current.targets.map((item) =>
      item.id === targetId
        ? {
            ...item,
            encryptedToken,
            // 首次接管时记录指纹；已有指纹且不一致的连接根本到不了这里。
            hostFingerprint: item.hostFingerprint || fingerprint,
            lastStatus: "running",
            lastCheckAt: new Date().toISOString(),
            lastError: undefined,
          }
        : item,
    ),
  }));
  const views = await buildViews(next);
  return {
    success: true,
    target: views.find((view) => view.id === targetId),
    targets: views,
  };
}

/**
 * 部署前判断远端是不是已经有一份能用的部署。
 *
 * - 容器 running + `.env` 有 Token + `/health` 通过：返回 adopted，直接接管；
 * - 容器没在跑：返回 not_deployed，走正常部署；
 * - 容器在跑但 Token / 服务校验失败：返回 invalid，宁可停下来也不覆盖。
 */
async function inspectExistingDeployment(
  target: ChannelSyncTarget,
  credential: SshCredential,
): Promise<ExistingDeploymentInspection> {
  const probe = await probeChannelSyncTarget({
    credential,
    servicePort: target.servicePort,
    deployPath: target.deployPath,
    image: target.image,
    expectedFingerprint: target.hostFingerprint,
  });
  if (!probe.success) {
    return { kind: "invalid", error: probe.error || "无法探测远端部署状态。" };
  }
  if (probe.containerStatus !== "running") {
    return { kind: "not_deployed" };
  }

  const remote = await readRemoteChannelSyncToken({
    credential,
    deployPath: target.deployPath,
    expectedFingerprint: target.hostFingerprint,
  });
  if (!remote.success || !remote.token) {
    return {
      kind: "invalid",
      error: remote.error || "服务器上已有容器，但没有读到可用的 Token。",
    };
  }

  const opened = await openServiceAccess(target, { token: remote.token, credential });
  if (!opened.ok) {
    return {
      kind: "invalid",
      error: `服务器上已有容器，但服务不可达：${opened.error}`,
    };
  }
  try {
    const result = await requestJson(opened.access, "/health");
    requireOk(result);
    if (!isRecord(result.body) || result.body.ok !== true) {
      return {
        kind: "invalid",
        error: "服务器上已有容器，但 Token 校验失败：请确认服务端口填写正确。",
      };
    }
  } catch (error) {
    return {
      kind: "invalid",
      error: `服务器上已有容器，但服务不可达：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await opened.access.close();
  }

  return { kind: "adopted", token: remote.token, fingerprint: remote.fingerprint };
}

/**
 * 接管服务器上已有的部署：从部署目录的 `.env` 读回 Token，用 `/health`
 * 校验后保存到本机。
 *
 * 用于换电脑 / 重装 Hpp：远端容器和 data/ 都还在，不需要重新部署，也不会
 * 重启服务。读回来的 Token 仍然走系统安全存储（不可用时走本地密钥）。
 */
export async function adoptChannelSyncTargetById(
  targetId: unknown,
  overridePassword?: unknown,
): Promise<ChannelSyncTargetActionResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  const file = await readStored();
  const target = file.targets.find((item) => item.id === targetId);
  if (!target) return { success: false, error: "目标不存在。" };

  const resolved = await resolveCredential(target, overridePassword);
  if (!resolved.credential) return { success: false, error: resolved.error || "SSH 凭证无效。" };

  const existing = await inspectExistingDeployment(target, resolved.credential);
  if (existing.kind === "invalid") return { success: false, error: existing.error };
  if (existing.kind === "not_deployed") {
    return { success: false, error: "服务器上没有检测到运行中的部署，请直接部署。" };
  }
  try {
    return await persistAdoptedToken(target.id, existing.token, existing.fingerprint);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 部署或更新服务。幂等：已有容器会重建，`data/` 卷保留。
 * 首次部署生成 Token 并加密保存；后续更新沿用原 Token。
 */
export async function deployChannelSyncTargetById(
  targetId: unknown,
  overridePassword?: unknown,
  onEvent?: ChannelSyncDeployListener,
): Promise<ChannelSyncDeployResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  const file = await readStored();
  const target = file.targets.find((item) => item.id === targetId);
  if (!target) return { success: false, error: "目标不存在。" };

  const resolved = await resolveCredential(target, overridePassword);
  if (!resolved.credential) return { success: false, error: resolved.error || "SSH 凭证无效。" };

  let serverSource: string;
  try {
    serverSource = await readNasServerSource();
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }

  const existingToken = decryptSecret(target.encryptedToken);
  // 本地没有可用 Token（换机 / 密文解不开）时，先看远端是不是已经部署好了：
  // 能用就直接接管，绝不为了拿 Token 去重启正在跑的容器。
  if (!existingToken) {
    const existing = await inspectExistingDeployment(target, resolved.credential);
    if (existing.kind === "invalid") {
      return { success: false, error: existing.error };
    }
    if (existing.kind === "adopted") {
      try {
        onEvent?.({
          kind: "log",
          phase: "done",
          message: "检测到服务器上已有部署，直接接管（未重启容器）",
        });
        const adopted = await persistAdoptedToken(target.id, existing.token, existing.fingerprint);
        return { ...adopted, adopted: true };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  const token = existingToken || createChannelSyncToken();
  const serviceUrl = buildChannelSyncServiceUrl(target.host, target.servicePort);

  const outcome = await deployChannelSyncService({
    credential: resolved.credential,
    servicePort: target.servicePort,
    deployPath: target.deployPath,
    image: target.image,
    token,
    serverSource,
    serviceUrl,
    expectedFingerprint: target.hostFingerprint,
    accessMode: target.accessMode,
    onEvent,
  });

  const encryptedToken = outcome.success
    ? encryptSecret(token, { allowLocalFallback: true }) || target.encryptedToken
    : target.encryptedToken;

  try {
    const next = await mutateStored((current) => ({
      ...current,
      // 部署成功就把当前目标切到它：否则界面状态卡片还在读另一个目标，
      // 表现为「部署成功了但 Token 显示未保存」。
      activeTargetId: outcome.success ? target.id : current.activeTargetId || target.id,
      targets: current.targets.map((item) =>
        item.id === target.id
          ? {
              ...item,
              // 首次连接成功后记录指纹；后续不匹配时连接不会成功，也不会覆盖。
              hostFingerprint: outcome.fingerprint
                ? item.hostFingerprint || outcome.fingerprint
                : item.hostFingerprint,
              encryptedToken,
              lastDeployAt: outcome.success ? new Date().toISOString() : item.lastDeployAt,
              lastStatus: outcome.success ? "running" : item.lastStatus,
              lastError: outcome.error,
            }
          : item,
      ),
    }));
    const views = await buildViews(next);
    return {
      success: outcome.success,
      error: outcome.error,
      target: views.find((view) => view.id === target.id),
    };
  } catch (error) {
    return {
      success: outcome.success,
      error: outcome.error || (error instanceof Error ? error.message : String(error)),
    };
  }
}

/* ------------------------------------------------------------------ *
 * 卸载远端部署
 * ------------------------------------------------------------------ */

/**
 * 删除远端容器。默认保留 `data/` 里的备份，只有 removeData 为真时才删目录。
 * 成功后清掉本地 Token（服务已经没了，旧 Token 不再可用）。
 */
export async function undeployChannelSyncTargetById(
  targetId: unknown,
  options: ChannelSyncUndeployOptions = {},
): Promise<ChannelSyncTargetActionResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  const file = await readStored();
  const target = file.targets.find((item) => item.id === targetId);
  if (!target) return { success: false, error: "目标不存在。" };

  const resolved = await resolveCredential(target, options);
  if (!resolved.credential) return { success: false, error: resolved.error || "SSH 凭证无效。" };

  const outcome = await undeployChannelSyncService({
    credential: resolved.credential,
    deployPath: target.deployPath,
    removeData: options.removeData === true,
    expectedFingerprint: target.hostFingerprint,
  });

  const checkedAt = new Date().toISOString();
  const next = await mutateStored((current) => ({
    ...current,
    targets: current.targets.map((item) =>
      item.id === target.id
        ? {
            ...item,
            lastCheckAt: checkedAt,
            lastStatus: outcome.success ? "not_deployed" : item.lastStatus,
            lastError: outcome.success ? undefined : outcome.error,
            // 容器被删除后旧 Token 一定失效，避免下次误用它去备份。
            encryptedToken: outcome.success ? undefined : item.encryptedToken,
          }
        : item,
    ),
  }));

  return {
    success: outcome.success,
    error: outcome.error,
    targets: await buildViews(next),
  };
}

/* ------------------------------------------------------------------ *
 * 备份 / 拉取
 * ------------------------------------------------------------------ */

/** 上传当前所有渠道。payload 必须是合法的 Hpp 导出结构。 */
export async function backupChannelConfigs(payload: unknown): Promise<ChannelSyncBackupResult> {
  if (!isValidAgentConfigExport(payload)) {
    return { success: false, error: "配置包格式无效，未上传。", agentCount: 0, providerCount: 0 };
  }
  const { agentCount, providerCount } = countChannelSyncProviders(payload);
  if (providerCount === 0) {
    return { success: false, error: "当前没有可备份的渠道。", agentCount, providerCount };
  }

  const file = await readStored();
  const target = activeTarget(file);
  if (!target) {
    return { success: false, error: "还没有添加渠道配置服务器。", agentCount, providerCount };
  }
  const opened = await openServiceAccess(target);
  if (!opened.ok) {
    return {
      success: false,
      error: opened.error,
      agentCount,
      providerCount,
    };
  }

  try {
    const result = await requestJson(opened.access, CHANNEL_SYNC_SNAPSHOT_PATH, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    requireOk(result);
    const meta = extractSnapshotMeta(result.body);
    if (!meta) throw new Error("服务器返回的时间戳格式无效。");

    await mutateStored((current) => ({
      ...current,
      state: { ...current.state, lastError: undefined },
      targets: current.targets.map((item) =>
        item.id === target.id
          ? {
              ...item,
              lastBackupAt: meta.savedAt,
              lastBackupRevision: meta.revision,
              lastError: undefined,
            }
          : item,
      ),
    }));
    return { success: true, ...meta, agentCount, providerCount };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await mutateStored((current) => ({
      ...current,
      state: { ...current.state, lastError: message },
      targets: current.targets.map((item) =>
        item.id === target.id ? { ...item, lastError: message } : item,
      ),
    })).catch(() => undefined);
    return { success: false, error: message, agentCount, providerCount };
  } finally {
    await opened.access.close();
  }
}

/** 下载最新快照；写本地配置仍走渲染端的冲突确认流程。 */
export async function pullChannelConfigs(): Promise<ChannelSyncPullResult> {
  const file = await readStored();
  const target = activeTarget(file);
  if (!target) return { success: false, error: "还没有添加渠道配置服务器。" };
  const opened = await openServiceAccess(target);
  if (!opened.ok) return { success: false, error: opened.error };

  try {
    const result = await requestJson(opened.access, CHANNEL_SYNC_SNAPSHOT_PATH);
    requireOk(result);
    if (!isRecord(result.body) || !isValidAgentConfigExport(result.body.payload)) {
      return { success: false, error: "服务器上的数据不是有效的 Hpp 渠道配置包。" };
    }
    const meta = extractSnapshotMeta(result.body);
    if (!meta) return { success: false, error: "服务器返回的快照元信息无效。" };

    const pulledAt = new Date().toISOString();
    await mutateStored((current) => ({
      ...current,
      state: { ...current.state, lastError: undefined },
      targets: current.targets.map((item) =>
        item.id === target.id
          ? { ...item, lastPullAt: pulledAt, lastError: undefined }
          : item,
      ),
    }));
    return {
      success: true,
      snapshot: meta,
      data: result.body.payload as AgentConfigExportData,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await mutateStored((current) => ({
      ...current,
      state: { ...current.state, lastError: message },
      targets: current.targets.map((item) =>
        item.id === target.id ? { ...item, lastError: message } : item,
      ),
    })).catch(() => undefined);
    return { success: false, error: message };
  } finally {
    await opened.access.close();
  }
}

/** 让渲染端能手动清除指纹（换机器 / 重装系统后）。 */
export async function clearChannelSyncTargetFingerprint(
  targetId: unknown,
): Promise<ChannelSyncTargetActionResult> {
  if (typeof targetId !== "string" || !targetId) {
    return { success: false, error: "目标不存在。" };
  }
  const next = await mutateStored((current) => ({
    ...current,
    targets: current.targets.map((item) =>
      item.id === targetId ? { ...item, hostFingerprint: undefined } : item,
    ),
  }));
  return { success: true, targets: await buildViews(next) };
}

/**
 * IPC 边界兜底：任何未预期异常都必须变成结果对象。
 *
 * 没有这一层时，SSH 相关的底层错误（例如连接在握手阶段被对端打断）会以
 * 未捕获异常的形式冒到 Electron 主进程，弹出「A JavaScript error occurred
 * in the main process」并中断当前操作。
 */
function guard<T extends { success: boolean; error?: string }>(
  label: string,
  fallback: T,
  run: () => Promise<T>,
): Promise<T> {
  return run().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[Hpp] channelSync:${label} 失败`, error);
    return { ...fallback, success: false, error: message || "操作失败。" } as T;
  });
}

export function registerChannelSyncHandlers(): void {
  ipcMain.handle("channelSync:getStatus", () =>
    guard("getStatus", { success: true, status: undefined } as never, async () =>
      getChannelSyncStatus() as never,
    ),
  );
  ipcMain.handle("channelSync:listTargets", () =>
    guard("listTargets", { success: true, targets: [] as ChannelSyncTargetView[] } as never, async () =>
      listChannelSyncTargets() as never,
    ),
  );
  ipcMain.handle("channelSync:getSecretStorageStatus", async () =>
    getChannelSyncSecretStorageStatus(),
  );
  ipcMain.handle("channelSync:saveTarget", (_event, input: unknown) =>
    guard(
      "saveTarget",
      { success: false, error: "保存失败。" } as ChannelSyncTargetActionResult,
      () => saveChannelSyncTarget(input),
    ),
  );
  ipcMain.handle("channelSync:removeTarget", (_event, targetId: unknown) =>
    guard(
      "removeTarget",
      { success: false, error: "删除失败。" } as ChannelSyncTargetActionResult,
      () => removeChannelSyncTarget(targetId),
    ),
  );
  ipcMain.handle("channelSync:setActiveTarget", (_event, targetId: unknown) =>
    guard(
      "setActiveTarget",
      { success: false, error: "切换失败。" } as ChannelSyncTargetActionResult,
      () => setActiveChannelSyncTarget(targetId),
    ),
  );
  ipcMain.handle("channelSync:clearFingerprint", (_event, targetId: unknown) =>
    guard(
      "clearFingerprint",
      { success: false, error: "清除失败。" } as ChannelSyncTargetActionResult,
      () => clearChannelSyncTargetFingerprint(targetId),
    ),
  );
  ipcMain.handle("channelSync:test", () =>
    guard("test", { success: false, error: "连接测试失败。" } as ChannelSyncTestResult, () =>
      testChannelSyncConnection(),
    ),
  );
  ipcMain.handle("channelSync:pickPrivateKey", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择 SSH 私钥",
      properties: ["openFile"],
      filters: [
        { name: "SSH 私钥", extensions: ["pem", "key", "rsa", "ed25519", "ecdsa", "openssh"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const keyPath = result.filePaths[0];
    return { path: keyPath, name: basename(keyPath) };
  });
  ipcMain.handle("channelSync:adoptTarget", (_event, targetId: unknown, override: unknown) =>
    guard(
      "adoptTarget",
      { success: false, error: "接管失败。" } as ChannelSyncTargetActionResult,
      () => adoptChannelSyncTargetById(targetId, override),
    ),
  );
  ipcMain.handle("channelSync:probeTarget", (_event, targetId: unknown, override: unknown) =>
    guard(
      "probeTarget",
      { success: false, error: "探测失败。" } as ChannelSyncProbeResult,
      () => probeChannelSyncTargetById(targetId, override),
    ),
  );
  ipcMain.handle("channelSync:checkTarget", (_event, targetId: unknown, override: unknown) =>
    guard(
      "checkTarget",
      { success: false, status: "unknown", error: "检查失败。" } as ChannelSyncCheckResult,
      () => checkChannelSyncTargetById(targetId, override),
    ),
  );
  ipcMain.handle("channelSync:deployTarget", (event, targetId: unknown, override: unknown) =>
    guard(
      "deployTarget",
      { success: false, error: "部署失败。" } as ChannelSyncDeployResult,
      () =>
        deployChannelSyncTargetById(targetId, override, (progress) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("channelSync:deployProgress", { targetId, ...progress });
          }
        }),
    ),
  );
  ipcMain.handle(
    "channelSync:undeployTarget",
    (_event, targetId: unknown, options: ChannelSyncUndeployOptions) =>
      guard(
        "undeployTarget",
        { success: false, error: "卸载失败。" } as ChannelSyncTargetActionResult,
        () => undeployChannelSyncTargetById(targetId, options),
      ),
  );
  ipcMain.handle("channelSync:backup", (_event, payload: unknown) =>
    guard(
      "backup",
      { success: false, error: "备份失败。", agentCount: 0, providerCount: 0 } as ChannelSyncBackupResult,
      () => backupChannelConfigs(payload),
    ),
  );
  ipcMain.handle("channelSync:pull", () =>
    guard("pull", { success: false, error: "拉取失败。" } as ChannelSyncPullResult, () =>
      pullChannelConfigs(),
    ),
  );
}
