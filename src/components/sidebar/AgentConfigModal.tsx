import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { createPortal } from "react-dom";
import { Bot, CalendarCheck, CheckCircle2, ChevronDown, Copy, CopyPlus, ExternalLink, Eye, EyeOff, GripVertical, Loader2, LogIn, Pencil, Plus, RefreshCw, Save, Search, Server, Trash2, X, Zap } from "lucide-react";
import type { AgentCreditCheckinSettings } from "@/types";
import type { AgentConfigState, AgentCustomModelConfig, AgentModel, AgentProviderConfig, AgentProviderConfiguration, AgentProviderEndpoint, AgentRemoteModel } from "@/types";
import { getAgentName } from "@/lib/agents";
import { showFloatingToastMessage } from "@/lib/floating-toast";
import { useAgentCatalogStore } from "@/stores/agent-catalog-store";
import { useProjectStore } from "@/stores/project-store";
import { useChatStore } from "@/stores/chat-store";
import { getThinkingLevelLabel, normalizeSupportedThinkingLevels, THINKING_LEVELS } from "@shared/models";
import { createCopiedProviderId, resolveCompatibleProviderEndpoint } from "@shared/agent-provider-copy";
import { useDragAutoScroll } from "@/hooks/useDragAutoScroll";
import { AgentSubagentModal } from "./AgentSubagentModal";
import { AgentMcpModal } from "./AgentMcpModal";
import { AgentConfigIO } from "./AgentConfigIO";
import "./Settings.css";

/** 拖拽放下后的目标下标：决定插到目标行之前还是之后，并修正删除原位造成的位移。 */
export const resolveModelDropIndex = (
  from: number,
  index: number,
  position: "before" | "after",
): number => {
  // 拖到自己身上：上半区原地不动，下半区语义是“往后挪一位”。
  if (from === index) return position === "after" ? index + 1 : index;
  const insertAt = position === "before" ? index : index + 1;
  // 删除原位后，插入点在其后面的会前移一位。
  return from < insertAt ? insertAt - 1 : insertAt;
};

type AgentConfigModalProps = {
  agentId: string;
  agentName: string;
  onClose: () => void;
  onModelsUpdated: (agentId: string, models?: AgentModel[], selectedProviderId?: string) => void;
};

const getConfiguredThinkingLevels = (levels?: string[]) =>
  normalizeSupportedThinkingLevels(levels).filter((level) => level !== "off");

const emptyModel = (configuration?: AgentProviderConfiguration): AgentCustomModelConfig => {
  const supportedThinkingLevels = getConfiguredThinkingLevels(
    configuration?.modelDefaults.supportedThinkingLevels,
  );
  return {
    id: "",
    name: "",
    // 自定义模型不再单独配置 reasoning：选中任意思考档位即支持思考，未选即不支持。
    reasoning: supportedThinkingLevels.length > 0,
    imageInput: configuration?.modelDefaults.imageInput === true,
    hasThinkingLevels: false,
    isBuiltin: false,
    supportedThinkingLevels: supportedThinkingLevels.length > 0 ? supportedThinkingLevels : undefined,
  };
};

/** 渠道保存前的归一化：trim、内置模型不写自定义档位、自定义模型由档位派生 reasoning。 */
const buildNormalizedProviderPayload = (draft: AgentProviderConfig, originalProviderId: string) => {
  const normalizedDraft = {
    ...draft,
    providerId: draft.providerId.trim(),
    displayName: (draft.displayName || draft.providerId).trim(),
    baseUrl: draft.baseUrl.trim(),
    apiKey: draft.apiKey.trim(),
    models: draft.models.map((model) => {
      const isBuiltin = model.isBuiltin === true;
      // 内置模型的档位由 Agent / 模型目录下发，但仍要落盘：否则运行时和模型选择器
      // 拿不到档位（CodeBuddy 这类「能力来自 CLI 目录」的渠道就会显示为未启用）。
      const supportedThinkingLevels = normalizeSupportedThinkingLevels(model.supportedThinkingLevels);
      // 端点覆盖只在选了非“继承渠道”时保留，URL 留空表示沿用渠道 URL。
      const baseUrl = model.endpoint ? (model.baseUrl || "").trim() : "";
      return {
        ...model,
        id: model.id.trim(),
        name: (model.name || model.id).trim(),
        reasoning: isBuiltin ? model.reasoning === true : getConfiguredThinkingLevels(model.supportedThinkingLevels).length > 0,
        imageInput: model.imageInput,
        supportedThinkingLevels: supportedThinkingLevels.length > 0 ? supportedThinkingLevels : undefined,
        ...(model.endpoint ? { endpoint: model.endpoint } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      };
    }),
  };
  return originalProviderId
    ? { ...normalizedDraft, originalProviderId }
    : normalizedDraft;
};

/** 草稿未满足保存条件时的说明（主动保存时才会提示）。 */
const isProviderPayloadSavable = (
  payload: { providerId: string; baseUrl: string; apiKey: string; models: { id: string }[] },
  options: { allowEmptyApiKey?: boolean } = {},
) => /^[a-zA-Z0-9._:-]+$/.test(payload.providerId)
  && !!payload.baseUrl
  // 支持账号登录的 Agent（如 CodeBuddy）把登录态存在 CLI 里，渠道不存 token。
  && (options.allowEmptyApiKey === true || !!payload.apiKey)
  // 登录型渠道的模型列表来自 CLI 目录：目录还没生成时允许先保存，聊天走 CLI 默认模型。
  && (options.allowEmptyApiKey === true || payload.models.length > 0)
  && payload.models.every((model) => !!model.id);

type ThinkingLevelsMultiSelectProps = {
  levels?: string[];
  onChange: (levels?: string[]) => void;
};

const THINKING_LEVEL_MENU_OPEN_EVENT = "hpp:thinking-level-menu-open";

function ThinkingLevelsMultiSelect({ levels, onChange }: ThinkingLevelsMultiSelectProps) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [customLevel, setCustomLevel] = useState("");
  const [menuPosition, setMenuPosition] = useState({ left: 0, top: 0, placement: "above" as "above" | "below" });
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 选中态保留 off，让它能与其他档位一起多选；仅选 off 时在提交阶段归为空。
  const selectedLevels = useMemo(() => normalizeSupportedThinkingLevels(levels), [levels]);
  const visibleThinkingLevels = useMemo(
    () => THINKING_LEVELS,
    [],
  );
  const knownLevelIds = useMemo(() => new Set<string>(visibleThinkingLevels.map((level) => level.id)), [visibleThinkingLevels]);
  const unknownLevels = selectedLevels.filter((level) => !knownLevelIds.has(level));

  const updateMenuPosition = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    const menuWidth = Math.min(340, window.innerWidth - 32);
    const menuHeight = menuRef.current?.offsetHeight || 220;
    const spaceAbove = rect.top - 12;
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const opensAbove = spaceAbove >= spaceBelow;
    setMenuPosition({
      left: Math.max(16, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 16)),
      top: opensAbove
        ? Math.max(12, rect.top - menuHeight - 6)
        : rect.bottom + 6,
      placement: opensAbove ? "above" : "below",
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const handleViewportChange = () => updateMenuPosition();
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, customEditorOpen, updateMenuPosition]);

  useEffect(() => {
    const handleOtherMenuOpen = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== menuId) {
        setOpen(false);
        setCustomEditorOpen(false);
      }
    };
    document.addEventListener(THINKING_LEVEL_MENU_OPEN_EVENT, handleOtherMenuOpen);
    return () => document.removeEventListener(THINKING_LEVEL_MENU_OPEN_EVENT, handleOtherMenuOpen);
  }, [menuId]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setCustomEditorOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        setCustomEditorOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const commitLevels = (nextLevels: string[]) => {
    const normalized = normalizeSupportedThinkingLevels(nextLevels);
    // 仅选中“关闭”等同一个没选（无思考等级）；off 与其他档位共存时原样保留。
    const onlyOffSelected = normalized.length === 1 && normalized[0] === "off";
    onChange(normalized.length > 0 && !onlyOffSelected ? normalized : undefined);
  };

  const toggleLevel = (level: string) => {
    commitLevels(selectedLevels.includes(level)
      ? selectedLevels.filter((candidate) => candidate !== level)
      : [...selectedLevels, level]);
  };

  const addCustomLevel = () => {
    const [normalized] = normalizeSupportedThinkingLevels([customLevel]);
    if (!normalized) return;
    if (!selectedLevels.includes(normalized)) commitLevels([...selectedLevels, normalized]);
    setCustomLevel("");
    setCustomEditorOpen(false);
  };

  const summary = selectedLevels.length === 0
    ? "未启用"
    : selectedLevels.length <= 2
      ? selectedLevels.map(getThinkingLevelLabel).join("、")
      : `已选 ${selectedLevels.length} 档`;

  return (
    <div className={`agent-thinking-multiselect ${open ? "open" : ""}`} ref={rootRef}>
      <button
        type="button"
        className="agent-thinking-multiselect-trigger"
        onClick={() => {
          if (!open) {
            document.dispatchEvent(new CustomEvent(THINKING_LEVEL_MENU_OPEN_EVENT, { detail: menuId }));
          }
          setOpen((value) => !value);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={summary}
      >
        <span>{summary}</span>
        <ChevronDown size={13} />
      </button>
      {open && (
        <div
          ref={menuRef}
          className={`agent-thinking-multiselect-menu ${menuPosition.placement}`}
          style={{ left: `${menuPosition.left}px`, top: `${menuPosition.top}px` }}
          role="listbox"
          aria-multiselectable="true"
        >
          <div className="agent-thinking-multiselect-header">
            <div>
              <div className="agent-thinking-multiselect-title">选择思考档位</div>
              <div className="agent-thinking-multiselect-subtitle">可多选，不可单选关闭</div>
            </div>
            <div className="agent-thinking-multiselect-actions">
              {selectedLevels.length > 0 && (
                <button type="button" onClick={() => commitLevels([])}>清空</button>
              )}
              <button
                type="button"
                className={customEditorOpen ? "active" : ""}
                onClick={() => setCustomEditorOpen((value) => !value)}
              >
                自定义
              </button>
            </div>
          </div>
          <div className="agent-thinking-multiselect-options">
            {visibleThinkingLevels.map((level) => {
              // “关闭”可与其他档位一起多选；仅选它时提交阶段会归为空，
              // 效果等同一个没选（无思考等级）。
              const isOff = level.id === "off";
              const selected = selectedLevels.includes(level.id);
              return (
                <button
                  key={level.id}
                  type="button"
                  className={`agent-thinking-multiselect-option ${selected ? "selected" : ""}`}
                  onClick={() => toggleLevel(level.id)}
                  role="option"
                  aria-selected={selected}
                  title={isOff ? "仅选中此项等同不选" : undefined}
                >
                  <span>{level.label}</span>
                  {selected && <CheckCircle2 size={13} />}
                </button>
              );
            })}
            {unknownLevels.map((level) => (
              <button
                key={level}
                type="button"
                className="agent-thinking-multiselect-option selected custom"
                onClick={() => toggleLevel(level)}
                role="option"
                aria-selected={true}
                title="自定义档位"
              >
                <span>{level}</span>
                <X size={12} />
              </button>
            ))}
          </div>
          {customEditorOpen && (
            <div className="agent-thinking-multiselect-custom">
              <input
                autoFocus
                value={customLevel}
                onChange={(event) => setCustomLevel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  addCustomLevel();
                }}
                className="input-field"
                placeholder="输入自定义档位"
              />
              <button type="button" className="btn-action agent-config-mini-btn" onClick={addCustomLevel} disabled={!customLevel.trim()}>
                添加
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const createProvider = (index: number, configuration: AgentProviderConfiguration): AgentProviderConfig => ({
  providerId: `custom-${index}`,
  displayName: `Custom ${index}`,
  baseUrl: "",
  apiKey: "",
  authMode: configuration.defaultAuthMode || configuration.authModes?.[0]?.id || "bearer",
  endpoint: configuration.defaultEndpoint,
  models: [emptyModel(configuration)],
});

const getEndpointLabel = (configuration: AgentProviderConfiguration, endpoint: AgentProviderEndpoint) =>
  configuration.endpoints.find((option) => option.id === endpoint)?.label || endpoint;

/** 端点 id → 展示名；配置缺失时原样返回，避免调用处到处写非空断言。 */
const describeEndpoint = (configuration: AgentProviderConfiguration | undefined, endpoint: string) =>
  configuration ? getEndpointLabel(configuration, endpoint) : endpoint;

/** 模型行的端点列只有 132px：去掉清单里的路径后缀和 "Messages/Conversations" 尾巴才放得下。 */
const shortEndpointLabel = (label: string) => {
  const base = label.split("（")[0].split(" (")[0].trim();
  const shortened = base.replace(/\s+(Messages|Conversations)$/i, "").trim();
  return shortened || base;
};

function cloneProvider(provider: AgentProviderConfig): AgentProviderConfig {
  return {
    ...provider,
    models: provider.models.map((model) => ({ ...model })),
  };
}

function getProviderMoveTargetIndex(
  providers: AgentProviderConfig[],
  sourceProviderId: string,
  targetProviderId: string,
  position: "before" | "after",
) {
  const fromIndex = providers.findIndex((provider) => provider.providerId === sourceProviderId);
  const targetIndex = providers.findIndex((provider) => provider.providerId === targetProviderId);
  if (fromIndex < 0 || targetIndex < 0) return null;
  const rawInsertIndex = targetIndex + (position === "after" ? 1 : 0);
  const nextIndex = fromIndex < rawInsertIndex ? rawInsertIndex - 1 : rawInsertIndex;
  return nextIndex === fromIndex ? null : nextIndex;
}

export function resolvePreferredProviderId(state: AgentConfigState, currentProviderId = ""): string {
  if (currentProviderId && state.providers.some((provider) => provider.providerId === currentProviderId)) {
    return currentProviderId;
  }
  if (state.activeProviderId && state.providers.some((provider) => provider.providerId === state.activeProviderId)) {
    return state.activeProviderId;
  }
  return state.providers[0]?.providerId || "";
}

/** 每个 Agent 最近一次保存/编辑的渠道：重进配置界面时优先选中它。应用级会话内记忆。 */
const lastEditedProviderByAgent = new Map<string, string>();

/** 本地时区的 YYYY-MM-DD，用来判断签到记录是不是今天的。 */
function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function AgentConfigModal({ agentId: initialAgentId, onClose, onModelsUpdated }: AgentConfigModalProps) {
  const [agentId, setAgentId] = useState(initialAgentId);
  const agents = useAgentCatalogStore((state) => state.agents);
  const loadAgents = useAgentCatalogStore((state) => state.loadAgents);
  const activeAgentId = useChatStore((state) => state.activeAgentId);
  const currentModelProvider = useChatStore((state) => state.currentModel?.provider);
  const configurableAgentList = useMemo(
    () => agents.filter((agent) => agent.capabilities.configuration !== "none"),
    [agents]
  );
  const activeAgent = agents.find((agent) => agent.id === agentId);
  const providerConfiguration = activeAgent?.capabilities.configuration !== "none"
    ? activeAgent?.capabilities.configuration
    : undefined;
  const configurable = !!providerConfiguration;
  const usesActivation = activeAgent?.capabilities.providerActivation === "single-active";
  const supportsProviderLogin = activeAgent?.capabilities.providerLogin === true;
  const supportsProviderCheckin = activeAgent?.capabilities.providerCheckin === true;
  const endpointOptions = providerConfiguration?.endpoints || [];
  const authModeOptions = providerConfiguration?.authModes || [];
  // 同一个渠道混多地中转站（GPT 走 /v1、Claude 走 /claude/v1）时，插件声明
  // modelEndpointOverrides 才在模型行露出端点列。
  const supportsModelEndpoints = providerConfiguration?.modelEndpointOverrides === true;
  const backendModelVisibility = providerConfiguration?.backendModelVisibility;
  const subagentCapabilities = activeAgent?.capabilities.subagent;
  const supportsSubagentConfiguration = !!subagentCapabilities
    && subagentCapabilities !== "none"
    && subagentCapabilities.configurable === true;
  const builtinExtensionCapabilities = activeAgent?.capabilities.builtinExtensions;
  const builtinExtensionOptions = builtinExtensionCapabilities
    && builtinExtensionCapabilities !== "none"
    && builtinExtensionCapabilities.userConfigurable
      ? builtinExtensionCapabilities.options
      : [];
  // options 每次渲染都是新数组，作为 useCallback 依赖会让回调恒定失效；
  // 用稳定的 id 字符串代替，语义等价。
  const builtinExtensionIds = builtinExtensionOptions.map((option) => option.id).join(",");
  // MCP 弹窗要按项目列目录。用 hook 订阅而不是 getState()：项目列表是异步水合的，
  // 弹窗先挂载、项目后到的话，不订阅就永远拿不到列表。
  const projects = useProjectStore((state) => state.projects);
  // 路径为空的条目写不出 <project>/.pi/mcp.json，列出来点了只会报错。
  const mcpEditableProjects = useMemo(
    () => projects
      .filter((project) => typeof project.path === "string" && project.path.trim().length > 0)
      .map((project) => ({ id: project.id, name: project.name, path: project.path })),
    [projects],
  );
  const [config, setConfig] = useState<AgentConfigState>({ providers: [] });
  const [selectedProviderId, setSelectedProviderId] = useState<string>("");
  const [draft, setDraft] = useState<AgentProviderConfig | null>(null);
  const [editorOriginalProviderId, setEditorOriginalProviderId] = useState<string>("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [activatingProviderId, setActivatingProviderId] = useState<string>("");
  const [deletingProviderId, setDeletingProviderId] = useState<string>("");
  const [deleteConfirmProvider, setDeleteConfirmProvider] = useState<AgentProviderConfig | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [reloading, setReloading] = useState(false);
  const [backendModelsVisible, setBackendModelsVisible] = useState(true);
  const [savingModelVisibility, setSavingModelVisibility] = useState(false);
  const [builtinExtensionsEnabled, setBuiltinExtensionsEnabled] = useState<string[]>([]);
  const [savingBuiltinExtensions, setSavingBuiltinExtensions] = useState(false);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [reorderingProviderId, setReorderingProviderId] = useState<string>("");
  const [dragProviderId, setDragProviderId] = useState<string>("");
  const [dragOverProviderId, setDragOverProviderId] = useState<string>("");
  const [dragOverProviderPosition, setDragOverProviderPosition] = useState<"before" | "after">("before");
  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [apiKeyCopied, setApiKeyCopied] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelFetchError, setModelFetchError] = useState("");
  const [remoteModels, setRemoteModels] = useState<AgentRemoteModel[]>([]);
  const [selectedRemoteModelIds, setSelectedRemoteModelIds] = useState<Set<string>>(new Set());
  const [modelSearch, setModelSearch] = useState("");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [status, setStatus] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [subagentModalOpen, setSubagentModalOpen] = useState(false);
  const [copySourceProvider, setCopySourceProvider] = useState<AgentProviderConfig | null>(null);
  const [copyingTargetAgentId, setCopyingTargetAgentId] = useState("");
  const [copyProviderError, setCopyProviderError] = useState("");
  const apiKeyCopyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modelFetchRequest = useRef(0);
  // 模型内置判定的请求序号（按模型行索引隔离，避免失焦/批量添加的乱序响应覆盖）。
  const modelLookupSeq = useRef(new Map<number, number>());
  // 渠道编辑改为主动保存：只有用户点“保存”或按 Ctrl+S 才写入。
  // lastSavedPayload 仅用于判断是否有未保存改动。
  const [savingProvider, setSavingProvider] = useState(false);
  // 渠道账号登录（OAuth）：running 期间按钮显示「等待授权…」，hint 是等待文案。
  const [providerLogin, setProviderLogin] = useState<{ running: boolean; hint?: string }>({ running: false });
  // providerId 用来区分渠道：给 A 渠道签到后切到 B，不应该继承 A 的状态。
  const [checkin, setCheckin] = useState<{ providerId?: string; running: boolean; text?: string; ok?: boolean; done?: boolean }>({ running: false });
  const [checkinSettings, setCheckinSettings] = useState<AgentCreditCheckinSettings>({ enabled: false, time: "08:05" });
  // 签到入口做成一个小弹层：平时只占一个按钮，点开才有「立即领取 / 每天自动领取」。
  const [checkinMenu, setCheckinMenu] = useState<{ top: number; left: number } | null>(null);
  const checkinButtonRef = useRef<HTMLButtonElement | null>(null);
  const lastSavedPayload = useRef("");
  const draftRef = useRef<AgentProviderConfig | null>(null);
  const editorOriginalProviderIdRef = useRef("");
  // 保存请求可能跨越切换 Agent、关闭编辑器或打开另一个渠道；序号用于
  // 防止旧请求返回时把旧配置重新写回当前弹窗。
  const editorScope = useRef(0);
  const editorAgentIdRef = useRef(agentId);
  const pendingProviderEditor = useRef<{ agentId: string; providerId: string } | null>(null);
  const providerItemRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // HTML5 drag/drop 在 Electron 中可能先触发 dragend 再完成 drop；用 ref 保留来源，
  // 避免 React state 清空后 drop 无法确定被拖动的渠道。
  const dragProviderIdRef = useRef("");
  const dragOverProviderIdRef = useRef("");
  const dragOverProviderPositionRef = useRef<"before" | "after">("before");
  const dragLastValidProviderIdRef = useRef("");
  const dragLastValidProviderPositionRef = useRef<"before" | "after">("before");
  const dragReorderCommittedRef = useRef(false);
  const dragProviderCleanupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const providerScrollRef = useRef<HTMLDivElement>(null);
  const { update: updateProviderAutoScroll, stop: stopProviderAutoScroll } = useDragAutoScroll(providerScrollRef);

  const clearModelLookupState = useCallback(() => {
    modelLookupSeq.current.clear();
  }, []);

  // 模型 id 失焦时查询 Agent 内置目录：打字过程不判定，失焦/批量添加才触发。
  const runModelBuiltinLookup = useCallback((index: number, modelId: string) => {
    const id = modelId.trim();
    if (!id) return;
    const seq = (modelLookupSeq.current.get(index) || 0) + 1;
    modelLookupSeq.current.set(index, seq);
    void window.electronAPI.agentConfigLookupModel(agentId, id).then((result) => {
      if (modelLookupSeq.current.get(index) !== seq) return;
      const builtinModel = result.success && result.builtin ? result.model : undefined;
      setDraft((current) => {
        if (!current) return current;
        const target = current.models[index];
        if (!target || target.id.trim() !== id) return current;
        if (builtinModel) {
          // 命中内置目录：能力改由目录接管（保存时插件会再次校验）。
          return {
            ...current,
            models: current.models.map((model, modelIndex) => modelIndex === index ? {
              ...model,
              isBuiltin: true,
              reasoning: builtinModel.reasoning,
              imageInput: builtinModel.imageInput,
              supportedThinkingLevels: builtinModel.supportedThinkingLevels,
              name: model.name.trim() ? model.name : (builtinModel.name || model.name),
            } : model),
          };
        }
        // 非内置：仅当该行之前被判为内置时才回退为自定义默认能力，
        // 避免覆盖用户已勾选的自定义能力（也兼容未实现 lookupModel 的插件）。
        if (!target.isBuiltin) return current;
        const customDefault = emptyModel(providerConfiguration);
        return {
          ...current,
          models: current.models.map((model, modelIndex) => modelIndex === index ? {
            ...customDefault,
            id: model.id,
            name: model.name,
            // 能力回退不能把端点覆盖一起丢掉。
            ...(model.endpoint ? { endpoint: model.endpoint } : {}),
            ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
          } : model),
        };
      });
    }).catch(() => undefined);
  }, [agentId, providerConfiguration]);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  useEffect(() => {
    editorScope.current += 1;
    editorAgentIdRef.current = initialAgentId;
    setAgentId(initialAgentId);
  }, [initialAgentId]);

  const changeAgent = useCallback((nextAgentId: string) => {
    if (nextAgentId === agentId) return;
    editorScope.current += 1;
    editorAgentIdRef.current = nextAgentId;
    setAgentId(nextAgentId);
  }, [agentId]);

  useEffect(() => {
    setSubagentModalOpen(false);
  }, [agentId]);

  const selectedSavedProvider = useMemo(
    () => config.providers.find((provider) => provider.providerId === selectedProviderId) || null,
    [config.providers, selectedProviderId]
  );

  // 今天这个渠道签过没有：手动领取成功会写回 creditCheckin，每天自动领取也会落同样的记录。
  const checkinDoneToday = useMemo(() => {
    const providerId = selectedSavedProvider?.providerId;
    if (!providerId || checkinSettings.lastRunDate !== localDateKey(new Date())) return false;
    return (checkinSettings.lastResults || []).some((item) =>
      item.agentId === agentId
      && item.providerId === providerId
      && (item.state === "signed" || item.state === "already"));
  }, [agentId, checkinSettings, selectedSavedProvider?.providerId]);
  // 本次领取结果只对发起它的渠道生效，避免切换渠道后串状态。
  const checkinForSelectedProvider = checkin.providerId !== undefined
    && checkin.providerId === selectedSavedProvider?.providerId;
  const checkinDone = (checkinForSelectedProvider && checkin.done === true) || checkinDoneToday;

  // 已配置渠道里的全部模型，SubAgent 的模型选择用。
  const providerModelOptions = useMemo(() => {
    const seen = new Set<string>();
    return config.providers.flatMap((provider) => provider.models.flatMap((model) => {
      const value = `${provider.providerId}/${model.id}`;
      if (seen.has(value)) return [];
      seen.add(value);
      return [{
        value,
        id: model.id,
        name: model.name || model.id,
        provider: provider.providerId,
        providerLabel: provider.displayName || provider.providerId,
      }];
    }));
  }, [config.providers]);

  const providerCopyTargets = useMemo(() => {
    if (!copySourceProvider) return [];
    const orderedAgents = [
      ...configurableAgentList.filter((agent) => agent.id === agentId),
      ...configurableAgentList.filter((agent) => agent.id !== agentId),
    ];
    return orderedAgents.map((agent) => {
      const configuration = agent.capabilities.configuration === "none"
        ? undefined
        : agent.capabilities.configuration;
      const endpoint = configuration
        ? resolveCompatibleProviderEndpoint(
            copySourceProvider.endpoint,
            configuration.endpoints,
            configuration.defaultEndpoint,
          )
        : undefined;
      return { agent, configuration, endpoint };
    });
  }, [agentId, configurableAgentList, copySourceProvider]);

  const getPreferredProviderId = useCallback((state: AgentConfigState) => {
    // 上次编辑过的渠道优先于会话当前模型渠道：保存后重进配置界面应回到刚才编辑的渠道。
    const lastEdited = lastEditedProviderByAgent.get(agentId) || "";
    const currentProviderId = lastEdited
      ? lastEdited
      : agentId === activeAgentId ? currentModelProvider : "";
    return resolvePreferredProviderId(state, currentProviderId);
  }, [activeAgentId, agentId, currentModelProvider]);

  const loadConfig = useCallback(async () => {
    const loadScope = editorScope.current + 1;
    editorScope.current = loadScope;
    editorAgentIdRef.current = agentId;
    const isCurrentLoad = () => (
      editorScope.current === loadScope && editorAgentIdRef.current === agentId
    );
    setLoading(true);
    setStatus(null);
    setActivatingProviderId("");
    setDeletingProviderId("");
    setDeleteConfirmProvider(null);
    setDeleteError("");
    setCopySourceProvider(null);
    setCopyingTargetAgentId("");
    setCopyProviderError("");
    setReorderingProviderId("");
    setDragProviderId("");
    setDragOverProviderId("");
    setApiKeyVisible(false);
    setApiKeyCopied(false);
    setBackendModelsVisible(backendModelVisibility?.defaultVisible ?? true);
    setBuiltinExtensionsEnabled(
      builtinExtensionCapabilities && builtinExtensionCapabilities !== "none"
        ? builtinExtensionCapabilities.defaultEnabled
        : [],
    );
    try {
      const result = await window.electronAPI.agentConfigList(agentId);
      if (!isCurrentLoad()) return;
      if (!result.success || !result.config) {
        setStatus({ type: "error", text: result.error || "读取配置失败" });
        return;
      }
      setConfig(result.config);
      const pendingEditor = pendingProviderEditor.current;
      const pendingProvider = pendingEditor?.agentId === agentId
        ? result.config.providers.find((provider) => provider.providerId === pendingEditor.providerId)
        : undefined;
      pendingProviderEditor.current = null;
      setSelectedProviderId(pendingProvider?.providerId || getPreferredProviderId(result.config));
      if (pendingProvider) {
        const nextDraft = cloneProvider(pendingProvider);
        setDraft(nextDraft);
        lastSavedPayload.current = JSON.stringify(
          buildNormalizedProviderPayload(nextDraft, pendingProvider.providerId),
        );
        setEditorOriginalProviderId(pendingProvider.providerId);
        setEditorOpen(true);
      } else {
        setDraft(null);
        setEditorOriginalProviderId("");
        setEditorOpen(false);
      }
      if (backendModelVisibility?.userConfigurable) {
        const visibilityResult = await window.electronAPI.agentConfigGetModelVisibility(agentId);
        if (!isCurrentLoad()) return;
        if (visibilityResult.success && typeof visibilityResult.backendModelsVisible === "boolean") {
          setBackendModelsVisible(visibilityResult.backendModelsVisible);
        } else if (!visibilityResult.success) {
          setStatus({ type: "error", text: visibilityResult.error || "读取模型显示设置失败" });
        }
      }
      if (builtinExtensionIds) {
        const extensionsResult = await window.electronAPI.agentConfigGetBuiltinExtensions(agentId);
        if (!isCurrentLoad()) return;
        if (extensionsResult.success && Array.isArray(extensionsResult.enabledIds)) {
          setBuiltinExtensionsEnabled(extensionsResult.enabledIds);
        } else if (!extensionsResult.success) {
          setStatus({ type: "error", text: extensionsResult.error || "读取内置扩展设置失败" });
        }
      }
    } catch (error) {
      if (isCurrentLoad()) {
        setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (isCurrentLoad()) setLoading(false);
    }
  }, [agentId, backendModelVisibility, builtinExtensionIds, getPreferredProviderId]);

  useEffect(() => {
    if (!configurable) {
      setLoading(false);
      return;
    }
    void loadConfig();
  }, [configurable, loadConfig]);

  useEffect(() => {
    setApiKeyCopied(false);
  }, [selectedSavedProvider]);

  useEffect(() => {
    if (loading || !selectedProviderId) return;
    const item = providerItemRefs.current[selectedProviderId];
    if (!item) return;
    const frame = requestAnimationFrame(() => {
      item.scrollIntoView({ block: "center", behavior: "auto" });
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, selectedProviderId, config.providers]);

  useEffect(() => {
    return () => {
      if (apiKeyCopyTimer.current) clearTimeout(apiKeyCopyTimer.current);
      clearModelLookupState();
      if (dragProviderCleanupTimerRef.current) {
        clearTimeout(dragProviderCleanupTimerRef.current);
        dragProviderCleanupTimerRef.current = null;
      }
      dragProviderIdRef.current = "";
      dragOverProviderIdRef.current = "";
      dragOverProviderPositionRef.current = "before";
      dragLastValidProviderIdRef.current = "";
      dragLastValidProviderPositionRef.current = "before";
      dragReorderCommittedRef.current = false;
    };
  }, [clearModelLookupState]);

  useEffect(() => {
    if (editorOpen) return;
    clearModelLookupState();
    modelFetchRequest.current += 1;
    setFetchingModels(false);
    setModelFetchError("");
    setRemoteModels([]);
    setSelectedRemoteModelIds(new Set());
    setModelSearch("");
    setModelPickerOpen(false);
  }, [editorOpen, clearModelLookupState]);

  const configuredModelIds = useMemo(
    () => new Set((draft?.models || []).map((model) => model.id.trim()).filter(Boolean)),
    [draft?.models]
  );
  const filteredRemoteModels = useMemo(() => {
    const query = modelSearch.trim().toLowerCase();
    if (!query) return remoteModels;
    return remoteModels.filter((model) =>
      model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query)
    );
  }, [modelSearch, remoteModels]);
  const selectableFilteredModelIds = useMemo(
    () => filteredRemoteModels
      .filter((model) => !configuredModelIds.has(model.id))
      .map((model) => model.id),
    [configuredModelIds, filteredRemoteModels]
  );
  const allFilteredModelsSelected = selectableFilteredModelIds.length > 0 && selectableFilteredModelIds.every(
    (modelId) => selectedRemoteModelIds.has(modelId)
  );

  const handleReload = useCallback(async () => {
    setReloading(true);
    setStatus(null);
    try {
      const result = await window.electronAPI.agentReloadConfig(agentId);
      if (!result.success) {
        setStatus({ type: "error", text: result.error || "重载配置失败" });
        return;
      }
      onModelsUpdated(agentId, result.models);
      const count = result.reloadedSessionIds?.length || 0;
      setStatus({
        type: "success",
        text: count > 0 ? `已重载 ${count} 个会话` : "暂无已初始化会话，下次启动会话时会读取新配置",
      });
    } catch (error) {
      setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setReloading(false);
    }
  }, [agentId, onModelsUpdated]);

  const handleBackendModelsVisibleChange = useCallback(async (visible: boolean) => {
    const previousVisible = backendModelsVisible;
    setBackendModelsVisible(visible);
    setSavingModelVisibility(true);
    setStatus(null);
    try {
      const result = await window.electronAPI.agentConfigSetBackendModelsVisible(agentId, visible);
      if (!result.success) {
        setBackendModelsVisible(previousVisible);
        setStatus({ type: "error", text: result.error || "保存模型显示设置失败" });
        return;
      }
      if (result.models) onModelsUpdated(agentId, result.models);
      setStatus({
        type: "success",
        text: visible ? "已显示 Agent 内置模型" : "已仅显示自定义渠道模型",
      });
    } catch (error) {
      setBackendModelsVisible(previousVisible);
      setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSavingModelVisibility(false);
    }
  }, [agentId, backendModelsVisible, onModelsUpdated]);

  /**
   * 切换内置扩展开关。
   *
   * 失败时**必须往上抛**：MCP / Codemode 弹窗自己把错误显示在弹窗内，而这里写的 status
   * 落在被弹窗遮住的父窗口上，用户根本看不到。本组件自己的 checkbox 调用点用
   * `.catch(() => {})` 兜住，避免变成 unhandled rejection。
   */
  const handleBuiltinExtensionToggle = useCallback(async (id: string, enabled: boolean) => {
    const previous = builtinExtensionsEnabled;
    const next = enabled
      ? [...new Set([...previous, id])]
      : previous.filter((value) => value !== id);
    setBuiltinExtensionsEnabled(next);
    setSavingBuiltinExtensions(true);
    setStatus(null);
    try {
      const result = await window.electronAPI.agentConfigSetBuiltinExtensions(agentId, next);
      if (!result.success) {
        throw new Error(result.error || "保存内置扩展设置失败");
      }
      // 以主进程过滤后的结果为准：未知 id 会被丢弃，UI 不该显示一个不存在的开关。
      if (Array.isArray(result.enabledIds)) setBuiltinExtensionsEnabled(result.enabledIds);
      const label = builtinExtensionOptions.find((option) => option.id === id)?.label || id;
      setStatus({ type: "success", text: `${enabled ? "已开启" : "已关闭"} ${label}` });
    } catch (error) {
      setBuiltinExtensionsEnabled(previous);
      const message = error instanceof Error ? error.message : String(error);
      setStatus({ type: "error", text: message });
      throw new Error(message);
    } finally {
      setSavingBuiltinExtensions(false);
    }
  }, [agentId, builtinExtensionIds, builtinExtensionsEnabled]);

  const handleAddProvider = useCallback(() => {
    if (!providerConfiguration) return;
    const existingIds = new Set(config.providers.map((provider) => provider.providerId));
    let index = config.providers.length + 1;
    while (existingIds.has(`custom-${index}`)) index += 1;
    const provider = createProvider(index, providerConfiguration);
    if (!usesActivation) setSelectedProviderId(provider.providerId);
    setDraft(provider);
    lastSavedPayload.current = "";
    setEditorOriginalProviderId("");
    setEditorOpen(true);
    setSavingProvider(false);
    setStatus(null);
  }, [config.providers, providerConfiguration, usesActivation]);

  const handleSelectProvider = useCallback((provider: AgentProviderConfig) => {
    setSelectedProviderId(provider.providerId);
    setStatus(null);
  }, []);

  /**
   * 渠道账号登录：插件自己弹授权窗口 / 轮询登录态，成功后把账号直接落成一条渠道。
   * 多账号就是这样建的：登录两次就是两条渠道，切换渠道就是切账号。
   */
  /** 读取每日自动领取设置（只在支持签到的 Agent 上读）。 */
  useEffect(() => {
    if (!supportsProviderCheckin) return;
    let cancelled = false;
    void window.electronAPI
      .agentConfigGetCreditCheckin()
      .then((value) => {
        if (!cancelled && value) setCheckinSettings(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [supportsProviderCheckin]);

  const saveCheckinSettings = useCallback(
    async (patch: Partial<AgentCreditCheckinSettings>) => {
      const next = { ...checkinSettings, ...patch };
      setCheckinSettings(next);
      try {
        const saved = await window.electronAPI.agentConfigSetCreditCheckin(next);
        if (saved) setCheckinSettings(saved);
      } catch (error) {
        showFloatingToastMessage(error instanceof Error ? error.message : String(error));
      }
    },
    [checkinSettings],
  );

  useEffect(() => {
    if (!checkinMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (checkinButtonRef.current?.contains(target)) return;
      const menu = document.getElementById("agent-config-checkin-menu");
      if (menu?.contains(target)) return;
      setCheckinMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [checkinMenu]);

  const toggleCheckinMenu = useCallback(() => {
    setCheckinMenu((current) => {
      if (current) return null;
      const rect = checkinButtonRef.current?.getBoundingClientRect();
      if (!rect) return null;
      return {
        top: rect.bottom + 6,
        left: Math.max(12, Math.min(rect.left, window.innerWidth - 272)),
      };
    });
  }, []);

  /** 每日签到领积分：直接打 WorkBuddy 的 /v2/billing/meter/daily-checkin。 */
  const handleClaimCredit = useCallback(async () => {
    const providerId = selectedSavedProvider?.providerId;
    if (!providerId || checkin.running) return;
    setCheckin({ providerId, running: true });
    try {
      const result = await window.electronAPI.agentConfigClaimCredit(agentId, providerId);
      if (!result.success) {
        setCheckin({ providerId, running: false, ok: false, text: result.error || "领取失败" });
        return;
      }
      const done = result.state === "signed" || result.state === "already";
      const who = result.nickname ? `${result.nickname}：` : "";
      const text =
        result.state === "already"
          ? `${who}今天已经领过了`
          : result.state === "signed"
            ? `${who}已领取${result.credit !== undefined ? ` ${result.credit} ` : " "}积分`
            : `${who}${result.message || "领取完成"}`;
      setCheckin({ providerId, running: false, ok: true, done, text });
      showFloatingToastMessage(text);
      // 把“今天已签”写回本地记录：关掉弹窗再打开、甚至重启后，按钮仍显示已签到。
      // 自动领取也写这份记录，读的时候按渠道挑今天的条目。
      if (done) {
        const today = localDateKey(new Date());
        const sameDay = checkinSettings.lastRunDate === today;
        const previous = sameDay ? (checkinSettings.lastResults || []) : [];
        void saveCheckinSettings({
          lastRunDate: today,
          lastResults: [
            ...previous.filter((item) => !(item.agentId === agentId && item.providerId === providerId)),
            {
              agentId,
              providerId,
              ...(selectedSavedProvider?.displayName ? { displayName: selectedSavedProvider.displayName } : {}),
              ...(result.state ? { state: result.state } : {}),
              ...(result.credit !== undefined ? { credit: result.credit } : {}),
            },
          ],
        });
      }
    } catch (error) {
      setCheckin({ providerId, running: false, ok: false, text: error instanceof Error ? error.message : String(error) });
    }
  }, [agentId, checkin.running, checkinSettings, saveCheckinSettings, selectedSavedProvider]);

  const handleLoginAccount = useCallback(async (options?: { newAccount?: boolean }) => {
    if (!providerConfiguration || providerLogin.running) return;
    setStatus(null);
    setProviderLogin({
      running: true,
      hint: options?.newAccount
        ? "已打开浏览器授权页，登录完成后会自动建一条新渠道。"
        : "正在读取当前已登录的 CodeBuddy 账号…",
    });
    try {
      // 默认：把当前已登录账号导出成渠道（秒回，不弹浏览器）。
      // newAccount：隔离环境登录一个新账号，已有账号不会被动。
      const result = await window.electronAPI.agentConfigLogin(
        agentId,
        options?.newAccount ? { newAccount: true } : undefined,
      );
      if (!result.success || !result.provider) {
        setStatus({ type: "error", text: result.error || "登录失败" });
        if (result.hint) showFloatingToastMessage(result.hint);
        return;
      }
      const account = result.provider;
      const models: AgentCustomModelConfig[] = (account.models && account.models.length > 0
        ? account.models
        : [{ id: "auto", name: "Auto", reasoning: true, imageInput: true }]
      ).map((model) => ({
        id: model.id,
        name: model.name || model.id,
        reasoning: model.reasoning === true,
        imageInput: model.imageInput === true,
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        // 能力全部来自 CodeBuddy CLI 目录：标记为内置，配置弹窗不再给手改控件。
        isBuiltin: model.isBuiltin === true,
        ...(model.hasThinkingLevels === true ? { hasThinkingLevels: true } : {}),
        ...(model.supportedThinkingLevels?.length
          ? { supportedThinkingLevels: model.supportedThinkingLevels }
          : {}),
      }));
      const existing = config.providers.find((provider) => provider.providerId === account.providerId);
      const payload = {
        providerId: account.providerId,
        displayName: account.displayName || account.providerId,
        baseUrl: account.baseUrl || "https://www.codebuddy.ai",
        apiKey: account.apiKey || "",
        authMode: account.authMode || providerConfiguration.defaultAuthMode || "bearer",
        endpoint: account.endpoint || providerConfiguration.defaultEndpoint,
        models,
        ...(existing ? { originalProviderId: account.providerId } : {}),
      } as AgentProviderConfig & { originalProviderId?: string };
      const saved = await window.electronAPI.agentConfigSave(agentId, payload);
      if (!saved.success) {
        setStatus({ type: "error", text: saved.error || "登录成功，但保存渠道失败" });
        return;
      }
      if (saved.config) setConfig(saved.config);
      if (saved.models) onModelsUpdated(agentId, saved.models);
      setSelectedProviderId(payload.providerId);
      lastEditedProviderByAgent.set(agentId, payload.providerId);
      void loadConfig();
      setStatus({ type: "success", text: `已登录并保存渠道：${payload.displayName}` });
      if (result.hint) showFloatingToastMessage(result.hint);
    } catch (error) {
      setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setProviderLogin({ running: false });
    }
  }, [agentId, config.providers, loadConfig, onModelsUpdated, providerConfiguration, providerLogin.running]);
  const handleEditProvider = useCallback((provider: AgentProviderConfig) => {
    const nextDraft = cloneProvider(provider);
    setSelectedProviderId(provider.providerId);
    setDraft(nextDraft);
    lastSavedPayload.current = JSON.stringify(
      buildNormalizedProviderPayload(nextDraft, provider.providerId),
    );
    setEditorOriginalProviderId(provider.providerId);
    setEditorOpen(true);
    setSavingProvider(false);
    setStatus(null);
  }, []);

  const handleOpenProviderCopy = useCallback((provider: AgentProviderConfig) => {
    setCopySourceProvider(cloneProvider(provider));
    setCopyingTargetAgentId("");
    setCopyProviderError("");
  }, []);

  const handleCopyToAgent = useCallback(async (targetAgentId: string) => {
    if (!copySourceProvider || copyingTargetAgentId) return;
    setCopyingTargetAgentId(targetAgentId);
    setCopyProviderError("");
    setStatus(null);
    try {
      const result = await window.electronAPI.agentConfigCopy(
        agentId,
        copySourceProvider.providerId,
        targetAgentId,
      );
      if (!result.success || !result.config) {
        setCopyProviderError(result.error || "复制渠道失败");
        return;
      }
      if (result.models) onModelsUpdated(targetAgentId, result.models);
      const targetAgent = configurableAgentList.find((agent) => agent.id === targetAgentId);
      const targetName = targetAgent?.name || targetAgentId;
      const copiedProviderId = result.copiedProviderId || copySourceProvider.providerId;
      const needsActivation = targetAgent?.capabilities.providerActivation === "single-active";
      const copiedProvider = result.config.providers.find((provider) => provider.providerId === copiedProviderId);
      // 目标 Agent 不支持原端点时后端会自动切换，这里把切换结果告诉用户。
      const copyTarget = providerCopyTargets.find((item) => item.agent.id === targetAgentId);
      const switchedEndpoint = copyTarget?.endpoint && copyTarget.endpoint !== copySourceProvider.endpoint
        ? copyTarget.endpoint
        : "";
      const switchedEndpointLabel = switchedEndpoint
        ? copyTarget?.configuration?.endpoints.find((option) => option.id === switchedEndpoint)?.label || switchedEndpoint
        : "";
      const endpointNote = switchedEndpointLabel ? `，Endpoint 已自动切换为 ${switchedEndpointLabel}` : "";
      const copySummary = `渠道已复制到 ${targetName}（${copiedProviderId}）${endpointNote}`;
      if (targetAgentId === agentId) {
        setConfig(result.config);
        if (copiedProvider) {
          handleEditProvider(copiedProvider);
        } else {
          setSelectedProviderId(copiedProviderId);
        }
      } else if (copiedProvider) {
        pendingProviderEditor.current = { agentId: targetAgentId, providerId: copiedProviderId };
        changeAgent(targetAgentId);
      }
      setCopySourceProvider(null);
      setStatus({
        type: result.error ? "error" : "success",
        text: result.error
          ? `${copySummary}，但${result.error}`
          : needsActivation
            ? `${copySummary}，需要在目标 Agent 中启用`
            : copySummary,
      });
    } catch (error) {
      setCopyProviderError(error instanceof Error ? error.message : String(error));
    } finally {
      setCopyingTargetAgentId("");
    }
  }, [agentId, changeAgent, configurableAgentList, copyingTargetAgentId, copySourceProvider, handleEditProvider, onModelsUpdated, providerCopyTargets]);

  const updateDraft = useCallback((patch: Partial<AgentProviderConfig>) => {
    setDraft((current) => current ? { ...current, ...patch } : current);
  }, []);

  const updateModel = useCallback((index: number, patch: Partial<AgentCustomModelConfig>) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        models: current.models.map((model, modelIndex) =>
          modelIndex === index ? { ...model, ...patch } : model
        ),
      };
    });
  }, []);

  const addModel = useCallback(() => {
    setDraft((current) => current ? { ...current, models: [...current.models, emptyModel(providerConfiguration)] } : current);
  }, [providerConfiguration]);

  const handleFetchModels = useCallback(async () => {
    if (!draft) return;
    if (!draft.baseUrl.trim()) {
      setModelFetchError("请先填写渠道 URL。");
      return;
    }

    // 渠道端点 + 已配置的模型级端点各拉一次：中转站的 GPT / Claude 常常挂在
    // 不同路径下，单端点只能拿到一半模型。按 (url, endpoint) 去重。
    const targets: Array<{ baseUrl: string; endpoint: AgentProviderEndpoint }> = [
      { baseUrl: draft.baseUrl.trim(), endpoint: draft.endpoint },
    ];
    if (supportsModelEndpoints) {
      for (const model of draft.models) {
        if (!model.endpoint) continue;
        const target = { baseUrl: (model.baseUrl || draft.baseUrl).trim(), endpoint: model.endpoint };
        if (!targets.some((item) => item.baseUrl === target.baseUrl && item.endpoint === target.endpoint)) {
          targets.push(target);
        }
      }
    }

    const requestId = ++modelFetchRequest.current;
    setFetchingModels(true);
    setModelFetchError("");
    try {
      const results = await Promise.all(targets.map(async (target) => {
        try {
          const result = await window.electronAPI.agentConfigFetchModels(
            target.baseUrl,
            draft.apiKey,
            target.endpoint,
            draft.authMode,
          );
          return { target, result };
        } catch (error) {
          return { target, result: { success: false, models: [], error: error instanceof Error ? error.message : String(error) } };
        }
      }));
      if (modelFetchRequest.current !== requestId) return;
      const merged: AgentRemoteModel[] = [];
      const failures: string[] = [];
      for (const { target, result } of results) {
        if (!result.success || result.models.length === 0) {
          failures.push(`${describeEndpoint(providerConfiguration, target.endpoint)}${result.error ? `：${result.error}` : "：没有返回模型"}`);
          continue;
        }
        // 与渠道端点一致的模型不打覆盖标记，加进来就是“继承渠道”。
        const tag = targets.length > 1
          && (target.endpoint !== draft.endpoint || target.baseUrl !== draft.baseUrl.trim());
        for (const model of result.models) {
          if (merged.some((item) => item.id === model.id)) continue;
          merged.push(tag ? { ...model, endpoint: target.endpoint, baseUrl: target.baseUrl } : model);
        }
      }
      if (merged.length === 0) {
        setModelFetchError(failures.join("；") || "没有获取到可用模型。");
        return;
      }
      if (failures.length > 0) showFloatingToastMessage(`部分端点获取失败：${failures.join("；")}`);
      setRemoteModels(merged);
      setSelectedRemoteModelIds(new Set());
      setModelSearch("");
      setModelPickerOpen(true);
    } catch (error) {
      if (modelFetchRequest.current !== requestId) return;
      setModelFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (modelFetchRequest.current === requestId) setFetchingModels(false);
    }
  }, [draft, providerConfiguration, supportsModelEndpoints]);

  const toggleRemoteModel = useCallback((modelId: string) => {
    if (configuredModelIds.has(modelId)) return;
    setSelectedRemoteModelIds((current) => {
      const next = new Set(current);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  }, [configuredModelIds]);

  const toggleAllFilteredModels = useCallback(() => {
    setSelectedRemoteModelIds((current) => {
      const next = new Set(current);
      if (allFilteredModelsSelected) {
        for (const modelId of selectableFilteredModelIds) next.delete(modelId);
      } else {
        for (const modelId of selectableFilteredModelIds) next.add(modelId);
      }
      return next;
    });
  }, [allFilteredModelsSelected, selectableFilteredModelIds]);

  const addSelectedRemoteModels = useCallback(() => {
    if (!draft) return;
    const selectedModels = remoteModels.filter((model) => selectedRemoteModelIds.has(model.id));
    if (selectedModels.length === 0) return;
    const existingIds = new Set(draft.models.map((model) => model.id.trim()).filter(Boolean));
    const retainedModels = draft.models.filter((model) => model.id.trim() || model.name.trim());
    const additions: AgentCustomModelConfig[] = [];
    const addedModelIds: string[] = [];
    for (const model of selectedModels) {
      if (existingIds.has(model.id)) continue;
      existingIds.add(model.id);
      const supportedThinkingLevels = getConfiguredThinkingLevels(
        providerConfiguration?.modelDefaults.supportedThinkingLevels,
      );
      additions.push({
        id: model.id,
        name: model.name || model.id,
        reasoning: supportedThinkingLevels.length > 0,
        imageInput: providerConfiguration?.modelDefaults.imageInput === true,
        hasThinkingLevels: false,
        isBuiltin: false,
        supportedThinkingLevels: supportedThinkingLevels.length > 0 ? supportedThinkingLevels : undefined,
        // 从模型级端点拉到的模型带上来源端点，不必再手工补一次。
        ...(model.endpoint ? { endpoint: model.endpoint } : {}),
        ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
      });
      addedModelIds.push(model.id);
    }
    if (additions.length === 0) return;
    setDraft({ ...draft, models: [...retainedModels, ...additions] });
    // 批量添加无输入焦点，直接立即判定内置目录（不经防抖）。
    addedModelIds.forEach((modelId, offset) => {
      runModelBuiltinLookup(retainedModels.length + offset, modelId);
    });
    setModelPickerOpen(false);
    setModelFetchError("");
    setStatus({ type: "success", text: `已添加 ${additions.length} 个模型到渠道草稿` });
  }, [draft, providerConfiguration, remoteModels, selectedRemoteModelIds, runModelBuiltinLookup]);

  const removeModel = useCallback((index: number) => {
    setDraft((current) => {
      if (!current || current.models.length <= 1) return current;
      return { ...current, models: current.models.filter((_, modelIndex) => modelIndex !== index) };
    });
  }, []);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    editorOriginalProviderIdRef.current = editorOriginalProviderId;
  }, [editorOriginalProviderId]);

  // 主动保存：点“保存”或按 Ctrl+S 才写入。草稿不完整时给出明确提示而不是静默跳过。
  const providerDraftPayload = useMemo(
    () => (draft ? buildNormalizedProviderPayload(draft, editorOriginalProviderId) : null),
    [draft, editorOriginalProviderId],
  );
  const canSaveProviderDraft = !!providerDraftPayload
    && isProviderPayloadSavable(providerDraftPayload, { allowEmptyApiKey: supportsProviderLogin });
  const providerDraftSerialized = providerDraftPayload ? JSON.stringify(providerDraftPayload) : "";
  const providerDirty = canSaveProviderDraft && providerDraftSerialized !== lastSavedPayload.current;

  const handleSaveProvider = useCallback(async () => {
    const currentDraft = draftRef.current;
    if (!currentDraft) return;
    const scope = editorScope.current;
    const saveAgentId = editorAgentIdRef.current;
    const payload = buildNormalizedProviderPayload(currentDraft, editorOriginalProviderIdRef.current);
    if (!isProviderPayloadSavable(payload, { allowEmptyApiKey: supportsProviderLogin })) {
      setStatus({ type: "error", text: supportsProviderLogin ? "请先填写渠道 ID 和渠道 URL。" : "请先填写渠道 ID、渠道 URL、API Key，并至少保留一个模型。" });
      return;
    }
    const serialized = JSON.stringify(payload);
    if (serialized === lastSavedPayload.current) {
      showFloatingToastMessage("渠道没有需要保存的改动");
      return;
    }
    setSavingProvider(true);
    setStatus(null);
    try {
      const result = await window.electronAPI.agentConfigSave(saveAgentId, payload as AgentProviderConfig);
      if (scope !== editorScope.current || saveAgentId !== editorAgentIdRef.current) return;
      if (!result.success || !result.config) {
        setStatus({ type: "error", text: result.error || "保存配置失败" });
        return;
      }
      lastSavedPayload.current = serialized;
      // 渠道已按新 ID 落盘：后续改动就地更新，不再携带重命名标记，
      // 同时保证已有渠道的标题保持“编辑渠道”。
      editorOriginalProviderIdRef.current = payload.providerId;
      setEditorOriginalProviderId(payload.providerId);
      setSelectedProviderId(payload.providerId);
      lastEditedProviderByAgent.set(saveAgentId, payload.providerId);
      setConfig(result.config);
      // 显式保存才刷新模型目录与渠道列表（主动保存不能隐式切换会话模型，
      // 只有用户点“启用渠道”时才切换，见 handleActivate 的三参调用）。
      if (result.models) onModelsUpdated(saveAgentId, result.models);
      void loadConfig();
      if (result.error) {
        // 配置已保存，但会话忙碌/重载失败，改动尚未应用到运行中的会话。
        showFloatingToastMessage(`渠道已保存；${result.error}`);
      } else {
        showFloatingToastMessage("渠道已保存");
      }
    } catch (error) {
      if (scope === editorScope.current && saveAgentId === editorAgentIdRef.current) {
        setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      // 无条件清理：保存成功后会调用 loadConfig()，它会自增 editorScope，
      // 若把重置放在 scope 判断里，按钮会永远停在“保存中...”。
      setSavingProvider(false);
    }
  }, [loadConfig, onModelsUpdated]);

  // Ctrl+S / Cmd+S 主动保存（仅在渠道编辑弹窗打开时生效）。
  useEffect(() => {
    if (!editorOpen) return;
    const handleSaveShortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      void handleSaveProvider();
    };
    window.addEventListener("keydown", handleSaveShortcut);
    return () => window.removeEventListener("keydown", handleSaveShortcut);
  }, [editorOpen, handleSaveProvider]);

  const closeProviderEditor = useCallback(() => {
    // 主动保存语义：取消/关闭不写入，丢弃未保存改动时给一次轻提示。
    if (providerDirty) showFloatingToastMessage("已放弃未保存的渠道改动");
    setEditorOpen(false);
  }, [providerDirty]);

  const [dragModelIndex, setDragModelIndex] = useState<number | null>(null);
  const [dragOverModelIndex, setDragOverModelIndex] = useState<number | null>(null);
  const [dragOverModelPosition, setDragOverModelPosition] = useState<"before" | "after">("before");
  // dragstart → dragover 可能同一帧发生，React state 还没生效；
  // 用 ref 同步记录，否则 dragover 不会 preventDefault，drop 永远不触发。
  const dragModelIndexRef = useRef<number | null>(null);
  const dragOverModelPositionRef = useRef<"before" | "after">("before");

  const dragModelOverRef = useRef<{ index: number; position: "before" | "after" } | null>(null);
  // drop 与 dragend 可能都触发（或都不触发），用标记防止重复提交。
  const modelDropCommittedRef = useRef(false);

  const resetModelDragState = useCallback(() => {
    dragModelIndexRef.current = null;
    dragOverModelPositionRef.current = "before";
    dragModelOverRef.current = null;
    modelDropCommittedRef.current = false;
    setDragModelIndex(null);
    setDragOverModelIndex(null);
    setDragOverModelPosition("before");
  }, []);

  // 模型行内有输入框，所以只能拖手柄；行本身保持可编辑。
  const handleModelDragStart = useCallback((event: ReactDragEvent<HTMLElement>, index: number) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(index));
    dragModelIndexRef.current = index;
    dragOverModelPositionRef.current = "before";
    setDragModelIndex(index);
    setDragOverModelIndex(null);
    setDragOverModelPosition("before");
  }, []);

  const handleModelDragOver = useCallback((event: ReactDragEvent<HTMLElement>, index: number) => {
    if (dragModelIndexRef.current === null) return;
    // 必须无条件 preventDefault，否则浏览器不会派发 drop。
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    dragOverModelPositionRef.current = position;
    dragModelOverRef.current = { index, position };
    setDragOverModelIndex(index);
    setDragOverModelPosition(position);
  }, []);

  const applyModelDrop = useCallback((from: number | null, target: { index: number; position: "before" | "after" } | null) => {
    if (from === null || !target) return;
    const to = resolveModelDropIndex(from, target.index, target.position);
    if (to === from) return;
    setDraft((current) => {
      if (!current) return current;
      const models = [...current.models];
      const [moved] = models.splice(from, 1);
      if (!moved) return current;
      models.splice(Math.max(0, Math.min(models.length, to)), 0, moved);
      return { ...current, models };
    });
  }, []);

  const commitModelDrop = useCallback((event: ReactDragEvent<HTMLElement>, index: number) => {
    event.preventDefault();
    // dataTransfer 与 ref 双保险：即使 state 未及时更新也能拿到拖拽来源。
    const fromRaw = Number(event.dataTransfer.getData("text/plain"));
    const from = Number.isInteger(fromRaw) ? fromRaw : dragModelIndexRef.current;
    const target = { index, position: dragOverModelPositionRef.current };
    modelDropCommittedRef.current = true;
    applyModelDrop(from, target);
    resetModelDragState();
  }, [applyModelDrop, resetModelDragState]);

  // Electron 里可能只派发 dragend、不派发 drop：用最后记录的悬停位置补一次提交。
  const handleModelDragEnd = useCallback(() => {
    if (!modelDropCommittedRef.current) {
      applyModelDrop(dragModelIndexRef.current, dragModelOverRef.current);
    }
    resetModelDragState();
  }, [applyModelDrop, resetModelDragState]);

  const handleActivate = useCallback(async (providerId: string) => {
    setActivatingProviderId(providerId);
    setStatus(null);
    try {
      const result = await window.electronAPI.agentConfigActivate(agentId, providerId);
      if (!result.success || !result.config) {
        setStatus({ type: "error", text: result.error || "启用渠道失败" });
        return;
      }
      setConfig(result.config);
      setSelectedProviderId(providerId);
      const provider = result.config.providers.find((item) => item.providerId === providerId);
      setDraft(provider ? cloneProvider(provider) : null);
      onModelsUpdated(agentId, result.models, providerId);
      const count = result.reloadedSessionIds?.length || 0;
      setStatus({
        type: "success",
        text: count > 0 ? "渠道已启用并完成重载" : "渠道已写入本地配置，下次启动会话时生效",
      });
    } catch (error) {
      setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setActivatingProviderId("");
    }
  }, [agentId, onModelsUpdated]);

  const handleDelete = useCallback(async (providerId: string) => {
    const deletedIndex = config.providers.findIndex((provider) => provider.providerId === providerId);
    setDeletingProviderId(providerId);
    setDeleteError("");
    setStatus(null);
    try {
      const result = await window.electronAPI.agentConfigDelete(agentId, providerId);
      if (!result.success || !result.config) {
        setDeleteError(result.error || "删除渠道失败");
        return;
      }
      setConfig(result.config);
      const nextSelectedIndex = Math.min(
        Math.max(deletedIndex, 0),
        Math.max(result.config.providers.length - 1, 0)
      );
      const nextSelected = result.config.providers[nextSelectedIndex]?.providerId || "";
      setSelectedProviderId(nextSelected);
      setDraft(null);
      setEditorOriginalProviderId("");
      setEditorOpen(false);
      setDeleteConfirmProvider(null);
      setDeleteError("");
      if (result.models) {
        onModelsUpdated(agentId, result.models);
      }
      setStatus({
        type: "success",
        text: usesActivation
          ? "渠道草稿已删除，当前启用的原生配置未被修改"
          : result.error || "渠道已从本地配置删除",
      });
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingProviderId("");
    }
  }, [agentId, config.providers, onModelsUpdated, usesActivation]);

  const closeDeleteConfirm = useCallback(() => {
    if (deletingProviderId) return;
    setDeleteConfirmProvider(null);
    setDeleteError("");
  }, [deletingProviderId]);

  const commitProviderReorder = useCallback(async (
    sourceProviderId: string,
    targetProviderId: string,
    position: "before" | "after",
  ) => {
    if (dragReorderCommittedRef.current) return;
    if (!sourceProviderId || sourceProviderId === targetProviderId || reorderingProviderId) return;
    if (!config.providers.some((provider) => provider.providerId === sourceProviderId)
      || !config.providers.some((provider) => provider.providerId === targetProviderId)) return;

    const targetIndex = getProviderMoveTargetIndex(config.providers, sourceProviderId, targetProviderId, position);
    if (targetIndex === null) return;

    // drop 和 dragend 可能先后都到达，整个拖拽会话只允许提交一次。
    dragReorderCommittedRef.current = true;
    const previousConfig = config;
    const nextProviders = [...config.providers];
    const fromIndex = nextProviders.findIndex((provider) => provider.providerId === sourceProviderId);
    if (fromIndex < 0) return;
    const [movedProvider] = nextProviders.splice(fromIndex, 1);
    nextProviders.splice(targetIndex, 0, movedProvider);
    const nextConfig = { ...config, providers: nextProviders };
    const nextProviderIds = nextProviders.map((provider) => provider.providerId);

    setConfig(nextConfig);
    setStatus(null);
    setReorderingProviderId(sourceProviderId);

    try {
      const result = await window.electronAPI.agentConfigReorder(agentId, nextProviderIds);
      if (!result.config) {
        setConfig(previousConfig);
        setStatus({ type: "error", text: result.error || "保存渠道顺序失败" });
        return;
      }
      // 顺序写盘成功后，即使运行时重载失败，也必须保留服务端返回的新顺序，
      // 否则用户会看到拖动没有生效，而实际配置已经被改写。
      setConfig(result.config);
      if (result.models) {
        onModelsUpdated(agentId, result.models);
      }
      setStatus({
        type: result.success ? "success" : "error",
        text: result.success
          ? (result.error || "渠道顺序已保存")
          : `渠道顺序已保存，但${result.error || "Agent 重载失败，当前运行会话暂未更新"}`,
      });
    } catch (error) {
      setConfig(previousConfig);
      setStatus({ type: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setReorderingProviderId("");
    }
  }, [agentId, config, onModelsUpdated, reorderingProviderId]);

  // 导入渠道只是写盘：必须回头重读渠道列表并刷新模型目录，
  // 否则用户关掉导入弹窗后看到的界面和导入前一样，以为没有生效。
  const handleProvidersImported = useCallback((importedAgentIds: string[]) => {
    if (importedAgentIds.includes(agentId)) {
      void loadConfig();
    }
    void (async () => {
      try {
        const models = await window.electronAPI.agentGetModels();
        if (Array.isArray(models) && models.length > 0) onModelsUpdated(agentId, models);
      } catch {
        // 模型目录刷新失败不影响导入结果提示。
      }
    })();
  }, [agentId, loadConfig, onModelsUpdated]);

  const clearProviderDragVisuals = useCallback(() => {
    stopProviderAutoScroll();
    setDragProviderId("");
    setDragOverProviderId("");
    setDragOverProviderPosition("before");
    dragOverProviderIdRef.current = "";
    dragOverProviderPositionRef.current = "before";
  }, [stopProviderAutoScroll]);

  const handleProviderDragStart = useCallback((event: ReactDragEvent<HTMLElement>, providerId: string) => {
    if (config.providers.length < 2 || reorderingProviderId) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", providerId);
    if (dragProviderCleanupTimerRef.current) {
      clearTimeout(dragProviderCleanupTimerRef.current);
      dragProviderCleanupTimerRef.current = null;
    }
    dragProviderIdRef.current = providerId;
    dragReorderCommittedRef.current = false;
    setDragProviderId(providerId);
    stopProviderAutoScroll();
    dragOverProviderIdRef.current = "";
    dragOverProviderPositionRef.current = "before";
    dragLastValidProviderIdRef.current = "";
    dragLastValidProviderPositionRef.current = "before";
    setDragOverProviderId("");
    setDragOverProviderPosition("before");
  }, [config.providers.length, reorderingProviderId, stopProviderAutoScroll]);

  const handleProviderDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>, providerId: string) => {
    const sourceProviderId = dragProviderIdRef.current || dragProviderId;
    if (!sourceProviderId || sourceProviderId === providerId || reorderingProviderId) return;
    // 必须在所有有效拖动经过目标时取消默认行为，否则 Electron 不会派发 drop。
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const targetRect = event.currentTarget.getBoundingClientRect();
    const position = event.clientY >= targetRect.top + targetRect.height / 2 ? "after" : "before";
    if (getProviderMoveTargetIndex(config.providers, sourceProviderId, providerId, position) === null) {
      dragOverProviderIdRef.current = "";
      dragOverProviderPositionRef.current = "before";
      setDragOverProviderId("");
      return;
    }
    dragOverProviderIdRef.current = providerId;
    dragOverProviderPositionRef.current = position;
    dragLastValidProviderIdRef.current = providerId;
    dragLastValidProviderPositionRef.current = position;
    setDragOverProviderId(providerId);
    setDragOverProviderPosition(position);
  }, [config.providers, dragProviderId, reorderingProviderId]);

  const handleProviderDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>, providerId: string) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) return;
    if (dragOverProviderIdRef.current === providerId) {
      dragOverProviderIdRef.current = "";
      dragOverProviderPositionRef.current = "before";
      setDragOverProviderId("");
      setDragOverProviderPosition("before");
    }
  }, []);

  const handleProviderDragEnd = useCallback(() => {
    // 某些 Electron 场景只派发 dragend，不派发 drop；用最后一次有效目标完成排序。
    const sourceProviderId = dragProviderIdRef.current || dragProviderId;
    const targetProviderId = dragOverProviderIdRef.current || dragLastValidProviderIdRef.current;
    const position = dragOverProviderIdRef.current
      ? dragOverProviderPositionRef.current
      : dragLastValidProviderPositionRef.current;
    if (sourceProviderId && targetProviderId && !dragReorderCommittedRef.current) {
      void commitProviderReorder(sourceProviderId, targetProviderId, position);
    }
    clearProviderDragVisuals();
    // drop 可能紧随 dragend 到达，延后一拍清理来源；已提交时后续 drop 会被会话锁拦截。
    if (dragProviderCleanupTimerRef.current) clearTimeout(dragProviderCleanupTimerRef.current);
    dragProviderCleanupTimerRef.current = setTimeout(() => {
      dragProviderCleanupTimerRef.current = null;
      dragProviderIdRef.current = "";
      dragLastValidProviderIdRef.current = "";
      dragLastValidProviderPositionRef.current = "before";
    }, 0);
  }, [clearProviderDragVisuals, commitProviderReorder, dragProviderId]);

  const handleProviderDrop = useCallback(async (event: ReactDragEvent<HTMLDivElement>, targetProviderId: string) => {
    event.preventDefault();
    const sourceProviderId = event.dataTransfer.getData("text/plain")
      || dragProviderIdRef.current
      || dragProviderId;
    const targetRect = event.currentTarget.getBoundingClientRect();
    const dropPosition = event.clientY >= targetRect.top + targetRect.height / 2 ? "after" : "before";
    await commitProviderReorder(sourceProviderId, targetProviderId, dropPosition);
    clearProviderDragVisuals();
    if (dragProviderCleanupTimerRef.current) {
      clearTimeout(dragProviderCleanupTimerRef.current);
      dragProviderCleanupTimerRef.current = null;
    }
    dragProviderIdRef.current = "";
    dragOverProviderIdRef.current = "";
    dragOverProviderPositionRef.current = "before";
    dragLastValidProviderIdRef.current = "";
    dragLastValidProviderPositionRef.current = "before";
  }, [clearProviderDragVisuals, commitProviderReorder, dragProviderId]);

  const handleCopyApiKey = useCallback(async () => {
    const apiKey = draft?.apiKey || "";
    if (!apiKey) return;
    try {
      await navigator.clipboard.writeText(apiKey);
      setApiKeyCopied(true);
      if (apiKeyCopyTimer.current) clearTimeout(apiKeyCopyTimer.current);
      apiKeyCopyTimer.current = setTimeout(() => setApiKeyCopied(false), 1200);
    } catch (error) {
      setStatus({ type: "error", text: error instanceof Error ? error.message : "复制 sk-key 失败" });
    }
  }, [draft?.apiKey]);

  return createPortal(
    <div
      className="settings-modal-overlay agent-config-modal-overlay"
      onMouseDown={(event) => {
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="settings-modal agent-config-modal" onMouseDown={(event) => event.stopPropagation()}>
        <div className="settings-modal-header agent-config-header">
          <div className="agent-config-header-main">
            <div className="agent-config-title-row">
              <h3>{getAgentName(agentId)} 配置</h3>
              <span
                className="agent-config-subtitle"
                title={providerConfiguration?.pathLabel || undefined}
              >
                {providerConfiguration?.pathLabel || "Agent provider config"}
              </span>
            </div>
            <div className="agent-config-tabbar">
              <div className="agent-config-tabs" role="tablist" aria-label="Agent 配置切换">
                {configurableAgentList.map((agent) => {
                  const active = agent.id === agentId;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`agent-config-tab ${active ? "active" : ""}`}
                      onClick={() => changeAgent(agent.id)}
                    >
                      {agent.name}
                    </button>
                  );
                })}
              </div>
              <AgentConfigIO onImported={handleProvidersImported} />
            </div>
          </div>
          <button type="button" className="settings-modal-close" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="settings-modal-content agent-config-content">
          <div className="agent-config-toolbar">
            <span>{providerConfiguration?.hint || ""}</span>
            <div className="agent-config-toolbar-actions">
              {backendModelVisibility?.userConfigurable && (
                <label
                  className="agent-config-model-visibility"
                  title={backendModelVisibility.description}
                >
                  <span>{backendModelVisibility.label}</span>
                  <input
                    type="checkbox"
                    checked={backendModelsVisible}
                    disabled={loading || savingModelVisibility}
                    onChange={(event) => void handleBackendModelsVisibleChange(event.target.checked)}
                  />
                </label>
              )}
              {supportsSubagentConfiguration && (
                <button
                  type="button"
                  className="btn-action"
                  onClick={() => setSubagentModalOpen(true)}
                  disabled={loading}
                >
                  <Bot size={13} />
                  SubAgent
                </button>
              )}
              {/* 工具接入方式（codemode / tool_search）由 Hpp 按 MCP 开关自动决定，不暴露给用户。 */}
              {builtinExtensionOptions.some((option) => option.id === "mcp") && (
                <button
                  type="button"
                  className="btn-action agent-config-mcp-button"
                  onClick={() => setMcpModalOpen(true)}
                  disabled={loading || savingBuiltinExtensions}
                  title="读取 ~/.pi/agent/mcp.json 里的服务器并接入其工具"
                >
                  <Server size={13} />
                  MCP
                  {builtinExtensionsEnabled.includes("mcp") && <span className="agent-config-mcp-dot" />}
                </button>
              )}
              {/* 额度与签到记录在 WorkBuddy 控制台：CLI 侧没有查询接口。 */}
              {supportsProviderLogin && (
                <a
                  className="btn-action agent-config-console-link"
                  href="https://www.workbuddy.cn/profile/plans-usage"
                  target="_blank"
                  rel="noreferrer"
                  title="在系统浏览器打开 WorkBuddy 控制台，查看剩余额度与每日积分"
                >
                  <ExternalLink size={13} />
                  控制台 / 积分
                </a>
              )}
              <button type="button" className="btn-action" onClick={handleReload} disabled={reloading}>                <RefreshCw size={13} />
                {reloading ? "重载中..." : "重新载入当前配置"}
              </button>
            </div>
          </div>

          {!configurable ? (
            <div className="agent-config-empty">
              当前 Agent 暂不支持自定义渠道配置。
            </div>
          ) : loading ? (
            <div className="agent-config-empty">读取配置中...</div>
          ) : (
            <div className="agent-config-grid">
              <aside className="agent-config-provider-list">
                <div className="agent-config-pane-title">
                  <span className="agent-config-section-title">渠道</span>
                  <span className="agent-config-count">{config.providers.length}</span>
                </div>
                <div
                  ref={providerScrollRef}
                  className="agent-config-provider-scroll persistent-scroll"
                  onDragOver={(event) => {
                    if (dragProviderId) updateProviderAutoScroll(event.clientY);
                  }}
                  onDrop={stopProviderAutoScroll}
                >
                  {config.providers.length === 0 && (
                    <div className="agent-config-empty compact">暂无渠道</div>
                  )}
                  {config.providers.map((provider) => {
                    const active = usesActivation && provider.providerId === config.activeProviderId;
                    const selected = provider.providerId === selectedProviderId;
                    const activating = activatingProviderId === provider.providerId;
                    const dragging = dragProviderId === provider.providerId;
                    const dropTarget = dragOverProviderId === provider.providerId;
                    const reordering = reorderingProviderId === provider.providerId;
                    const title = provider.displayName || provider.providerId;
                    const initial = title.trim().slice(0, 1).toUpperCase() || "C";
                    return (
                      <div
                        key={provider.providerId}
                        ref={(element) => {
                          providerItemRefs.current[provider.providerId] = element;
                        }}
                        className={`agent-config-provider-item ${selected ? "selected" : ""} ${active ? "active" : ""} ${dragging ? "dragging" : ""} ${dropTarget ? `drop-target ${dragOverProviderPosition}` : ""} ${reordering ? "reordering" : ""}`}
                        draggable={config.providers.length > 1 && !reorderingProviderId}
                        onDragStart={(event) => handleProviderDragStart(event, provider.providerId)}
                        onDragOver={(event) => handleProviderDragOver(event, provider.providerId)}
                        onDragLeave={(event) => handleProviderDragLeave(event, provider.providerId)}
                        onDrop={(event) => void handleProviderDrop(event, provider.providerId)}
                        onDragEnd={handleProviderDragEnd}
                        onClick={() => handleSelectProvider(provider)}
                      >
                        <span className="agent-config-provider-drag" title="拖动调整渠道顺序" aria-hidden="true">
                          <GripVertical size={14} />
                        </span>
                        <div className="agent-config-provider-avatar">{initial}</div>
                        <div className="agent-config-provider-main">
                          <div className="agent-config-provider-title-line">
                            <span className="agent-config-provider-name">{title}</span>
                            {active && <CheckCircle2 size={13} className="agent-config-provider-check" />}
                          </div>
                          <span className="agent-config-provider-url">{provider.baseUrl || "未配置 URL"}</span>
                          <span className="agent-config-provider-id">
                            {provider.providerId} · {provider.models.length} 个模型
                          </span>
                        </div>
                        {usesActivation && (
                          <div className="agent-config-provider-actions">
                            {active ? (
                              <span className="agent-config-active-badge">当前</span>
                            ) : (
                              <button
                                type="button"
                                className="btn-action agent-config-mini-btn"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void handleActivate(provider.providerId);
                                }}
                                disabled={!!activatingProviderId || !!reorderingProviderId}
                              >
                                {activating ? "启用中..." : "启用"}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="agent-config-provider-footer">
                  <button type="button" className="filter-add-btn agent-config-add-provider" onClick={handleAddProvider} disabled={!!reorderingProviderId}>
                    <Plus size={13} />
                    新增渠道
                  </button>
                  {supportsProviderLogin && (
                    <button
                      type="button"
                      className="btn-action agent-config-login-provider"
                      onClick={() => void handleLoginAccount()}
                      disabled={providerLogin.running || !!reorderingProviderId}
                      title="把系统里已登录（WorkBuddy / codebuddy CLI）的账号导入成渠道，不用重新授权"
                    >
                      {providerLogin.running
                        ? <Loader2 size={13} className="agent-config-spin" />
                        : <LogIn size={13} />}
                      {providerLogin.running ? "处理中…" : "导入已登录账号"}
                    </button>
                  )}
                  {supportsProviderLogin && (
                    <button
                      type="button"
                      className="btn-action agent-config-login-provider"
                      onClick={() => void handleLoginAccount({ newAccount: true })}
                      disabled={providerLogin.running || !!reorderingProviderId}
                      title="在独立目录登录另一个账号，和已导入的账号并存、可随时切换"
                    >
                      <Plus size={13} />
                      登录新账号
                    </button>
                  )}
                </div>
                {providerLogin.hint && (
                  <div className="agent-config-login-hint">{providerLogin.hint}</div>
                )}
              </aside>

              <section className="agent-config-form">
                {!selectedSavedProvider ? (
                  <div className="agent-config-empty">选择左侧渠道，或新增一个渠道</div>
                ) : (
                  <>
                    <div className="agent-config-form-header">
                      <div className="agent-config-pane-title">
                        <span className="agent-config-section-title">
                          {selectedSavedProvider.displayName || selectedSavedProvider.providerId}
                        </span>
                        <span className="agent-config-form-caption">{selectedSavedProvider.providerId}</span>
                      </div>
                      <div className="agent-config-form-actions">
                        {supportsProviderCheckin && !String(selectedSavedProvider.apiKey || "").trim() && (
                          <button
                            ref={checkinButtonRef}
                            type="button"
                            className={`btn-action agent-config-checkin-btn ${checkinMenu ? "open" : ""}`}
                            onClick={toggleCheckinMenu}
                            title="签到领积分（每天可领一次）"
                          >
                            <CalendarCheck size={13} />
                            签到
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-action"
                          onClick={() => handleEditProvider(selectedSavedProvider)}
                        >
                          <Pencil size={13} />
                          编辑
                        </button>
                        <button
                          type="button"
                          className="btn-action"
                          onClick={() => handleOpenProviderCopy(selectedSavedProvider)}
                        >
                          <Copy size={13} />
                          复制
                        </button>
                        <button
                          type="button"
                          className="btn-action agent-config-danger-btn"
                          onClick={() => {
                            setDeleteError("");
                            setDeleteConfirmProvider(cloneProvider(selectedSavedProvider));
                          }}
                          disabled={!!deletingProviderId || !!reorderingProviderId || (usesActivation && selectedSavedProvider.providerId === config.activeProviderId)}
                          title={usesActivation && selectedSavedProvider.providerId === config.activeProviderId ? "请先启用其它渠道再删除当前渠道" : undefined}
                        >
                          <Trash2 size={13} />
                          {deletingProviderId ? "删除中..." : "删除"}
                        </button>
                      </div>
                    </div>

                    <div className="agent-config-summary">
                      <div className="agent-config-summary-row">
                        <span>渠道名</span>
                        <strong>{selectedSavedProvider.displayName || selectedSavedProvider.providerId}</strong>
                      </div>
                      <div className="agent-config-summary-row">
                        <span>渠道 URL</span>
                        <strong>{selectedSavedProvider.baseUrl || "未配置"}</strong>
                      </div>
                      <div className="agent-config-summary-row">
                        <span>Endpoint</span>
                        <strong>{providerConfiguration ? getEndpointLabel(providerConfiguration, selectedSavedProvider.endpoint) : selectedSavedProvider.endpoint}</strong>
                      </div>
                      {authModeOptions.length > 1 && (
                        <div className="agent-config-summary-row">
                          <span>鉴权方式</span>
                          <strong>{authModeOptions.find((option) => option.id === selectedSavedProvider.authMode)?.label || selectedSavedProvider.authMode}</strong>
                        </div>
                      )}
                    </div>

                    <div className="agent-config-summary-models">
                      <div className="agent-config-pane-title">
                        <span className="agent-config-section-title">模型</span>
                        <span className="agent-config-count">{selectedSavedProvider.models.length}</span>
                      </div>
                      <div className="agent-config-summary-model-list">
                        {selectedSavedProvider.models.length === 0 ? (
                          <div className="agent-config-empty compact">暂无模型</div>
                        ) : (
                          selectedSavedProvider.models.map((model) => (
                            <div key={model.id} className="agent-config-summary-model">
                              <span>{model.name || model.id}</span>
                              <code>{model.id}</code>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                    {usesActivation && (
                      <button
                        type="button"
                        className="filter-add-btn agent-config-activate-wide"
                        onClick={() => void handleActivate(selectedSavedProvider.providerId)}
                        disabled={!!activatingProviderId || !!reorderingProviderId}
                      >
                        <Zap size={13} />
                        {activatingProviderId
                          ? "启用中..."
                          : selectedSavedProvider.providerId === config.activeProviderId
                            ? "重新应用当前渠道并重载"
                            : "启用此渠道并重载"}
                      </button>
                    )}
                  </>
                )}
              </section>
            </div>
          )}

          {status && (
            <div className={`status-message ${status.type}`}>
              {status.text}
            </div>
          )}
        </div>
      </div>
      {editorOpen && draft && (
        <div
          className="settings-modal-overlay agent-provider-editor-overlay"
          onMouseDown={(event) => {
            event.stopPropagation();
            closeProviderEditor();
          }}
        >
          <div className="settings-modal agent-provider-editor-modal" onMouseDown={(event) => event.stopPropagation()}>
            <div className="settings-modal-header">
              <div>
                <h3>{editorOriginalProviderId ? "编辑渠道" : "新增渠道"}</h3>
                <div className="agent-config-subtitle">{draft.providerId || "new-provider"}</div>
              </div>
              <div className="agent-config-form-actions">
                {providerDirty && <span className="agent-config-dirty-hint">未保存</span>}
                <button
                  type="button"
                  className="filter-add-btn"
                  onClick={() => void handleSaveProvider()}
                  disabled={savingProvider || !canSaveProviderDraft}
                  title="保存渠道（Ctrl+S）"
                >
                  {savingProvider
                    ? <Loader2 size={13} className="agent-config-spin" />
                    : <Save size={13} />}
                  {savingProvider ? "保存中..." : "保存"}
                </button>
                <button
                  type="button"
                  className="settings-modal-close"
                  onClick={closeProviderEditor}
                  aria-label="关闭"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="settings-modal-content agent-provider-editor-content">
              <div className="agent-config-fields">
                <div className="agent-config-group-title">连接信息</div>
                <label>
                  <span>渠道 ID</span>
                  <input
                    value={draft.providerId}
                    onChange={(event) => updateDraft({ providerId: event.target.value })}
                    className="input-field"
                    placeholder="my-provider"
                  />
                </label>
                <label>
                  <span>渠道名</span>
                  <input
                    value={draft.displayName}
                    onChange={(event) => updateDraft({ displayName: event.target.value })}
                    className="input-field"
                    placeholder="My Provider"
                  />
                </label>
                <label>
                  <span>渠道 URL</span>
                  <input
                    value={draft.baseUrl}
                    onChange={(event) => updateDraft({ baseUrl: event.target.value })}
                    className="input-field"
                    placeholder={draft.endpoint === "anthropic-messages"
                      ? "https://api.anthropic.com"
                      : "https://api.example.com/v1"}
                  />
                </label>
                <label>
                  <span>Endpoint</span>
                  <select
                    value={draft.endpoint}
                    onChange={(event) => updateDraft({ endpoint: event.target.value as AgentProviderEndpoint })}
                    className="input-field"
                  >
                    {endpointOptions.map((option) => (
                      <option key={option.id} value={option.id}>{option.label}</option>
                    ))}
                  </select>
                </label>
                {authModeOptions.length > 1 && (
                  <label>
                    <span>鉴权方式</span>
                    <select
                      value={draft.authMode}
                      onChange={(event) => updateDraft({ authMode: event.target.value as AgentProviderConfig["authMode"] })}
                      className="input-field"
                    >
                      {authModeOptions.map((option) => (
                        <option key={option.id} value={option.id}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="agent-config-field-wide">
                  <span>
                    sk-key
                    {supportsProviderLogin && (
                      <span className="agent-config-field-hint">（该 Agent 用 CLI 登录态，可留空）</span>
                    )}
                  </span>
                  <div className="agent-config-secret-input">
                    <input
                      value={draft.apiKey}
                      onChange={(event) => {
                        updateDraft({ apiKey: event.target.value });
                        setApiKeyCopied(false);
                      }}
                      className="input-field"
                      placeholder="sk-..."
                      type={apiKeyVisible ? "text" : "password"}
                    />
                    <button
                      type="button"
                      className="btn-icon agent-config-secret-btn"
                      onClick={() => setApiKeyVisible((visible) => !visible)}
                      title={apiKeyVisible ? "隐藏 sk-key" : "显示 sk-key"}
                      aria-label={apiKeyVisible ? "隐藏 sk-key" : "显示 sk-key"}
                    >
                      {apiKeyVisible ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                    <button
                      type="button"
                      className={`btn-icon agent-config-secret-btn ${apiKeyCopied ? "copied" : ""}`}
                      onClick={() => void handleCopyApiKey()}
                      disabled={!draft.apiKey}
                      title="复制 sk-key"
                      aria-label="复制 sk-key"
                    >
                      {apiKeyCopied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                    </button>
                  </div>
                </label>
              </div>

              <div className={`agent-config-models-panel ${supportsModelEndpoints ? "with-model-endpoints" : ""}`}>
                {/* 操作按钮不在列表里：列标题行只放列名，避免按钮夹在「显示名」和「端点」中间。 */}
                <div className="agent-config-models-toolbar">
                  <span className="agent-config-section-title">模型</span>
                  <span className="agent-config-models-count">{draft.models.length}</span>
                  <div className="agent-config-model-actions">
                    {/* CodeBuddy 端点不是 OpenAI 兼容协议：模型由插件从 CLI 目录同步，不能「获取模型」。 */}
                    {!supportsProviderLogin && (
                      <button
                        type="button"
                        className="btn-action agent-config-mini-btn"
                        onClick={() => void handleFetchModels()}
                        disabled={fetchingModels || !draft.baseUrl.trim()}
                      >
                        {fetchingModels ? <Loader2 size={13} className="agent-config-spin" /> : <RefreshCw size={13} />}
                        {fetchingModels ? "获取中..." : "获取模型"}
                      </button>
                    )}
                    <button type="button" className="btn-action agent-config-mini-btn" onClick={addModel}>
                      <Plus size={13} />
                      添加模型
                    </button>
                  </div>
                </div>
                {supportsProviderLogin && (
                  <div className="agent-config-models-sync-hint">
                    模型列表已从 CodeBuddy CLI 同步（{draft.models.length} 个）；想刷新时重新点一次「登录账号」即可。
                  </div>
                )}
                <div className="agent-config-models-header">
                  <span />
                  <span className="agent-config-model-head-label">模型 ID</span>
                  <span className="agent-config-model-head-label">显示名</span>
                  {supportsModelEndpoints && (
                    <span className="agent-config-model-head-label agent-config-model-head-endpoint" title="单个模型可覆盖渠道端点">端点</span>
                  )}
                </div>
              {modelFetchError && <div className="status-message error agent-config-fetch-error">{modelFetchError}</div>}
              <div className="agent-config-model-list">
                {draft.models.map((model, index) => (
                  <div
                    key={index}
                    className={`agent-config-model-item ${dragModelIndex === index ? "dragging" : ""} ${dragOverModelIndex === index && dragModelIndex !== index ? `drop-${dragOverModelPosition}` : ""}`}
                    onDragOver={(event) => handleModelDragOver(event, index)}
                    onDrop={(event) => commitModelDrop(event, index)}
                  >
                  <div className={`agent-config-model-row ${model.isBuiltin ? "builtin" : "custom"}`}>
                    <span
                      className="agent-config-model-drag"
                      draggable
                      title="拖动调整模型顺序"
                      aria-label="拖动调整模型顺序"
                      onDragStart={(event) => handleModelDragStart(event, index)}
                      onDragEnd={handleModelDragEnd}
                    >
                      <GripVertical size={13} />
                    </span>
                    <input
                      value={model.id}
                      onChange={(event) => updateModel(index, { id: event.target.value })}
                      onBlur={() => runModelBuiltinLookup(index, model.id)}
                      className="input-field"
                      placeholder="model-id"
                    />
                    <input
                      value={model.name}
                      onChange={(event) => updateModel(index, { name: event.target.value })}
                      className="input-field agent-config-model-display-name"
                      placeholder="显示名（默认同 ID）"
                    />
                    {!model.isBuiltin ? (
                      <div className="agent-config-model-checks">
                        <label className="agent-config-check">
                          <input
                            type="checkbox"
                            checked={model.imageInput}
                            onChange={(event) => updateModel(index, { imageInput: event.target.checked })}
                          />
                          图片
                        </label>
                        <label className="agent-config-thinking-levels">
                          <span>思考档位</span>
                          <ThinkingLevelsMultiSelect
                            levels={model.supportedThinkingLevels}
                            onChange={(supportedThinkingLevels) => updateModel(index, {
                              supportedThinkingLevels,
                              reasoning: getConfiguredThinkingLevels(supportedThinkingLevels).length > 0,
                            })}
                          />
                        </label>
                      </div>
                    ) : null}
                    {supportsModelEndpoints && (
                      <select
                        value={model.endpoint || ""}
                        onChange={(event) => {
                          const endpoint = event.target.value as AgentProviderEndpoint | "";
                          updateModel(index, {
                            endpoint: endpoint || undefined,
                            // 回到“继承渠道”时把模型 URL 一起清掉，避免留下一条改不掉的隐藏覆盖。
                            ...(endpoint ? {} : { baseUrl: undefined }),
                          });
                        }}
                        className={`input-field agent-config-model-endpoint ${model.endpoint ? "overridden" : ""}`}
                        title={model.endpoint
                          ? `模型端点：${describeEndpoint(providerConfiguration, model.endpoint)}`
                          : `继承渠道端点：${describeEndpoint(providerConfiguration, draft.endpoint)}`}
                      >
                        <option value="">继承渠道</option>
                        {endpointOptions.map((option) => (
                          <option key={option.id} value={option.id} title={option.label}>
                            {shortEndpointLabel(option.label)}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      className="btn-icon btn-delete"
                      onClick={() => removeModel(index)}
                      disabled={draft.models.length <= 1}
                      title="删除模型"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  {supportsModelEndpoints && model.endpoint && (
                    <div className="agent-config-model-endpoint-row">
                      <span>模型 URL</span>
                      <input
                        value={model.baseUrl || ""}
                        onChange={(event) => updateModel(index, { baseUrl: event.target.value })}
                        className="input-field"
                        placeholder={`留空沿用渠道 URL${draft.baseUrl.trim() ? `（${draft.baseUrl.trim()}）` : ""}`}
                      />
                      <button
                        type="button"
                        className="agent-config-endpoint-reset"
                        onClick={() => updateModel(index, { endpoint: undefined, baseUrl: undefined })}
                      >
                        还原
                      </button>
                    </div>
                  )}
                  </div>
                ))}
              </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {modelPickerOpen && draft && (
        <div
          className="settings-modal-overlay agent-model-picker-overlay"
          onMouseDown={(event) => {
            event.stopPropagation();
            setModelPickerOpen(false);
          }}
        >
          <div className="settings-modal agent-model-picker-modal" onMouseDown={(event) => event.stopPropagation()}>
            <div className="settings-modal-header">
              <div>
                <h3>选择模型</h3>
                <div className="agent-config-subtitle">{draft.displayName || draft.providerId} · {remoteModels.length} 个模型</div>
              </div>
              <button
                type="button"
                className="settings-modal-close"
                onClick={() => setModelPickerOpen(false)}
                aria-label="关闭"
              >
                <X size={18} />
              </button>
            </div>
            <div className="settings-modal-content agent-model-picker-content">
              <div className="agent-model-picker-search">
                <Search size={14} />
                <input
                  value={modelSearch}
                  onChange={(event) => setModelSearch(event.target.value)}
                  className="input-field"
                  placeholder="搜索模型 ID 或名称"
                  autoFocus
                />
              </div>
              <div className="agent-model-picker-toolbar">
                <span>已选择 {selectedRemoteModelIds.size} 个</span>
                <button
                  type="button"
                  className="btn-action agent-config-mini-btn"
                  onClick={toggleAllFilteredModels}
                  disabled={selectableFilteredModelIds.length === 0}
                >
                  {allFilteredModelsSelected ? "清空结果" : "全选结果"}
                </button>
              </div>
              <div className="agent-model-picker-list">
                {filteredRemoteModels.length === 0 ? (
                  <div className="agent-config-empty">没有匹配的模型</div>
                ) : filteredRemoteModels.map((model) => {
                  const configured = configuredModelIds.has(model.id);
                  return (
                    <label key={model.id} className={`agent-model-picker-row ${configured ? "configured" : ""}`}>
                      <input
                        type="checkbox"
                        checked={configured || selectedRemoteModelIds.has(model.id)}
                        onChange={() => toggleRemoteModel(model.id)}
                        disabled={configured}
                      />
                      <span className="agent-model-picker-name">{model.name}</span>
                      <code>{model.id}</code>
                      {model.endpoint && (
                        <span className="agent-model-picker-badge endpoint" title={model.baseUrl || undefined}>
                          {describeEndpoint(providerConfiguration, model.endpoint)}
                        </span>
                      )}
                      {configured && <span className="agent-model-picker-badge">已添加</span>}
                    </label>
                  );
                })}
              </div>
            </div>
            <div className="agent-model-picker-footer">
              <button type="button" className="btn-action" onClick={() => setModelPickerOpen(false)}>取消</button>
              <button
                type="button"
                className="filter-add-btn"
                onClick={addSelectedRemoteModels}
                disabled={selectedRemoteModelIds.size === 0}
              >
                <Plus size={13} />
                添加已选（{selectedRemoteModelIds.size}）
              </button>
            </div>
          </div>
        </div>
      )}
      {copySourceProvider && (
        <div
          className="settings-modal-overlay agent-provider-copy-overlay"
          onMouseDown={() => {
            if (!copyingTargetAgentId) setCopySourceProvider(null);
          }}
        >
          <div className="settings-modal agent-provider-copy-modal" onMouseDown={(event) => event.stopPropagation()}>
            <div className="settings-modal-header">
              <div>
                <h3>复制渠道到 Agent</h3>
                <div className="agent-config-subtitle">{copySourceProvider.displayName || copySourceProvider.providerId}</div>
              </div>
              <button
                type="button"
                className="settings-modal-close"
                onClick={() => setCopySourceProvider(null)}
                disabled={!!copyingTargetAgentId}
                aria-label="关闭"
              >
                <X size={18} />
              </button>
            </div>
            <div className="settings-modal-content agent-provider-copy-content">
              <div className="agent-provider-copy-source">
                <span>来源</span>
                <strong>{getAgentName(agentId)}</strong>
                <code>{copySourceProvider.providerId}</code>
              </div>
              <div className="agent-provider-copy-list">
                {providerCopyTargets.length === 0 ? (
                  <div className="agent-config-empty">没有可用的复制目标</div>
                ) : providerCopyTargets.map(({ agent, configuration, endpoint }) => {
                  const endpointSwitched = !!endpoint && endpoint !== copySourceProvider.endpoint;
                  const endpointLabel = endpoint
                    ? configuration?.endpoints.find((option) => option.id === endpoint)?.label || endpoint
                    : `不支持 ${copySourceProvider.endpoint}`;
                  const copying = copyingTargetAgentId === agent.id;
                  const isCurrentAgent = agent.id === agentId;
                  return (
                    <div key={agent.id} className={`agent-provider-copy-row ${endpoint ? "" : "incompatible"}`}>
                      <div className="agent-provider-copy-avatar">{(agent.shortName || agent.name || agent.id).slice(0, 2).toUpperCase()}</div>
                      <div className="agent-provider-copy-main">
                        <div className="agent-provider-copy-title">
                          <strong>{agent.name}</strong>
                          {isCurrentAgent && <span className="agent-provider-copy-current">当前</span>}
                        </div>
                        <span>{endpointLabel}{endpointSwitched ? "（自动切换）" : ""}</span>
                      </div>
                      <button
                        type="button"
                        className="btn-action agent-provider-copy-btn"
                        onClick={() => void handleCopyToAgent(agent.id)}
                        disabled={!endpoint || !!copyingTargetAgentId}
                      >
                        {copying ? <Loader2 size={13} className="agent-config-spin" /> : <CopyPlus size={13} />}
                        {copying ? "复制中..." : isCurrentAgent ? "复制到当前" : "复制"}
                      </button>
                    </div>
                  );
                })}
              </div>
              {copyProviderError && <div className="status-message error agent-provider-copy-error">{copyProviderError}</div>}
            </div>
          </div>
        </div>
      )}
      {subagentModalOpen && subagentCapabilities && subagentCapabilities !== "none" && (
        <AgentSubagentModal
          agentId={agentId}
          agentName={activeAgent?.name || getAgentName(agentId)}
          capabilities={subagentCapabilities}
          modelOptions={providerModelOptions}
          onClose={() => setSubagentModalOpen(false)}
        />
      )}
      {mcpModalOpen && (
        <AgentMcpModal
          agentName={activeAgent?.name || getAgentName(agentId)}
          enabled={builtinExtensionsEnabled.includes("mcp")}
          onEnabledChange={async (next) => { await handleBuiltinExtensionToggle("mcp", next); }}
          projects={mcpEditableProjects}
          onClose={() => setMcpModalOpen(false)}
        />
      )}
      {deleteConfirmProvider && (
        <div className="settings-modal-overlay agent-provider-delete-overlay" onMouseDown={closeDeleteConfirm}>
          <div className="settings-modal agent-remove-confirm-modal" onMouseDown={(event) => event.stopPropagation()}>
            <div className="settings-modal-header">
              <div>
                <h3>删除渠道</h3>
                <div className="agent-config-subtitle">{deleteConfirmProvider.providerId}</div>
              </div>
              <button
                type="button"
                className="settings-modal-close"
                onClick={closeDeleteConfirm}
                disabled={!!deletingProviderId}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>
            <div className="settings-modal-content agent-remove-confirm-content">
              <p>确定删除渠道“{deleteConfirmProvider.displayName || deleteConfirmProvider.providerId}”吗？</p>
              <div className="agent-provider-delete-target">
                <span>渠道 ID</span>
                <code>{deleteConfirmProvider.providerId}</code>
              </div>
              {deleteError && <div className="status-message error agent-provider-delete-error">{deleteError}</div>}
              <div className="agent-remove-confirm-actions">
                <button type="button" className="btn-action" onClick={closeDeleteConfirm} disabled={!!deletingProviderId}>
                  取消
                </button>
                <button
                  type="button"
                  className="filter-add-btn"
                  onClick={() => void handleDelete(deleteConfirmProvider.providerId)}
                  disabled={!!deletingProviderId}
                >
                  <Trash2 size={13} />
                  {deletingProviderId ? "删除中..." : "确认删除"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {checkinMenu && supportsProviderCheckin && (
        <div
          id="agent-config-checkin-menu"
          className="agent-config-checkin-popover"
          style={{ top: checkinMenu.top, left: checkinMenu.left }}
          // 弹层挂在遮罩内部：不吞掉 mousedown 的话会冒泡到遮罩的「点空白关闭」。
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="agent-config-checkin-popover-head">
            <span>签到领积分</span>
            <span className="agent-config-checkin-popover-sub">
              {selectedSavedProvider?.displayName || selectedSavedProvider?.providerId}
            </span>
          </div>
          <button
            type="button"
            className={`btn-action agent-config-checkin-now ${checkinDone ? "done" : ""}`}
            onClick={() => void handleClaimCredit()}
            disabled={checkin.running || checkinDone || !selectedSavedProvider}
          >
            {checkin.running
              ? <Loader2 size={13} className="agent-config-spin" />
              : checkinDone ? <CheckCircle2 size={13} /> : <Zap size={13} />}
            {checkin.running ? "领取中…" : checkinDone ? "已签到" : "立即领取"}
          </button>
          {checkinForSelectedProvider && checkin.text && (
            <div className="agent-config-checkin-popover-hint">{checkin.text}</div>
          )}
          <label className="agent-config-checkin-popover-row">
            <input
              type="checkbox"
              checked={checkinSettings.enabled}
              onChange={(event) => void saveCheckinSettings({ enabled: event.target.checked })}
            />
            <span>每天自动领取</span>
            <input
              type="time"
              className="input-field agent-config-checkin-time"
              value={checkinSettings.time}
              disabled={!checkinSettings.enabled}
              onChange={(event) => void saveCheckinSettings({ time: event.target.value })}
            />
          </label>
          {checkinSettings.lastRunDate && (
            <div className="agent-config-checkin-popover-hint">
              上次 {checkinSettings.lastRunDate}
              {checkinSettings.lastResults?.filter((item) => item.state === "signed").length
                ? `（已领 ${checkinSettings.lastResults
                    .filter((item) => item.state === "signed")
                    .map((item) => `${item.displayName || item.providerId} +${item.credit ?? "?"}`)
                    .join("、")}）`
                : ""}
            </div>
          )}
        </div>
      )}

    </div>,
    document.body,
  );
}
