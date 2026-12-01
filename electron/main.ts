import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, nativeTheme, Notification, session, shell, Tray } from "electron";
import { existsSync, mkdirSync } from "fs";
import { readFile } from "fs/promises";
import { join } from "path";
import { execFile } from "child_process";
import { is } from "@electron-toolkit/utils";
import { autoUpdater, type ProgressInfo, type UpdateInfo } from "electron-updater";
import { registerFileHandlers } from "./ipc/file-handlers";
import { closeStoreDatabases, registerStoreHandlers } from "./ipc/store-handlers";
import { registerStorageUsageHandlers } from "./ipc/storage-usage-handlers";
import { registerPiSDKHandlers } from "./ipc/pi-sdk-handlers";
import { registerAgentStatusHandlers } from "./ipc/agent-handlers";
import { registerAgentHandlers, shutdownAgentRuntime } from "./agents/agent-manager";
import { startCreditCheckinScheduler } from "./agents/agent-config";
import { initializeModelContextCatalog } from "./agents/model-context-catalog";
import { registerWorktreeIpc } from "./worktree/ipc";
import { registerGitIpc } from "./git/ipc";
import { registerChannelSyncHandlers } from "./sync/channel-sync";
import { remoteAccessServer } from "./remote/remote-server";
import { editorBridgeServer } from "./editor-bridge/server";
import type { AppUpdateState, AppUpdateStatus } from "../src/types/ipc";
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  shouldRunPeriodicAppUpdateCheck,
  shouldStopAppUpdatePolling,
} from "./app-update-polling";
import { AppShutdownCoordinator } from "./app-shutdown";
import { detectDesktopEnvironment, getLinuxChromiumSwitches } from "./linux-desktop";
import { resolveDevDataDir, ensureSharedDataDirLink, resolveDevUserDataDir, resolvePackagedDataDir } from "./utils/user-data-dir";
import { getHppDataDir } from "./utils/hpp-data-dir";
import { getWindowsSystemRoot } from "./utils/windows-paths";
import { applyLaunchAtLogin } from "./utils/launch-at-login";
import { getDefaultCloseToTray, resolveCloseToTraySetting } from "../shared/desktop-platform";
import { createLocalMediaServer, type LocalMediaServer } from "./local-media-server";
import {
  destroyQuickAskWindow,
  disposeGlobalQuickAsk,
  loadGlobalQuickAskFromSettings,
  registerQuickAskIpc,
  setQuickAskMainWindow,
  showQuickAsk,
} from "./quick-ask";

const env = detectDesktopEnvironment();
// Bump the dev AppUserModelID when the taskbar icon changes to bypass
// Windows' icon cache, which otherwise keeps showing the stale icon.
const WINDOWS_APP_ID = is.dev ? "com.hpp.app.dev.v5" : "com.hpp.app";


const isHttpUrl = (url: string): boolean => /^https?:\/\//i.test(url);

if (is.dev) {
  console.log("[Hpp] Display server:", env.displayServer);
  console.log("[Hpp] Wayland:", env.isWayland, "| Niri:", env.isNiri);
}

for (const chromiumSwitch of getLinuxChromiumSwitches(process.platform, process.env, env)) {
  if (chromiumSwitch.value === undefined) {
    app.commandLine.appendSwitch(chromiumSwitch.name);
  } else {
    app.commandLine.appendSwitch(chromiumSwitch.name, chromiumSwitch.value);
  }
}

// Set app name
app.setName("hpp");

// dev 和正式版默认共用同一个 userData（%APPDATA%/hpp），而单实例锁与 Chromium
// profile 都绑在 userData 上：正式版开着时启动 dev 会被当成第二个实例直接退出，
// 「正式版里改完代码再起 dev 验收」就永远起不来。dev 换到 <userData>/dev，锁和
// profile 独立，两边可以并存且各自仍然只允许一个实例；hpp-data 另用目录链接
// 指回正式版那份，dev 里直接能用同一套项目 / settings / Pi SDK runtime。
// 必须在任何 app.getPath("userData")（下面 HPP_DATA_DIR 的 fallback）和
// requestSingleInstanceLock() 之前完成。
if (is.dev) {
  const packagedUserData = app.getPath("userData");
  const devUserData = resolveDevUserDataDir(packagedUserData, process.env.HPP_DEV_USER_DATA);
  // setPath 要求目录已存在，否则抛错。
  mkdirSync(devUserData, { recursive: true });
  app.setPath("userData", devUserData);
  // userData 改了 Chromium 的 profile 不改就还会跟正式版抢同一份 LevelDB。
  app.setPath("sessionData", devUserData);
  // HPP_DEV_ISOLATED_DATA=1 时完全隔离数据（要自己重装 SDK / 重配 provider）。
  if (!String(process.env.HPP_DEV_ISOLATED_DATA || "").trim()) {
    const linkResult = ensureSharedDataDirLink(
      resolvePackagedDataDir(packagedUserData),
      resolveDevDataDir(devUserData),
    );
    if (linkResult === "failed") {
      console.warn(
        "[Hpp] dev hpp-data 链接失败，dev 将使用独立数据目录:",
        resolveDevDataDir(devUserData),
      );
    }
  }
  console.log("[Hpp] dev userData:", devUserData, "| hpp-data:", resolveDevDataDir(devUserData));
}

// 正式版和 dev 都没有外部注入 HPP_DATA_DIR，而插件宿主、性能日志都要靠它
// 定位 hpp-data。这里补上同一份 fallback（与 agent-manager / agent-config
// 一致），避免同一个目录在不同进程里解析成两个位置。dev 下 userData 已经换
// 成 <userData>/dev，这里自然指向 dev 的 hpp-data（链接到正式版那份）。
if (!String(process.env.HPP_DATA_DIR || "").trim()) {
  process.env.HPP_DATA_DIR = getHppDataDir();
}
// 供子进程（如 Claude SDK worker）上报客户端版本，避免硬编码。
if (!String(process.env.HPP_APP_VERSION || "").trim()) {
  process.env.HPP_APP_VERSION = app.getVersion();
}
if (process.platform === "win32") {
  app.setAppUserModelId(WINDOWS_APP_ID);
}

// Linux compositors do not guarantee a StatusNotifier tray host. Closing the
// only window must therefore quit by default; users can still opt in.
const DEFAULT_CLOSE_TO_TRAY = getDefaultCloseToTray(process.platform);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let localMediaServer: LocalMediaServer | null = null;
let closeToTray = DEFAULT_CLOSE_TO_TRAY;
type WindowTheme = "system" | "light" | "dark";

let windowTheme: WindowTheme = "dark";
let isQuitting = false;
let updaterInitialized = false;
let updateCheckTimer: ReturnType<typeof setInterval> | null = null;
let updateStatus: AppUpdateStatus = {
  state: "idle",
  currentVersion: app.getVersion(),
  canCheck: false,
  canDownload: false,
  canInstall: false,
};
const singleInstanceLock = app.requestSingleInstanceLock();

if (!singleInstanceLock) {
  app.quit();
}

function focusMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function getIconPath() {
  const iconNames = process.platform === "win32" ? ["icon.ico", "icon.png"] : ["icon.png"];
  // In dev mode, prioritize the source `public/` folder because electron-vite
  // may clean `out/renderer/` during dev startup, leaving no icon files there.
  // In production, only `out/renderer/` is packaged.
  const iconRoots = is.dev
    ? [join(process.cwd(), "public"), join(__dirname, "../renderer"), join(app.getAppPath(), "out/renderer")]
    : [join(__dirname, "../renderer"), join(app.getAppPath(), "out/renderer")];
  const candidates = iconRoots.flatMap((root) => iconNames.map((name) => join(root, name)));
  const found = candidates.find((candidate) => existsSync(candidate));
  return found || candidates[0];
}

async function loadAppBehaviorSettings() {
  try {
    const settingsPath = join(getHppDataDir(), "settings.json");
    const content = await readFile(settingsPath, "utf-8");
    const settings = JSON.parse(content) as {
      general?: {
        closeToTray?: unknown;
        closeToTrayExplicit?: unknown;
        theme?: unknown;
        launchAtLogin?: unknown;
      };
    };
    closeToTray = resolveCloseToTraySetting(
      process.platform,
      settings.general?.closeToTray,
      settings.general?.closeToTrayExplicit === true,
    );
    windowTheme = settings.general?.theme === "system" || settings.general?.theme === "light"
      ? settings.general.theme
      : "dark";
    nativeTheme.themeSource = windowTheme;
    // 默认关：没有显式 true 就确保系统登录项不存在，避免旧版本残留。
    applyLaunchAtLogin(settings.general?.launchAtLogin === true);
  } catch {
    closeToTray = DEFAULT_CLOSE_TO_TRAY;
    windowTheme = "dark";
    nativeTheme.themeSource = windowTheme;
    applyLaunchAtLogin(false);
  }
}

function createTray() {
  if (tray) return;

  try {
    const trayIcon = nativeImage.createFromPath(getIconPath());
    if (trayIcon.isEmpty()) {
      // A missing/invalid icon (for example an unfetched Git LFS pointer in a
      // CI build) must not take down startup; run without tray integration.
      console.warn("Tray icon is unavailable; continuing without tray integration.");
      return;
    }
    tray = new Tray(trayIcon.resize({ width: 16, height: 16 }));
    tray.setToolTip("Hpp");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "显示 Hpp", click: focusMainWindow },
      { type: "separator" },
      {
        label: "退出",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]));
    tray.on("click", focusMainWindow);
  } catch (error) {
    tray = null;
    console.warn("System tray is unavailable; continuing without tray integration.", error);
  }
}

function getUpdateFeedLabel() {
  const explicitUrl = process.env.HPP_UPDATE_URL?.trim();
  if (explicitUrl) return explicitUrl;
  return "github:xhaoh94/Hpp";
}

function updateStatusPatch(patch: Partial<AppUpdateStatus>) {
  const nextState = patch.state ?? updateStatus.state;
  updateStatus = {
    ...updateStatus,
    currentVersion: app.getVersion(),
    feedUrl: getUpdateFeedLabel(),
    canCheck: app.isPackaged,
    canDownload: nextState === "available",
    canInstall: nextState === "downloaded",
    ...patch,
  };
  mainWindow?.webContents.send("app:update-status", updateStatus);
  if (shouldStopAppUpdatePolling(updateStatus.state)) stopPeriodicUpdateChecks();
}

function stopPeriodicUpdateChecks() {
  if (!updateCheckTimer) return;
  clearInterval(updateCheckTimer);
  updateCheckTimer = null;
}

const shutdownCoordinator = new AppShutdownCoordinator(async () => {
  stopPeriodicUpdateChecks();
  await Promise.allSettled([
    shutdownAgentRuntime(),
    remoteAccessServer.shutdown(),
    editorBridgeServer.stop(),
  ]);
  closeStoreDatabases();
});

function startPeriodicUpdateChecks() {
  if (!app.isPackaged || updateCheckTimer || shouldStopAppUpdatePolling(updateStatus.state)) return;
  updateCheckTimer = setInterval(() => {
    if (!shouldRunPeriodicAppUpdateCheck(updateStatus.state)) return;
    void checkForAppUpdates();
  }, APP_UPDATE_CHECK_INTERVAL_MS);
}

function getReleaseNotes(info: UpdateInfo) {
  const notes = info.releaseNotes;
  if (typeof notes === "string") return notes;
  if (Array.isArray(notes)) {
    return notes
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "note" in item) return String(item.note || "");
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return undefined;
}

function updateStatusFromInfo(state: AppUpdateState, info?: UpdateInfo, extra?: Partial<AppUpdateStatus>) {
  updateStatusPatch({
    state,
    version: info?.version || updateStatus.version,
    releaseDate: info?.releaseDate || updateStatus.releaseDate,
    releaseName: info?.releaseName || updateStatus.releaseName,
    releaseNotes: info ? getReleaseNotes(info) : updateStatus.releaseNotes,
    error: undefined,
    ...extra,
  });
}

function shouldShowSystemNotification() {
  if (!mainWindow || mainWindow.isDestroyed()) return true;
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) return true;
  return !mainWindow.isFocused() && BrowserWindow.getFocusedWindow() !== mainWindow;
}

function showSystemNotification(title: string, body: string) {
  if (!Notification.isSupported()) {
    return { success: false, error: "System notifications are not supported on this platform." };
  }
  if (!shouldShowSystemNotification()) {
    return { success: true };
  }
  const icon = nativeImage.createFromPath(getIconPath());
  const notification = new Notification({
    title,
    body,
    ...(icon.isEmpty() ? {} : { icon }),
  });
  notification.on("click", focusMainWindow);
  notification.show();
  return { success: true };
}

function notifyUpdate(title: string, body: string) {
  showSystemNotification(title, body);
}

function initAutoUpdater() {
  if (updaterInitialized) return;
  updaterInitialized = true;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  const explicitUrl = process.env.HPP_UPDATE_URL?.trim();
  if (explicitUrl) {
    autoUpdater.setFeedURL({ provider: "generic", url: explicitUrl });
  }

  autoUpdater.on("checking-for-update", () => {
    updateStatusPatch({
      state: "checking",
      error: undefined,
      percent: undefined,
      bytesPerSecond: undefined,
      transferred: undefined,
      total: undefined,
    });
  });

  autoUpdater.on("update-available", (info) => {
    updateStatusFromInfo("available", info);
    notifyUpdate("Hpp 有新版本", `v${info.version} 可下载`);
  });

  autoUpdater.on("update-not-available", (info) => {
    updateStatusFromInfo("not-available", info, {
      version: app.getVersion(),
    });
  });

  autoUpdater.on("download-progress", (progress: ProgressInfo) => {
    updateStatusPatch({
      state: "downloading",
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
      error: undefined,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    updateStatusFromInfo("downloaded", info, {
      percent: 100,
    });
    notifyUpdate("Hpp 更新已下载", "重启应用即可安装新版本");
  });

  autoUpdater.on("error", (error) => {
    updateStatusPatch({
      state: "error",
      error: error?.message || String(error),
    });
  });

  updateStatusPatch({
    state: "idle",
    error: undefined,
  });
}

async function checkForAppUpdates() {
  if (!app.isPackaged) {
    updateStatusPatch({
      state: "idle",
      error: "自动更新仅在打包后的应用中可用。",
      canCheck: false,
    });
    return { success: false, error: updateStatus.error, status: updateStatus };
  }

  try {
    initAutoUpdater();
    updateStatusPatch({ state: "checking", error: undefined });
    await autoUpdater.checkForUpdates();
    return { success: true, status: updateStatus };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateStatusPatch({ state: "error", error: message });
    return { success: false, error: message, status: updateStatus };
  }
}

async function downloadAppUpdate() {
  if (!app.isPackaged) {
    return { success: false, error: "自动更新仅在打包后的应用中可用。", status: updateStatus };
  }
  if (updateStatus.state !== "available") {
    return { success: false, error: "当前没有可下载的更新。", status: updateStatus };
  }

  try {
    initAutoUpdater();
    await autoUpdater.downloadUpdate();
    return { success: true, status: updateStatus };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateStatusPatch({ state: "error", error: message });
    return { success: false, error: message, status: updateStatus };
  }
}

function installAppUpdate() {
  if (updateStatus.state !== "downloaded") {
    return { success: false, error: "更新尚未下载完成。", status: updateStatus };
  }
  isQuitting = true;
  void shutdownCoordinator.prepareAndAllowQuit().then(() => {
    autoUpdater.quitAndInstall(false, true);
  });
  return { success: true, status: updateStatus };
}

function createWindow() {
  // Remove default menu bar
  Menu.setApplicationMenu(null);

  // Load app icon for taskbar. Never pass an empty/missing path to Electron:
  // BrowserWindow throws "Failed to load image from path" and the app never
  // opens (e.g. when a release was built without fetching Git LFS assets).
  const iconPath = getIconPath();
  const iconImage = nativeImage.createFromPath(iconPath);
  const windowIcon = iconImage.isEmpty() ? undefined : iconImage;

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1e1e1e" : "#f7f7f8",
    title: "Hpp",
    icon: windowIcon,
    frame: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // 全局关掉拼写检查：英文技术词、路径、commit id 在普通输入框里也会被画红波浪线。
      // 逐个输入框加 spellCheck={false} 只能覆盖 renderer 里写到的那些，漏一个就露馅。
      spellcheck: false,
    },
  });
  if (process.platform === "win32") {
    try {
      mainWindow.setAppDetails({
        appId: WINDOWS_APP_ID,
        appIconPath: iconPath,
        appIconIndex: 0,
      });
    } catch (error) {
      console.error("[Hpp] setAppDetails failed:", error);
    }
  }
  if (process.platform !== "darwin" && windowIcon) mainWindow.setIcon(windowIcon);

  // Maximize by default on all platforms.
  mainWindow.maximize();

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // 应用内的链接不允许新开窗口。那样创建的窗口拿不到 preload（window.electronAPI undefined），
  // 渲染层一启动就崩，用户看到的就是一块黑屏；外链改交给系统浏览器。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  // 主窗口自己也不允许被链接带走，只放行同地址（HMR 整页刷新走的就是这个）。
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url === mainWindow?.webContents.getURL()) return;
    event.preventDefault();
    if (isHttpUrl(url)) void shell.openExternal(url);
  });

  mainWindow.on("close", (event) => {
    if (isQuitting || !closeToTray) return;
    event.preventDefault();
    mainWindow?.hide();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    setQuickAskMainWindow(null);
    // 唤起窗是常驻的隐藏窗口：不销毁它，window-all-closed 永远不触发，应用关不掉。
    destroyQuickAskWindow();
  });

  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
  setQuickAskMainWindow(mainWindow);
}

if (singleInstanceLock) {
  app.whenReady().then(async () => {
    if (is.dev) {
      // 开发服务器下的资源名固定，清缓存确保拿到最新 CSS/JS。生产产物用带 hash 的
      // 文件名且走 file://，不需要清缓存，反而会连 V8 code cache 一起丢掉，
      // 拖慢每次冷启动的首屏解析。
      await session.defaultSession.clearCache();
    }

    // 视频预览走本地 HTTP 流（Chromium 拒绝自定义协议加载媒体）。
    localMediaServer = await createLocalMediaServer().catch((error) => {
      console.warn("[Hpp] local media server failed:", error);
      return null;
    });

    // 先把窗口建起来，让渲染进程尽早开始加载；读设置、起远程服务这类初始化放到
    // 后面，它们与渲染进程加载并行，不再叠加进首屏白屏时间。
    createWindow();
    createTray();

    // Register IPC handlers
    registerFileHandlers();
    registerStoreHandlers();
    registerStorageUsageHandlers();
    registerPiSDKHandlers();
    registerAgentStatusHandlers();
    registerAgentHandlers(() => mainWindow);
    // 每日积分自动领取：每分钟判断一次是否到了设定的时间。
    startCreditCheckinScheduler();
    registerWorktreeIpc();
    registerGitIpc();
    registerChannelSyncHandlers();
    registerQuickAskIpc();
    // 冷启动也带 --quick-ask：合成器绑定在 Hpp 还没运行时按下就是这条路。
    if (process.argv.includes("--quick-ask")) showQuickAsk({ forceQuickAsk: true });
    updateStatusPatch({
      state: "idle",
      canCheck: app.isPackaged,
      error: app.isPackaged ? undefined : "自动更新仅在打包后的应用中可用。",
    });

    await loadAppBehaviorSettings();
    // 模型上下文窗口目录：内置快照同步读起来，在线刷新放后台（每天最多一次），
    // 失败只是继续用旧数据，绝不阻塞启动。
    void initializeModelContextCatalog().catch((error) => {
      console.warn("[Hpp] model context catalog unavailable:", error?.message || error);
    });
    void loadGlobalQuickAskFromSettings(join(getHppDataDir(), "settings.json")).then((result) => {
      if (!result.ok) console.warn("[Hpp] global quick ask shortcut unavailable:", result.error);
    });
    await remoteAccessServer.initialize(() => mainWindow);
    // 编辑器桥接失败（端口、权限）不能拖垮启动，失败原因留给设置页展示。
    await editorBridgeServer.initialize(() => mainWindow);

    if (app.isPackaged) {
      initAutoUpdater();
      startPeriodicUpdateChecks();
      setTimeout(() => {
        void checkForAppUpdates();
      }, 3000);
    }

    app.on("activate", () => {
      // 唤起窗是常驻的隐藏窗口，不能拿 getAllWindows() 判断主窗口是否还在。
      if (!mainWindow) createWindow();
    });
  });

  app.on("second-instance", (_event, argv) => {
    // Wayland 合成器没法给全局快捷键，它通过再启动一次带 --quick-ask 的进程来唤出输入条。
    if (argv.includes("--quick-ask")) {
      showQuickAsk();
      return;
    }
    focusMainWindow();
  });
}

app.on("before-quit", (event) => {
  isQuitting = true;
  disposeGlobalQuickAsk();
  if (!shutdownCoordinator.shouldInterceptQuit()) return;
  event.preventDefault();
  void shutdownCoordinator.prepareAndAllowQuit().then(() => app.quit());
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Window control IPC
ipcMain.on("window:minimize", () => mainWindow?.minimize());
ipcMain.on("window:maximize", () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
});
ipcMain.on("window:close", () => mainWindow?.close());

ipcMain.handle("media:getBaseUrl", () => localMediaServer?.baseUrl || "");
ipcMain.handle("app:getVersion", () => app.getVersion());
ipcMain.handle("app:getEnv", () => ({
  platform: process.platform,
  isWayland: env.isWayland,
  isNiri: env.isNiri,
  isX11: env.isX11,
  displayServer: env.displayServer,
}));
ipcMain.handle("app:update:getStatus", () => updateStatus);
ipcMain.handle("app:update:check", () => checkForAppUpdates());
ipcMain.handle("app:update:download", () => downloadAppUpdate());
ipcMain.handle("app:update:install", () => installAppUpdate());
ipcMain.handle("app:getCloseToTray", () => closeToTray);
ipcMain.handle("app:setCloseToTray", (_event, enabled: boolean) => {
  closeToTray = enabled;
  return { success: true };
});
ipcMain.handle("app:setLaunchAtLogin", (_event, enabled: boolean) =>
  applyLaunchAtLogin(enabled === true));
ipcMain.handle("app:setTheme", (_event, theme: unknown) => {
  windowTheme = theme === "system" || theme === "light" ? theme : "dark";
  nativeTheme.themeSource = windowTheme;
  mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#1e1e1e" : "#f7f7f8");
  return { success: true };
});
ipcMain.handle("app:showNotification", (_event, options: { title?: string; body?: string }) => {
  return showSystemNotification(options.title || "Hpp", options.body || "");
});

/**
 * 把本地文件放进系统剪贴板，让用户可以直接在资源管理器里粘贴。
 *
 * Windows 的文件剪贴板（CF_HDROP）Electron 没有 API，只能借 PowerShell 5.1 的
 * Set-Clipboard -Path。它依赖交互式桌面会话，失败时自动退化为复制路径，
 * 并通过 mode 告诉渲染层实际复制的是什么。
 */
ipcMain.handle("clipboard:writeFile", async (_event, filePath: string) => {
  if (typeof filePath !== "string" || !filePath || !existsSync(filePath)) {
    return { success: false, error: "File not found" };
  }
  if (process.platform !== "win32") {
    clipboard.writeText(filePath);
    return { success: true, mode: "path" as const };
  }
  const powershell = join(
    getWindowsSystemRoot(),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!existsSync(powershell)) {
    clipboard.writeText(filePath);
    return { success: true, mode: "path" as const };
  }
  const escaped = filePath.replace(/'/g, "''");
  const succeeded = await new Promise<boolean>((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", `Set-Clipboard -LiteralPath '${escaped}'`],
      { windowsHide: true, timeout: 10000 },
      (error) => resolve(!error),
    );
  });
  if (succeeded) return { success: true, mode: "file" as const };
  // PowerShell 在非交互桌面（远程/服务会话）下可能拿不到剪贴板，退化为路径。
  clipboard.writeText(filePath);
  return { success: true, mode: "path" as const };
});

ipcMain.handle("clipboard:writeImage", async (_event, imageDataUrl: string) => {
  if (typeof imageDataUrl !== "string" || !imageDataUrl.startsWith("data:image/")) {
    return { success: false, error: "Invalid image data" };
  }

  const image = nativeImage.createFromDataURL(imageDataUrl);
  if (image.isEmpty()) {
    return { success: false, error: "Invalid image data" };
  }

  clipboard.writeImage(image);
  return { success: true };
});
