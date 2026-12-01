import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { createInterface } from "readline";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { app } from "electron";
import { getBundledWorkerPath, getWorkerInvocation } from "../utils/worker-process";
import {
  clearPendingUIEvents,
  observePendingUIEvent,
} from "./pending-ui-events";

interface RpcRequest {
  kind: "request";
  id: string;
  method: string;
  params?: unknown;
}

interface RpcResponse {
  kind: "response";
  id: string;
  result?: unknown;
  error?: string;
}

interface RpcEvent {
  kind: "event";
  backendId: string;
  event: unknown;
}

type HostMethods = Record<string, (...args: unknown[]) => unknown>;

// The plugin host must answer the initial `load` request within this window.
// Windows antivirus scans and heavy plugin entries can delay startup, but an
// unbounded wait here hangs the whole session initialization chain.
const PLUGIN_HOST_LOAD_TIMEOUT_MS = 30_000;

/** 发出 shutdown 请求后等宿主应答的窗口；超时就升级为杀进程树。 */
const PLUGIN_HOST_SHUTDOWN_TIMEOUT_MS = 1_000;
/** shutdown 应答后等进程自行退出的时间。 */
const PLUGIN_HOST_EXIT_TIMEOUT_MS = 1_000;
/** 杀进程树后等待子进程被回收的时间。 */
const PLUGIN_HOST_KILL_GRACE_MS = 500;

export interface PluginHostCapabilities {
  getStatus: boolean;
  update: boolean;
  uninstall: boolean;
  getDefaultThinkingLevel: boolean;
  readProviderConfig: boolean;
  writeProviderConfig: boolean;
  activateProvider: boolean;
  lookupModel: boolean;
  /** 插件支持在渠道弹窗里发起账号登录（configProvider.login）。 */
  loginProvider: boolean;
  /** 插件支持每日签到领积分（configProvider.claimDailyCredit）。 */
  claimDailyCredit: boolean;
}

export class AgentPluginProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, {
    backendId?: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private eventHandlers = new Map<string, (event: unknown) => void>();
  private backendSessionIds = new Map<string, string>();
  private configHandlers = new Map<string, () => Promise<unknown>>();
  private nextId = 0;
  private nextBackendId = 0;
  private loadPromise: Promise<PluginHostCapabilities> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private stopping = false;
  private stopped = false;
  private terminalError: Error | null = null;

  constructor(
    private readonly entryPath: string,
    private readonly meta: Record<string, unknown>,
    private hostMethods: HostMethods,
  ) {}

  async ensureLoaded(): Promise<PluginHostCapabilities> {
    if (this.stopped || this.stopping || this.shutdownPromise) throw new Error("Plugin host stopped.");
    if (this.terminalError) throw this.terminalError;
    if (!this.loadPromise) this.loadPromise = this.start();
    return this.loadPromise;
  }

  async call(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    await this.ensureLoaded();
    return this.request(method, params, timeoutMs);
  }

  /** 正在等待宿主应答的请求数；供空闲回收确认宿主真的空闲。 */
  get pendingRequestCount(): number {
    return this.pending.size;
  }

  async createBackend(
    sessionId: string,
    onEvent: (event: unknown) => void,
    getConfigState?: () => Promise<unknown>,
  ): Promise<{ backendId: string; capabilities: { sendGuidance: boolean; cancelGuidance: boolean; forkSession: boolean; listActions: boolean; compact: boolean } }> {
    await this.ensureLoaded();
    const backendId = `plugin-backend-${++this.nextBackendId}`;
    this.backendSessionIds.set(backendId, sessionId);
    this.eventHandlers.set(backendId, (event) => {
      const pendingUIRevision = observePendingUIEvent(sessionId, event, backendId);
      onEvent(
        typeof event === "object" && event !== null && !Array.isArray(event)
          ? { ...event, pendingUIRevision }
          : event,
      );
    });
    if (getConfigState) this.configHandlers.set(backendId, getConfigState);
    try {
      const capabilities = await this.request("createBackend", { backendId, sessionId }) as {
        sendGuidance: boolean;
        cancelGuidance: boolean;
        forkSession: boolean;
        listActions: boolean;
        compact: boolean;
      };
      return { backendId, capabilities };
    } catch (error) {
      this.eventHandlers.delete(backendId);
      this.configHandlers.delete(backendId);
      this.backendSessionIds.delete(backendId);
      clearPendingUIEvents(sessionId, backendId);
      throw error;
    }
  }

  backendCall(backendId: string, method: string, args: unknown[] = [], timeoutMs?: number): Promise<unknown> {
    return this.call("backendCall", { backendId, method, args }, timeoutMs);
  }

  async disposeBackend(backendId: string): Promise<void> {
    const sessionId = this.backendSessionIds.get(backendId);
    // A backend disposal can race with a long-running backendCall (for
    // example sendMessage). Do not leave that RPC in the host pending map
    // until the whole plugin host happens to shut down.
    this.rejectBackendPending(backendId, new Error("Plugin backend disposed."));
    this.eventHandlers.delete(backendId);
    this.configHandlers.delete(backendId);
    this.backendSessionIds.delete(backendId);
    if (sessionId) clearPendingUIEvents(sessionId, backendId);
    if (!this.child?.stdin.writable) return;
    try {
      await this.request("disposeBackend", { backendId }, 5000);
    } catch (error) {
      if (error instanceof Error && error.message === "Plugin host request timed out: disposeBackend") {
        throw new Error("Plugin backend dispose timed out.");
      }
      throw error;
    }
  }

  dispose(): void {
    void this.shutdown();
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopped = true;
    const child = this.child;
    this.loadPromise = null;
    this.eventHandlers.clear();
    this.configHandlers.clear();
    for (const [backendId, sessionId] of this.backendSessionIds) {
      clearPendingUIEvents(sessionId, backendId);
    }
    this.backendSessionIds.clear();
    if (!child) {
      this.rejectPending(new Error("Plugin host stopped."));
      return;
    }

    this.stopping = true;
    this.shutdownPromise = (async () => {
      await Promise.race([
        this.request("shutdown").catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, PLUGIN_HOST_SHUTDOWN_TIMEOUT_MS)),
      ]);
      if (!(await this.waitForExit(child, PLUGIN_HOST_EXIT_TIMEOUT_MS))) {
        await this.killProcessTree(child);
        await this.waitForExit(child, PLUGIN_HOST_KILL_GRACE_MS);
      }
      if (this.child === child) this.child = null;
      this.rejectPending(new Error("Plugin host stopped."));
    })().finally(() => {
      this.stopping = false;
      this.shutdownPromise = null;
    });
    return this.shutdownPromise;
  }

  private async start(): Promise<PluginHostCapabilities> {
    const workerPath = getBundledWorkerPath("agent-plugin-host.mjs", dirname(this.entryPath));
    const agentId = String(this.meta.agentId || "");
    const backendDir = [
      dirname(workerPath),
      join(app.getAppPath(), "out", "main"),
      join(process.cwd(), "out", "main"),
    ].find((candidate) => existsSync(join(candidate, `plugin-backend-${agentId}.mjs`)));
    const invocation = getWorkerInvocation(workerPath);
    const dataDir = String(this.meta.dataDir || "");
    const child = spawn(invocation.command, invocation.args, {
      env: {
        ...invocation.env,
        HPP_AGENT_BACKEND_DIR: backendDir || "",
        HPP_AGENT_WORKER_DIR: backendDir || dirname(workerPath),
        HPP_DATA_DIR: dataDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => this.handleLine(line));
    createInterface({ input: child.stderr }).on("line", (line) => {
      console.error(`[agent-plugin-host:${String(this.meta.agentId)}]`, line);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.loadPromise = null;
      const error = this.stopping
        ? new Error("Plugin host stopped.")
        : new Error(`Plugin host exited (${code ?? signal ?? "unknown"}).`);
      if (!this.stopping) this.terminalError = error;
      this.rejectPending(error);
      if (!this.stopping) {
        for (const handler of this.eventHandlers.values()) {
          handler({ type: "agent_disconnected", reason: "plugin-host-exited" });
        }
      }
      this.eventHandlers.clear();
      this.configHandlers.clear();
      for (const [backendId, sessionId] of this.backendSessionIds) {
        clearPendingUIEvents(sessionId, backendId);
      }
      this.backendSessionIds.clear();
    });
    child.on("error", (error) => {
      this.handleTransportError(child, error, "plugin-host-error");
    });
    // EPIPE and similar failures are emitted by the writable stream and are
    // not guaranteed to reach the ChildProcess `error` or `exit` handlers.
    child.stdin.on("error", (error) => {
      this.handleTransportError(child, error, "plugin-host-stdin-error");
    });
    child.stdout.on("end", () => {
      this.handleTransportError(
        child,
        new Error("Plugin host output pipe closed before the process exited."),
        "plugin-host-stdout-end",
      );
    });
    return this.requestWithLoadTimeout(child, this.request("load", { entryPath: this.entryPath, meta: this.meta }) as Promise<PluginHostCapabilities>);
  }

  /**
   * Bound the load handshake: a spawned host that never answers `load` (slow
   * plugin entry, antivirus scans, lost output) would otherwise hang session
   * initialization forever, because nothing upstream of this promise has a
   * timeout. On timeout the child is detached and killed, and the terminal
   * state is cleared so the next ensureLoaded respawns a fresh host.
   */
  private requestWithLoadTimeout(
    child: ChildProcessWithoutNullStreams,
    loadRequest: Promise<PluginHostCapabilities>,
  ): Promise<PluginHostCapabilities> {
    const agentId = String(this.meta.agentId || "");
    return new Promise<PluginHostCapabilities>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.child === child) this.child = null;
        this.loadPromise = null;
        this.terminalError = null;
        const error = new Error(`插件宿主进程 ${agentId || "unknown"} 启动超时，请重试。`);
        this.rejectPending(error);
        void this.killProcessTree(child);
        reject(error);
      }, PLUGIN_HOST_LOAD_TIMEOUT_MS);
      loadRequest.then(
        (capabilities) => {
          clearTimeout(timer);
          resolve(capabilities);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error("Plugin host is not running."));
    const id = `main-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const clearRequestTimeout = () => {
        if (!timeout) return;
        clearTimeout(timeout);
        timeout = null;
      };
      const backendId = typeof params === "object" && params !== null && !Array.isArray(params)
        && typeof (params as { backendId?: unknown }).backendId === "string"
        ? (params as { backendId: string }).backendId
        : undefined;
      this.pending.set(id, {
        backendId,
        resolve: (value) => {
          clearRequestTimeout();
          resolve(value);
        },
        reject: (error) => {
          clearRequestTimeout();
          reject(error);
        },
      });
      if (timeoutMs && timeoutMs > 0) {
        timeout = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          timeout = null;
          reject(new Error(`Plugin host request timed out: ${method}`));
        }, timeoutMs);
      }
      try {
        child.stdin.write(`${JSON.stringify({ kind: "request", id, method, params })}\n`);
      } catch (error) {
        const transportError = error instanceof Error ? error : new Error(String(error));
        this.pending.delete(id);
        clearRequestTimeout();
        this.handleTransportError(child, transportError, "plugin-host-stdin-error");
        reject(transportError);
      }
    });
  }

  private handleLine(line: string): void {
    let message: RpcRequest | RpcResponse | RpcEvent;
    try { message = JSON.parse(line) as RpcRequest | RpcResponse | RpcEvent; } catch { return; }
    if (message.kind === "response") {
      const callback = this.pending.get(message.id);
      if (!callback) return;
      this.pending.delete(message.id);
      if (message.error) callback.reject(new Error(message.error));
      else callback.resolve(message.result);
      return;
    }
    if (message.kind === "event") {
      this.eventHandlers.get(message.backendId)?.(message.event);
      return;
    }
    void this.handleHostRequest(message);
  }

  private async handleHostRequest(message: RpcRequest): Promise<void> {
    try {
      const params = message.params as { method?: string; args?: unknown[] } | undefined;
      if (message.method !== "hostCall" || !params?.method) throw new Error("Invalid host request.");
      const result = await this.invokeHost(params.method, params.args || []);
      this.sendResponse(message.id, result);
    } catch (error) {
      this.sendResponse(message.id, undefined, error instanceof Error ? error.message : String(error));
    }
  }

  private async invokeHost(method: string, args: unknown[]): Promise<unknown> {
    if (method === "getConfigState") {
      return this.configHandlers.get(String(args[0]))?.();
    }
    const hostMethod = this.hostMethods[method];
    if (typeof hostMethod !== "function") throw new Error(`Host method is not allowed: ${method}`);
    return hostMethod(...args);
  }

  private sendResponse(id: string, result?: unknown, error?: string): void {
    const child = this.child;
    if (!child?.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify({ kind: "response", id, result, error })}\n`);
    } catch (writeError) {
      this.handleTransportError(
        child,
        writeError instanceof Error ? writeError : new Error(String(writeError)),
        "plugin-host-stdin-error",
      );
    }
  }

  private handleTransportError(
    child: ChildProcessWithoutNullStreams,
    error: Error,
    reason: "plugin-host-error" | "plugin-host-stdin-error" | "plugin-host-stdout-end",
  ): void {
    if (this.child !== child) return;
    if (!this.stopping) {
      this.terminalError = error;
      // A process/pipe error is not guaranteed to be followed by an `exit`
      // event. Terminalize every live backend here so cached busy state and
      // renderer process blocks cannot remain open.
      for (const handler of this.eventHandlers.values()) {
        handler({
          type: "agent_disconnected",
          reason,
          detail: error.message,
        });
      }
      this.eventHandlers.clear();
      this.configHandlers.clear();
    }
    this.rejectPending(error);
  }

  private rejectPending(error: Error): void {
    for (const callback of this.pending.values()) callback.reject(error);
    this.pending.clear();
  }

  private rejectBackendPending(backendId: string, error: Error): void {
    for (const [requestId, callback] of this.pending) {
      if (callback.backendId !== backendId) continue;
      this.pending.delete(requestId);
      callback.reject(error);
    }
  }

  private waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve(true);
    if (child.signalCode !== null && child.signalCode !== undefined) return Promise.resolve(true);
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

  private killProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (process.platform === "win32" && child.pid) {
      return new Promise((resolve) => {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => {
          child.kill();
          resolve();
        });
        killer.on("exit", () => resolve());
      });
    }
    child.kill("SIGKILL");
    return Promise.resolve();
  }
}
