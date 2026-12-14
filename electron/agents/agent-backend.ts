import type { BrowserWindow } from "electron";
import type {
  AgentActionCatalogEntry,
  AgentActionListOptions,
  AgentCompactionConfig,
  AgentImagePayload,
  AgentSendOptions as BaseAgentSendOptions,
  AgentUIResponse,
} from "../../src/types/ipc";
import type { AgentSubagentConfig } from "../../shared/agent-subagent";
import type { NativeCompactionMode } from "../../shared/context-compaction-threshold";
import type { AgentBuiltinExtensionConfig } from "../../shared/agent-builtin-extensions";

export interface AgentModel {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  contextWindow?: number;
  supportsImages?: boolean;
  supportedThinkingLevels?: string[];
  /** levels=思考档位下拉；toggle=只有思考开关。 */
  thinkingLevelMode?: "levels" | "toggle";
}

export interface AgentSendOptions extends BaseAgentSendOptions {
  /** 仅在主进程知道模型窗口且渠道需要绝对阈值时提供。 */
  contextCompactionTokenLimit?: number;
  displayMessage?: string;
  /** Hpp-owned policy; adapters must use a native system/developer prompt. */
  hostSystemPrompt?: string;
}

export interface AgentInitOptions {
  /**
   * Hpp-owned policy supplied before the adapter starts its native runtime.
   * This lets CLI adapters use startup-only system-prompt channels without
   * changing the visible user message or persisted conversation history.
   */
  hostSystemPrompt?: string;
  /** 通用 Agent 压缩策略；不支持自定义压缩的适配器可以忽略。 */
  compaction?: AgentCompactionConfig;
  /** Hpp subagent 配置；不支持该能力的适配器可以忽略。 */
  subagent?: AgentSubagentConfig;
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

export interface AgentBackend {
  setWindow(win: BrowserWindow): void;
  init(projectPath: string, existingSessionFilePath?: string, options?: AgentInitOptions): Promise<void>;
  isIdle(): boolean;
  refreshIdle?(): Promise<boolean>;
  sendMessage(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<void>;
  sendGuidance?(message: string, images?: AgentImagePayload, options?: AgentSendOptions): Promise<{ guidanceId?: string } | void>;
  /** 撤回一条还没交付的引导；不支持的后端不实现，渲染层据此禁用取消。 */
  cancelGuidance?(guidanceId: string): Promise<{ cancelled: boolean; reason?: string }>;
  forkSession?(target: AgentForkTarget): Promise<AgentForkResult>;
  abort(): Promise<void>;
  getModels(): Promise<AgentModel[]>;
  listActions(options?: AgentActionListOptions): Promise<AgentActionCatalogEntry[]>;
  setModel(provider: string, modelId: string): Promise<void>;
  setThinkingLevel(level: string): Promise<void>;
  /** 手动触发一次上下文压缩；未实现的后端会返回不支持的错误。 */
  compact?(): Promise<void>;
  /** worker 初始化后才能确认，不能从插件静态清单推断。 */
  readonly prefersNativeAutoCompaction?: boolean;
  readonly nativeCompactionMode?: NativeCompactionMode;
  /** 热更新通用压缩策略；未实现时在下次初始化读取。 */
  setCompactionConfig?(config: AgentCompactionConfig): Promise<void>;
  /** 热更新内置 SubAgent 配置；未实现时在下次初始化读取。 */
  setSubagentConfig?(config: AgentSubagentConfig): Promise<void>;
  /** 停止一个后台子任务；不支持后台任务的后端不实现。 */
  stopSubagent?(taskId: string): Promise<boolean>;
  /**
   * 热更新上游可选内置扩展的启用状态；未实现时只能下次初始化读取。
   * 返回的 config 只含启用项（`{ [id]: true }`）。
   *
   * `force` 用于「开关值未变但外部状态变了」——例如 mcp.json 被改写后需要让
   * MCP server 重新连接。默认 false，此时后端可跳过重载。
   */
  setBuiltinExtensions?(config: AgentBuiltinExtensionConfig, options?: { force?: boolean }): Promise<void>;
  sendUIResponse(response: AgentUIResponse): Promise<void>;
  dispose(): void | Promise<void>;
  readonly sessionFilePath: string | null;
}
