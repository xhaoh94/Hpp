import type { SessionCompactionPolicies } from "@shared/context-compaction-threshold";
import type {
  AgentEvent,
  AgentPendingUIEventSnapshot,
  AgentCompactionConfig,
  AgentCompactionConfigResult,
  AgentSubagentConfig,
  AgentSubagentConfigResult,
  AgentImagePayload,
  AgentPermissionMode,
  AgentSendOptions,
  AgentActionCatalogEntry,
  AgentActionListOptions,
  AgentUIResponse,
  AgentDescriptor,
  AgentPackageStatus,
  AgentPackageVersions,
  AgentPluginInstallResult,
  AgentProviderAuthMode,
  AgentCreditClaimResult,
  AgentCreditCheckinResult,
  AgentCreditCheckinSettings,
  AgentProviderLoginResult,
  AgentPluginManifest,
  OfficialAgentPluginCatalogResult,
  OfficialAgentPluginDescriptor,
  AppUpdateResult,
  AppUpdateStatus,
  DiskUsageStats,
  DiskCleanupResult,
  FileSystemChange,
} from "./ipc";
import type { AgentConfigExportData } from "../../shared/agent-config-io";
import type {
  ChannelSyncActionResult,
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
  ChannelSyncTargetView,
  ChannelSyncTestResult,
  ChannelSyncUndeployOptions,
} from "../../shared/channel-sync";
// 供本文件的接口字段引用（下面 export type 块只是再导出，不提供本地绑定）。
import type {
  AgentCodemodeConfig,
  AgentCodemodeConfigResult,
  McpConfigResult,
  McpConfigScope,
  McpServerConfig,
} from "./ipc";
import type {
  RemoteAccessStatus,
  RemotePairingOffer,
  RemoteRendererCommand,
  RemoteRendererCommandResult,
  RemoteRendererPublish,
} from "../../shared/remote-protocol";
import type { FileFilterConfig } from "../../shared/file-filters";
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
} from "../../shared/git-types";
import type {
  SessionWorkspace,
  WorktreeActionResult,
  WorktreeCreateResult,
  WorktreeProbeResult,
  WorktreeStatusResult,
} from "../../shared/session-workspace";
import type {
  QuickAskRegisterResult,
  QuickAskSubmitPayload,
  QuickAskTarget,
} from "../../shared/quick-ask";
import type {
  SessionExportRequest,
  SessionExportResult,
  SessionSearchHit,
} from "../../shared/session-export";
import type {
  EditorBridgeInsertPayload,
  EditorBridgeInsertResult,
  EditorBridgeInstallResult,
  EditorBridgeStatus,
  EditorBridgeTargetInfo,
  EditorBridgeZedResult,
} from "../../shared/editor-bridge-protocol";
import type {
  PrepareReviewUndoRequest,
  ReviewUndoLoadResult,
  ReviewUndoResult,
  ReviewUndoTarget,
} from "../../shared/review-undo";

export type {
  RemoteAccessStatus,
  RemoteAgent,
  RemoteCatalogSnapshot,
  RemoteChatMessage,
  RemoteDeviceInfo,
  RemoteInteraction,
  RemotePairingOffer,
  RemoteProject,
  RemoteQueuedMessage,
  RemoteRendererCommand,
  RemoteRendererCommandResult,
  RemoteRendererPublish,
  RemoteServerEnvelope,
  RemoteSession,
  RemoteSessionConfig,
  RemoteSessionCreateResult,
} from "../../shared/remote-protocol";

export type {
  AgentConfigExportData,
  AgentConfigExportAgentEntry,
} from "../../shared/agent-config-io";

export type {
  ChannelSyncActionResult,
  ChannelSyncAuthMethod,
  ChannelSyncBackupResult,
  ChannelSyncCheckResult,
  ChannelSyncConfig,
  ChannelSyncCredentialOverride,
  ChannelSyncDeployEvent,
  ChannelSyncDeployResult,
  ChannelSyncPrivateKeyPickResult,
  ChannelSyncProbeResult,
  ChannelSyncPullResult,
  ChannelSyncSecretStorageStatus,
  ChannelSyncStatus,
  ChannelSyncTarget,
  ChannelSyncTargetActionResult,
  ChannelSyncTargetInput,
  ChannelSyncTargetStatus,
  ChannelSyncTargetView,
  ChannelSyncTestResult,
  ChannelSyncUndeployOptions,
} from "../../shared/channel-sync";

export type {
  AgentEvent,
  AgentPendingUIEventSnapshot,
  AgentCapabilities,
  AgentBackendModelVisibility,
  AgentCompactionCapabilities,
  AgentCompactionConfig,
  AgentCompactionConfigResult,
  AgentSubagentConfigResult,
  AgentCompactionSupport,
  AgentSubagentSupport,
  AgentSubagentCapabilities,
  AgentSubagentConfig,
  AgentSubagentPoolEntry,
  AgentConfigurationSupport,
  AgentDescriptor,
  AgentImagePayload,
  AgentImagePayloadItem,
  AgentPermissionMode,
  AgentPackageStatus,
  AgentPackageVersions,
  AgentPlanModeSupport,
  AgentProviderConfiguration,
  AgentProviderAuthMode,
  AgentProviderAuthOption,
  AgentProviderEndpointOption,
  AgentCreditCheckinResult,
  AgentCreditCheckinSettings,
  AgentProviderLoginResult,
  AgentProviderActivationSupport,
  AgentPluginInstallResult,
  AgentPluginManifest,
  AgentSource,
  AgentSendOptions,
  AgentActionCatalogEntry,
  AgentActionInvocation,
  AgentActionKind,
  AgentActionListOptions,
  AgentUIResponse,
  OfficialAgentPluginCatalogResult,
  OfficialAgentPluginDescriptor,
  AppUpdateResult,
  AppUpdateState,
  AppUpdateStatus,
  DiskUsageCategory,
  DiskUsageCategoryId,
  DiskUsageStats,
  DiskCleanupResult,
  FileSystemChange,
  McpConfigSnapshot,
  McpConfigScope,
  McpConfigResult,
  McpServerConfig,
  McpServerEntry,
  AgentCodemodeConfig,
  AgentCodemodeConfigResult,
} from "./ipc";

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "folder";
  children?: FileEntry[];
}

export interface PathAttachmentInfo {
  name: string;
  path: string;
  kind: "file" | "folder";
}

export interface AgentModel {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  /** 模型上下文窗口大小（tokens），后端未提供时为空。 */
  contextWindow?: number;
  supportsImages?: boolean;
  supportedThinkingLevels?: string[];
  /** 思考档位呈现模式：levels=有档位声明（下拉）；toggle=仅有思考开关（无档位声明，如 mimo）。 */
  thinkingLevelMode?: "levels" | "toggle";
}

export interface AgentCustomModelConfig {
  id: string;
  name: string;
  /** 内置模型来自 Agent 能力；自定义模型由 supportedThinkingLevels 是否非空派生。 */
  reasoning: boolean;
  imageInput: boolean;
  /** 模型上下文窗口大小（tokens），由 Agent 目录提供时保留。 */
  contextWindow?: number;
  /** 自定义模型选中的思考档位；空数组或缺失表示不支持思考。 */
  supportedThinkingLevels?: string[];
  /** 旧版兼容字段；配置控件当前仅由 isBuiltin 决定是否显示。 */
  hasThinkingLevels?: boolean;
  /** 该模型是否在 Agent 内置目录中（能力由 Agent 管理，配置弹窗不显示能力控件）。 */
  isBuiltin?: boolean;
  /** 模型级 Endpoint 覆盖；缺省继承渠道（仅声明 modelEndpointOverrides 的插件支持）。 */
  endpoint?: AgentProviderEndpoint;
  /** 模型级 URL 覆盖；缺省沿用渠道 URL。 */
  baseUrl?: string;
}

export type AgentProviderEndpoint = string;

export interface AgentProviderConfig {
  providerId: string;
  displayName: string;
  baseUrl: string;
  apiKey: string;
  authMode: AgentProviderAuthMode;
  endpoint: AgentProviderEndpoint;
  models: AgentCustomModelConfig[];
}

export interface AgentConfigState {
  activeProviderId?: string;
  providers: AgentProviderConfig[];
}

export interface AgentConfigResult {
  success: boolean;
  error?: string;
  config?: AgentConfigState;
  copiedProviderId?: string;
  models?: AgentModel[];
  reloadedSessionIds?: string[];
}

/** 未保存前实时判定模型是否内置的结果。 */
export interface AgentModelLookupResult {
  success: boolean;
  error?: string;
  builtin: boolean;
  model?: {
    name?: string;
    reasoning: boolean;
    imageInput: boolean;
    supportedThinkingLevels?: string[];
  };
}

export interface AgentRemoteModel {
  id: string;
  name: string;
  /** 来源端点；按端点分批获取时写入，新增模型时据此带上模型级覆盖。 */
  endpoint?: AgentProviderEndpoint;
  /** 来源 URL；同上。 */
  baseUrl?: string;
}

export interface AgentConfigFetchModelsResult {
  success: boolean;
  error?: string;
  models: AgentRemoteModel[];
}

export interface AgentModelVisibilityResult {
success: boolean;
  error?: string;
  backendModelsVisible?: boolean;
  models?: AgentModel[];
}

export interface AgentBuiltinExtensionsResult {
  success: boolean;
  error?: string;
  enabledIds?: string[];
}

export interface AgentForkTarget {
  newSessionId: string;
  sourceSessionFilePath?: string;
  sourceUserMessageIndex: number;
  rollbackUserMessageCount?: number;
  targetTurnId?: string;
  sourceMessageContent?: string;
  throughMessageId?: string;
}

export interface AgentForkResult {
  supported: boolean;
  success: boolean;
  sessionFilePath?: string;
  nativeEntryId?: string;
  error?: string;
  reason?: string;
}

export interface AgentReloadConfigResult {
  success: boolean;
  error?: string;
  models?: AgentModel[];
  reloadedSessionIds?: string[];
}

export type PiSDKStatus = AgentPackageStatus;

export interface ElectronAPI {
  // Window controls
  minimize: () => void;
  maximize: () => void;
  close: () => void;
  platform: string;
  getAppEnv: () => Promise<{ platform: string; isWayland: boolean; isNiri: boolean; isX11: boolean; displayServer: string }>;
  getAppVersion: () => Promise<string>;
  getAppUpdateStatus: () => Promise<AppUpdateStatus>;
  checkAppUpdate: () => Promise<AppUpdateResult>;
  downloadAppUpdate: () => Promise<AppUpdateResult>;
  installAppUpdate: () => Promise<AppUpdateResult>;
  getCloseToTray: () => Promise<boolean>;
  setCloseToTray: (enabled: boolean) => Promise<{ success: boolean }>;
  setLaunchAtLogin: (enabled: boolean) => Promise<{ success: boolean; error?: string }>;
  setAppTheme: (theme: "system" | "light" | "dark") => Promise<{ success: boolean }>;
  showNotification: (options: { title?: string; body?: string }) => Promise<{ success: boolean; error?: string }>;

  // File system
  readDirectory: (dirPath: string, filters?: FileFilterConfig) => Promise<FileEntry[]>;
  watchPath: (targetPath: string, recursive?: boolean) => Promise<{ success: boolean; error?: string }>;
  unwatchPath: (targetPath: string, recursive?: boolean) => Promise<{ success: boolean; error?: string }>;
  onFileSystemChange: (callback: (change: FileSystemChange) => void) => () => void;
  showItemInFolder: (targetPath: string) => Promise<{ success: boolean; error?: string; fellBackToParent?: boolean }>;
  revealPath: (targetPath: string) => Promise<{ success: boolean; error?: string; fellBackToParent?: boolean }>;
  runHtmlPreview: (request: { code: string; language: string }) => Promise<{ success: boolean; path?: string; error?: string }>;
  indexProjectFiles?: (dirPath: string, filters?: FileFilterConfig) => Promise<FileEntry[]>;
  readFile: (filePath: string) => Promise<{ success: boolean; content?: string; binary?: boolean; error?: string }>;
  writeFile: (filePath: string, content: string) => Promise<{ success: boolean; error?: string }>;
  readFileDataUrl: (filePath: string) => Promise<{ success: boolean; dataUrl?: string; error?: string }>;
  statPath: (filePath: string) => Promise<{ success: boolean; attachment?: PathAttachmentInfo; error?: string }>;
  /** 本地视频流的 HTTP 服务前缀；拼接 encodeURIComponent(path) 后给 <video>。 */
  getLocalMediaBaseUrl: () => Promise<string>;
  /** 用系统默认程序打开文件（HTML/SVG 走默认浏览器渲染）。 */
  openPathInShell: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  openProjectInEditor: (projectPath: string, editorId: string) => Promise<{ success: boolean; error?: string }>;
  openProjectInTerminal: (projectPath: string) => Promise<{ success: boolean; error?: string }>;
  getEditorIcon: (editorId: string) => Promise<{ iconDataUrl: string | null }>;
  listInstalledEditors: () => Promise<Array<{ id: string; label: string; cliPath: string }>>;
  getPathForFile: (file: File) => string;
  fileExists: (filePath: string) => Promise<boolean>;
  findProjectFile: (relativePath: string, projectPath: string) => Promise<string | null>;
  loadReviewUndo: (request: PrepareReviewUndoRequest) => Promise<ReviewUndoLoadResult>;
  prepareReviewUndo: (request: PrepareReviewUndoRequest) => Promise<ReviewUndoResult>;
  applyReviewUndo: (
    transactionId: string,
    expectedVersion: number,
    target: ReviewUndoTarget,
  ) => Promise<ReviewUndoResult>;
  searchFiles: (dirPath: string, query: string, filters?: FileFilterConfig) => Promise<FileEntry[]>;
  openDirectory: () => Promise<{ canceled: boolean; path: string }>;
  /** 弹保存对话框把一段文本存到磁盘；移动端没有这个能力。 */
  saveTextFile?: (
    content: string,
    suggestedName?: string,
  ) => Promise<{ canceled: boolean; success: boolean; path?: string; error?: string }>;
  openAttachmentFolder: () => Promise<{ canceled: boolean; attachment?: PathAttachmentInfo; error?: string }>;
  getHomeDir: () => Promise<string>;
  ensureDirectory: (dirPath: string) => Promise<{ success: boolean; error?: string }>;
  isCommandAvailable: (command: string) => Promise<boolean>;
  piSDKGetStatus: () => Promise<PiSDKStatus>;
  piSDKUpdate: () => Promise<{ success: boolean; error?: string; status?: PiSDKStatus }>;
  agentList: () => Promise<AgentDescriptor[]>;
  agentGetStatus: (agentId: string) => Promise<AgentPackageStatus>;
  agentGetVersions: (agentId: string) => Promise<AgentPackageVersions>;
  agentUpdate: (agentId: string, versionSpec?: string) => Promise<{ success: boolean; error?: string; status?: AgentPackageStatus }>;
  agentGetDefaultThinkingLevel: (agentId: string) => Promise<string>;
  agentPluginChoosePath: (kind?: "zip" | "directory") => Promise<{ canceled: boolean; path: string }>;
  agentPluginInstallFromPath: (pluginPath: string) => Promise<AgentPluginInstallResult>;
  agentPluginListOfficial: () => Promise<OfficialAgentPluginCatalogResult>;
  agentPluginInstallOfficial: (agentId: string) => Promise<AgentPluginInstallResult>;
  agentPluginRemove: (agentId: string, removeRuntime?: boolean) => Promise<AgentPluginInstallResult>;
  agentPluginReload: () => Promise<AgentPluginInstallResult>;

  // Data persistence
  loadData: (key: string) => Promise<unknown>;
  saveData: (key: string, data: unknown) => Promise<{ success: boolean; error?: string }>;
  loadSessionMessages: (sessionId: string) => Promise<unknown>;
  loadSessionMessageSummaries: (sessionIds: string[]) => Promise<Record<string, unknown>>;
  loadSessionMessagesPage: (sessionId: string, beforeSequence?: number, limit?: number) => Promise<{
    messages: unknown[];
    hasMore: boolean;
    nextBefore: number | null;
    firstSequence: number;
  }>;
  searchSessionMessages: (query: string, limit?: number, sessionIds?: string[]) => Promise<{ hits: SessionSearchHit[] }>;
  exportSessionMarkdown: (request: SessionExportRequest) => Promise<SessionExportResult>;
  saveSessionMessages: (sessionId: string, messages: unknown) => Promise<{ success: boolean; error?: string }>;
  deleteSessionMessages: (sessionIds: string[]) => Promise<{ success: boolean; error?: string }>;
  purgeSessionData: (request: import("./ipc").SessionDataPurgeRequest) => Promise<{ success: boolean; error?: string }>;
  getDiskUsage: () => Promise<DiskUsageStats>;
  cleanupDiskCache: () => Promise<DiskCleanupResult>;
  remoteGetAccessStatus: () => Promise<RemoteAccessStatus>;
  remoteConfigureAccess: (patch: Partial<Pick<RemoteAccessStatus, "enabled" | "bindAddress" | "advertiseAddress" | "port">>) => Promise<RemoteAccessStatus>;
  remoteBeginPairing: () => Promise<RemotePairingOffer>;
  remoteRevokeDevice: (deviceId: string) => Promise<RemoteAccessStatus>;
  remotePublish: (update: RemoteRendererPublish) => void;
  remoteCommandResult: (result: RemoteRendererCommandResult) => void;
  onRemoteCommand: (callback: (command: RemoteRendererCommand) => void) => () => void;
  onRemoteClientsChanged: (callback: (status: { connected: number }) => void) => () => void;
  onRemoteClientDisconnected: (callback: (event: { deviceId: string }) => void) => () => void;

  // Editor bridge
  editorBridgeGetStatus: () => Promise<EditorBridgeStatus>;
  editorBridgeListTargets: () => Promise<EditorBridgeTargetInfo[]>;
  editorBridgeInstallExtension: (targetId: string) => Promise<EditorBridgeInstallResult>;
  editorBridgeInstallZed: () => Promise<EditorBridgeZedResult>;
  editorBridgeInsertResult: (result: EditorBridgeInsertResult) => void;
  onEditorBridgeInsert: (callback: (payload: EditorBridgeInsertPayload) => void) => () => void;

  // Clipboard
  writeImageToClipboard: (imageDataUrl: string) => Promise<{ success: boolean; error?: string }>;
  /** 把本地视频文件放进系统剪贴板；mode=path 表示文件剪贴板不可用、退化为复制路径。 */
  writeFileToClipboard: (filePath: string) => Promise<{ success: boolean; mode?: "file" | "path"; error?: string }>;

  // Agent
  agentCreateSession: (agentId: string, projectPath: string, sessionId?: string, sessionFilePath?: string) => Promise<{ success: boolean; error?: string; sessionFilePath?: string; models?: AgentModel[] }>;

  // Git workspace
  gitProbe: (target: string) => Promise<GitRepoProbeResult>;
  gitClone: (url: string, parentDir?: string, name?: string) => Promise<GitCloneResult>;
  gitStatus: (target: string) => Promise<GitStatus>;
  gitDiff: (target: string, path: string, staged?: boolean) => Promise<GitDiffResult>;
  gitStage: (target: string, paths: string[]) => Promise<GitActionResult>;
  gitStageHunks: (target: string, path: string, indexes: number[], direction: "stage" | "unstage") => Promise<GitActionResult>;
  gitUnstage: (target: string, paths: string[]) => Promise<GitActionResult>;
  gitDiscard: (target: string, paths: string[]) => Promise<GitActionResult>;
  gitDeleteFiles: (target: string, paths: string[]) => Promise<GitActionResult>;
  gitDiscardHunks: (target: string, path: string, indexes: number[]) => Promise<GitActionResult>;
  gitCommit: (target: string, message: string, amend?: boolean) => Promise<GitCommitResult>;
  gitStashCreate: (target: string, message?: string, paths?: string[]) => Promise<GitActionResult>;
  gitStashList: (target: string) => Promise<GitStashListResult>;
  gitStashPop: (target: string, ref?: string, options?: { overwrite?: boolean; drop?: boolean }) => Promise<GitActionResult>;
  gitStashDrop: (target: string, ref?: string) => Promise<GitActionResult>;
  gitStashFiles: (target: string, ref?: string) => Promise<GitStashFilesResult>;
  gitStashMerge: (target: string, ref: string) => Promise<GitActionResult>;
  gitResolveConflict: (target: string, path: string, choice: GitConflictChoice) => Promise<GitActionResult>;
  gitContinueOperation: (target: string) => Promise<GitActionResult>;
  gitAbortOperation: (target: string) => Promise<GitActionResult>;
  gitBranches: (target: string) => Promise<GitBranchListResult>;
  gitCreateBranch: (target: string, name: string) => Promise<GitActionResult>;
  gitSwitchBranch: (target: string, name: string) => Promise<GitActionResult>;
  gitDeleteBranch: (target: string, name: string, force?: boolean) => Promise<GitActionResult>;
  gitLog: (target: string, limit?: number) => Promise<GitLogResult>;
  gitBlame: (target: string, path: string) => Promise<GitBlameResult>;
  gitIgnorePath: (target: string, path: string) => Promise<GitActionResult>;
  gitUntrackPath: (target: string, path: string) => Promise<GitActionResult>;
  gitFileHistory: (target: string, path: string, limit?: number) => Promise<GitLogResult>;
  gitShowCommit: (target: string, hash: string) => Promise<GitCommitDiffResult>;
  gitFetch: (target: string) => Promise<GitActionResult>;
  gitPull: (target: string) => Promise<GitActionResult>;
  gitPullRebase: (target: string) => Promise<GitActionResult>;
  gitPush: (target: string) => Promise<GitPushResult>;
  gitMerge: (target: string, branch: string) => Promise<GitActionResult>;
  gitRebase: (target: string, branch: string) => Promise<GitActionResult>;
  gitRebasePlan: (target: string, base: string) => Promise<GitRebasePlanResult>;
  gitInteractiveRebase: (target: string, base: string, steps: GitRebaseStep[]) => Promise<GitActionResult>;
  gitConflictFile: (target: string, path: string) => Promise<GitConflictFileResult>;
  gitWriteConflictFile: (target: string, path: string, content: string, stage?: boolean) => Promise<GitActionResult>;
  gitWorktrees: (target: string) => Promise<GitWorktreeListResult>;
  gitRemoveWorktree: (target: string, path: string) => Promise<GitActionResult>;

  // Session worktree
  worktreeProbe: (projectPath: string) => Promise<WorktreeProbeResult>;
  worktreeCreate: (projectPath: string, sessionId: string) => Promise<WorktreeCreateResult>;
  worktreeStatus: (workspace: SessionWorkspace) => Promise<WorktreeStatusResult>;
  worktreeCheckpoint: (workspace: SessionWorkspace, message?: string) => Promise<WorktreeActionResult>;
  worktreeMerge: (workspace: SessionWorkspace) => Promise<WorktreeActionResult>;
  worktreeRemove: (workspace: SessionWorkspace) => Promise<WorktreeActionResult>;
  agentSwitchSession: (sessionId: string) => Promise<{ success: boolean }>;
  agentRemoveSession: (sessionId: string) => Promise<{ success: boolean }>;
  agentGetSessionState: (sessionId: string) => Promise<{
    success: boolean;
    idle: boolean;
    error?: string;
    /** The backend exists, but its live idle query failed and `idle` is cached. */
    stale?: boolean;
  }>;
  agentGetPendingUIRequests: (sessionId: string) => Promise<AgentPendingUIEventSnapshot>;
  agentSendMessage: (message: string, images?: AgentImagePayload, sessionId?: string, options?: AgentSendOptions) => Promise<{ success: boolean; error?: string }>;
  agentForkSession: (sessionId: string, target: AgentForkTarget) => Promise<AgentForkResult>;
  agentReloadConfig: (agentId: string, sessionId?: string) => Promise<AgentReloadConfigResult>;
  agentSetCompactionConfig: (config: AgentCompactionConfig) => Promise<AgentCompactionConfigResult>;
  agentSetAgentCompactionConfig: (agentId: string, config: AgentCompactionConfig) => Promise<AgentCompactionConfigResult>;
  /** 由已初始化的后端提供，未声明原生默认值的会话按窗口换算。 */
  agentGetCompactionPolicies: () => Promise<SessionCompactionPolicies>;
  onCompactionPolicies: (callback: (values: SessionCompactionPolicies) => void) => () => void;
  /** 更新当前渠道和模型的智能压缩阈值。 */
  agentSetCompactionThreshold: (
    percent: number,
    target?: { sessionId?: string; model?: { provider: string; id: string } },
  ) => Promise<AgentCompactionConfigResult>;
  /** 只登记会话当前模型（不切换后端），让主进程能按「渠道 + 模型」解析压缩阈值。 */
  agentSyncSessionModel: (
    sessionId: string,
    provider: string,
    modelId: string,
  ) => Promise<{ success: boolean; error?: string }>;
  /**
   * 同步模型目录里的上下文窗口：后端上报的用量不带窗口时，
   * 主进程用它算「用量 / 窗口」比例判定自动压缩。
   */
  agentSyncContextWindow: (
    sessionId: string,
    contextWindow: number,
    model?: { provider: string; id: string },
  ) => Promise<{ success: boolean; error?: string }>;
  agentSetAgentSubagentConfig: (agentId: string, config: AgentSubagentConfig) => Promise<AgentSubagentConfigResult>;
  agentConfigSaveSubagent: (agentId: string, config: AgentSubagentConfig) => Promise<{ success: boolean; error?: string; config?: AgentSubagentConfig }>;
  agentConfigList: (agentId: string) => Promise<AgentConfigResult>;
  agentConfigLookupModel: (agentId: string, modelId: string) => Promise<AgentModelLookupResult>;
  agentConfigGetModelVisibility: (agentId: string) => Promise<AgentModelVisibilityResult>;
  agentConfigSetBackendModelsVisible: (agentId: string, visible: boolean) => Promise<AgentModelVisibilityResult>;
  agentConfigGetBuiltinExtensions: (agentId: string) => Promise<AgentBuiltinExtensionsResult>;
  agentConfigSetBuiltinExtensions: (agentId: string, enabledIds: string[]) => Promise<AgentBuiltinExtensionsResult>;
  agentMcpReadConfig: (scope: McpConfigScope, projectPath?: string) => Promise<McpConfigResult>;
  agentMcpWriteConfig: (
    scope: McpConfigScope,
    payload: { servers: Record<string, McpServerConfig> },
    projectPath?: string,
  ) => Promise<McpConfigResult>;
  agentCodemodeGetConfig: () => Promise<AgentCodemodeConfigResult>;
  agentCodemodeSetConfig: (config: AgentCodemodeConfig) => Promise<AgentCodemodeConfigResult>;
  agentConfigFetchModels: (baseUrl: string, apiKey: string, endpoint?: string, authMode?: AgentProviderAuthMode) => Promise<AgentConfigFetchModelsResult>;
  agentConfigSave: (agentId: string, config: AgentProviderConfig) => Promise<AgentConfigResult>;
  agentConfigCopy: (sourceAgentId: string, sourceProviderId: string, targetAgentId: string) => Promise<AgentConfigResult>;
  agentConfigActivate: (agentId: string, providerId: string) => Promise<AgentConfigResult>;
  agentConfigClaimCredit: (agentId: string, providerId: string) => Promise<AgentCreditClaimResult>;
  agentConfigGetCreditCheckin: () => Promise<AgentCreditCheckinSettings>;
  agentConfigSetCreditCheckin: (value: Partial<AgentCreditCheckinSettings>) => Promise<AgentCreditCheckinSettings>;
  agentConfigRunCreditCheckin: () => Promise<{ success: boolean; results: AgentCreditCheckinResult[] }>;
  agentConfigLogin: (agentId: string, options?: { force?: boolean; timeoutMs?: number; newAccount?: boolean }) => Promise<AgentProviderLoginResult>;
  agentConfigDelete: (agentId: string, providerId: string) => Promise<AgentConfigResult>;
  agentConfigReorder: (agentId: string, providerIds: string[]) => Promise<AgentConfigResult>;
  agentConfigExport: (data: unknown) => Promise<{ success: boolean; error?: string; canceled?: boolean; filePath?: string }>;
  agentConfigImportRead: () => Promise<{ success: boolean; error?: string; canceled?: boolean; data?: AgentConfigExportData }>;
  channelSyncGetStatus: () => Promise<ChannelSyncStatus>;
  channelSyncListTargets: () => Promise<ChannelSyncTargetView[] | undefined>;
  channelSyncGetSecretStorageStatus: () => Promise<ChannelSyncSecretStorageStatus>;
  channelSyncPickPrivateKey: () => Promise<ChannelSyncPrivateKeyPickResult | null>;
  channelSyncSaveTarget: (input: ChannelSyncTargetInput) => Promise<ChannelSyncTargetActionResult>;
  channelSyncRemoveTarget: (targetId: string) => Promise<ChannelSyncTargetActionResult>;
  channelSyncSetActiveTarget: (targetId: string) => Promise<ChannelSyncTargetActionResult>;
  channelSyncClearFingerprint: (targetId: string) => Promise<ChannelSyncTargetActionResult>;
  channelSyncTest: () => Promise<ChannelSyncTestResult>;
  channelSyncProbeTarget: (targetId: string, override?: ChannelSyncCredentialOverride) => Promise<ChannelSyncProbeResult>;
  channelSyncCheckTarget: (targetId: string, override?: ChannelSyncCredentialOverride) => Promise<ChannelSyncCheckResult>;
  channelSyncDeployTarget: (targetId: string, override?: ChannelSyncCredentialOverride) => Promise<ChannelSyncDeployResult>;
  channelSyncAdoptTarget: (targetId: string, override?: ChannelSyncCredentialOverride) => Promise<ChannelSyncTargetActionResult>;
  channelSyncUndeployTarget: (
    targetId: string,
    options?: ChannelSyncUndeployOptions,
  ) => Promise<ChannelSyncTargetActionResult>;
  channelSyncBackup: (data: unknown) => Promise<ChannelSyncBackupResult>;
  channelSyncPull: () => Promise<ChannelSyncPullResult>;
  onChannelSyncDeployProgress: (
    callback: (event: { targetId: string } & ChannelSyncDeployEvent) => void,
  ) => () => void;
  agentSendGuidance: (message: string, images?: AgentImagePayload, sessionId?: string, options?: AgentSendOptions) => Promise<{ success: boolean; error?: string; guidanceId?: string }>;
  agentCancelGuidance?: (sessionId: string | undefined, guidanceId: string) => Promise<{ success: boolean; cancelled?: boolean; reason?: string; error?: string }>;
  agentAbort: (sessionId?: string) => Promise<{ success: boolean }>;
  /** 停止单个后台子任务（Pi 后台派发）。 */
  agentStopSubagent?: (sessionId: string | undefined, taskId: string) => Promise<{ success: boolean; stopped?: boolean; error?: string }>;
  agentGetModels: (sessionId?: string, agentId?: string) => Promise<AgentModel[]>;
  agentListActions: (sessionId?: string, options?: AgentActionListOptions) => Promise<AgentActionCatalogEntry[]>;
  agentSetModel: (provider: string, modelId: string, sessionId?: string, contextWindow?: number) => Promise<{ success: boolean; error?: string }>;
  agentSetThinkingLevel: (level: string, sessionId?: string) => Promise<{ success: boolean; error?: string }>;
  /** 手动触发一次上下文压缩；由各 Agent 自己的压缩流程完成。 */
  agentCompactSession: (sessionId?: string) => Promise<{ success: boolean; error?: string }>;
  agentSendUIResponse: (response: AgentUIResponse) => Promise<{
    success: boolean;
    error?: string;
    pendingUIRevision?: number;
  }>;

  // Agent events
  onAgentEvent: (callback: (event: AgentEvent) => void) => () => void;
  onAppUpdateStatus: (callback: (status: AppUpdateStatus) => void) => () => void;

  // Global quick ask
  setGlobalQuickAsk: (shortcut: string) => Promise<QuickAskRegisterResult>;
  getQuickAskTarget: () => Promise<QuickAskTarget | null>;
  submitQuickAsk: (payload: QuickAskSubmitPayload) => Promise<{ ok: boolean; error?: string }>;
  hideQuickAsk: () => Promise<{ ok: boolean }>;
  focusMainWindow: () => Promise<{ ok: boolean; error?: string }>;
  showQuickAsk: () => Promise<{ ok: boolean }>;
  getQuickAskStatus: () => Promise<{ supported: boolean }>;
  onQuickAskSubmit: (callback: (payload: QuickAskSubmitPayload) => void) => () => void;
  onQuickAskFocus: (callback: () => void) => () => void;
  onComposerFocus: (callback: () => void) => () => void;
}

export type {
  GitActionResult,
  GitBlameResult,
  GitBranchListResult,
  GitCloneResult,
  GitCommitDiffResult,
  GitConflictChoice,
  GitConflictFileResult,
  GitCommitResult,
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
};
export type { SessionWorkspace, WorktreeActionResult, WorktreeCreateResult, WorktreeProbeResult, WorktreeStatusResult };

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
