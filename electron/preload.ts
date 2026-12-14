import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { SessionCompactionPolicies } from "../shared/context-compaction-threshold";
import type {
  AgentEvent,
  AgentCompactionConfig,
  AgentImagePayload,
  AgentSendOptions,
  AgentActionListOptions,
  AgentUIResponse,
  AppUpdateStatus,
  SessionDataPurgeRequest,
  DiskUsageStats,
  DiskCleanupResult,
} from "../src/types/ipc";
import { isAgentEvent, isAppUpdateStatus } from "../src/types/ipc";
import type { FileSystemChange } from "../src/types/ipc";
import type { McpConfigScope, McpServerConfig } from "../src/types/ipc";
import type { AgentCodemodeConfig } from "../src/types/ipc";
import type { FileFilterConfig } from "../shared/file-filters";
import type {
  GitActionResult,
  GitBlameResult,
  GitBranchListResult,
  GitCloneResult,
  GitCommitDiffResult,
  GitCommitResult,
  GitConflictChoice,
  GitConflictFileResult,
  GitDiffResult,
  GitLogResult,
  GitPushResult,
  GitRebasePlanResult,
  GitRebaseStep,
  GitRepoProbeResult,
  GitStashFilesResult,
  GitStashListResult,
  GitStatus,
  GitWorktreeListResult,
} from "../shared/git-types";
import type {
  SessionWorkspace,
  WorktreeActionResult,
  WorktreeCreateResult,
  WorktreeProbeResult,
  WorktreeStatusResult,
} from "../shared/session-workspace";
import type { AgentSubagentConfig } from "../shared/agent-subagent";
import type {
  ChannelSyncBackupResult,
  ChannelSyncCheckResult,
  ChannelSyncCredentialOverride,
  ChannelSyncDeployEvent,
  ChannelSyncDeployResult,
  ChannelSyncPrivateKeyPickResult,
  ChannelSyncProbeResult,
  ChannelSyncPullResult,
  ChannelSyncSecretStorageStatus,
  ChannelSyncStatus,
  ChannelSyncTargetActionResult,
  ChannelSyncTargetInput,
  ChannelSyncTestResult,
  ChannelSyncUndeployOptions,
} from "../shared/channel-sync";
import type {
  PrepareReviewUndoRequest,
  ReviewUndoTarget,
} from "../shared/review-undo";
import type {
  RemoteAccessStatus,
  RemotePairingOffer,
  RemoteRendererCommand,
  RemoteRendererCommandResult,
  RemoteRendererPublish,
} from "../shared/remote-protocol";
import {
  EDITOR_BRIDGE_INSERT_CHANNEL,
  EDITOR_BRIDGE_RESULT_CHANNEL,
} from "../shared/editor-bridge-constants";
import type {
  EditorBridgeInsertPayload,
  EditorBridgeInsertResult,
} from "../shared/editor-bridge-protocol";
import type {
  QuickAskRegisterResult,
  QuickAskSubmitPayload,
  QuickAskTarget,
} from "../shared/quick-ask";
import type {
  SessionExportRequest,
  SessionExportResult,
  SessionSearchHit,
} from "../shared/session-export";

contextBridge.exposeInMainWorld("electronAPI", {
  // Window controls
  minimize: () => ipcRenderer.send("window:minimize"),
  maximize: () => ipcRenderer.send("window:maximize"),
  close: () => ipcRenderer.send("window:close"),

  // Platform info
  platform: process.platform,
  getAppEnv: () => ipcRenderer.invoke("app:getEnv"),
  getAppVersion: () => ipcRenderer.invoke("app:getVersion"),
  getAppUpdateStatus: () => ipcRenderer.invoke("app:update:getStatus"),
  checkAppUpdate: () => ipcRenderer.invoke("app:update:check"),
  downloadAppUpdate: () => ipcRenderer.invoke("app:update:download"),
  installAppUpdate: () => ipcRenderer.invoke("app:update:install"),
  getCloseToTray: () => ipcRenderer.invoke("app:getCloseToTray"),
  setCloseToTray: (enabled: boolean) => ipcRenderer.invoke("app:setCloseToTray", enabled),
  setLaunchAtLogin: (enabled: boolean) => ipcRenderer.invoke("app:setLaunchAtLogin", enabled),
  setAppTheme: (theme: "system" | "light" | "dark") => ipcRenderer.invoke("app:setTheme", theme),
  showNotification: (options: { title?: string; body?: string }) =>
    ipcRenderer.invoke("app:showNotification", options),

  // File system
  readDirectory: (dirPath: string, filters?: FileFilterConfig) =>
    ipcRenderer.invoke("fs:readDirectory", dirPath, filters),
  watchPath: (targetPath: string, recursive = false) =>
    ipcRenderer.invoke("fs:watchPath", targetPath, recursive),
  unwatchPath: (targetPath: string, recursive = false) =>
    ipcRenderer.invoke("fs:unwatchPath", targetPath, recursive),
  onFileSystemChange: (callback: (change: FileSystemChange) => void) => {
    const handler = (_event: unknown, data: unknown) => {
      if (!data || typeof data !== "object") return;
      const value = data as Partial<FileSystemChange>;
      if (
        typeof value.path !== "string"
        || (value.eventType !== "change" && value.eventType !== "rename")
      ) return;
      callback({ path: value.path, eventType: value.eventType });
    };
    ipcRenderer.on("fs:change", handler);
    return () => ipcRenderer.removeListener("fs:change", handler);
  },
  showItemInFolder: (targetPath: string) => ipcRenderer.invoke("fs:showItemInFolder", targetPath),
  revealPath: (targetPath: string) => ipcRenderer.invoke("fs:revealPath", targetPath),
  runHtmlPreview: (request: { code: string; language: string }) =>
    ipcRenderer.invoke("fs:runHtmlPreview", request),
  indexProjectFiles: (dirPath: string, filters?: FileFilterConfig) =>
    ipcRenderer.invoke("fs:indexProjectFiles", dirPath, filters),
  readFile: (filePath: string) => ipcRenderer.invoke("fs:readFile", filePath),
  writeFile: (filePath: string, content: string) =>
    ipcRenderer.invoke("fs:writeFile", filePath, content),
  readFileDataUrl: (filePath: string) => ipcRenderer.invoke("fs:readFileDataUrl", filePath),
  statPath: (filePath: string) => ipcRenderer.invoke("fs:statPath", filePath),
  getLocalMediaBaseUrl: () => ipcRenderer.invoke("media:getBaseUrl"),
  openPathInShell: (filePath: string) => ipcRenderer.invoke("fs:openPath", filePath),
  openProjectInEditor: (projectPath: string, editorId: string) =>
    ipcRenderer.invoke("fs:openProjectInEditor", projectPath, editorId),
  openProjectInTerminal: (projectPath: string) =>
    ipcRenderer.invoke("fs:openInTerminal", projectPath),
  getEditorIcon: (editorId: string) =>
    ipcRenderer.invoke("fs:getEditorIcon", editorId),
  listInstalledEditors: () =>
    ipcRenderer.invoke("editor:listInstalled"),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  fileExists: (filePath: string) =>
    ipcRenderer.invoke("fs:fileExists", filePath),
  findProjectFile: (relativePath: string, projectPath: string) =>
    ipcRenderer.invoke("fs:findProjectFile", relativePath, projectPath),

  loadReviewUndo: (request: PrepareReviewUndoRequest) =>
    ipcRenderer.invoke("fs:loadReviewUndo", request),
  prepareReviewUndo: (request: PrepareReviewUndoRequest) =>
    ipcRenderer.invoke("fs:prepareReviewUndo", request),
  applyReviewUndo: (
    transactionId: string,
    expectedVersion: number,
    target: ReviewUndoTarget,
  ) => ipcRenderer.invoke("fs:applyReviewUndo", transactionId, expectedVersion, target),
  searchFiles: (dirPath: string, query: string, filters?: FileFilterConfig) =>
    ipcRenderer.invoke("fs:searchFiles", dirPath, query, filters),
  openDirectory: () => ipcRenderer.invoke("fs:openDirectory"),
  saveTextFile: (content: string, suggestedName?: string) =>
    ipcRenderer.invoke("fs:saveTextFile", content, suggestedName),
  openAttachmentFolder: () => ipcRenderer.invoke("fs:openAttachmentFolder"),
  getHomeDir: () => ipcRenderer.invoke("fs:getHomeDir"),
  ensureDirectory: (dirPath: string) => ipcRenderer.invoke("fs:ensureDirectory", dirPath),
  isCommandAvailable: (command: string) => ipcRenderer.invoke("fs:isCommandAvailable", command),
  piSDKGetStatus: () => ipcRenderer.invoke("pi-sdk:getStatus"),
  piSDKUpdate: () => ipcRenderer.invoke("pi-sdk:update"),
  agentGetStatus: (agentId: string) => ipcRenderer.invoke("agent:getStatus", agentId),
  agentGetVersions: (agentId: string) => ipcRenderer.invoke("agent:versions", agentId),
  agentUpdate: (agentId: string, versionSpec?: string) => ipcRenderer.invoke("agent:update", agentId, versionSpec),
  agentGetDefaultThinkingLevel: (agentId: string) =>
    ipcRenderer.invoke("agent:getDefaultThinkingLevel", agentId),
  agentList: () => ipcRenderer.invoke("agent:list"),
  agentPluginChoosePath: (kind?: "zip" | "directory") => ipcRenderer.invoke("agentPlugin:choosePath", kind),
  agentPluginInstallFromPath: (pluginPath: string) =>
    ipcRenderer.invoke("agentPlugin:installFromPath", pluginPath),
  agentPluginListOfficial: () => ipcRenderer.invoke("agentPlugin:listOfficial"),
  agentPluginInstallOfficial: (agentId: string) =>
    ipcRenderer.invoke("agentPlugin:installOfficial", agentId),
  agentPluginRemove: (agentId: string, removeRuntime = false) =>
    ipcRenderer.invoke("agentPlugin:remove", agentId, removeRuntime),
  agentPluginReload: () => ipcRenderer.invoke("agentPlugin:reload"),
  agentGetSessionState: (sessionId: string) => ipcRenderer.invoke("agent:getSessionState", sessionId),
  agentGetPendingUIRequests: (sessionId: string) =>
    ipcRenderer.invoke("agent:getPendingUIRequests", sessionId),

  // Data persistence
  loadData: (key: string) => ipcRenderer.invoke("store:load", key),
  saveData: (key: string, data: unknown) =>
    ipcRenderer.invoke("store:save", key, data),
  loadSessionMessages: (sessionId: string) =>
    ipcRenderer.invoke("store:loadSessionMessages", sessionId),
  loadSessionMessageSummaries: (sessionIds: string[]) =>
    ipcRenderer.invoke("store:loadSessionMessageSummaries", sessionIds),
  loadSessionMessagesPage: (sessionId: string, beforeSequence?: number, limit?: number) =>
    ipcRenderer.invoke("store:loadSessionMessagesPage", sessionId, beforeSequence, limit),
  searchSessionMessages: (query: string, limit?: number, sessionIds?: string[]): Promise<{ hits: SessionSearchHit[] }> =>
    ipcRenderer.invoke("store:searchSessionMessages", query, limit, sessionIds),
  exportSessionMarkdown: (request: SessionExportRequest): Promise<SessionExportResult> =>
    ipcRenderer.invoke("store:exportSessionMarkdown", request),
  saveSessionMessages: (sessionId: string, messages: unknown) =>
    ipcRenderer.invoke("store:saveSessionMessages", sessionId, messages),
  deleteSessionMessages: (sessionIds: string[]) =>
    ipcRenderer.invoke("store:deleteSessionMessages", sessionIds),
  purgeSessionData: (request: SessionDataPurgeRequest) =>
    ipcRenderer.invoke("store:purgeSessions", request),
  getDiskUsage: (): Promise<DiskUsageStats> => ipcRenderer.invoke("storage:getUsage"),
  cleanupDiskCache: (): Promise<DiskCleanupResult> => ipcRenderer.invoke("storage:cleanup"),

  // Remote access
  remoteGetAccessStatus: (): Promise<RemoteAccessStatus> =>
    ipcRenderer.invoke("remote:getStatus"),
  remoteConfigureAccess: (patch: Partial<Pick<RemoteAccessStatus, "enabled" | "bindAddress" | "advertiseAddress" | "port">>): Promise<RemoteAccessStatus> =>
    ipcRenderer.invoke("remote:configure", patch),
  remoteBeginPairing: (): Promise<RemotePairingOffer> =>
    ipcRenderer.invoke("remote:beginPairing"),
  remoteRevokeDevice: (deviceId: string): Promise<RemoteAccessStatus> =>
    ipcRenderer.invoke("remote:revokeDevice", deviceId),
  remotePublish: (update: RemoteRendererPublish) =>
    ipcRenderer.send("remote:publish", update),
  onRemoteClientsChanged: (callback: (status: { connected: number }) => void) => {
    const handler = (_event: unknown, status: { connected: number }) => callback(status);
    ipcRenderer.on("remote:clients", handler);
    return () => ipcRenderer.removeListener("remote:clients", handler);
  },
  onRemoteClientDisconnected: (callback: (event: { deviceId: string }) => void) => {
    const handler = (_event: unknown, event: { deviceId: string }) => callback(event);
    ipcRenderer.on("remote:clientDisconnected", handler);
    return () => ipcRenderer.removeListener("remote:clientDisconnected", handler);
  },
  remoteCommandResult: (result: RemoteRendererCommandResult) =>
    ipcRenderer.send("remote:commandResult", result),
  onRemoteCommand: (callback: (command: RemoteRendererCommand) => void) => {
    const handler = (_event: unknown, command: RemoteRendererCommand) => callback(command);
    ipcRenderer.on("remote:command", handler);
    return () => ipcRenderer.removeListener("remote:command", handler);
  },

  // Editor bridge：外部编辑器发来的选区/文件，交给渲染层插进输入框
  editorBridgeGetStatus: () => ipcRenderer.invoke("editor-bridge:getStatus"),
  editorBridgeListTargets: () => ipcRenderer.invoke("editor-bridge:listTargets"),
  editorBridgeInstallExtension: (targetId: string) =>
    ipcRenderer.invoke("editor-bridge:installExtension", targetId),
  editorBridgeInstallZed: () => ipcRenderer.invoke("editor-bridge:installZed"),
  editorBridgeInsertResult: (result: EditorBridgeInsertResult) =>
    ipcRenderer.send(EDITOR_BRIDGE_RESULT_CHANNEL, result),
  onEditorBridgeInsert: (callback: (payload: EditorBridgeInsertPayload) => void) => {
    const handler = (_event: unknown, payload: EditorBridgeInsertPayload) => callback(payload);
    ipcRenderer.on(EDITOR_BRIDGE_INSERT_CHANNEL, handler);
    return () => ipcRenderer.removeListener(EDITOR_BRIDGE_INSERT_CHANNEL, handler);
  },

  // Clipboard
  writeImageToClipboard: (imageDataUrl: string) =>
    ipcRenderer.invoke("clipboard:writeImage", imageDataUrl),
  writeFileToClipboard: (filePath: string) =>
    ipcRenderer.invoke("clipboard:writeFile", filePath),

  // Agent
  agentCreateSession: (agentId: string, projectPath: string, sessionId?: string, sessionFilePath?: string) =>
    ipcRenderer.invoke("agent:createSession", agentId, projectPath, sessionId, sessionFilePath),
  gitProbe: (target: string): Promise<GitRepoProbeResult> => ipcRenderer.invoke("git:probe", target),
  gitClone: (url: string, parentDir?: string, name?: string): Promise<GitCloneResult> =>
    ipcRenderer.invoke("git:clone", url, parentDir, name),
  gitStatus: (target: string): Promise<GitStatus> => ipcRenderer.invoke("git:status", target),
  gitDiff: (target: string, path: string, staged?: boolean): Promise<GitDiffResult> =>
    ipcRenderer.invoke("git:diff", target, path, staged === true),
  gitStage: (target: string, paths: string[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:stage", target, paths),
  gitStageHunks: (target: string, path: string, indexes: number[], direction: "stage" | "unstage"): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:stageHunks", target, path, indexes, direction),
  gitUnstage: (target: string, paths: string[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:unstage", target, paths),
  gitDiscard: (target: string, paths: string[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:discard", target, paths),
  gitDeleteFiles: (target: string, paths: string[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:deleteFiles", target, paths),
  gitDiscardHunks: (target: string, path: string, indexes: number[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:discardHunks", target, path, indexes),
  gitCommit: (target: string, message: string, amend?: boolean): Promise<GitCommitResult> =>
    ipcRenderer.invoke("git:commit", target, message, amend === true),
  gitStashCreate: (target: string, message?: string, paths?: string[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:stashCreate", target, message, paths),
  gitStashList: (target: string): Promise<GitStashListResult> =>
    ipcRenderer.invoke("git:stashList", target),
  gitStashPop: (target: string, ref?: string, options?: { overwrite?: boolean; drop?: boolean }): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:stashPop", target, ref, options),
  gitStashDrop: (target: string, ref?: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:stashDrop", target, ref),
  gitStashFiles: (target: string, ref?: string): Promise<GitStashFilesResult> =>
    ipcRenderer.invoke("git:stashFiles", target, ref),
  gitStashMerge: (target: string, ref: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:stashMerge", target, ref),
  gitResolveConflict: (target: string, path: string, choice: GitConflictChoice): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:resolveConflict", target, path, choice),
  gitContinueOperation: (target: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:continueOperation", target),
  gitAbortOperation: (target: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:abortOperation", target),
  gitBranches: (target: string): Promise<GitBranchListResult> => ipcRenderer.invoke("git:branches", target),
  gitCreateBranch: (target: string, name: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:createBranch", target, name),
  gitSwitchBranch: (target: string, name: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:switchBranch", target, name),
  gitDeleteBranch: (target: string, name: string, force?: boolean): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:deleteBranch", target, name, force),
  gitLog: (target: string, limit?: number): Promise<GitLogResult> =>
    ipcRenderer.invoke("git:log", target, limit),
  gitBlame: (target: string, path: string): Promise<GitBlameResult> =>
    ipcRenderer.invoke("git:blame", target, path),
  gitIgnorePath: (target: string, path: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:ignorePath", target, path),
  gitUntrackPath: (target: string, path: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:untrackPath", target, path),
  gitFileHistory: (target: string, path: string, limit?: number): Promise<GitLogResult> =>
    ipcRenderer.invoke("git:fileHistory", target, path, limit),
  gitShowCommit: (target: string, hash: string): Promise<GitCommitDiffResult> =>
    ipcRenderer.invoke("git:showCommit", target, hash),
  gitFetch: (target: string): Promise<GitActionResult> => ipcRenderer.invoke("git:fetch", target),
  gitPull: (target: string): Promise<GitActionResult> => ipcRenderer.invoke("git:pull", target),
  gitPullRebase: (target: string): Promise<GitActionResult> => ipcRenderer.invoke("git:pullRebase", target),
  gitPush: (target: string): Promise<GitPushResult> => ipcRenderer.invoke("git:push", target),
  gitMerge: (target: string, branch: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:merge", target, branch),
  gitRebase: (target: string, branch: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:rebase", target, branch),
  gitRebasePlan: (target: string, base: string): Promise<GitRebasePlanResult> =>
    ipcRenderer.invoke("git:rebasePlan", target, base),
  gitInteractiveRebase: (target: string, base: string, steps: GitRebaseStep[]): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:interactiveRebase", target, base, steps),
  gitConflictFile: (target: string, path: string): Promise<GitConflictFileResult> =>
    ipcRenderer.invoke("git:conflictFile", target, path),
  gitWriteConflictFile: (target: string, path: string, content: string, stage?: boolean): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:writeConflictFile", target, path, content, stage === true),
  gitWorktrees: (target: string): Promise<GitWorktreeListResult> => ipcRenderer.invoke("git:worktrees", target),
  gitRemoveWorktree: (target: string, path: string): Promise<GitActionResult> =>
    ipcRenderer.invoke("git:removeWorktree", target, path),

  worktreeProbe: (projectPath: string): Promise<WorktreeProbeResult> =>
    ipcRenderer.invoke("worktree:probe", projectPath),
  worktreeCreate: (projectPath: string, sessionId: string): Promise<WorktreeCreateResult> =>
    ipcRenderer.invoke("worktree:create", projectPath, sessionId),
  worktreeStatus: (workspace: SessionWorkspace): Promise<WorktreeStatusResult> =>
    ipcRenderer.invoke("worktree:status", workspace),
  worktreeCheckpoint: (workspace: SessionWorkspace, message?: string): Promise<WorktreeActionResult> =>
    ipcRenderer.invoke("worktree:checkpoint", workspace, message),
  worktreeMerge: (workspace: SessionWorkspace): Promise<WorktreeActionResult> =>
    ipcRenderer.invoke("worktree:merge", workspace),
  worktreeRemove: (workspace: SessionWorkspace): Promise<WorktreeActionResult> =>
    ipcRenderer.invoke("worktree:remove", workspace),
  agentSwitchSession: (sessionId: string) =>
    ipcRenderer.invoke("agent:switchSession", sessionId),
  agentRemoveSession: (sessionId: string) =>
    ipcRenderer.invoke("agent:removeSession", sessionId),
  agentSendMessage: (message: string, images?: AgentImagePayload, sessionId?: string, options?: AgentSendOptions) =>
    ipcRenderer.invoke("agent:sendMessage", message, images, sessionId, options),
  agentForkSession: (sessionId: string, target: unknown) =>
    ipcRenderer.invoke("agent:forkSession", sessionId, target),
  agentReloadConfig: (agentId: string, sessionId?: string) =>
    ipcRenderer.invoke("agent:reloadConfig", agentId, sessionId),
  agentSetCompactionConfig: (config: AgentCompactionConfig) =>
    ipcRenderer.invoke("agent:setCompactionConfig", config),
  agentSetAgentCompactionConfig: (agentId: string, config: AgentCompactionConfig) =>
    ipcRenderer.invoke("agent:setAgentCompactionConfig", agentId, config),
  agentSetAgentSubagentConfig: (agentId: string, config: AgentSubagentConfig) =>
    ipcRenderer.invoke("agent:setAgentSubagentConfig", agentId, config),
  agentConfigSaveSubagent: (agentId: string, config: AgentSubagentConfig) =>
    ipcRenderer.invoke("agentConfig:saveSubagent", agentId, config),
  agentConfigList: (agentId: string) =>
    ipcRenderer.invoke("agentConfig:list", agentId),
  agentConfigLookupModel: (agentId: string, modelId: string) =>
    ipcRenderer.invoke("agentConfig:lookupModel", agentId, modelId),
  agentConfigGetModelVisibility: (agentId: string) =>
    ipcRenderer.invoke("agentConfig:getModelVisibility", agentId),
  agentConfigSetBackendModelsVisible: (agentId: string, visible: boolean) =>
    ipcRenderer.invoke("agentConfig:setBackendModelsVisible", agentId, visible),
  agentConfigGetBuiltinExtensions: (agentId: string) =>
    ipcRenderer.invoke("agentConfig:getBuiltinExtensions", agentId),
  agentConfigSetBuiltinExtensions: (agentId: string, enabledIds: string[]) =>
    ipcRenderer.invoke("agentConfig:setBuiltinExtensions", agentId, enabledIds),
  // MCP / codemode 的配置在 pi 侧是全局的，不按 Agent 区分 —— 所以不带 agentId。
  agentMcpReadConfig: (scope: McpConfigScope, projectPath?: string) =>
    ipcRenderer.invoke("agentMcp:readConfig", scope, projectPath),
  agentMcpWriteConfig: (
    scope: McpConfigScope,
    payload: { servers: Record<string, McpServerConfig> },
    projectPath?: string,
  ) => ipcRenderer.invoke("agentMcp:writeConfig", scope, payload, projectPath),
  agentCodemodeGetConfig: () => ipcRenderer.invoke("agentCodemode:getConfig"),
  agentCodemodeSetConfig: (config: AgentCodemodeConfig) =>
    ipcRenderer.invoke("agentCodemode:setConfig", config),
  agentConfigFetchModels: (baseUrl: string, apiKey: string, endpoint?: string, authMode?: "bearer" | "x-api-key") =>
    ipcRenderer.invoke("agentConfig:fetchModels", baseUrl, apiKey, endpoint, authMode),
  agentConfigSave: (agentId: string, config: unknown) =>
    ipcRenderer.invoke("agentConfig:save", agentId, config),
  agentConfigCopy: (sourceAgentId: string, sourceProviderId: string, targetAgentId: string) =>
    ipcRenderer.invoke("agentConfig:copy", sourceAgentId, sourceProviderId, targetAgentId),
  agentConfigActivate: (agentId: string, providerId: string) =>
    ipcRenderer.invoke("agentConfig:activate", agentId, providerId),
  agentConfigClaimCredit: (agentId: string, providerId: string) =>
    ipcRenderer.invoke("agentConfig:claimCredit", agentId, providerId),
  agentConfigGetCreditCheckin: () => ipcRenderer.invoke("agentConfig:getCreditCheckin"),
  agentConfigSetCreditCheckin: (value: unknown) => ipcRenderer.invoke("agentConfig:setCreditCheckin", value),
  agentConfigRunCreditCheckin: () => ipcRenderer.invoke("agentConfig:runCreditCheckin"),
  agentConfigLogin: (agentId: string, options?: { force?: boolean; timeoutMs?: number; newAccount?: boolean }) =>
    ipcRenderer.invoke("agentConfig:login", agentId, options),
  agentConfigDelete: (agentId: string, providerId: string) =>
    ipcRenderer.invoke("agentConfig:delete", agentId, providerId),
  agentConfigReorder: (agentId: string, providerIds: string[]) =>
    ipcRenderer.invoke("agentConfig:reorder", agentId, providerIds),
  agentConfigExport: (data: unknown) =>
    ipcRenderer.invoke("agentConfig:export", data),
  agentConfigImportRead: () =>
    ipcRenderer.invoke("agentConfig:importRead"),
  // 渠道配置同步（NAS）：目标管理 + 手动部署/检查/备份/拉取。
  channelSyncGetStatus: (): Promise<ChannelSyncStatus> =>
    ipcRenderer.invoke("channelSync:getStatus"),
  channelSyncListTargets: (): Promise<ChannelSyncTargetActionResult["targets"]> =>
    ipcRenderer.invoke("channelSync:listTargets"),
  channelSyncGetSecretStorageStatus: (): Promise<ChannelSyncSecretStorageStatus> =>
    ipcRenderer.invoke("channelSync:getSecretStorageStatus"),
  channelSyncPickPrivateKey: (): Promise<ChannelSyncPrivateKeyPickResult | null> =>
    ipcRenderer.invoke("channelSync:pickPrivateKey"),
  channelSyncSaveTarget: (input: ChannelSyncTargetInput): Promise<ChannelSyncTargetActionResult> =>
    ipcRenderer.invoke("channelSync:saveTarget", input),
  channelSyncRemoveTarget: (targetId: string): Promise<ChannelSyncTargetActionResult> =>
    ipcRenderer.invoke("channelSync:removeTarget", targetId),
  channelSyncSetActiveTarget: (targetId: string): Promise<ChannelSyncTargetActionResult> =>
    ipcRenderer.invoke("channelSync:setActiveTarget", targetId),
  channelSyncClearFingerprint: (targetId: string): Promise<ChannelSyncTargetActionResult> =>
    ipcRenderer.invoke("channelSync:clearFingerprint", targetId),
  channelSyncTest: (): Promise<ChannelSyncTestResult> =>
    ipcRenderer.invoke("channelSync:test"),
  channelSyncProbeTarget: (targetId: string, override?: ChannelSyncCredentialOverride): Promise<ChannelSyncProbeResult> =>
    ipcRenderer.invoke("channelSync:probeTarget", targetId, override),
  channelSyncCheckTarget: (targetId: string, override?: ChannelSyncCredentialOverride): Promise<ChannelSyncCheckResult> =>
    ipcRenderer.invoke("channelSync:checkTarget", targetId, override),
  channelSyncDeployTarget: (targetId: string, override?: ChannelSyncCredentialOverride): Promise<ChannelSyncDeployResult> =>
    ipcRenderer.invoke("channelSync:deployTarget", targetId, override),
  channelSyncAdoptTarget: (
    targetId: string,
    override?: ChannelSyncCredentialOverride,
  ): Promise<ChannelSyncTargetActionResult> =>
    ipcRenderer.invoke("channelSync:adoptTarget", targetId, override),
  channelSyncUndeployTarget: (
    targetId: string,
    options?: ChannelSyncUndeployOptions,
  ): Promise<ChannelSyncTargetActionResult> =>
    ipcRenderer.invoke("channelSync:undeployTarget", targetId, options),
  channelSyncBackup: (data: unknown): Promise<ChannelSyncBackupResult> =>
    ipcRenderer.invoke("channelSync:backup", data),
  channelSyncPull: (): Promise<ChannelSyncPullResult> =>
    ipcRenderer.invoke("channelSync:pull"),
  onChannelSyncDeployProgress: (
    callback: (event: { targetId: string } & ChannelSyncDeployEvent) => void,
  ) => {
    const handler = (_event: unknown, payload: { targetId: string } & ChannelSyncDeployEvent) =>
      callback(payload);
    ipcRenderer.on("channelSync:deployProgress", handler);
    return () => ipcRenderer.removeListener("channelSync:deployProgress", handler);
  },
  agentSendGuidance: (message: string, images?: AgentImagePayload, sessionId?: string, options?: AgentSendOptions) =>
    ipcRenderer.invoke("agent:sendGuidance", message, images, sessionId, options),
  agentCancelGuidance: (sessionId: string | undefined, guidanceId: string) =>
    ipcRenderer.invoke("agent:cancelGuidance", sessionId, guidanceId),
  agentAbort: (sessionId?: string) => ipcRenderer.invoke("agent:abort", sessionId),
  agentStopSubagent: (sessionId: string | undefined, taskId: string) =>
    ipcRenderer.invoke("agent:stopSubagent", sessionId, taskId),
  agentGetModels: (sessionId?: string, agentId?: string) =>
    ipcRenderer.invoke("agent:getModels", sessionId, agentId),
  agentListActions: (sessionId?: string, options?: AgentActionListOptions) =>
    ipcRenderer.invoke("agent:listActions", sessionId, options),
  agentSetModel: (provider: string, modelId: string, sessionId?: string, contextWindow?: number) =>
    ipcRenderer.invoke("agent:setModel", provider, modelId, sessionId, contextWindow),
  /** 只登记会话当前模型（不切换后端），让主进程能按「渠道 + 模型」解析压缩阈值。 */
  agentSyncSessionModel: (sessionId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke("agent:syncSessionModel", sessionId, provider, modelId),
  /** 同步模型目录里的上下文窗口：后端上报的用量不带窗口时给压缩判定兜底。 */
  agentSyncContextWindow: (
    sessionId: string,
    contextWindow: number,
    model?: { provider: string; id: string },
  ) => ipcRenderer.invoke("agent:syncSessionContextWindow", sessionId, contextWindow, model),
  agentSetThinkingLevel: (level: string, sessionId?: string) =>
    ipcRenderer.invoke("agent:setThinkingLevel", level, sessionId),
  agentCompactSession: (sessionId?: string) =>
    ipcRenderer.invoke("agent:compactSession", sessionId),
  agentGetCompactionPolicies: () => ipcRenderer.invoke("agent:getCompactionPolicies"),
  onCompactionPolicies: (callback: (values: SessionCompactionPolicies) => void) => {
    const handler = (_event: unknown, values: SessionCompactionPolicies) => callback(values);
    ipcRenderer.on("agent:compactionPolicies", handler);
    return () => ipcRenderer.removeListener("agent:compactionPolicies", handler);
  },
  agentSetCompactionThreshold: (
    percent: number,
    target?: { sessionId?: string; model?: { provider: string; id: string } },
  ) => ipcRenderer.invoke("agent:setCompactionThreshold", percent, target),
  agentSendUIResponse: (response: AgentUIResponse) =>
    ipcRenderer.invoke("agent:sendUIResponse", response),

  // Agent events
  onAgentEvent: (callback: (event: AgentEvent) => void) => {
    const handler = (_event: unknown, data: unknown) => {
      if (isAgentEvent(data)) callback(data);
    };
    ipcRenderer.on("agent:event", handler);
    return () => ipcRenderer.removeListener("agent:event", handler);
  },
  onAppUpdateStatus: (callback: (status: AppUpdateStatus) => void) => {
    const handler = (_event: unknown, data: unknown) => {
      if (isAppUpdateStatus(data)) callback(data);
    };
    ipcRenderer.on("app:update-status", handler);
    return () => ipcRenderer.removeListener("app:update-status", handler);
  },

  // Global quick ask
  setGlobalQuickAsk: (shortcut: string): Promise<QuickAskRegisterResult> =>
    ipcRenderer.invoke("quick:setShortcut", shortcut),
  getQuickAskTarget: (): Promise<QuickAskTarget | null> => ipcRenderer.invoke("quick:getTarget"),
  submitQuickAsk: (payload: QuickAskSubmitPayload): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("quick:submit", payload),
  hideQuickAsk: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("quick:hide"),
  focusMainWindow: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("quick:focusMain"),
  showQuickAsk: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("quick:show"),
  getQuickAskStatus: (): Promise<{ supported: boolean }> => ipcRenderer.invoke("quick:getStatus"),
  onQuickAskSubmit: (callback: (payload: QuickAskSubmitPayload) => void) => {
    const handler = (_event: unknown, payload: QuickAskSubmitPayload) => callback(payload);
    ipcRenderer.on("app:quick-submit", handler);
    return () => ipcRenderer.removeListener("app:quick-submit", handler);
  },
  onQuickAskFocus: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on("quick:focus", handler);
    return () => ipcRenderer.removeListener("quick:focus", handler);
  },
  onComposerFocus: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on("app:focus-composer", handler);
    return () => ipcRenderer.removeListener("app:focus-composer", handler);
  },
});
