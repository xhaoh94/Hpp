import { app, ipcMain, type BrowserWindow } from "electron";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { networkInterfaces, hostname } from "os";
import { access, mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { extname, join, resolve, sep } from "path";
import QRCode from "qrcode";
import { getHppDataDir } from "../utils/hpp-data-dir";
import { WebSocket, WebSocketServer } from "ws";
import { ZodError } from "zod";
import {
  buildRemoteCandidateUrls,
  createRemotePairingUri,
  formatRemoteOrigin,
} from "../../shared/remote-addresses";
import {
  DEFAULT_REMOTE_PORT,
  MAX_REMOTE_REQUEST_BYTES,
  REMOTE_HISTORY_PAGE_SIZE,
  REMOTE_PROTOCOL_VERSION,
  parseRemoteRequest,
  remoteAuthEnvelopeSchema,
  remotePairRequestSchema,
  type RemoteAccessStatus,
  type RemoteAgent,
  type RemoteCatalogSnapshot,
  type RemoteChatMessage,
  type RemoteDeviceInfo,
  type RemoteEventName,
  type RemoteInteraction,
  type RemotePairingOffer,
  type RemoteProject,
  type RemoteQueuedMessage,
  type RemoteRendererPublish,
  type RemoteServerEnvelope,
  type RemoteSessionConfig,
} from "../../shared/remote-protocol";

export type StoredRemoteDevice = RemoteDeviceInfo & {
  tokenHash: string;
  /** 手机端持久化的安装级标识，重复配对时据此复用同一条记录。 */
  clientId: string;
};

type RemoteConfigFile = {
  version: 1;
  hostId: string;
  enabled: boolean;
  bindAddress: string;
  advertiseAddress: string;
  port: number;
  devices: StoredRemoteDevice[];
};

type PendingRendererCommand = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type AuthenticatedSocket = WebSocket & {
  deviceId?: string;
  authenticated?: boolean;
  /**
   * 已经通过 session.get 拉取过历史、需要继续接收全量 replace 的会话。
   * 新连接在拉取前不订阅任何会话，避免连接瞬间被一段大历史灌满发送队列。
   */
  hydratedSessions?: Set<string>;
};

const CONFIG_VERSION = 1 as const;
const AUTH_TIMEOUT_MS = 10000;
const COMMAND_TIMEOUT_MS = 30_000;
const SESSION_CREATE_TIMEOUT_MS = 60_000;
// 手动压缩要等后端跑完摘要，桌面侧也给了 3 分钟；远程不能先超时。
const SESSION_COMPACT_TIMEOUT_MS = 200_000;
const PAIRING_TTL_MS = 5 * 60_000;
const PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const PAIR_RATE_LIMIT_MAX = 5;
// 这是单个 socket 的待发送队列上限。它必须明显大于一次 session.get 的
// 历史页（50 条）和渲染层快照里单个会话的数据量：ws 的 bufferedAmount
// 在慢速组网链路上会短暂停在消息大小附近，阈值过低会在发出大页之后把
// 紧随其后的普通广播误判成慢客户端并 terminate，客户端重连又触发快照，
// 形成无限重连。真正卡死的连接仍会被这里踢掉。
const MAX_REMOTE_SOCKET_BUFFERED_BYTES = 16 * 1024 * 1024;
const IDEMPOTENCY_LIMIT = 500;

const jsonHeaders = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};

const webContentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".webp": "image/webp",
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function safeHashEquals(expectedHex: string, value: string) {
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(sha256(value), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function getNetworkAddresses() {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (!entry.internal && entry.family === "IPv4") addresses.add(entry.address);
    }
  }
  return [...addresses];
}

function normalizePort(value: unknown) {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Port must be between 1024 and 65535.");
  }
  return port;
}

/** 读取配置文件时只接受带 clientId 的新格式设备；旧格式直接丢弃，等待重新配对。 */
export function parseStoredDevices(value: unknown): StoredRemoteDevice[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((device): StoredRemoteDevice[] => {
    if (!device || typeof device !== "object" || Array.isArray(device)) return [];
    const candidate = device as Record<string, unknown>;
    if (typeof candidate.id !== "string" || typeof candidate.name !== "string" ||
      typeof candidate.tokenHash !== "string" || typeof candidate.createdAt !== "string") return [];
    const clientId = typeof candidate.clientId === "string" ? candidate.clientId.trim() : "";
    if (clientId.length < 8 || clientId.length > 128) return [];
    return [{
      id: candidate.id,
      name: candidate.name,
      tokenHash: candidate.tokenHash,
      createdAt: candidate.createdAt,
      ...(typeof candidate.lastConnectedAt === "string" ? { lastConnectedAt: candidate.lastConnectedAt } : {}),
      clientId,
    }];
  });
}

/**
 * 同一条手机安装记录只保留一条设备记录。
 *
 * 手机端每次重新扫码都会拿回一个 token；如果按设备名去重会误伤同名手机，
 * 所以用手机自己持久化的 `clientId` 作为稳定身份。命中已有记录时只轮换
 * token 和名称，保留设备 ID 与创建时间。
 */
export function upsertPairedDevice(
  devices: StoredRemoteDevice[],
  input: { clientId: string; name: string; tokenHash: string; id?: string; createdAt?: string },
): { device: StoredRemoteDevice; created: boolean } {
  const clientId = input.clientId.trim();
  const existing = devices.find((device) => device.clientId === clientId);
  if (existing) {
    existing.name = input.name;
    existing.tokenHash = input.tokenHash;
    return { device: existing, created: false };
  }
  const device: StoredRemoteDevice = {
    id: input.id || randomUUID(),
    name: input.name,
    tokenHash: input.tokenHash,
    createdAt: input.createdAt || new Date().toISOString(),
    clientId,
  };
  devices.push(device);
  return { device, created: true };
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("Request body is too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    request.on("error", reject);
  });
}

class RemoteAccessServer {
  private config: RemoteConfigFile | null = null;
  private httpServer: ReturnType<typeof createServer> | null = null;
  private webSocketServer: WebSocketServer | null = null;
  private runningError: string | undefined;
  private getWindow: () => BrowserWindow | null = () => null;
  private pairing: { id: string; secretHash: string; expiresAt: number } | null = null;
  private pairAttempts = new Map<string, number[]>();
  private sockets = new Set<AuthenticatedSocket>();
  private catalog: RemoteProject[] = [];
  private agents: RemoteAgent[] = [];
  private messages = new Map<string, RemoteChatMessage[]>();
  // 远程消息 upsert 的高频路径按 ID 定位，避免每次流式更新都复制并线性查找整段历史。
  private messageIndexes = new Map<string, Map<string, number>>();
  private queues = new Map<string, RemoteQueuedMessage[]>();
  private interactions = new Map<string, RemoteInteraction | null>();
  private configs = new Map<string, RemoteSessionConfig>();
  private revisions = new Map<string, number>();
  private hostEpoch = randomUUID();
  private rendererReady = false;
  private pendingRendererCommands = new Map<string, PendingRendererCommand>();
  private commandResults = new Map<string, Map<string, unknown>>();
  private inFlightCommandResults = new Map<string, Map<string, Promise<unknown>>>();
  private webRoot: string | null = null;
  private lastNotifiedClientCount = -1;

  private get configPath() {
    return join(getHppDataDir(), "remote-access.json");
  }

  async initialize(getWindow: () => BrowserWindow | null) {
    this.getWindow = getWindow;
    await this.loadConfig();
    // loadConfig() 在配置文件不存在时才使用默认 enabled=true；已有的
    // enabled=false 是用户明确关闭远程访问，重启时必须保持关闭。
    this.webRoot = await this.findWebRoot();
    this.registerIpc();
    await this.start();
  }

  private async loadConfig() {
    try {
      const raw = JSON.parse(await readFile(this.configPath, "utf8")) as Partial<RemoteConfigFile>;
      // 不兼容没有 clientId 的旧设备记录：旧格式无法可靠区分同名手机，
      // 直接丢弃，升级后重新扫码一次即可。新格式要求 clientId 必填。
      const devices = parseStoredDevices(raw.devices);
      const droppedLegacyDevices = Array.isArray(raw.devices) ? raw.devices.length - devices.length : 0;
      this.config = {
        version: CONFIG_VERSION,
        hostId: typeof raw.hostId === "string" && raw.hostId ? raw.hostId : randomUUID(),
        enabled: raw.enabled === true,
        bindAddress: typeof raw.bindAddress === "string" && raw.bindAddress ? raw.bindAddress : "0.0.0.0",
        advertiseAddress: typeof raw.advertiseAddress === "string" ? raw.advertiseAddress : "",
        port: normalizePort(raw.port ?? DEFAULT_REMOTE_PORT),
        devices,
      };
      if (droppedLegacyDevices > 0) await this.saveConfig();
    } catch {
      this.config = {
        version: CONFIG_VERSION,
        hostId: randomUUID(),
        enabled: true,
        bindAddress: "0.0.0.0",
        advertiseAddress: "",
        port: DEFAULT_REMOTE_PORT,
        devices: [],
      };
      await this.saveConfig();
    }
  }

  private async saveConfig() {
    if (!this.config) return;
    const directory = getHppDataDir();
    const tempPath = `${this.configPath}.tmp`;
    await mkdir(directory, { recursive: true });
    await writeFile(tempPath, JSON.stringify(this.config, null, 2), "utf8");
    try {
      await rename(tempPath, this.configPath);
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  private async findWebRoot() {
    // Prefer the freshly built bundle (npm run mobile:build) over stale
    // snapshots. The first candidate historically resolved to
    // out/mobile (a leftover copy from an old build) when running from the
    // electron-vite output directory, which served an outdated bundle without
    // newer features (e.g. the guidance bubble). The source directory's
    // index.html is the vite dev entry (it references /src/main.tsx) and is
    // never servable as a static bundle, so it must not be picked.
    const candidates = [
      join(process.cwd(), "mobile", "dist"),
      join(app.getAppPath(), "out", "mobile"),
      join(process.cwd(), "out", "mobile"),
    ];
    for (const candidate of [...new Set(candidates.map((item) => resolve(item)))]) {
      try {
        await access(join(candidate, "index.html"));
        return candidate;
      } catch {
        // Try the next development or packaged output location.
      }
    }
    return null;
  }

  private registerIpc() {
    ipcMain.handle("remote:getStatus", () => this.getStatus());
    ipcMain.handle("remote:configure", async (_event, patch: Partial<Pick<RemoteAccessStatus, "enabled" | "bindAddress" | "advertiseAddress" | "port">>) => {
      if (!this.config) throw new Error("Remote access is not initialized.");
      const previous = { ...this.config };
      this.config.enabled = patch.enabled ?? this.config.enabled;
      this.config.bindAddress = typeof patch.bindAddress === "string" && patch.bindAddress.trim()
        ? patch.bindAddress.trim()
        : this.config.bindAddress;
      this.config.advertiseAddress = typeof patch.advertiseAddress === "string"
        ? patch.advertiseAddress.trim()
        : this.config.advertiseAddress;
      if (patch.port !== undefined) this.config.port = normalizePort(patch.port);
      await this.saveConfig();
      const needsRestart = previous.bindAddress !== this.config.bindAddress || previous.port !== this.config.port;
      if (!this.config.enabled) await this.stop();
      else if (!this.httpServer || needsRestart) {
        await this.stop();
        await this.start();
      }
      return this.getStatus();
    });
    ipcMain.handle("remote:beginPairing", () => this.beginPairing());
    ipcMain.handle("remote:revokeDevice", async (_event, deviceId: string) => this.revokeDevice(deviceId));
    ipcMain.on("remote:publish", (_event, update: RemoteRendererPublish) => this.applyRendererPublish(update));
    ipcMain.on("remote:commandResult", (_event, result: { commandId?: unknown; success?: unknown; payload?: unknown; error?: unknown }) => {
      if (typeof result?.commandId !== "string") return;
      const pending = this.pendingRendererCommands.get(result.commandId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRendererCommands.delete(result.commandId);
      if (result.success === false) pending.reject(new Error(typeof result.error === "string" ? result.error : "Remote command failed."));
      else pending.resolve(result.payload);
    });
  }

  private getStatus(): RemoteAccessStatus {
    const config = this.config!;
    const addresses = getNetworkAddresses();
    return {
      enabled: config.enabled,
      running: !!this.httpServer,
      connectedClients: this.connectedClientCount(),
      bindAddress: config.bindAddress,
      port: config.port,
      advertiseAddress: config.advertiseAddress || addresses[0] || "127.0.0.1",
      hostId: config.hostId,
      hostName: hostname(),
      addresses,
      devices: config.devices.map(({ tokenHash: _tokenHash, clientId: _clientId, ...device }) => device),
      error: this.runningError,
    };
  }

  private connectedClientCount(): number {
    let count = 0;
    for (const socket of this.sockets) {
      if (socket.authenticated && socket.readyState === WebSocket.OPEN) count += 1;
    }
    return count;
  }

  // 客户端数量变化必须通知渲染层：没有客户端看着时，渲染层会跳过流式
  // upsert 的 sanitize + IPC structured clone（见 useRemoteBridge 的门控），
  // 客户端连上来的瞬间再由渲染层补全量快照。
  private notifyRendererClientCount(): void {
    const count = this.connectedClientCount();
    if (count === this.lastNotifiedClientCount) return;
    this.lastNotifiedClientCount = count;
    const window = this.getWindow();
    if (!window || window.webContents.isDestroyed()) return;
    window.webContents.send("remote:clients", { connected: count });
  }

  // 设备最后一个 socket 断开时通知渲染层：渲染层据此释放该设备的队列编辑锁，
  // 避免设备离线后锁悬挂、阻塞队列派发。同设备还有在线 socket（多标签页）时不通知。
  private notifyRendererDeviceDisconnected(socket: AuthenticatedSocket): void {
    const deviceId = socket.deviceId;
    if (!deviceId) return;
    const stillConnected = [...this.sockets].some((candidate) => (
      candidate !== socket && candidate.authenticated === true &&
      candidate.deviceId === deviceId && candidate.readyState === WebSocket.OPEN
    ));
    if (stillConnected) return;
    const window = this.getWindow();
    if (!window || window.webContents.isDestroyed()) return;
    window.webContents.send("remote:clientDisconnected", { deviceId });
  }

  private getConnectionUrls() {
    const status = this.getStatus();
    const listensOnAllInterfaces = status.bindAddress === "0.0.0.0" || status.bindAddress === "::";
    const addresses = listensOnAllInterfaces ? status.addresses : [status.bindAddress];
    return buildRemoteCandidateUrls(status.advertiseAddress, addresses, status.port);
  }

  private async start() {
    if (this.httpServer || !this.config?.enabled) return;
    const config = this.config;
    this.runningError = undefined;
    const httpServer = createServer((request, response) => void this.handleHttp(request, response));
    const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_REMOTE_REQUEST_BYTES });
    httpServer.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url || "/", "http://localhost");
      if (url.pathname !== "/api/v1/ws") {
        socket.destroy();
        return;
      }
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit("connection", webSocket, request);
      });
    });
    webSocketServer.on("connection", (socket) => this.handleSocket(socket as AuthenticatedSocket));

    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(config.port, config.bindAddress, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
      this.httpServer = httpServer;
      this.webSocketServer = webSocketServer;
    } catch (error) {
      this.runningError = errorMessage(error);
      webSocketServer.close();
      httpServer.close();
    }
  }

  private async stop() {
    for (const socket of this.sockets) socket.close(1001, "Remote access stopped");
    this.sockets.clear();
    this.notifyRendererClientCount();
    this.webSocketServer?.close();
    this.webSocketServer = null;
    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private writeJson(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, jsonHeaders);
    response.end(JSON.stringify(body));
  }

  private async serveWebAsset(request: IncomingMessage, response: ServerResponse, pathname: string) {
    if (request.method !== "GET" && request.method !== "HEAD") return false;
    if (!this.webRoot) this.webRoot = await this.findWebRoot();
    if (!this.webRoot) return false;
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const root = resolve(this.webRoot);
    let filePath = resolve(root, relativePath);
    if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) return false;

    let content: Buffer;
    try {
      content = await readFile(filePath);
    } catch {
      if (extname(relativePath)) return false;
      filePath = join(root, "index.html");
      try {
        content = await readFile(filePath);
      } catch {
        return false;
      }
    }

    const extension = extname(filePath).toLowerCase();
    const immutableAsset = relativePath.startsWith("assets/");
    response.writeHead(200, {
      "Content-Type": webContentTypes[extension] || "application/octet-stream",
      "Cache-Control": immutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http: https: ws: wss:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "Service-Worker-Allowed": "/",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : content);
    return true;
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse) {
    if (request.method === "OPTIONS") {
      response.writeHead(204, jsonHeaders);
      response.end();
      return;
    }
    const url = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/api/v1/health") {
      this.writeJson(response, 200, {
        ok: true,
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        hostId: this.config?.hostId,
        hostName: hostname(),
        rendererReady: this.rendererReady,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/pair") {
      const ip = request.socket.remoteAddress || "unknown";
      if (!this.allowPairAttempt(ip)) {
        this.writeJson(response, 429, { ok: false, error: "Too many pairing attempts." });
        return;
      }
      try {
        const payload = remotePairRequestSchema.parse(await readJsonBody(request));
        const pairing = this.pairing;
        if (
          !pairing || pairing.expiresAt < Date.now() || pairing.id !== payload.pairingId ||
          !safeHashEquals(pairing.secretHash, payload.secret)
        ) {
          this.writeJson(response, 401, { ok: false, error: "Pairing offer is invalid or expired." });
          return;
        }
        this.pairing = null;
        const token = randomBytes(32).toString("base64url");
        const { device } = upsertPairedDevice(this.config!.devices, {
          clientId: payload.clientId,
          name: payload.deviceName,
          tokenHash: sha256(token),
        });
        await this.saveConfig();
        this.writeJson(response, 200, {
          ok: true,
          protocolVersion: REMOTE_PROTOCOL_VERSION,
          hostId: this.config!.hostId,
          hostName: hostname(),
          deviceId: device.id,
          token,
          connectionUrls: this.getConnectionUrls(),
        });
      } catch (error) {
        this.writeJson(response, error instanceof ZodError ? 400 : 500, { ok: false, error: errorMessage(error) });
      }
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      this.writeJson(response, 404, { ok: false, error: "Not found." });
      return;
    }
    if (await this.serveWebAsset(request, response, url.pathname)) return;
    this.writeJson(response, 404, { ok: false, error: "Not found." });
  }

  private allowPairAttempt(ip: string) {
    const cutoff = Date.now() - PAIR_RATE_LIMIT_WINDOW_MS;
    const attempts = (this.pairAttempts.get(ip) || []).filter((time) => time >= cutoff);
    if (attempts.length >= PAIR_RATE_LIMIT_MAX) return false;
    attempts.push(Date.now());
    this.pairAttempts.set(ip, attempts);
    return true;
  }

  private handleSocket(socket: AuthenticatedSocket) {
    this.sockets.add(socket);
    const authTimer = setTimeout(() => socket.close(4401, "Authentication timed out"), AUTH_TIMEOUT_MS);
    socket.on("message", async (raw) => {
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        const value = JSON.parse(text);
        if (!socket.authenticated) {
          const auth = remoteAuthEnvelopeSchema.parse(value);
          const device = this.config?.devices.find((candidate) => candidate.id === auth.deviceId);
          if (!device || !safeHashEquals(device.tokenHash, auth.token)) {
            socket.close(4401, "Authentication failed");
            return;
          }
          clearTimeout(authTimer);
          socket.authenticated = true;
          socket.deviceId = device.id;
          socket.hydratedSessions = new Set();
          device.lastConnectedAt = new Date().toISOString();
          void this.saveConfig();
          this.notifyRendererClientCount();
          this.sendResponse(socket, auth.requestId, "auth", {
            hostId: this.config!.hostId,
            hostName: hostname(),
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            connectionUrls: this.getConnectionUrls(),
          });
          return;
        }

        const request = parseRemoteRequest(value);
        const payload = await this.handleRemoteRequest(socket, request.name, request.payload);
        this.sendResponse(socket, request.requestId, request.name, payload);
      } catch (error) {
        const requestId = (() => {
          try {
            const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
            return typeof parsed.requestId === "string" ? parsed.requestId : randomUUID();
          } catch {
            return randomUUID();
          }
        })();
        this.sendError(socket, requestId, "request", error instanceof ZodError ? "INVALID_REQUEST" : "REQUEST_FAILED", errorMessage(error));
      }
    });
    socket.on("close", () => {
      clearTimeout(authTimer);
      this.sockets.delete(socket);
      this.notifyRendererClientCount();
      this.notifyRendererDeviceDisconnected(socket);
    });
    socket.on("error", () => {
      this.sockets.delete(socket);
      this.notifyRendererClientCount();
      this.notifyRendererDeviceDisconnected(socket);
    });
  }

  private async handleRemoteRequest(socket: AuthenticatedSocket, name: string, payload: Record<string, unknown>) {
    if (!this.rendererReady && name !== "catalog.get") throw new Error("Desktop UI is not ready.");
    if (name === "catalog.get") {
      return { projects: this.catalog, agents: this.agents, hostEpoch: this.hostEpoch } satisfies RemoteCatalogSnapshot;
    }
    if (name === "session.get") {
      const sessionId = String(payload.sessionId);
      // 客户端只要拉取过这个会话，后续全量 replace 才与它相关。
      // 未拉取的新连接只收 catalog，由自己按需分页拉取历史。
      socket.hydratedSessions?.add(sessionId);
      const messages = this.messages.get(sessionId) || [];
      const end = typeof payload.before === "number" ? Math.min(payload.before, messages.length) : messages.length;
      const limit = Math.min(Number(payload.limit) || REMOTE_HISTORY_PAGE_SIZE, REMOTE_HISTORY_PAGE_SIZE);
      const start = Math.max(0, end - limit);
      return {
        sessionId,
        messages: messages.slice(start, end),
        nextBefore: start > 0 ? start : null,
        revision: this.revisions.get(sessionId) || 0,
        queue: this.queues.get(sessionId) || [],
        interaction: this.interactions.get(sessionId) || null,
        config: this.configs.get(sessionId) || null,
      };
    }

    if (name === "session.send") {
      const deviceId = socket.deviceId!;
      const clientMessageId = String(payload.clientMessageId);
      const cached = this.commandResults.get(deviceId)?.get(clientMessageId);
      if (cached !== undefined) return cached;
      const existing = this.inFlightCommandResults.get(deviceId)?.get(clientMessageId);
      if (existing) return existing;
      let deviceCommands = this.inFlightCommandResults.get(deviceId);
      if (!deviceCommands) {
        deviceCommands = new Map();
        this.inFlightCommandResults.set(deviceId, deviceCommands);
      }
      let command: Promise<unknown>;
      command = this.sendRendererCommand(name, payload, COMMAND_TIMEOUT_MS, deviceId)
        .then((result) => {
          if (this.inFlightCommandResults.get(deviceId)?.get(clientMessageId) === command) {
            this.rememberCommandResult(deviceId, clientMessageId, result);
          }
          return result;
        })
        .finally(() => {
          const currentDeviceCommands = this.inFlightCommandResults.get(deviceId);
          if (currentDeviceCommands?.get(clientMessageId) !== command) return;
          currentDeviceCommands.delete(clientMessageId);
          if (currentDeviceCommands.size === 0) this.inFlightCommandResults.delete(deviceId);
        });
      deviceCommands.set(clientMessageId, command);
      return command;
    }

    return this.sendRendererCommand(
      name,
      payload,
      name === "session.compact"
        ? SESSION_COMPACT_TIMEOUT_MS
        : name === "session.create" || name === "session.fork" || name === "session.reload"
          ? SESSION_CREATE_TIMEOUT_MS
          : COMMAND_TIMEOUT_MS,
      socket.deviceId,
    );
  }

  private sendRendererCommand(name: string, payload: Record<string, unknown>, timeoutMs = COMMAND_TIMEOUT_MS, deviceId?: string) {
    const window = this.getWindow();
    if (!window || window.isDestroyed()) return Promise.reject(new Error("Desktop UI is unavailable."));
    const commandId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRendererCommands.delete(commandId);
        reject(new Error("Desktop command timed out."));
      }, timeoutMs);
      this.pendingRendererCommands.set(commandId, { resolve, reject, timer });
      window.webContents.send("remote:command", { commandId, name, payload, deviceId });
    });
  }

  private rememberCommandResult(deviceId: string, commandId: string, result: unknown) {
    let cache = this.commandResults.get(deviceId);
    if (!cache) {
      cache = new Map();
      this.commandResults.set(deviceId, cache);
    }
    cache.set(commandId, result);
    while (cache.size > IDEMPOTENCY_LIMIT) cache.delete(cache.keys().next().value!);
  }

  private applyRendererPublish(update: RemoteRendererPublish) {
    if (!update || typeof update !== "object" || typeof update.type !== "string") return;
    this.rendererReady = true;
    if (update.type === "snapshot") {
      this.catalog = update.catalog;
      this.agents = update.agents;
      const sessionIds = update.catalog.flatMap((project) => project.sessions.map((session) => session.id));
      this.messages = new Map(sessionIds.map((sessionId) => [sessionId, update.messages[sessionId] || []]));
      this.messageIndexes = new Map(sessionIds.map((sessionId) => [
        sessionId,
        new Map((this.messages.get(sessionId) || []).map((message, index) => [message.id, index])),
      ]));
      this.queues = new Map(sessionIds.map((sessionId) => [sessionId, update.queues[sessionId] || []]));
      this.interactions = new Map(sessionIds.map((sessionId) => [sessionId, update.interactions[sessionId] || null]));
      this.configs = new Map(sessionIds.flatMap((sessionId) => {
        const config = update.configs[sessionId];
        return config ? [[sessionId, config] as const] : [];
      }));
      this.pruneDeletedSessionState(new Set(sessionIds));
      this.broadcast("catalog.updated", { projects: this.catalog, agents: this.agents });

      // A renderer reload replaces its whole in-memory view. Existing remote
      // clients must receive the same authoritative state; a catalog-only
      // event would leave their previous running messages and controls alive.
      // Do not advance revisions when nobody can observe the events, so an
      // initial renderer snapshot remains revision-neutral.
      const hasConnectedClient = [...this.sockets].some((socket) => (
        socket.authenticated && socket.readyState === WebSocket.OPEN
      ));
      if (!hasConnectedClient) return;
      for (const sessionId of sessionIds) {
        this.broadcast(
          "session.messages.replace",
          { sessionId, messages: this.messages.get(sessionId) || [] },
          this.nextRevision(sessionId),
        );
        this.broadcast(
          "session.queue.updated",
          { sessionId, queue: this.queues.get(sessionId) || [] },
          this.nextRevision(sessionId),
        );
        this.broadcast(
          "session.interaction.updated",
          { sessionId, interaction: this.interactions.get(sessionId) || null },
          this.nextRevision(sessionId),
        );
        const config = this.configs.get(sessionId);
        if (config) {
          this.broadcast(
            "session.config.updated",
            { sessionId, config },
            this.nextRevision(sessionId),
          );
        }
      }
      return;
    }
    if (update.type === "catalog") {
      this.catalog = update.catalog;
      this.agents = update.agents;
      const sessionIds = new Set(update.catalog.flatMap((project) => (
        project.sessions.map((session) => session.id)
      )));
      this.pruneDeletedSessionState(sessionIds);
      this.broadcast("catalog.updated", { projects: this.catalog, agents: this.agents });
      return;
    }
    // A delayed renderer timer can outlive project/session deletion. Ignore
    // those publishes so a removed session cannot repopulate stale running
    // messages after the authoritative catalog has already pruned it.
    const sessionExists = this.catalog.some((project) => (
      project.sessions.some((session) => session.id === update.sessionId)
    ));
    if (!sessionExists) return;
    const revision = this.nextRevision(update.sessionId);
    if (update.type === "session.message.upsert") {
      const messages = this.messages.get(update.sessionId) || [];
      const index = this.messageIndexes.get(update.sessionId) || new Map<string, number>();
      const existingIndex = index.get(update.message.id);
      if (existingIndex !== undefined && messages[existingIndex]?.id === update.message.id) {
        messages[existingIndex] = update.message;
      } else {
        index.set(update.message.id, messages.length);
        messages.push(update.message);
      }
      this.messages.set(update.sessionId, messages);
      this.messageIndexes.set(update.sessionId, index);
      this.broadcast("session.message.upsert", { sessionId: update.sessionId, message: update.message }, revision);
    } else if (update.type === "session.messages.replace") {
      this.messages.set(update.sessionId, update.messages);
      this.messageIndexes.set(update.sessionId, new Map(
        update.messages.map((message, index) => [message.id, index]),
      ));
      this.broadcast("session.messages.replace", { sessionId: update.sessionId, messages: update.messages }, revision);
    } else if (update.type === "session.queue") {
      this.queues.set(update.sessionId, update.queue);
      this.broadcast("session.queue.updated", { sessionId: update.sessionId, queue: update.queue }, revision);
    } else if (update.type === "session.interaction") {
      this.interactions.set(update.sessionId, update.interaction);
      this.broadcast("session.interaction.updated", { sessionId: update.sessionId, interaction: update.interaction }, revision);
    } else if (update.type === "session.config") {
      this.configs.set(update.sessionId, update.config);
      this.broadcast("session.config.updated", { sessionId: update.sessionId, config: update.config }, revision);
    }
  }

  private pruneDeletedSessionState(validSessionIds: ReadonlySet<string>) {
    const prune = <T>(cache: Map<string, T>) => {
      for (const sessionId of cache.keys()) {
        if (!validSessionIds.has(sessionId)) cache.delete(sessionId);
      }
    };
    prune(this.messages);
    prune(this.messageIndexes);
    prune(this.queues);
    prune(this.interactions);
    prune(this.configs);
    prune(this.revisions);
  }

  private nextRevision(sessionId: string) {
    const revision = (this.revisions.get(sessionId) || 0) + 1;
    this.revisions.set(sessionId, revision);
    return revision;
  }

  private sendResponse(socket: AuthenticatedSocket, requestId: string, name: string, payload: unknown) {
    const envelope: RemoteServerEnvelope = {
      version: REMOTE_PROTOCOL_VERSION,
      kind: "response",
      requestId,
      name,
      ok: true,
      payload,
      hostEpoch: this.hostEpoch,
    };
    this.sendToSocket(socket, JSON.stringify(envelope));
  }

  private sendError(socket: AuthenticatedSocket, requestId: string, name: string, code: string, message: string) {
    const envelope: RemoteServerEnvelope = {
      version: REMOTE_PROTOCOL_VERSION,
      kind: "response",
      requestId,
      name,
      ok: false,
      error: { code, message },
      hostEpoch: this.hostEpoch,
    };
    this.sendToSocket(socket, JSON.stringify(envelope));
  }

  private sendToSocket(socket: AuthenticatedSocket, serialized: string) {
    if (socket.readyState !== WebSocket.OPEN) return;
    // ws queues writes in memory when the peer is slow. Bound that queue and
    // force a reconnect instead of allowing a remote client to retain every
    // streamed update indefinitely.
    if (socket.bufferedAmount > MAX_REMOTE_SOCKET_BUFFERED_BYTES) {
      console.warn(`[Hpp] remote socket backlog ${Math.round(socket.bufferedAmount / 1024)}KB exceeds limit, reconnecting client`);
      this.sockets.delete(socket);
      socket.terminate();
      return;
    }
    try {
      socket.send(serialized);
    } catch {
      this.sockets.delete(socket);
      socket.terminate();
    }
  }

  private broadcast(name: RemoteEventName, payload: unknown, revision?: number) {
    // 会话级事件只发给拉取过该会话的客户端。新连接和从未打开过的会话
    // 不需要为这些事件预留网络缓冲；否则渲染层连接瞬间补发的全量历史
    // 会在慢速组网链路上把 socket 埋进 16MB 队列。
    const sessionId = payload && typeof payload === "object" && !Array.isArray(payload) &&
      typeof (payload as Record<string, unknown>).sessionId === "string"
      ? (payload as Record<string, unknown>).sessionId as string
      : null;
    const targets: AuthenticatedSocket[] = [];
    for (const socket of this.sockets) {
      if (!socket.authenticated) continue;
      if (sessionId && !socket.hydratedSessions?.has(sessionId)) continue;
      targets.push(socket);
    }
    // 没有接收者时不要序列化：快照可能携带几十 MB 历史，空转序列化会
    // 阻塞主进程事件循环，反而拖慢正在进行的认证和请求。
    if (targets.length === 0) return;
    const envelope: RemoteServerEnvelope = {
      version: REMOTE_PROTOCOL_VERSION,
      kind: "event",
      name,
      payload,
      revision,
      hostEpoch: this.hostEpoch,
    };
    const serialized = JSON.stringify(envelope);
    for (const socket of targets) this.sendToSocket(socket, serialized);
  }

  private async beginPairing(): Promise<RemotePairingOffer> {
    if (!this.httpServer || !this.config?.enabled) throw new Error("Enable remote access before pairing a device.");
    const secret = randomBytes(32).toString("base64url");
    const pairingId = randomUUID();
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    this.pairing = { id: pairingId, secretHash: sha256(secret), expiresAt };
    const status = this.getStatus();
    const candidateUrls = this.getConnectionUrls();
    const origin = candidateUrls[0] || formatRemoteOrigin(status.advertiseAddress, status.port);
    const pairingUri = createRemotePairingUri({
      version: REMOTE_PROTOCOL_VERSION,
      primaryUrl: origin,
      candidateUrls,
      pairingId,
      secret,
    });
    const webPairingUrl = `${origin}/?pair=${encodeURIComponent(pairingUri)}`;
    return {
      pairingUri,
      webPairingUrl,
      qrDataUrl: await QRCode.toDataURL(webPairingUrl, { width: 280, margin: 1, errorCorrectionLevel: "M" }),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async revokeDevice(deviceId: string) {
    if (!this.config) throw new Error("Remote access is not initialized.");
    this.config.devices = this.config.devices.filter((device) => device.id !== deviceId);
    this.commandResults.delete(deviceId);
    this.inFlightCommandResults.delete(deviceId);
    for (const socket of this.sockets) {
      if (socket.deviceId === deviceId) socket.close(4403, "Device revoked");
    }
    await this.saveConfig();
    return this.getStatus();
  }

  async shutdown() {
    for (const pending of this.pendingRendererCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Remote access stopped."));
    }
    this.pendingRendererCommands.clear();
    await this.stop();
  }
}

export const remoteAccessServer = new RemoteAccessServer();
