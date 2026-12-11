import {
  memo,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  type RefObject,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type UIEvent as ReactUIEvent,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { ArrowRightLeft, Check, ChevronDown, ChevronLeft, Copy, CornerDownRight, FileText, Folder, GitBranch, GripVertical, Image as ImageIcon, ImagePlus, Link2, ListCollapse, MessageCircle, Pencil, Plus, RefreshCw, RotateCcw, Trash2, Undo2, WandSparkles, X } from "lucide-react";
import {
  useChatStore,
  type AgentProcess,
  type AgentProcessStep,
  type ChatDraft,
  type ChatMessage,
  type ModelInfo,
  type QueuedMessage,
  type PendingFile,
  type PendingImage,
  type PendingPathAttachment,
  type PendingVideo,
  type QueuedMessageEditableDraft,
  EMPTY_CHAT_DRAFT,
  cloneChatDraft,
  isUserSpeechMessage,
} from "@/stores/chat-store";
import { useProjectStore, type AgentStatus, type Project, type ProjectSession, type SessionReference } from "@/stores/project-store";
import { BrailleSpinner } from "@/components/shared/BrailleSpinner";
import { useAppStore } from "@/stores/app-store";
import { AGENT_SETTINGS_UPDATED_EVENT, GENERAL_SETTINGS_UPDATED_EVENT } from "@/lib/app-events";
import { getAgentName, getAgentPlanModeTooltip, supportsAgentActions, supportsGuidance, supportsPermissionModes } from "@/lib/agents";
import { getModelSwitchToastText, showFloatingToastMessage } from "@/lib/floating-toast";
import { buildSessionHandoff } from "../../../shared/session-handoff";
import type { SessionWorkspace } from "../../../shared/session-workspace";
import { renderSessionHandoffFromBody } from "../../../shared/session-summary";
import { showAppAlert } from "@/lib/app-dialog";
import {
  createSessionReferenceSnapshot,
  getSessionHeaderTitle,
  getSessionReferenceTitle,
} from "@/lib/session-references";
import { PATH_ATTACHMENT_DRAG_MIME, type PathAttachmentDragData } from "@/lib/path-attachments";
import {
  getLocalMarkdownCodePath,
  getLocalMarkdownFilePath,
  resolveProjectFilePath,
} from "@/lib/project-file-path";
import { extractUserMessageAttachments } from "@shared/user-message-attachments";
import {
  ensureSessionMessagesLoaded,
  getSessionContextUsage,
  getSessionModel,
  loadOlderSessionMessages,
  SESSION_DATA_PURGED_EVENT,
} from "@/hooks/useDataPersistence";
import {
  SessionCommandCoordinator,
  type PreparedSessionMessage,
  type SendMessageResult,
} from "@/lib/session-command-coordinator";
import { useDragAutoScroll } from "@/hooks/useDragAutoScroll";
import { buildSessionMessagePayload } from "@/lib/session-message-payload";
import { MarkdownRenderer } from "@/components/shared/MarkdownRenderer";
import { AttachmentPreviewText } from "@/components/shared/AttachmentPreviewText";
import { getChatMessagePreviewText, getSessionPreviewLabel } from "@/lib/chat-message-preview";
import { partitionPastedFiles, readClipboardFiles } from "@/lib/paste-attachments";
import {
  OPEN_VIDEO_PREVIEW_EVENT,
  ensureLocalMediaBaseUrl,
  openVideoPreview,
  isVideoAttachment,
  toLocalMediaUrl,
} from "@/lib/media-preview";
import { ComposerMessageFlow } from "@/components/shared/ComposerMessageFlow";
import { UserMessageText } from "@/components/shared/UserMessageText";
import { planUserMessageCode } from "@/lib/user-message-code";
import { VideoThumbnail } from "@/components/shared/VideoThumbnail";
import { LazyFilePreview } from "@/components/shared/LazyFilePreview";
import { AgentConfigModal } from "@/components/sidebar/AgentConfigModal";
import { ProjectOpenMenu } from "@/components/sidebar/ProjectOpenMenu";
import { ContextUsageModal } from "./ContextUsageModal";
import { TokenUsageModal } from "./TokenUsageModal";
import { formatTokenCount } from "@/lib/token-usage-stats";
import { ChatComposer } from "./ChatComposer";
import { ChatSessionStatsItem } from "./ChatSessionStatsItem";
import { ChatTokenUsageItem } from "./ChatTokenUsageItem";
import { InlineComposerEditor, type InlineComposerEditorHandle } from "@/components/shared/InlineComposerEditor";
import { ChatToolbar } from "./ChatToolbar";
import { ConfirmationPanel } from "./ConfirmationPanel";
import { DiffBlock } from "./DiffBlock";
import { PermissionChoicePanel } from "./PermissionChoicePanel";
import { ProcessBlock } from "./ProcessBlock";
import { SubagentMonitor } from "./SubagentMonitor";
import { WorktreeControl } from "./WorktreeControl";
import { QuestionnairePanel } from "./QuestionnairePanel";
import { useChatScroll } from "./useChatScroll";
import { resolvePreviousUserTargetIndex } from "./previousUserTarget";
import { useAgentEvents } from "./useAgentEvents";
import { isSupportedImageAttachment, usePendingImages } from "./usePendingImages";
import {
  preparePendingQuestionContinuation,
  settleFailedPendingQuestionTurn,
  usePendingUIResponse,
  usePendingUIResponseActions,
  type PendingUIResponseValue,
} from "./usePendingUIResponse";
import { useRemoteBridge } from "@/hooks/useRemoteBridge";
import { useQuestionnaireResize } from "./useQuestionnaireResize";
import { useSessionModels } from "./useSessionModels";
import {
  useChatVirtualizer,
  useExposeChatVirtualizer,
  type ChatVirtualizerHandle,
  type ChatVirtualizerRef,
} from "./useChatVirtualizer";
import {
  activateSessionRuntimeTurn,
  asRecord,
  createSessionRuntime,
  getBooleanField,
  markSessionRuntimeTurnSettled,
  rememberSettledCompactionEvent,
  resetSessionRuntimeAfterTurn,
  type SessionRuntime,
} from "./agentEventUtils";
import {
  formatContextUsageDetail,
  getEffectiveThinkingLevelMode,
  getModelThinkingLevels,
  getOrderedModelProviders,
  getThinkingLevelLabel,
  includeCurrentModel,
  normalizeModelThinkingLevel,
  toContextUsagePrecision,
} from "@shared/models";
import { collectProcessDiffs, isChangeWithoutDiff } from "@shared/diff-summary";
import { MessageArtifacts } from "./MessageArtifacts";
import {
  DEFAULT_OUTPUT_DETAIL_LEVEL,
  formatChangedFilesSummary,
  normalizeOutputDetailLevel,
  shouldListChangedFiles,
  type OutputDetailLevel,
} from "@shared/output-detail";
import { areAssistantMessageActionsVisible, formatHistoryMessageTime, formatMessageActionTime } from "@shared/message-display";
import {
  getActiveAssistantTurnId,
  hasNativeMultiStepProcessPlan,
  isProcessViewRunning,
  type ProcessTerminalViewState,
} from "@shared/process-view";
import type { AgentActionInvocation } from "@shared/agent-actions";
import {
  normalizeAgentPermissionMode,
  type AgentPermissionMode,
} from "@shared/agent-permissions";
import {
  ComposerHistoryController,
  draftFromMessage,
  type LegacyReferenceResolver,
} from "@/lib/composer-history";
import { matchShortcut } from "@/lib/shortcuts";
import { COMPOSER_INSERT_EVENT, type ComposerInsertEventDetail } from "@/lib/composer-insert-event";
import { writeComposerClipboard } from "@/lib/composer-clipboard";
import {
  composerDocumentHasContent,
  createComposerDocument,
  getComposerFullText,
  getComposerImageNodes,
  getComposerVideoNodes,
  getComposerPlainText,
  truncateComposerDocumentLines,
  withoutComposerImages,
  withoutComposerVideos,
  type ComposerDocument,
  type ComposerNode,
} from "@shared/composer-document";
import "./ChatPanel.css";

const FilePreview = LazyFilePreview;
type MessageSessionReferencePayload = { sourceSessionId: string; sourceTitle: string };
type MessagePayload = PreparedSessionMessage;

const EMPTY_QUEUED_MESSAGES: QueuedMessage[] = [];
const EMPTY_SESSION_MESSAGES: ChatMessage[] = [];

/** 用户发言折叠后保留的行数，超过该行数时展示“显示更多”。 */
const COLLAPSED_USER_MESSAGE_LINES = 10;

const documentFromDraftParts = (draft: {
  text: string;
  pendingImages: PendingImage[];
  pendingFiles: PendingFile[];
  pendingPathAttachments: PendingPathAttachment[];
  sessionReferences: SessionReference[];
}): ComposerDocument => {
  const nodes: ComposerNode[] = [];
  const append = (node: ComposerNode) => {
    if (nodes.length > 0) nodes.push({ id: crypto.randomUUID(), type: "text", text: "\n" });
    nodes.push(node);
  };
  if (draft.text) nodes.push({ id: crypto.randomUUID(), type: "text", text: draft.text });
  draft.pendingFiles.forEach((file) => append({ ...file, type: "snippet" }));
  draft.pendingPathAttachments.forEach((attachment) => append({ ...attachment, type: "path" }));
  draft.sessionReferences.forEach((reference) => append({ id: crypto.randomUUID(), type: "session", reference: { ...reference } }));
  return createComposerDocument(nodes);
};

const isOpenQueueSession = (sessionId: string) => useProjectStore.getState().projects.some((project) =>
  project.sessions.some((session) => session.id === sessionId && !session.closed));

const copyMessageText = async (content: string) => {
  try {
    await navigator.clipboard.writeText(content);
    showFloatingToastMessage("已复制");
  } catch {
    showFloatingToastMessage("复制失败");
  }
};

/**
 * 复制用户发言气泡：纯文本照常写入系统剪贴板，同时把发送时的 composer 文档
 * （文本 + 代码片段 / 路径 / 会话引用 / 图片芯片）留作渲染进程内存副本并
 * 尝试写入自定义剪贴板格式；粘贴回输入框时原样还原这些芯片。
 */
const copyUserMessage = async (
  document: ComposerDocument | undefined,
  fallbackText: string,
) => {
  if (document && document.nodes.length > 0) {
    await writeComposerClipboard(document, fallbackText);
    showFloatingToastMessage("已复制");
    return;
  }
  await copyMessageText(fallbackText);
};

type SendPayloadNow = (
  targetSessionId: string,
  payload: MessagePayload,
  options?: {
    onSendFailure?: (error: string) => void;
    planModeEnabled?: boolean;
    permissionMode?: AgentPermissionMode;
    queueIfRunning?: boolean;
    clientMessageId?: string;
    queuePosition?: "front" | "back";
  }
) => Promise<SendMessageResult>;

type MessageQueueDispatcherProps = {
  sessionRuntimeRef: { current: Record<string, SessionRuntime> };
  sendPayloadNow: SendPayloadNow;
  /** 正在编辑的队列消息：编辑期间暂停派发该条消息，退出编辑后再发送。 */
  editingQueuedMessageId: string | null;
};

type QueuePanelProps = {
  items: QueuedMessage[];
  canGuide: boolean;
  currentSessionRunning: boolean;
  /** 收尾型压缩进行中（本轮对话已结束）：压缩期间无法再把队列消息作为引导注入。 */
  compactionBlocksGuidance: boolean;
  onGuide: (item: QueuedMessage) => void;
  /** 撤回一条还在等待注入的引导，队列项回到普通排队。 */
  onCancelGuidance: (item: QueuedMessage) => void;
  onEdit: (item: QueuedMessage) => void;
  onReorder: (itemId: string, toIndex: number) => void;
  onRemove: (itemId: string) => void;
};

const getQueuePreview = (item: QueuedMessage) => {
  const content = item.displayContent.trim();
  if (content) return <AttachmentPreviewText content={content} maxLength={120} />;
  if (item.sessionReferences?.length) return `[引用会话: ${item.sessionReferences.map((reference) => reference.sourceTitle).join(", ")}]`;
  if (item.messageImages?.length) return `[${item.messageImages.length} 张图片]`;
  if (item.action) return `${item.action.kind === "skill" ? "技能" : "命令"} · ${item.action.name}`;
  return "空消息";
};

function MessageQueuePanel({
  items,
  canGuide,
  currentSessionRunning,
  compactionBlocksGuidance,
  onGuide,
  onCancelGuidance,
  onEdit,
  onReorder,
  onRemove,
}: QueuePanelProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetIndex, setDropTargetIndex] = useState<number | null>(null);
  const [dropPosition, setDropPosition] = useState<"before" | "after">("before");
  const draggingIdRef = useRef<string | null>(null);
  const dropIndexRef = useRef<number | null>(null);
  const queueScrollRef = useRef<HTMLDivElement>(null);
  const { update: updateQueueAutoScroll, stop: stopQueueAutoScroll } = useDragAutoScroll(queueScrollRef);
  if (items.length === 0) return null;

  const finishDragging = () => {
    stopQueueAutoScroll();
    draggingIdRef.current = null;
    dropIndexRef.current = null;
    setDraggingId(null);
    setDropTargetIndex(null);
    setDropPosition("before");
  };

  const startDragging = (event: ReactPointerEvent<HTMLButtonElement>, item: QueuedMessage) => {
    if (item.status === "sending") return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingIdRef.current = item.id;
    dropIndexRef.current = null;
    setDraggingId(item.id);
    setDropTargetIndex(null);
    setDropPosition("before");
  };

  const moveDragging = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!draggingIdRef.current) return;
    event.preventDefault();
    updateQueueAutoScroll(event.clientY);
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-queue-id]");
    if (!target) return;
    const index = items.findIndex((item) => item.id === target.dataset.queueId);
    const sourceIndex = items.findIndex((item) => item.id === draggingIdRef.current);
    if (index < 0 || sourceIndex < 0) return;
    const rect = target.getBoundingClientRect();
    const insertAfter = event.clientY >= rect.top + rect.height / 2;
    const rawInsertIndex = index + (insertAfter ? 1 : 0);
    const nextIndex = sourceIndex < rawInsertIndex ? rawInsertIndex - 1 : rawInsertIndex;
    if (nextIndex === sourceIndex) {
      dropIndexRef.current = null;
      setDropTargetIndex(null);
      return;
    }
    dropIndexRef.current = nextIndex;
    setDropTargetIndex(index);
    setDropPosition(insertAfter ? "after" : "before");
  };

  const stopDragging = (event: ReactPointerEvent<HTMLButtonElement>, commit: boolean) => {
    const itemId = draggingIdRef.current;
    const targetIndex = dropIndexRef.current;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishDragging();
    if (commit && itemId && targetIndex !== null) onReorder(itemId, targetIndex);
  };

  return (
    <div className="chat-queue-panel">
      <div className="chat-queue-header">
        <span>发送队列</span>
        <span>{items.length}</span>
      </div>
      <div ref={queueScrollRef} className="chat-queue-list">
        {items.map((item, index) => (
          <div
            key={item.id}
            data-queue-id={item.id}
            className={`chat-queue-item ${item.status} ${draggingId === item.id ? "dragging" : ""} ${dropTargetIndex === index && draggingId !== item.id ? `drop-target ${dropPosition}` : ""}`}
          >
            <button
              type="button"
              className="chat-queue-drag"
              disabled={item.status === "sending"}
              title="拖动调整顺序"
              aria-label={`拖动第 ${index + 1} 条队列消息`}
              onPointerDown={(event) => startDragging(event, item)}
              onPointerMove={moveDragging}
              onPointerUp={(event) => stopDragging(event, true)}
              onPointerCancel={(event) => stopDragging(event, false)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                onReorder(item.id, index + (event.key === "ArrowUp" ? -1 : 1));
              }}
            >
              <GripVertical size={14} />
              <span>{index + 1}</span>
            </button>
            <div className="chat-queue-main">
              {item.action && (
                <div className="chat-action-badge">
                  {item.action.kind === "skill" ? "技能" : "命令"} · {item.action.name}
                </div>
              )}
              <div className="chat-queue-preview">{getQueuePreview(item)}</div>
              {item.error && <div className="chat-queue-error">{item.error}</div>}
            </div>
            <div className="chat-queue-controls">
              {item.status === "sending" && <span className="chat-queue-state">等待插入</span>}
              {item.status !== "sending" && (
                <button type="button" className="chat-queue-icon-btn" onClick={() => onEdit(item)} title="编辑">
                  <Pencil size={14} />
                </button>
              )}
              {canGuide && !compactionBlocksGuidance && !item.action && item.status === "sending" && (
                <button
                  type="button"
                  className="chat-queue-icon-btn"
                  onClick={() => onCancelGuidance(item)}
                  title="撤回这条插话，回到普通排队"
                  aria-label="撤回这条插话，回到普通排队"
                >
                  <Undo2 size={14} />
                </button>
              )}
              {canGuide && !compactionBlocksGuidance && !item.action && item.status !== "sending" && (
                <button
                  type="button"
                  className="chat-queue-action"
                  onClick={() => onGuide(item)}
                  disabled={!currentSessionRunning}
                  title={currentSessionRunning ? "插进当前回合，Agent 下一步前会看到" : "Agent 运行中才能插话"}
                >
                  <CornerDownRight size={14} />
                  <span>插话</span>
                </button>
              )}
              {item.status !== "sending" && (
                <button type="button" className="chat-queue-icon-btn" onClick={() => onRemove(item.id)} title="移除">
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

type QueueEditDialogProps = {
  item: QueuedMessage;
  project: Project;
  session: ProjectSession;
  onClose: () => void;
  onSave: (draft: QueuedMessageEditableDraft) => Promise<boolean>;
  onOpenImage: (src: string) => void;
};

const getQueuedImageMimeType = (src: string) =>
  /^data:([^;,]+)[;,]/.exec(src)?.[1] || "image/png";

const documentFromQueuedDraft = (draft: QueuedMessageEditableDraft): ComposerDocument => withoutComposerImages(draft.document || createComposerDocument([
  ...(draft.text ? [{ id: crypto.randomUUID(), type: "text" as const, text: draft.text }] : []),
  ...draft.pendingFiles.map((file) => ({ ...file, type: "snippet" as const })),
  ...draft.pendingPathAttachments.map((attachment) => ({ ...attachment, type: "path" as const })),
  ...draft.sessionReferences.map((reference) => ({ id: crypto.randomUUID(), type: "session" as const, reference: { ...reference } })),
 ]));

const queuedDraftWithDocument = (draft: QueuedMessageEditableDraft, document: ComposerDocument): QueuedMessageEditableDraft => {
  const images = [...draft.images];
  for (const image of getComposerImageNodes(document)) {
    if (!images.some((current) => current.id === image.id)) images.push(image);
  }
  const orderedDocument = withoutComposerImages(document);
  return ({
  ...draft,
  document: orderedDocument,
  text: getComposerPlainText(orderedDocument),
  images,
  pendingFiles: document.nodes.flatMap((node) => node.type === "snippet" ? [{
    id: node.id, fileName: node.fileName, filePath: node.filePath, startLine: node.startLine, endLine: node.endLine,
    ...(node.text !== undefined ? { text: node.text } : {}),
  }] : []),
  pendingPathAttachments: document.nodes.flatMap((node) => node.type === "path" ? [{ id: node.id, name: node.name, path: node.path, kind: node.kind }] : []),
  sessionReferences: document.nodes.flatMap((node): SessionReference[] => {
    if (node.type !== "session") return [];
    const reference = node.reference;
    if (!reference.sourceAgentId || !reference.sourceUpdatedAt || !reference.addedAt || reference.summary === undefined) return [];
    return [{ ...reference } as SessionReference];
  }),
  });
};

function QueueEditDialog({ item, project, session, onClose, onSave, onOpenImage }: QueueEditDialogProps) {
  const sessionMessages = useChatStore((state) => state.sessionMessages);
  const fallbackReferences = (item.sessionReferences || []).map((reference): SessionReference => {
    const source = project.sessions.find((candidate) => candidate.id === reference.sourceSessionId);
    return source
      ? createSessionReferenceSnapshot(source, sessionMessages[source.id] || [], project.name)
      : {
          sourceSessionId: reference.sourceSessionId,
          sourceAgentId: "",
          sourceTitle: reference.sourceTitle,
          sourceUpdatedAt: "",
          addedAt: new Date().toISOString(),
          summary: "",
        };
  });
  const initialDraft = item.editableDraft || {
    text: item.editableContent ?? item.displayContent,
    images: (item.messageImages || []).map((image) => ({ ...image, mimeType: getQueuedImageMimeType(image.src) })),
    pendingFiles: [],
    pendingPathAttachments: [],
    sessionReferences: fallbackReferences,
    action: item.action,
  };
  const [draft, setDraft] = useState<QueuedMessageEditableDraft>(() => queuedDraftWithDocument(
    initialDraft,
    item.composerDocument || documentFromQueuedDraft(initialDraft),
  ));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [referencePickerOpen, setReferencePickerOpen] = useState(false);
  const [addMenuPosition, setAddMenuPosition] = useState<{ left: number; width: number; top?: number; bottom?: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const queueEditorRef = useRef<InlineComposerEditorHandle>(null);
  const referenceCandidates = project.sessions.filter((candidate) => candidate.id !== session.id);

  useEffect(() => {
    if (!addMenuOpen) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setAddMenuOpen(false);
      setReferencePickerOpen(false);
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [addMenuOpen]);

  useLayoutEffect(() => {
    if (!addMenuOpen) {
      setAddMenuPosition(null);
      return;
    }
    const updatePosition = () => {
      const anchor = addMenuRef.current?.getBoundingClientRect();
      if (!anchor) return;
      const width = referencePickerOpen ? Math.min(420, window.innerWidth - 32) : 170;
      const estimatedHeight = referencePickerOpen ? 266 : 150;
      const opensUpward = anchor.top >= estimatedHeight + 16;
      setAddMenuPosition({
        left: Math.max(16, Math.min(anchor.left, window.innerWidth - width - 16)),
        width,
        ...(opensUpward
          ? { bottom: Math.max(16, window.innerHeight - anchor.top + 7) }
          : { top: Math.max(16, Math.min(window.innerHeight - estimatedHeight - 16, anchor.bottom + 7)) }),
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [addMenuOpen, referencePickerOpen]);

  const addImages = useCallback((files: File[]) => {
    files.filter(isSupportedImageAttachment).forEach((file) => {
      if (file.size > 10 * 1024 * 1024) {
        setError(`图片不能超过 10MB：${file.name}`);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const image = {
          id: crypto.randomUUID(),
          src: String(reader.result || ""),
          name: file.name,
          mimeType: file.type || "image/png",
        };
        setDraft((current) => ({ ...current, images: [...current.images, image] }));
        setError("");
      };
      reader.readAsDataURL(file);
    });
  }, []);

  const addLocalFiles = useCallback((files: File[]) => {
    void (async () => {
      for (const file of files) {
        if (isSupportedImageAttachment(file)) {
          addImages([file]);
          continue;
        }
        const path = window.electronAPI.getPathForFile(file);
        const result = await window.electronAPI.statPath(path);
        if (!result.success || !result.attachment) {
          setError(result.error || `无法添加文件：${file.name}`);
          continue;
        }
        if (!draft.pendingPathAttachments.some((entry) => entry.path === result.attachment?.path)) {
          queueEditorRef.current?.insertNode({ id: crypto.randomUUID(), type: "path", ...result.attachment });
        }
      }
    })();
  }, [addImages, draft.pendingPathAttachments]);

  const addFolder = useCallback(() => {
    void (async () => {
      const result = await window.electronAPI.openAttachmentFolder();
      if (result.canceled) return;
      if (!result.attachment) {
        setError(result.error || "无法添加文件夹");
        return;
      }
      if (!draft.pendingPathAttachments.some((entry) => entry.path === result.attachment?.path)) {
        queueEditorRef.current?.insertNode({ id: crypto.randomUUID(), type: "path", ...result.attachment });
      }
    })();
  }, [draft.pendingPathAttachments]);

  const toggleReference = useCallback((source: ProjectSession) => {
    const exists = draft.sessionReferences.some((reference) => reference.sourceSessionId === source.id);
    if (exists) {
      const document = createComposerDocument((draft.document || documentFromQueuedDraft(draft)).nodes.filter((node) =>
        node.type !== "session" || node.reference.sourceSessionId !== source.id
      ));
      setDraft((current) => queuedDraftWithDocument(current, document));
      return;
    }
    queueEditorRef.current?.insertNode({
      id: crypto.randomUUID(),
      type: "session",
      reference: createSessionReferenceSnapshot(source, sessionMessages[source.id] || [], project.name),
    });
  }, [draft, sessionMessages]);

  const hasContent = !!draft.text.trim() || draft.images.length > 0 || (draft.pendingVideos?.length ?? 0) > 0 || draft.pendingFiles.length > 0
    || draft.pendingPathAttachments.length > 0 || draft.sessionReferences.length > 0 || !!draft.action;
  const submit = async () => {
    if (!hasContent || saving) return;
    setSaving(true);
    setError("");
    try {
      if (await onSave(draft)) onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="chat-queue-edit-overlay" onMouseDown={onClose}>
      <section
        className="chat-queue-edit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="chat-queue-edit-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="chat-queue-edit-header">
          <div><h3 id="chat-queue-edit-title">编辑队列消息</h3><span>保存后会按当前附件重新生成发送内容</span></div>
          <button type="button" onClick={onClose} disabled={saving} title="关闭"><X size={16} /></button>
        </header>
        <div className="chat-queue-edit-body">
          {draft.action && (
            <div className="chat-queue-edit-contexts">
                {draft.action && (
                  <div className="chat-queue-edit-chip action"><WandSparkles size={13} /><span>{draft.action.kind === "skill" ? "技能" : "命令"} · {draft.action.name}</span><button type="button" onClick={() => setDraft((current) => ({ ...current, action: undefined }))}><X size={12} /></button></div>
                )}
            </div>
          )}

          {draft.images.length > 0 && (
            <div className="chat-queue-edit-contexts">
              {draft.images.map((image) => (
                <div className="chat-queue-edit-chip" key={image.id}>
                  <img src={image.src} alt={image.name} onClick={() => onOpenImage(image.src)} />
                  <span>Image</span>
                  <button type="button" onClick={() => setDraft((current) => ({ ...current, images: current.images.filter((item) => item.id !== image.id) }))} title="移除图片"><X size={12} /></button>
                </div>
              ))}
            </div>
          )}
          <div className="chat-queue-edit-composer">
            <InlineComposerEditor
              ref={queueEditorRef}
              value={draft.document || documentFromQueuedDraft(draft)}
              onChange={(document) => setDraft((current) => queuedDraftWithDocument(current, document))}
              onOpenImage={onOpenImage}
              placeholder={draft.action ? "添加技能参数或说明" : "编辑消息内容"}
              onKeyDown={(event) => {
                if (event.key === "Escape") onClose();
                if (event.key === "Enter" && event.ctrlKey) { event.preventDefault(); void submit(); }
              }}
            />
          </div>
          {error && <div className="chat-queue-edit-error">{error}</div>}
        </div>
        <footer className="chat-queue-edit-actions">
          <div className="chat-queue-edit-add-control" ref={addMenuRef}>
            <button
              type="button"
              className={`chat-queue-edit-add-button${addMenuOpen ? " active" : ""}`}
              aria-label="添加附件或引用"
              aria-expanded={addMenuOpen}
              title="添加附件或引用"
              onClick={() => {
                setAddMenuOpen((open) => {
                  if (open) setReferencePickerOpen(false);
                  return !open;
                });
              }}
            >
              <Plus size={16} />
            </button>
            {addMenuOpen && addMenuPosition && createPortal(
              <>
                <div
                  className="chat-queue-edit-add-backdrop"
                  aria-hidden="true"
                  onMouseDown={(event) => {
                    event.stopPropagation();
                    setAddMenuOpen(false);
                    setReferencePickerOpen(false);
                  }}
                />
                <div
                  className={`chat-queue-edit-add-menu${referencePickerOpen ? " references" : ""}`}
                  role="menu"
                  style={addMenuPosition}
                  onMouseDown={(event) => event.stopPropagation()}
                >
                {referencePickerOpen ? (
                  <>
                    <div className="chat-queue-edit-add-menu-header">
                      <button type="button" onClick={() => setReferencePickerOpen(false)} title="返回"><ChevronLeft size={15} /></button>
                      <span>引用会话</span>
                      <small>{draft.sessionReferences.length > 0 ? `已选 ${draft.sessionReferences.length}` : ""}</small>
                    </div>
                    <div className="chat-queue-edit-reference-list">
                      {referenceCandidates.length === 0 ? (
                        <div className="chat-queue-edit-reference-empty">暂无可引用的会话</div>
                      ) : referenceCandidates.map((candidate) => {
                        const selected = draft.sessionReferences.some((reference) => reference.sourceSessionId === candidate.id);
                        return (
                          <button type="button" className={selected ? "selected" : ""} key={candidate.id} onClick={() => toggleReference(candidate)}>
                            <Link2 size={14} />
                            <AttachmentPreviewText content={candidate.title} />
                            {selected && <Check size={14} />}
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <button type="button" role="menuitem" onClick={() => { setAddMenuOpen(false); imageInputRef.current?.click(); }}><ImagePlus size={15} /><span>图片</span></button>
                    <button type="button" role="menuitem" onClick={() => { setAddMenuOpen(false); fileInputRef.current?.click(); }}><FileText size={15} /><span>文件</span></button>
                    <button type="button" role="menuitem" onClick={() => { setAddMenuOpen(false); addFolder(); }}><Folder size={15} /><span>文件夹</span></button>
                    <button type="button" role="menuitem" onClick={() => setReferencePickerOpen(true)}><Link2 size={15} /><span>引用会话</span></button>
                  </>
                )}
                </div>
              </>,
              document.body,
            )}
            <input ref={imageInputRef} type="file" accept="image/*" multiple hidden onChange={(event) => { addImages(Array.from(event.target.files || [])); event.target.value = ""; }} />
            <input ref={fileInputRef} type="file" multiple hidden onChange={(event) => { addLocalFiles(Array.from(event.target.files || [])); event.target.value = ""; }} />
          </div>
          <div className="chat-queue-edit-action-buttons">
            <button type="button" className="btn-action" onClick={onClose} disabled={saving}>取消</button>
            <button type="button" className="filter-add-btn" onClick={() => void submit()} disabled={!hasContent || saving}>{saving ? "保存中..." : "保存修改"}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}

type SessionReferenceControlProps = {
  project: Project;
  activeSession: ProjectSession;
  references: SessionReference[];
  open: boolean;
  showTrigger?: boolean;
  onOpenChange: (open: boolean) => void;
  onAddOrRefresh: (session: ProjectSession) => void;
  onRemove: (sourceSessionId: string) => void;
  onCopy: (reference: SessionReference) => void;
};

function SessionReferenceControl({
  project,
  activeSession,
  references,
  open,
  showTrigger = true,
  onOpenChange,
  onAddOrRefresh,
  onRemove,
  onCopy,
}: SessionReferenceControlProps) {
  const sessionMessages = useChatStore((state) => state.sessionMessages);
  const referencedSessionIds = new Set(references.map((reference) => reference.sourceSessionId));
  const availableSessions = project.sessions.filter((session) => session.id !== activeSession.id);
  const unreferencedSessions = availableSessions.filter((session) => !referencedSessionIds.has(session.id));

  if (!showTrigger && !open) return null;

  return (
    <div className="chat-reference-control">
      {showTrigger && (
        <button
          type="button"
          className={`chat-header-reference-btn ${references.length > 0 ? "active" : ""}`}
          onClick={() => onOpenChange(!open)}
          title="引用其他会话上下文"
        >
          <Link2 size={14} />
          {references.length > 0 && <span>{references.length}</span>}
        </button>
      )}

      {open && (
        <div className="chat-reference-popup">
          <div className="chat-reference-header">
            <span>引用会话</span>
            <button type="button" onClick={() => onOpenChange(false)} title="关闭">
              <X size={13} />
            </button>
          </div>

          <div className="chat-reference-section chat-reference-selected-section">
            <div className="chat-reference-section-title">已引用</div>
            {references.length === 0 ? (
              <div className="chat-reference-empty">暂无引用</div>
            ) : (
              references.map((reference) => {
                const sourceSession = project.sessions.find((session) => session.id === reference.sourceSessionId);
                return (
                  <div className="chat-reference-item" key={reference.sourceSessionId}>
                    <div className="chat-reference-item-main">
                      <div className="chat-reference-item-title"><AttachmentPreviewText content={reference.sourceTitle} /></div>
                      <div className="chat-reference-item-meta">
                        {getAgentName(reference.sourceAgentId)}
                        {sourceSession?.closed ? " · 已关闭" : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="chat-reference-icon-btn"
                      onClick={() => onCopy(reference)}
                      title="复制交接摘要（可粘贴到其他 App）"
                    >
                      <Copy size={13} />
                    </button>
                    <button
                      type="button"
                      className="chat-reference-icon-btn"
                      onClick={() => sourceSession && onAddOrRefresh(sourceSession)}
                      disabled={!sourceSession}
                      title="刷新快照"
                    >
                      <RefreshCw size={13} />
                    </button>
                    <button
                      type="button"
                      className="chat-reference-icon-btn"
                      onClick={() => onRemove(reference.sourceSessionId)}
                      title="移除引用"
                    >
                      <X size={13} />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="chat-reference-section">
            <div className="chat-reference-section-title">可添加</div>
            {availableSessions.length === 0 ? (
              <div className="chat-reference-empty">没有其他可引用会话</div>
            ) : (
              availableSessions.map((session) => {
                const messages = sessionMessages[session.id] || [];
                const selected = referencedSessionIds.has(session.id);
                const selectedReference = references.find((reference) => reference.sourceSessionId === session.id);
                return (
                  <button
                    type="button"
                    className={`chat-reference-add-item ${selected ? "selected" : ""}`}
                    key={session.id}
                    onClick={() => {
                      if (selected) {
                        onRemove(session.id);
                        return;
                      }
                      onAddOrRefresh(session);
                    }}
                  >
                    {selected ? <Check size={13} /> : <Plus size={13} />}
                    <span className="chat-reference-add-main">
                      <span className="chat-reference-item-title">
                        <AttachmentPreviewText content={selectedReference?.sourceTitle || getSessionReferenceTitle(session, messages)} />
                      </span>
                      <span className="chat-reference-item-meta">
                        {getAgentName(session.agentId)} · {messages.length} 条消息{session.closed ? " · 已关闭" : ""}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type UserMessageHistoryControlProps = {
  open: boolean;
  anchorRef: RefObject<HTMLDivElement | null>;
  onOpenChange: (open: boolean) => void;
  onScrollToMessage: (messageId: string) => void;
};

/** 上下文占用达到这些比例时切换状态色：危险 / 警告 / 提醒。 */
const CONTEXT_USAGE_CRITICAL_RATIO = 0.95;
const CONTEXT_USAGE_DANGER_RATIO = 0.85;
const CONTEXT_USAGE_WARNING_RATIO = 0.7;

const getContextUsageTone = (ratio?: number) => {
  if (ratio === undefined) return "unknown";
  if (ratio >= CONTEXT_USAGE_CRITICAL_RATIO) return "critical";
  if (ratio >= CONTEXT_USAGE_DANGER_RATIO) return "danger";
  if (ratio >= CONTEXT_USAGE_WARNING_RATIO) return "warning";
  return "normal";
};

// 输入框下方状态条里的小环：14px，数字放到环外面。
const STATUS_RING_SIZE = 14;
const STATUS_RING_STROKE = 1.8;
const STATUS_RING_RADIUS = (STATUS_RING_SIZE - STATUS_RING_STROKE) / 2;
const STATUS_RING_CIRCUMFERENCE = 2 * Math.PI * STATUS_RING_RADIUS;

// 发言记录弹窗的虚拟行高度估算：12px 文本行高（约 16.8px）+ 上下 8px padding
// + 1px 底部边框。真实高度由 ResizeObserver 测量后自动校正。
const USER_HISTORY_ITEM_ESTIMATED_HEIGHT = 34;

/** 队列消息重试退避：100ms 起步，指数增长，封顶 2s。 */
const QUEUE_RETRY_BASE_DELAY_MS = 100;
const QUEUE_RETRY_MAX_DELAY_MS = 2_000;
const QUEUE_RETRY_MAX_EXPONENT = 5;

const UserMessageHistoryControl = memo(function UserMessageHistoryControl({
  open,
  anchorRef,
  onOpenChange,
  onScrollToMessage,
}: UserMessageHistoryControlProps) {
  const userMessages = useChatStore(useShallow((state) =>
    state.messages.filter((message) => isUserSpeechMessage(message)).slice()
  ));
  const historyListRef = useRef<HTMLDivElement | null>(null);
  const historyItemKeys = useMemo(
    () => userMessages.map((message) => message.id),
    [userMessages],
  );
  const { virtualizer: historyVirtualizer, handle: historyVirtualHandle } = useChatVirtualizer({
    count: open ? userMessages.length : 0,
    itemKeys: historyItemKeys,
    scrollRef: historyListRef,
    estimateSize: () => USER_HISTORY_ITEM_ESTIMATED_HEIGHT,
    gap: 0,
    anchorTo: "start",
    overscan: 8,
  });
  useLayoutEffect(() => {
    // 弹窗是条件挂载，滚动容器 ref 在打开后才可用，需触发一次测量，
    // 并默认滚动到最新一行（正序后最新在底部）。
    if (open) {
      historyVirtualHandle.measure();
      historyVirtualHandle.scrollToEnd();
    }
  }, [open, historyVirtualHandle]);

  return (
    <div ref={anchorRef} className="relative chat-header-history-anchor">
      <button
        className="chat-header-history-btn"
        onClick={() => onOpenChange(!open)}
        title="发言记录"
      >
        <MessageCircle size={14} strokeWidth={1.8} />
      </button>
      {open && (
        <div
          className="chat-user-history-popup"
          onWheel={(event) => event.stopPropagation()}
        >
          {userMessages.length === 0 ? (
            <div className="chat-user-history-empty">暂无发言</div>
          ) : (
            <div ref={historyListRef} className="chat-user-history-list persistent-scroll">
              <div className="chat-virtual-content" style={{ height: historyVirtualizer.getTotalSize() }}>
                {historyVirtualizer.getVirtualItems().map((virtualRow) => {
                  const msg = userMessages[virtualRow.index];
                  return (
                    <div
                      key={virtualRow.key}
                      ref={historyVirtualizer.measureElement}
                      data-index={virtualRow.index}
                      className="chat-virtual-row chat-user-history-item"
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                      onClick={() => onScrollToMessage(msg.id)}
                    >
                      <AttachmentPreviewText content={getChatMessagePreviewText(msg)} className="chat-user-history-text" />
                      <span className="chat-user-history-time">
                        {formatHistoryMessageTime(msg.timestamp)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

type SessionStarterListProps = {
  activeProject: Project;
  openSessions: ProjectSession[];
  onSwitchSession: (project: Project, session: ProjectSession) => void;
};

const SessionStarterList = memo(function SessionStarterList({
  activeProject,
  openSessions,
  onSwitchSession,
}: SessionStarterListProps) {
  const sessionMessages = useChatStore((state) => state.sessionMessages);

  if (openSessions.length === 0) return null;

  return (
    <div className="chat-session-list">
      {openSessions.map((session) => {
        const messages = sessionMessages[session.id];
        const firstUserMsg = messages?.find((message) => isUserSpeechMessage(message));
        // 会话列表属于标题类位置：只带附件时列出具体名字（`[shot.png][src]`）。
        const firstUserPreview = firstUserMsg ? getSessionPreviewLabel(firstUserMsg) : "";
        return (
          <button
            key={session.id}
            className="chat-session-item"
            onClick={() => onSwitchSession(activeProject, session)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <rect x="2" y="3" width="20" height="18" rx="2" stroke="currentColor" strokeWidth="1.5" />
              <path d="M7 8L10 11L7 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M12 14H17" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            {firstUserPreview
              ? <AttachmentPreviewText content={firstUserPreview} maxLength={30} />
              : <span>{session.title}</span>}
          </button>
        );
      })}
    </div>
  );
});

type ChatMessagesViewProps = {
  activeSessionId: string | null;
  /** 历史是否已经恢复完成；未完成时才允许用遮罩，完成后即使后端还在唤醒也要展示消息。 */
  historyReady: boolean;
  /** 后端（worker）是否还在初始化；只用于新建会话的空白占位。 */
  sessionInitializing: boolean;
  currentSessionRunning: boolean;
  currentSessionStatus: AgentStatus;
  currentSessionCompacting: boolean;
  expandThinkingWhileRunning: boolean;
  outputDetailLevel: OutputDetailLevel;
  projectPath?: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  showScrollBottom: boolean;
  userMsgHistoryOpen: boolean;
  userMsgHistoryRef: RefObject<HTMLDivElement | null>;
  onMessagesScroll: (event: ReactUIEvent<HTMLDivElement>) => void;
  onLoadOlderMessages: () => Promise<boolean>;
  onScrollToBottom: () => void;
  onContentChange: () => void;
  onEditMessage: (message: ChatMessage) => void;
  onImageContextMenu: (event: React.MouseEvent, imageSrc: string) => void;
  onVideoContextMenu: (event: React.MouseEvent, videoPath: string) => void;
  onOpenImage: (src: string) => void;
  onOpenFile: (path: string, options?: { preview?: boolean }) => void;
  onToggleAssistantProcess: (messageId: string, anchor?: HTMLElement | null) => void;
  onToggleAssistantProcessEntry: (messageId: string, entryId: string, anchor?: HTMLElement | null, expanded?: boolean) => void;
  onPreserveScroll: (action: () => void, anchor?: HTMLElement | null) => void;
  onForkMessage: (message: ChatMessage) => void;
  forkingMessageId: string | null;
  onResendMessage: (message: ChatMessage) => void;
  onUserMsgHistoryOpenChange: (open: boolean) => void;
  onScrollToMessage: (messageId: string) => void;
  virtualizerRef?: ChatVirtualizerRef;
};

type ChatMessageItemProps = {
  msg: ChatMessage;
  receivedUserMessage?: ChatMessage;
  turnRunning: boolean;
  compactionRunning: boolean;
  processTerminalState: ProcessTerminalViewState;
  expandThinkingWhileRunning: boolean;
  outputDetailLevel: OutputDetailLevel;
  projectPath?: string;
  onEditMessage: (message: ChatMessage) => void;
  onImageContextMenu: (event: React.MouseEvent, imageSrc: string) => void;
  onVideoContextMenu: (event: React.MouseEvent, videoPath: string) => void;
  onOpenImage: (src: string) => void;
  onOpenFile: (path: string, options?: { preview?: boolean }) => void;
  onToggleAssistantProcess: (messageId: string, anchor?: HTMLElement | null) => void;
  onToggleAssistantProcessEntry: (messageId: string, entryId: string, anchor?: HTMLElement | null, expanded?: boolean) => void;
  onPreserveScroll: (action: () => void, anchor?: HTMLElement | null) => void;
  onForkMessage: (message: ChatMessage) => void;
  forkingMessageId: string | null;
  onResendMessage: (message: ChatMessage) => void;
  stickyPortalTarget?: HTMLElement | null;
  messageIndex?: number;
  userMessageExpanded?: boolean;
  onUserMessageExpandedChange?: (messageId: string, expanded: boolean) => void;
  onDiffOpenChange?: (messageId: string, open: boolean) => void;
};

const ChatMessageItem = memo(function ChatMessageItem({
  messageIndex,
  msg,
  receivedUserMessage,
  turnRunning,
  compactionRunning,
  processTerminalState,
  expandThinkingWhileRunning,
  outputDetailLevel,
  projectPath,
  onEditMessage,
  onImageContextMenu,
  onVideoContextMenu,
  onOpenImage,
  onOpenFile,
  onToggleAssistantProcess,
  onToggleAssistantProcessEntry,
  onPreserveScroll,
  onForkMessage,
  forkingMessageId,
  onResendMessage,
  stickyPortalTarget,
  userMessageExpanded = false,
  onUserMessageExpandedChange,
  onDiffOpenChange,
}: ChatMessageItemProps) {
  const openMessageProjectPath = useCallback(async (path: string) => {
    const resolvedPath = resolveProjectFilePath(path, projectPath || "");
    let targetPath = resolvedPath;
    let result = await window.electronAPI.statPath(targetPath);
    if (!result.success || !result.attachment) {
      // 模型常漏掉一层目录：Tauri 的产物在 src-tauri/target，monorepo 在
      // apps/xxx。精确路径失败后按后缀在项目树里兜底找一次，不要再把
      // ENOENT 或“找不到文件”直接丢给用户。
      const found = await window.electronAPI.findProjectFile(path, projectPath || "");
      if (!found || found === resolvedPath) {
        showFloatingToastMessage(result.error || `路径不存在：${resolvedPath}`);
        return;
      }
      targetPath = found;
      result = await window.electronAPI.statPath(targetPath);
      if (!result.success || !result.attachment) {
        showFloatingToastMessage(result.error || `路径不存在：${targetPath}`);
        return;
      }
    }
    onOpenFile(targetPath, { preview: result.attachment.kind === "file" });
  }, [onOpenFile, projectPath]);

  const handleMessageMarkdownLinkClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const link = target.closest<HTMLAnchorElement>("a.md-link");
    const inlineCode = target.closest<HTMLElement>("code.md-inline-code.md-path-reference");
    if (link && event.currentTarget.contains(link)) {
      const filePath = getLocalMarkdownFilePath(link.getAttribute("href") || "");
      if (!filePath) return;
      event.preventDefault();
      event.stopPropagation();
      void openMessageProjectPath(filePath);
      return;
    }
    if (!inlineCode || !event.currentTarget.contains(inlineCode)) return;
    const codePath = getLocalMarkdownCodePath(inlineCode.textContent || "");
    if (!codePath) return;
    event.preventDefault();
    event.stopPropagation();
    void openMessageProjectPath(codePath);
  }, [openMessageProjectPath]);

  if (msg.role === "system" && msg.systemType === "model_change") {
    const label = msg.modelChange
      ? `模型已从 ${msg.modelChange.from} 更改为 ${msg.modelChange.to}`
      : msg.content;
    return (
      <div data-msg-id={msg.id} className="chat-context-divider chat-model-change-divider">
        <span className="chat-context-divider-line" />
        <span className="chat-context-divider-label">
          <ArrowRightLeft size={14} strokeWidth={1.8} />
          <span>{label}</span>
        </span>
        <span className="chat-context-divider-line" />
        {msg.modelChange?.performanceHint ? (
          <span className="chat-model-change-hint">对话中途更改模型可能会降低质量</span>
        ) : null}
      </div>
    );
  }

  if (msg.role === "system" && msg.systemType === "context_compaction") {
    const compactionText = !compactionRunning && msg.compactionState === "running"
      ? "上下文压缩已结束"
      : msg.content || "上下文已自动压缩";
    return (
      <div data-msg-id={msg.id} className={`chat-context-divider${compactionRunning ? " running" : ""}`}>
        <span className="chat-context-divider-line" />
        <span className="chat-context-divider-label">
          {compactionRunning
            ? <span className="chat-context-divider-spinner" />
            : <ListCollapse size={15} strokeWidth={1.8} />}
          <span>{compactionText}</span>
        </span>
        <span className="chat-context-divider-line" />
      </div>
    );
  }

  const processRunning = msg.role === "assistant" && !!msg.process && isProcessViewRunning(msg.process, turnRunning);
  const fallbackProcessEndedAt = Math.max(
    msg.timestamp,
    ...(msg.commentary || []).map((item) => item.timestamp),
  );
  const sourceComposerDocument = msg.role === "user"
    ? msg.composerDocument || msg.composerDraft?.document
    : undefined;
  const orderedComposerDocument = sourceComposerDocument
    ? withoutComposerVideos(withoutComposerImages(sourceComposerDocument))
    : undefined;
  const displayedImages = msg.images?.length
    ? msg.images
    : sourceComposerDocument
      ? getComposerImageNodes(sourceComposerDocument).map(({ id, src, name }) => ({ id, src, name }))
      : [];
  const hasImages = displayedImages.length > 0;
  // 视频和图片一样从正文流里摘出来，在气泡里独立成媒体块。
  const displayedVideos = sourceComposerDocument ? getComposerVideoNodes(sourceComposerDocument) : [];
  const hasVideos = displayedVideos.length > 0;
  const hasSessionReferences = !!msg.sessionReferences?.length;
  const hasAction = !!msg.action;
  const commentary = msg.role === "assistant"
    ? (msg.commentary || []).filter((item) => item.content.trim().length > 0)
    : [];
  const processDiffs = collectProcessDiffs(msg.process);
  const visibleDiffs = !processRunning ? [...(msg.diffs || []), ...processDiffs] : [];
  const hasDiffs = visibleDiffs.length > 0;
  // diff 面板只保留有真实变更证据的条目：有补丁、增删计数，或明确的新建/删除。
  // 只有 changed 标记却没有任何差异的条目（内容与之前一致）会显示 +0 -0，
  // 对用户没有价值，不再展示。
  const substantiveDiffs = visibleDiffs.filter((diff) => (
  String(diff.patch || "").trim().length > 0
  || (diff.additions || 0) > 0
  || (diff.deletions || 0) > 0
  || isChangeWithoutDiff(diff)
));
  // 变更文件卡片（diff 面板）属于“改了什么”的内容，与输出等级无关：
  // 不管是简洁/标准/详细都要完整显示，否则用户会以为没有改动。
  const showDiffBlock = substantiveDiffs.length > 0;
  const userMessagePresentation = msg.role === "user"
    ? extractUserMessageAttachments(msg.content)
    : { text: msg.content, attachments: [] };
  const hasContent = orderedComposerDocument
    ? getComposerPlainText(orderedComposerDocument).trim().length > 0
    : userMessagePresentation.text.trim().length > 0;
  const hasOrderedContent = !!orderedComposerDocument && composerDocumentHasContent(orderedComposerDocument);
  const hasRawContent = msg.content.trim().length > 0;
  const hasTextAttachments = userMessagePresentation.attachments.length > 0;
  // 有 composer 文档时以文档文本计行，避免芯片标签影响折叠判断。
  const userMessageText = orderedComposerDocument
    ? getComposerPlainText(orderedComposerDocument)
    : userMessagePresentation.text;
  const userMessageLines = msg.role === "user" ? userMessageText.split(/\r?\n/) : [];
  // 短代码消息直接渲染成代码块（带内部滚动），不要再被「显示更多」截成十行。
  // 自动识别只在「整条消息就是一段文本」时开启，夹着附件的消息只认 ``` 围栏。
  const userMessageCodePlan = msg.role === "user"
    ? planUserMessageCode(userMessageText, {
      autoDetect: !orderedComposerDocument || orderedComposerDocument.nodes.length === 1,
    })
    : null;
  const userMessageIsCode = userMessageCodePlan?.kind === "segments";
  const userMessageIsLong = !userMessageIsCode && userMessageLines.length > COLLAPSED_USER_MESSAGE_LINES;
  const displayedUserContent = userMessageIsLong && !userMessageExpanded
    ? userMessageLines.slice(0, COLLAPSED_USER_MESSAGE_LINES).join("\n")
    : userMessagePresentation.text;
  // 富文本发言（携带 composer 文档）同样需要折叠，否则“显示更多”不起作用。
  const displayedComposerDocument = orderedComposerDocument && userMessageIsLong && !userMessageExpanded
    ? truncateComposerDocumentLines(orderedComposerDocument, COLLAPSED_USER_MESSAGE_LINES)
    : orderedComposerDocument;
  const hasVisibleBubble =
    msg.role === "assistant"
      ? !processRunning && (hasContent || hasImages || hasDiffs || hasSessionReferences || hasAction)
      : hasContent || hasOrderedContent || hasTextAttachments || hasImages || hasVideos || hasDiffs || hasSessionReferences || hasAction;
  const showAssistantActions = hasVisibleBubble && areAssistantMessageActionsVisible({
    ...msg,
    isStreaming: turnRunning && msg.isStreaming,
    process: msg.process ? {
      ...msg.process,
      endedAt: processRunning ? msg.process.endedAt : msg.process.endedAt ?? fallbackProcessEndedAt,
    } : undefined,
  });
  const isForkingThisMessage = forkingMessageId === msg.id;
  const renderSessionReferences = () => (
    hasSessionReferences && msg.sessionReferences ? (
      <div className="chat-message-references" aria-label="引用会话">
        {msg.sessionReferences.map((reference) => (
          <div key={reference.sourceSessionId} className="chat-message-reference-chip">
            <Link2 size={12} strokeWidth={2} />
            <span>引用会话: <AttachmentPreviewText content={reference.sourceTitle} /></span>
          </div>
        ))}
      </div>
    ) : null
  );

  return (
    <div data-msg-id={msg.id} data-msg-index={messageIndex} className="chat-msg-wrapper" onClick={handleMessageMarkdownLinkClick}>
      {msg.role === "assistant" && msg.process && (
        <ProcessBlock
          messageId={msg.id}
          process={msg.process}
          commentary={commentary}
          running={processRunning}
          terminalState={processTerminalState}
          fallbackEndedAt={fallbackProcessEndedAt}
          expandThinkingWhileRunning={expandThinkingWhileRunning}
          outputDetailLevel={outputDetailLevel}
          onToggle={onToggleAssistantProcess}
          onToggleEntry={onToggleAssistantProcessEntry}
          onOpenFile={onOpenFile}
          onOpenImage={onOpenImage}
          onPreserveScroll={onPreserveScroll}
          receivedMessageDocument={receivedUserMessage?.composerDocument || receivedUserMessage?.composerDraft?.document}
          projectPath={projectPath}
          stickyPortalTarget={stickyPortalTarget}
          messageIndex={messageIndex}
        />
      )}
      {!msg.process && commentary.length > 0 && (
        <div className="chat-commentary" aria-label="处理说明">
          {commentary.map((item) => (
            <div
              key={item.id}
              className={`chat-commentary-item ${turnRunning && item.isStreaming ? "streaming" : ""}`}
            >
              <MarkdownRenderer
                content={item.content}
                deferHighlight={turnRunning && item.isStreaming === true}
                projectPath={projectPath}
                onFileOpen={onOpenFile}
              />
            </div>
          ))}
        </div>
      )}
      {hasVisibleBubble && (
        <div className={`chat-msg ${msg.role}`}>
          {hasImages && (
            <div className="chat-images">
              {displayedImages.map((img) => (
                <img
                  key={img.id}
                  src={img.src}
                  alt={img.name}
                  className="chat-image"
                  onClick={() => onOpenImage(img.src)}
                  onContextMenu={msg.role === "user" ? (event) => onImageContextMenu(event, img.src) : undefined}
                />
              ))}
            </div>
          )}
          {hasVideos && (
            <div className="chat-videos">
              {displayedVideos.map((video) => (
                <button
                  type="button"
                  key={video.id}
                  className="chat-video"
                  title={`点击预览视频：${video.name}`}
                  onClick={() => openVideoPreview(video.path)}
                  onContextMenu={msg.role === "user" ? (event) => onVideoContextMenu(event, video.path) : undefined}
                >
                  <VideoThumbnail path={video.path} name={video.name} />
                  <span className="chat-video-name">{video.name}</span>
                </button>
              ))}
            </div>
          )}
          {(hasContent || hasAction || msg.role === "user") && (
            <div className="chat-bubble-row">
              <div className="chat-bubble-stack">
                {(hasContent || hasAction || (msg.role === "user" && (hasOrderedContent || hasTextAttachments || hasSessionReferences))) && (
                  <div className={`chat-bubble ${msg.role} ${msg.action ? "has-action" : ""}`}>
                    {msg.action && (
                      <div className={`chat-action-label ${hasContent ? "with-content" : ""}`}>
                        <WandSparkles size={14} strokeWidth={1.9} />
                        <span>{msg.action.kind === "skill" ? "技能" : "命令"}</span>
                        <strong>{msg.action.name}</strong>
                      </div>
                    )}
                    {msg.role === "user" && (hasOrderedContent || hasTextAttachments || hasSessionReferences || hasContent) && (
                      <div className="chat-user-message-flow">
                        {displayedComposerDocument ? (
                          <ComposerMessageFlow
                            document={displayedComposerDocument}
                            onOpenImage={onOpenImage}
                            projectPath={projectPath}
                            onOpenFile={onOpenFile}
                          />
                        ) : (
                          <>
                        {/* 图片已有缩略图时不再重复显示同名芯片，只保留没有缩略图的
                            （旧消息只留下 [image: 名字] 文本，缩略图数据已丢失）。 */}
                        {userMessagePresentation.attachments
                          .filter((attachment) => attachment.kind !== "image" || !hasImages)
                          .map((attachment, index) => (
                            <span className={`chat-attached-path-chip ${attachment.kind}`} key={`${attachment.kind}:${attachment.label}:${index}`}>
                              {attachment.kind === "folder"
                                ? <Folder size={13} />
                                : attachment.kind === "image"
                                  ? <ImageIcon size={13} />
                                  : <FileText size={13} />}
                              <span>{attachment.label}</span>
                            </span>
                          ))}
                        {msg.sessionReferences?.map((reference) => (
                          <span key={reference.sourceSessionId} className="chat-message-reference-chip">
                            <Link2 size={12} strokeWidth={2} />
                            <span>引用会话: <AttachmentPreviewText content={reference.sourceTitle} /></span>
                          </span>
                        ))}
                        {hasContent && (
                          <UserMessageText
                            text={displayedUserContent}
                            plan={userMessageCodePlan ?? undefined}
                            textClassName={`chat-user-content ${userMessageIsLong && !userMessageExpanded ? "collapsed" : ""}`}
                            projectPath={projectPath}
                            onFileOpen={onOpenFile}
                          />
                        )}
                          </>
                        )}
                        {userMessageIsLong && (
                          <button
                            type="button"
                            className="chat-user-expand-btn"
                            onClick={() => onUserMessageExpandedChange?.(msg.id, !userMessageExpanded)}
                          >
                            {userMessageExpanded ? "收起" : "显示更多"}
                            <ChevronDown
                              className={`chat-user-expand-chevron ${userMessageExpanded ? "expanded" : ""}`}
                              size={14}
                              strokeWidth={2}
                            />
                          </button>
                        )}
                      </div>
                    )}
                    {msg.role !== "user" && hasContent && (
                      <div className="chat-bubble-content">
                        <MarkdownRenderer
                          content={msg.content}
                          deferHighlight={turnRunning}
                          projectPath={projectPath}
                          onFileOpen={onOpenFile}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
              {msg.role === "user" && hasVisibleBubble && (
                <div className="chat-msg-actions">
                  <time className="chat-message-time">{formatMessageActionTime(msg.timestamp)}</time>
                  <button
                    className="chat-copy-btn"
                    onClick={() => void onResendMessage(msg)}
                    title="重新发送"
                    aria-label="重新发送"
                  >
                    <RotateCcw size={12} strokeWidth={2} />
                  </button>
                  <button
                    className="chat-copy-btn"
                    onClick={() => onEditMessage(msg)}
                    title="编辑"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                    </svg>
                  </button>
                  <button
                    className="chat-copy-btn"
                    onClick={() => void copyUserMessage(
                      sourceComposerDocument,
                      // 复制出去的是完整原文：粘贴块在界面上只是标签，
                      // 粘到外部应用时不能只剩一个「[粘贴文本: N 行]」。
                      sourceComposerDocument ? getComposerFullText(sourceComposerDocument) : msg.content,
                    )}
                    title="复制"
                    disabled={!hasRawContent}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="9" y="9" width="13" height="13" rx="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </button>
                </div>
              )}
            </div>
          )}
          {msg.role !== "user" && renderSessionReferences()}
          {showDiffBlock && (
            <DiffBlock
              reviewId={msg.id}
              diffs={visibleDiffs}
              projectPath={projectPath}
              onOpenChange={(open) => onDiffOpenChange?.(msg.id, open)}
            />
          )}
          {msg.role !== "user" && (
            // Agent 这次写出的文件单独列一行（所有输出等级都显示），
            // 图片直接给缩略图；diff 面板列过的文件由组件内部跳过。
            <MessageArtifacts
              message={msg}
              onOpenFile={onOpenFile}
              workspacePath={projectPath}
              excludePaths={showDiffBlock ? substantiveDiffs.map((diff) => diff.file) : undefined}
            />
          )}
          {showAssistantActions && (
            <div className="chat-assistant-actions">
              <button
                type="button"
                className="chat-assistant-action-btn"
                onClick={() => void copyMessageText(msg.content)}
                title="复制回复"
                aria-label="复制回复"
                disabled={!hasContent}
              >
                <Copy size={15} strokeWidth={1.9} />
              </button>
              <button
                type="button"
                className="chat-assistant-action-btn"
                onClick={() => onForkMessage(msg)}
                title={isForkingThisMessage ? "正在创建分叉会话" : "从这里新建会话"}
                aria-label={isForkingThisMessage ? "正在创建分叉会话" : "从这里新建会话"}
                disabled={isForkingThisMessage}
              >
                <GitBranch size={15} strokeWidth={1.9} />
              </button>
              <time className="chat-message-time">{formatMessageActionTime(msg.timestamp)}</time>
              {(msg.modelLabel || msg.tokenUsage) && (
                <span
                  className="chat-assistant-model-info"
                  title={[
                    msg.modelLabel || "",
                    msg.thinkingLevel || "",
                    msg.tokenUsage
                      ? `输入${msg.tokenUsage.input.toLocaleString()} (未命中${(msg.tokenUsage.input - (msg.tokenUsage.cacheInput ?? 0)).toLocaleString()} 缓存${(msg.tokenUsage.cacheInput ?? 0).toLocaleString()} · ${Math.round(((msg.tokenUsage.cacheInput ?? 0) / Math.max(1, msg.tokenUsage.input)) * 1000) / 10}%) / 输出${msg.tokenUsage.output.toLocaleString()}`
                      : "",
                  ].filter(Boolean).join(" · ")}
                >
                  {msg.modelLabel}
                  {msg.modelLabel && msg.tokenUsage ? " · " : ""}
                  {msg.tokenUsage && (
                    <>
                      <span className="token-arrow">↑</span>
                      <span className="token-value">
                        {formatTokenCount(Math.max(0, msg.tokenUsage.input - (msg.tokenUsage.cacheInput ?? 0)))}
                        {(msg.tokenUsage.cacheInput ?? 0) > 0 ? `(${formatTokenCount(msg.tokenUsage.cacheInput ?? 0)})` : ""}
                      </span>
                      {" "}
                      <span className="token-arrow">↓</span>
                      <span className="token-value">{formatTokenCount(msg.tokenUsage.output)}</span>
                    </>
                  )}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const getCurrentTodoStep = (steps: AgentProcessStep[]) =>
  steps.find((step) => step.status === "running")
  || steps.find((step) => step.status !== "completed")
  || steps[steps.length - 1];

const hasNativeTodoSteps = (process?: AgentProcess) => hasNativeMultiStepProcessPlan(process);

const getTodoStatusText = (status: AgentProcessStep["status"]) => {
  switch (status) {
    case "running": return "进行中";
    case "completed": return "已完成";
    case "failed": return "失败";
    case "cancelled": return "已取消";
    default: return "待处理";
  }
};

function TodoSummaryPill({
  process,
  outputDetailLevel,
}: {
  process: AgentProcess;
  outputDetailLevel: OutputDetailLevel;
}) {
  const steps = process.planSteps || [];
  if (!hasNativeTodoSteps(process)) return null;
  const currentStep = getCurrentTodoStep(steps);

  const changeSummary = process.changeSummary;

  return (
    <div className="chat-todo-summary">
      <span className={`chat-todo-summary-dot ${currentStep?.status || ""}`} />
      <span className="chat-todo-summary-text" title={currentStep?.title || "任务处理中"}>
        {currentStep?.title || "任务处理中"}
      </span>
      {/* 底部胶圈是浮层状态提示，不属于「处理过程条目」：三个等级都显示变更统计。 */}
      {changeSummary && changeSummary.filesChanged > 0 && (
        <span className="chat-todo-summary-change">
          · {changeSummary.filesChanged} 个文件已更改
          {changeSummary.additions > 0 && <span className="chat-diff-add"> +{changeSummary.additions}</span>}
          {changeSummary.deletions > 0 && <span className="chat-diff-del"> -{changeSummary.deletions}</span>}
        </span>
      )}
      <div className="chat-todo-summary-popover">
        {steps.map((step) => (
          <div className="chat-todo-summary-row" key={step.id}>
            <span className={`chat-todo-summary-status ${step.status}`} />
            <span className="chat-todo-summary-title" title={step.title}>{step.title}</span>
            <span className="chat-todo-summary-label">{getTodoStatusText(step.status)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Estimate a row before Markdown, images and process timelines have been
 * measured. The virtualizer replaces this estimate with the real row height.
 */
const estimateChatMessageHeight = (message: ChatMessage): number => {
  if (message.role === "system") return 44;

  if (message.role === "user") {
    const lines = Math.max(1, (message.content || "").split(/\r?\n/).length);
    const attachmentCount = (message.images?.length || 0) + (message.sessionReferences?.length || 0);
    return Math.min(520, 64 + Math.min(lines, 10) * 20 + attachmentCount * 28);
  }

  const entryCount = message.process?.entries.length || 0;
  const commentaryCount = message.commentary?.length || 0;
  const textLines = Math.max(1, Math.ceil((message.content || "").length / 180));
  return Math.min(1_200, 84 + Math.min(entryCount, 18) * 28 + Math.min(commentaryCount, 6) * 54 + textLines * 22);
};

type ChatMessagesViewportProps = {
  messages: ChatMessage[];
  receivedUserMessages: Record<string, ChatMessage>;
  activeTurnId: string | null;
  activeCompactionMessageId: string | null;
  processTerminalState: ProcessTerminalViewState;
  expandThinkingWhileRunning: boolean;
  outputDetailLevel: OutputDetailLevel;
  showWorking: boolean;
  expandedUserMessageIds: ReadonlySet<string>;
  onUserMessageExpandedChange: (messageId: string, expanded: boolean) => void;
  pinnedMessageIndex?: number;
  onDiffOpenChange: (messageId: string, open: boolean) => void;
  projectPath?: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  virtualizerRef?: ChatVirtualizerRef;
  onContentChange: () => void;
  onEditMessage: (message: ChatMessage) => void;
  onImageContextMenu: (event: React.MouseEvent, imageSrc: string) => void;
  onVideoContextMenu: (event: React.MouseEvent, videoPath: string) => void;
  onOpenImage: (src: string) => void;
  onOpenFile: (path: string, options?: { preview?: boolean }) => void;
  onToggleAssistantProcess: (messageId: string, anchor?: HTMLElement | null) => void;
  onToggleAssistantProcessEntry: (messageId: string, entryId: string, anchor?: HTMLElement | null, expanded?: boolean) => void;
  onPreserveScroll: (action: () => void, anchor?: HTMLElement | null) => void;
  onForkMessage: (message: ChatMessage) => void;
  forkingMessageId: string | null;
  onResendMessage: (message: ChatMessage) => void;
  stickyPortalTarget?: HTMLElement | null;
};

const VirtualMessagesViewport = memo(function ChatMessagesViewport({
  messages,
  receivedUserMessages,
  activeTurnId,
  activeCompactionMessageId,
  processTerminalState,
  expandThinkingWhileRunning,
  outputDetailLevel,
  showWorking,
  expandedUserMessageIds,
  onUserMessageExpandedChange,
  pinnedMessageIndex,
  onDiffOpenChange,
  projectPath,
  scrollRef,
  virtualizerRef,
  onContentChange,
  onEditMessage,
  onImageContextMenu,
  onVideoContextMenu,
  onOpenImage,
  onOpenFile,
  onToggleAssistantProcess,
  onToggleAssistantProcessEntry,
  onPreserveScroll,
  onForkMessage,
  forkingMessageId,
  onResendMessage,
  stickyPortalTarget,
}: ChatMessagesViewportProps) {
  // 流式期间消息对象会持续替换，但消息 ID 通常不变。缓存 ID 列表，
  // 这样尾部内容更新不会每 120ms 重新 map 全部历史消息；只有新增消息、
  // 会话切换或首尾 ID 变化时才重建。
  const messageKeyCacheRef = useRef<{
    count: number;
    firstId: string | null;
    lastId: string | null;
    keys: string[];
  }>({ count: -1, firstId: null, lastId: null, keys: [] });
  const messageKeys = useMemo(() => {
    const cache = messageKeyCacheRef.current;
    const count = messages.length;
    const firstId = messages[0]?.id || null;
    const lastId = messages[count - 1]?.id || null;
    if (
      cache.count === count
      && cache.firstId === firstId
      && cache.lastId === lastId
    ) {
      return cache.keys;
    }

    const appended = count === cache.count + 1
      && firstId === cache.firstId
      && messages[count - 2]?.id === cache.lastId
      && !!lastId;
    cache.keys = appended
      ? [...cache.keys, lastId]
      : messages.map((message) => message.id);
    cache.count = count;
    cache.firstId = firstId;
    cache.lastId = lastId;
    return cache.keys;
  }, [messages]);
  const itemKeys = useMemo(
    () => showWorking ? [...messageKeys, "__chat-working__"] : messageKeys,
    [messageKeys, showWorking],
  );
  const pinnedIndexes = useMemo(() => {
    const next = new Set<number>();
    messages.forEach((message, index) => {
      if (message.role === "assistant" && message.process?.expanded) next.add(index);
    });
    if (pinnedMessageIndex !== undefined) next.add(pinnedMessageIndex);
    return next.size > 0 ? next : undefined;
  }, [messages, pinnedMessageIndex]);
  const { virtualizer, handle } = useChatVirtualizer({
    count: itemKeys.length,
    itemKeys,
    scrollRef,
    pinnedIndexes,
    estimateSize: (index) => index < messages.length
      ? estimateChatMessageHeight(messages[index])
      : 40,
    // useChatScroll exclusively owns bottom-following. Start anchoring keeps
    // virtual row measurement from independently pulling a paused reader down.
    anchorTo: "start",
  });
  useExposeChatVirtualizer(virtualizerRef, handle);

  useLayoutEffect(() => {
    // 行高变化由 virtualizer 的 measureElement / ResizeObserver 负责；这里
    // 只在条数变化或工作占位出现/消失时触发一次底部协调，避免流式正文每次
    // 更新都同步读取 scrollHeight。
    onContentChange();
  }, [messages.length, onContentChange, showWorking]);

  return (
    <div
      className="chat-virtual-content chat-message-virtual-content"
      style={{ height: `${virtualizer.getTotalSize()}px` }}
    >
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const message = messages[virtualRow.index];
        const isWorking = !message && showWorking && virtualRow.index === messages.length;
        return (
          <div
            key={virtualRow.key}
            ref={virtualizer.measureElement}
            data-index={virtualRow.index}
            data-msg-id={message?.id}
            className="chat-virtual-row"
            style={{ transform: `translateY(${virtualRow.start}px)` }}
          >
            {message ? (
              <ChatMessageItem
                messageIndex={virtualRow.index}
                msg={message}
                receivedUserMessage={receivedUserMessages[message.id]}
                turnRunning={message.id === activeTurnId}
                compactionRunning={message.id === activeCompactionMessageId}
                processTerminalState={processTerminalState}
                expandThinkingWhileRunning={expandThinkingWhileRunning}
                outputDetailLevel={outputDetailLevel}
                userMessageExpanded={expandedUserMessageIds.has(message.id)}
                onUserMessageExpandedChange={onUserMessageExpandedChange}
                onDiffOpenChange={onDiffOpenChange}
                projectPath={projectPath}
                onEditMessage={onEditMessage}
                onImageContextMenu={onImageContextMenu}
                onVideoContextMenu={onVideoContextMenu}
                onOpenImage={onOpenImage}
                onOpenFile={onOpenFile}
                onToggleAssistantProcess={onToggleAssistantProcess}
                onToggleAssistantProcessEntry={onToggleAssistantProcessEntry}
                onPreserveScroll={onPreserveScroll}
                onForkMessage={onForkMessage}
                forkingMessageId={forkingMessageId}
                onResendMessage={onResendMessage}
                stickyPortalTarget={stickyPortalTarget}
              />
            ) : isWorking ? (
              <div className="chat-working">
                <div className="chat-working-spinner" />
                <span>正在处理您的请求...</span>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
});

const ChatMessagesView = memo(function ChatMessagesView({
  activeSessionId,
  historyReady,
  sessionInitializing,
  currentSessionRunning,
  currentSessionStatus,
  currentSessionCompacting,
  projectPath,
  scrollRef,
  showScrollBottom,
  userMsgHistoryOpen,
  userMsgHistoryRef,
  onMessagesScroll,
  onLoadOlderMessages,
  onScrollToBottom,
  onContentChange,
  onEditMessage,
  onImageContextMenu,
  onVideoContextMenu,
  onOpenImage,
  onOpenFile,
  onToggleAssistantProcess,
  onToggleAssistantProcessEntry,
  onPreserveScroll,
  onForkMessage,
  forkingMessageId,
  onResendMessage,
  expandThinkingWhileRunning,
  outputDetailLevel,
  onUserMsgHistoryOpenChange,
  onScrollToMessage,
  virtualizerRef,
}: ChatMessagesViewProps) {
  const messages = useChatStore((state) => state.messages);
  const activeTurnId = getActiveAssistantTurnId(messages, currentSessionRunning);
  const activeCompactionMessageId = currentSessionRunning && currentSessionCompacting
    ? [...messages].reverse().find((message) => (
        message.systemType === "context_compaction" && message.compactionState === "running"
      ))?.id || null
    : null;
  const processTerminalState: ProcessTerminalViewState = currentSessionStatus === "error"
    ? "error"
    : "completed";
  const activeProcessWithTodos = messages.find((msg) => (
    msg.id === activeTurnId && !!msg.process && hasNativeTodoSteps(msg.process)
  ))?.process;
  const [stickyPortalTarget, setStickyPortalTarget] = useState<HTMLDivElement | null>(null);
  const [expandedUserMessageIds, setExpandedUserMessageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeDiffMessageId, setActiveDiffMessageId] = useState<string | null>(null);
  const [previousUserTargetId, setPreviousUserTargetId] = useState<string | null>(null);
  const setStickyPortalTargetRef = useCallback((element: HTMLDivElement | null) => {
    setStickyPortalTarget(element);
  }, []);
  useEffect(() => {
    setExpandedUserMessageIds(new Set());
    setActiveDiffMessageId(null);
    setPreviousUserTargetId(null);
  }, [activeSessionId]);

  // 历史消息按页从 SQLite 恢复。滚动到顶部时追加更早消息，并补偿
  // prepend 前后的 scrollHeight，避免视口内容跳动。
  const olderMessagesLoadingRef = useRef(false);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const handleLoadOlder = () => {
      if (olderMessagesLoadingRef.current || element.scrollTop > 80) return;
      olderMessagesLoadingRef.current = true;
      const previousHeight = element.scrollHeight;
      void onLoadOlderMessages().finally(() => {
        requestAnimationFrame(() => {
          const current = scrollRef.current;
          if (current && current.scrollHeight > previousHeight) {
            current.scrollTop += current.scrollHeight - previousHeight;
          }
          olderMessagesLoadingRef.current = false;
        });
      });
    };
    element.addEventListener("scroll", handleLoadOlder, { passive: true });
    return () => element.removeEventListener("scroll", handleLoadOlder);
  }, [onLoadOlderMessages, scrollRef]);

  const handleUserMessageExpandedChange = useCallback((messageId: string, expanded: boolean) => {
    setExpandedUserMessageIds((current) => {
      const next = new Set(current);
      if (expanded) next.add(messageId);
      else next.delete(messageId);
      return next;
    });
  }, []);
  const handleDiffOpenChange = useCallback((messageId: string, open: boolean) => {
    setActiveDiffMessageId(open ? messageId : null);
  }, []);
  // 全局「返回上一条发言」按钮：若视口中已有用户气泡，就定位到它的上一条；
  // 否则定位到视口上方最近的用户发言。消息正文流式增长时消息数组引用会变化，
  // 但目标计算只需要在滚动、窗口变化、新增消息和会话切换时刷新；用 ref 读取
  // 最新消息，避免每次流式 delta 都重新绑定事件并读取大量 DOM 几何信息。
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const refreshPreviousUserTarget = useCallback(() => {
    const currentMessages = messagesRef.current;
    const el = scrollRef.current;
    if (!el) {
      setPreviousUserTargetId(null);
      return;
    }

    const speechIndexes = currentMessages.reduce<number[]>((indexes, message, index) => {
      if (isUserSpeechMessage(message)) indexes.push(index);
      return indexes;
    }, []);
    if (speechIndexes.length === 0) {
      setPreviousUserTargetId(null);
      return;
    }

    const speechIndexSet = new Set(speechIndexes);
    const containerRect = el.getBoundingClientRect();
    const viewportTop = containerRect.top + 1;
    const viewportBottom = containerRect.bottom - 1;
    const mountedRows = Array.from(el.querySelectorAll<HTMLElement>(
      ".chat-message-virtual-content > .chat-virtual-row",
    )).flatMap((row) => {
      const index = Number(row.dataset.index);
      if (!Number.isInteger(index) || index > currentMessages.length) return [];
      return [{ row, index, rect: row.getBoundingClientRect() }];
    });

    // 部分露在视口顶部的用户气泡也算当前气泡，避免轻微滚动后又把目标
    // 错误切回这条发言。若同时有多条可见，使用位置最靠上的一条。
    const visibleSpeechIndex = mountedRows
      .filter(({ index }) => speechIndexSet.has(index))
      .flatMap(({ row, index }) => {
        const bubble = row.querySelector<HTMLElement>(".chat-bubble.user");
        if (!bubble) return [];
        const rect = bubble.getBoundingClientRect();
        if (rect.bottom <= viewportTop || rect.top >= viewportBottom) return [];
        return [{ index, top: rect.top }];
      })
      .sort((left, right) => left.top - right.top)[0]?.index ?? null;

    // 没有用户气泡可见时，按真实 DOM 几何位置确定视口顶部所在的行。
    // 不直接比较 virtualItem.start 与 scrollTop：前者相对虚拟内容，后者相对
    // 滚动容器，两者坐标原点不同，会导致目标随滚动位置随机漂移。
    const rowAtOrAboveViewport = mountedRows
      .filter(({ rect }) => rect.top <= viewportTop)
      .sort((left, right) => right.rect.top - left.rect.top)[0];
    const firstRowBelowViewport = mountedRows
      .filter(({ rect }) => rect.top > viewportTop)
      .sort((left, right) => left.rect.top - right.rect.top)[0];
    const viewportMessageIndex = rowAtOrAboveViewport?.index
      ?? firstRowBelowViewport?.index
      ?? null;
    const targetIndex = resolvePreviousUserTargetIndex(
      speechIndexes,
      visibleSpeechIndex,
      viewportMessageIndex,
    );
    setPreviousUserTargetId(targetIndex === null ? null : currentMessages[targetIndex].id);
  }, [scrollRef]);
  const previousUserTarget = previousUserTargetId
    ? messages.find((message) => message.id === previousUserTargetId)
    : undefined;
  const previousUserTargetPreview = previousUserTarget ? getChatMessagePreviewText(previousUserTarget) : "";
  const previousUserTargetTip = previousUserTargetPreview && previousUserTargetPreview.trim()
    ? (previousUserTargetPreview.length > 120
        ? `${previousUserTargetPreview.slice(0, 120)}…`
        : previousUserTargetPreview)
    : "返回我的上一条发言";
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(refreshPreviousUserTarget);
    };
    el.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [refreshPreviousUserTarget, scrollRef]);
  useLayoutEffect(() => {
    refreshPreviousUserTarget();
  }, [messages.length, refreshPreviousUserTarget]);
  const activeDiffMessageIndex = activeDiffMessageId
    ? messages.findIndex((message) => message.id === activeDiffMessageId)
    : -1;
  const receivedUserMessages = useMemo(() => {
    const byAssistantId: Record<string, ChatMessage> = {};
    let latestUserMessage: ChatMessage | undefined;
    for (const message of messages) {
      if (isUserSpeechMessage(message)) {
        latestUserMessage = message;
      } else if (message.role === "assistant" && message.process && latestUserMessage) {
        byAssistantId[message.id] = latestUserMessage;
      }
    }
    return byAssistantId;
  }, [messages]);

  return (
    <div className={`chat-messages-area ${activeProcessWithTodos ? "has-todo-summary" : ""}`}>
      <div
        ref={scrollRef}
        className="chat-messages"
        data-previous-message-visible={previousUserTarget ? "true" : "false"}
        onScroll={onMessagesScroll}
      >
        <div ref={setStickyPortalTargetRef} className="chat-process-sticky-layer">
          {previousUserTarget && (
            <div className="chat-sticky-previous-message" data-visible="true">
              <button
                type="button"
                className="chat-process-sticky-toggle"
                onClick={() => onScrollToMessage(previousUserTarget.id)}
                title={previousUserTargetTip}
                aria-label={`返回我的上一条发言${previousUserTargetPreview ? `：${previousUserTargetPreview}` : ""}`}
              >
                <svg
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 15 6-6 6 6" />
                </svg>
              </button>
            </div>
          )}
        </div>
        <UserMessageHistoryControl
          open={userMsgHistoryOpen}
          anchorRef={userMsgHistoryRef}
          onOpenChange={onUserMsgHistoryOpenChange}
          onScrollToMessage={onScrollToMessage}
        />
        {activeSessionId && !historyReady ? (
          <div className="chat-loading-agent">
            <div className="chat-working-spinner" />
            <span>正在载入会话...</span>
          </div>
        ) : (
          <>
            {messages.length === 0 && (
              // 新建会话：后端还在初始化时用转圈占位，避免用户对着“发送消息开始对话”
              // 却发不出去（发送按钮此时是置灰的）。已有历史的消息不受影响。
              sessionInitializing ? (
                <div className="chat-loading-agent chat-session-waking">
                  <div className="chat-working-spinner" />
                  <span>正在启动会话后端...</span>
                </div>
              ) : (
                <div className="chat-empty">发送消息开始对话</div>
              )
            )}
            <ChatMessagesViewport
              messages={messages}
              receivedUserMessages={receivedUserMessages}
              activeTurnId={activeTurnId}
              activeCompactionMessageId={activeCompactionMessageId}
              processTerminalState={processTerminalState}
              expandThinkingWhileRunning={expandThinkingWhileRunning}
              outputDetailLevel={outputDetailLevel}
              showWorking={currentSessionRunning && messages.length > 0 && messages[messages.length - 1].role === "user"}
              expandedUserMessageIds={expandedUserMessageIds}
              onUserMessageExpandedChange={handleUserMessageExpandedChange}
              pinnedMessageIndex={activeDiffMessageIndex >= 0 ? activeDiffMessageIndex : undefined}
              onDiffOpenChange={handleDiffOpenChange}
              projectPath={projectPath}
              scrollRef={scrollRef}
              virtualizerRef={virtualizerRef}
              stickyPortalTarget={stickyPortalTarget}
              onContentChange={onContentChange}
              onEditMessage={onEditMessage}
              onImageContextMenu={onImageContextMenu}
              onVideoContextMenu={onVideoContextMenu}
              onOpenImage={onOpenImage}
              onOpenFile={onOpenFile}
              onToggleAssistantProcess={onToggleAssistantProcess}
              onToggleAssistantProcessEntry={onToggleAssistantProcessEntry}
              onPreserveScroll={onPreserveScroll}
              onForkMessage={onForkMessage}
              forkingMessageId={forkingMessageId}
              onResendMessage={onResendMessage}
            />
          </>
        )}
      </div>

      {/* 底部悬浮区（竖排）：Subagent → Todo → 回到底部；各自没有内容时自身不渲染。 */}
      <div className="chat-floating-status">
        <SubagentMonitor sessionId={activeSessionId} />
        {activeProcessWithTodos && (
          <TodoSummaryPill process={activeProcessWithTodos} outputDetailLevel={outputDetailLevel} />
        )}
        {showScrollBottom && (
          <button className="chat-scroll-bottom" onClick={onScrollToBottom} title="返回底部">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14" />
              <path d="M19 12l-7 7-7-7" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
});

const MessageQueueDispatcher = memo(function MessageQueueDispatcher({
  sessionRuntimeRef,
  sendPayloadNow,
  editingQueuedMessageId,
}: MessageQueueDispatcherProps) {
  const messageQueues = useChatStore((state) => state.messageQueues);
  const queueEditLocks = useChatStore((state) => state.queueEditLocks);
  const compactingSessions = useChatStore((state) => state.compactingSessions);
  const {
    clearQueuedMessageError,
    markQueuedMessageSending,
    removeQueuedMessage,
    upsertQueuedMessage,
  } = useChatStore(useShallow((state) => ({
    clearQueuedMessageError: state.clearQueuedMessageError,
    markQueuedMessageSending: state.markQueuedMessageSending,
    removeQueuedMessage: state.removeQueuedMessage,
    upsertQueuedMessage: state.upsertQueuedMessage,
  })));
  const agentStatuses = useProjectStore((state) => state.agentStatuses);
  const initializedSessionIds = useProjectStore((state) => state.initializedSessionIds);
  const queueDispatchingRef = useRef<Set<string>>(new Set());
  const queueRetryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const queueRetryAttemptsRef = useRef<Map<string, number>>(new Map());
  const queueRetryReadyRef = useRef<Set<string>>(new Set());
  const [queueRetryVersion, setQueueRetryVersion] = useState(0);

  const clearQueueRetry = useCallback((sessionId: string) => {
    const timer = queueRetryTimersRef.current.get(sessionId);
    if (timer) clearTimeout(timer);
    queueRetryTimersRef.current.delete(sessionId);
    queueRetryAttemptsRef.current.delete(sessionId);
    queueRetryReadyRef.current.delete(sessionId);
  }, []);

  const scheduleQueueRetry = useCallback((sessionId: string) => {
    if (queueRetryTimersRef.current.has(sessionId)) return;
    const attempt = (queueRetryAttemptsRef.current.get(sessionId) || 0) + 1;
    queueRetryAttemptsRef.current.set(sessionId, attempt);
    const delay = Math.min(
      QUEUE_RETRY_MAX_DELAY_MS,
      QUEUE_RETRY_BASE_DELAY_MS * (2 ** Math.min(attempt - 1, QUEUE_RETRY_MAX_EXPONENT)),
    );
    const timer = setTimeout(() => {
      queueRetryTimersRef.current.delete(sessionId);
      queueRetryReadyRef.current.add(sessionId);
      setQueueRetryVersion((version) => version + 1);
    }, delay);
    queueRetryTimersRef.current.set(sessionId, timer);
  }, []);

  useEffect(() => () => {
    for (const timer of queueRetryTimersRef.current.values()) clearTimeout(timer);
    queueRetryTimersRef.current.clear();
    queueRetryAttemptsRef.current.clear();
    queueRetryReadyRef.current.clear();
  }, []);

  useEffect(() => {
    for (const sessionId of queueRetryTimersRef.current.keys()) {
      if (!(messageQueues[sessionId] || []).some((item) => item.status === "queued")) {
        clearQueueRetry(sessionId);
      }
    }
    for (const [sessionId, queue] of Object.entries(messageQueues)) {
      if (queue.length === 0) {
        clearQueueRetry(sessionId);
        continue;
      }
      if (queueDispatchingRef.current.has(sessionId)) continue;
      if (!initializedSessionIds.has(sessionId)) continue;
      const nextItem = queue.find((item) => item.status === "queued");
      if (!nextItem) continue;
      // 队列头部的消息正在被编辑（本地弹窗或远程客户端）时暂停本会话派发：
      // 不跳过它去发后面的消息，保持队列顺序；编辑结束后恢复发送。
      if (nextItem.id === editingQueuedMessageId || queueEditLocks[nextItem.id]) continue;
      const runtime = sessionRuntimeRef.current[sessionId];
      const forceBackendRecheck = queueRetryReadyRef.current.has(sessionId);
      if (
        !forceBackendRecheck &&
        (runtime?.processActive || agentStatuses[sessionId] === "running" || compactingSessions[sessionId])
      ) {
        // Renderer lifecycle events can be delayed or lost even after the
        // backend has become idle. Keep a bounded backend probe alive for an
        // existing queue instead of waiting indefinitely for another render
        // state transition. sendPayloadNow rechecks authoritative backend
        // activity and requeues the same item in place while it is still busy.
        scheduleQueueRetry(sessionId);
        continue;
      }

      queueRetryReadyRef.current.delete(sessionId);
      queueDispatchingRef.current.add(sessionId);
      clearQueuedMessageError(sessionId, nextItem.id);
      markQueuedMessageSending(sessionId, nextItem.id);
      void sendPayloadNow(sessionId, nextItem, {
        planModeEnabled: !!nextItem.planModeEnabled,
        permissionMode: nextItem.permissionMode,
        queueIfRunning: true,
        clientMessageId: nextItem.id,
      }).then((result) => {
        if (!isOpenQueueSession(sessionId)) {
          clearQueueRetry(sessionId);
          return;
        }
        if (result.queued) {
          scheduleQueueRetry(sessionId);
          return;
        }
        clearQueueRetry(sessionId);
        if (result.abandoned) {
          removeQueuedMessage(sessionId, nextItem.id);
          return;
        }
        if (result.error) {
          upsertQueuedMessage({
            ...nextItem,
            status: "failed",
            error: result.error,
          });
          return;
        }
        removeQueuedMessage(sessionId, nextItem.id);
      }).catch((error) => {
        clearQueueRetry(sessionId);
        if (!isOpenQueueSession(sessionId)) return;
        upsertQueuedMessage({
          ...nextItem,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }).finally(() => {
        queueDispatchingRef.current.delete(sessionId);
        if ((useChatStore.getState().messageQueues[sessionId] || []).some((item) => item.status === "queued")) {
          setQueueRetryVersion((version) => version + 1);
        }
      });
    }
  }, [
    agentStatuses,
    clearQueueRetry,
    clearQueuedMessageError,
    compactingSessions,
    editingQueuedMessageId,
    initializedSessionIds,
    markQueuedMessageSending,
    messageQueues,
    queueRetryVersion,
    queueEditLocks,
    removeQueuedMessage,
    scheduleQueueRetry,
    sendPayloadNow,
    sessionRuntimeRef,
    upsertQueuedMessage,
  ]);

  return null;
});

const ChatMessagesViewport = VirtualMessagesViewport;

const IMAGE_UNSUPPORTED_HINT = "当前模型未标记支持图片输入，请切换支持图片的模型，或在 Agent 配置中启用该模型的图片能力。";

/**
 * Show one red hint bubble when the active model does not accept images.
 * Each send attempt appends one hint; several images in a single send still
 * count as one because they share a single send action. The unsent message is
 * left untouched in the composer.
 */
function addImageUnsupportedHint(sessionId: string) {
  useChatStore.getState().addMessage({
    id: crypto.randomUUID(),
    role: "system",
    content: IMAGE_UNSUPPORTED_HINT,
    timestamp: Date.now(),
  }, sessionId);
}

type ChatPanelProps = {
  sendKey?: string;
  previousMessageKey?: string;
  nextMessageKey?: string;
};

export function ChatPanel({
  sendKey = "normal",
  previousMessageKey = "Ctrl+Up",
  nextMessageKey = "Ctrl+Down",
}: ChatPanelProps) {
  const isStreaming = useChatStore((state) => state.isStreaming);
  const activeAgentId = useChatStore((state) => state.activeAgentId);
  const currentModel = useChatStore((state) => state.currentModel);
  const availableModels = useChatStore((state) => state.availableModels);
  const favoriteModels = useChatStore((state) => state.favoriteModels);
  const thinkingLevel = useChatStore((state) => state.thinkingLevel);
  const {
    addMessage,
    setStreaming,
    setCurrentModel,
    setAvailableModels,
    toggleFavorite,
    setThinkingLevel,
    setDraftText,
    setDraftDocument,
    replaceSessionDraft,
    addPendingImage: addPendingImageToDraft,
    addPendingVideo: addPendingVideoToDraft,
    removePendingImage,
    removePendingVideo,
    removePendingFile,
    addPendingPathAttachment,
    removePendingPathAttachment,
    upsertSessionReference: upsertDraftSessionReference,
    removeSessionReference: removeDraftSessionReference,
    clearSessionDraft,
    removeQueuedMessage,
    toggleAssistantProcess,
    toggleAssistantProcessEntry,
  } = useChatStore(useShallow((state) => ({
    addMessage: state.addMessage,
    setStreaming: state.setStreaming,
    setCurrentModel: state.setCurrentModel,
    setAvailableModels: state.setAvailableModels,
    toggleFavorite: state.toggleFavorite,
    setThinkingLevel: state.setThinkingLevel,
    setDraftText: state.setDraftText,
    setDraftDocument: state.setDraftDocument,
    replaceSessionDraft: state.replaceSessionDraft,
    addPendingImage: state.addPendingImage,
    addPendingVideo: state.addPendingVideo,
    removePendingImage: state.removePendingImage,
    removePendingVideo: state.removePendingVideo,
    removePendingFile: state.removePendingFile,
    addPendingPathAttachment: state.addPendingPathAttachment,
    removePendingPathAttachment: state.removePendingPathAttachment,
    upsertSessionReference: state.upsertSessionReference,
    removeSessionReference: state.removeSessionReference,
    clearSessionDraft: state.clearSessionDraft,
    removeQueuedMessage: state.removeQueuedMessage,
    toggleAssistantProcess: state.toggleAssistantProcess,
    toggleAssistantProcessEntry: state.toggleAssistantProcessEntry,
  })));

  const activeProjectId = useProjectStore((state) => state.activeProjectId);
  const projects = useProjectStore((state) => state.projects);
  const activeSessionId = useProjectStore((state) => state.activeSessionId);
  // 只订阅当前会话的消息。后台其它会话流式更新时，sessionMessages
  // 字典引用会变化，但不应让整个 ChatPanel 跟着重渲染。
  const sessionMessages = useChatStore((state) => (
    activeSessionId ? state.sessionMessages[activeSessionId] || EMPTY_SESSION_MESSAGES : EMPTY_SESSION_MESSAGES
  ));
  const activeSessionAgentStatus = useProjectStore((state) =>
    activeSessionId ? state.agentStatuses[activeSessionId] : undefined
  );
  const activeSessionInitialized = useProjectStore((state) =>
    activeSessionId ? state.initializedSessionIds.has(activeSessionId) : false
  );
  const activeSessionInitializing = useProjectStore((state) =>
    activeSessionId ? state.initializingSessionIds.has(activeSessionId) : false
  );
  const activeSessionMessagesLoaded = useChatStore((state) =>
    activeSessionId ? state.sessionMessagesLoaded[activeSessionId] === true : false
  );
  const {
    removeSessionReference: removePersistedSessionReference,
  } = useProjectStore(useShallow((state) => ({
    removeSessionReference: state.removeSessionReference,
  })));
  const triggerAddProject = useAppStore((state) => state.triggerAddProject);
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeSession = activeProject?.sessions.find((s) => s.id === activeSessionId);
  const activeWorkspacePath = activeSession?.workspace?.rootPath || activeProject?.path || "";
  const activeSessionTitle = activeSession
    ? getSessionHeaderTitle(activeSession, sessionMessages)
    : "";
  const messages = useChatStore((state) => state.messages);
  // 历史就绪和后端就绪是两条独立通路：会话被空闲回收后重新点开时，先展示
  // SQLite 里的历史，把“唤醒后端”降级成输入框上的非阻塞提示。
  const activeSessionHistoryReady = !activeSessionId
    || activeSessionMessagesLoaded
    || messages.length > 0;
  useEffect(() => {
    if (!activeSessionId) return;
    if (useChatStore.getState().sessionMessagesLoaded[activeSessionId]) return;
    void ensureSessionMessagesLoaded(activeSessionId);
  }, [activeSessionId]);
  const [scrollHeaderTitle, setScrollHeaderTitle] = useState<string | null>(null);
  const [scrollHeaderMessageId, setScrollHeaderMessageId] = useState<string | null>(null);
  const currentAgentId = activeSession?.agentId || activeAgentId;

  const copySessionHandoff = useCallback(async () => {
    if (!activeSessionId) return;
    const summary = buildSessionHandoff({
      // 与「引用会话」快照使用同一个标题规则（首条用户发言），
      // 否则同一条消息里的两份摘要会出现不同标题。
      title: activeSession ? getSessionReferenceTitle(activeSession, sessionMessages) : activeSessionTitle,
      projectName: activeProject?.name,
      agentName: getAgentName(currentAgentId),
      messages: sessionMessages,
    });
    try {
      await navigator.clipboard.writeText(summary);
      showFloatingToastMessage("交接摘要已复制");
    } catch {
      showFloatingToastMessage("复制失败");
    }
  }, [activeSession, activeSessionId, activeSessionTitle, activeProject?.name, currentAgentId, sessionMessages]);

  const copyReferenceHandoff = useCallback(async (reference: SessionReference) => {
    try {
      await navigator.clipboard.writeText(renderSessionHandoffFromBody(reference.sourceTitle, reference.summary));
      showFloatingToastMessage("交接摘要已复制");
    } catch {
      showFloatingToastMessage("复制失败");
    }
  }, []);

  const updateSessionWorkspace = useCallback((workspace: SessionWorkspace) => {
    if (!activeProject || !activeSession) return;
    useProjectStore.getState().setSessionWorkspace(activeProject.id, activeSession.id, workspace);
  }, [activeProject, activeSession]);

  const activeDraft = useChatStore(useShallow((state) => {
    const draft = activeSessionId
      ? state.sessionDrafts[activeSessionId] || EMPTY_CHAT_DRAFT
      : EMPTY_CHAT_DRAFT;
    return {
      text: draft.text,
      document: draft.document,
      action: draft.action,
      pendingFiles: draft.pendingFiles,
      pendingImages: draft.pendingImages,
      pendingVideos: draft.pendingVideos,
      pendingPathAttachments: draft.pendingPathAttachments,
      sessionReferences: draft.sessionReferences,
    };
  }));
  const pendingImages = activeDraft.pendingImages;
  const pendingVideos = activeDraft.pendingVideos || [];
  const pendingFiles = activeDraft.pendingFiles;
  const pendingPathAttachments = activeDraft.pendingPathAttachments;
  const activeComposerDocument = useMemo(
    () => withoutComposerImages(activeDraft.document || documentFromDraftParts(activeDraft)),
    [activeDraft]
  );
  const legacySessionReferences = activeSession?.references || [];
  const activeSessionReferences = useMemo(
    () => activeDraft.sessionReferences.length > 0 ? activeDraft.sessionReferences : legacySessionReferences,
    [activeDraft.sessionReferences, legacySessionReferences]
  );
  const activeSessionForkContext = activeSession?.forkContext;
  const activeQueuedMessages = useChatStore(useShallow((state) =>
    activeSessionId ? state.messageQueues[activeSessionId] || EMPTY_QUEUED_MESSAGES : EMPTY_QUEUED_MESSAGES
  ));
  const activeSessionCompacting = useChatStore((state) =>
    activeSessionId ? state.compactingSessions[activeSessionId] === true : false
  );
  // 收尾型压缩（本轮对话结束后才开始）没有后续对话；压缩阶段未知时也维持不引导。
  const activeSessionCompactionBlocksGuidance = useChatStore((state) =>
    activeSessionId
      ? state.compactingSessions[activeSessionId] === true
        && state.compactionPostTurnSessions[activeSessionId] !== false
      : false
  );
  const activeSessionContextUsage = useChatStore((state) =>
    activeSessionId ? state.contextUsageBySession[activeSessionId] : undefined
  );
  // 主进程做自动压缩判定要「用量 / 窗口」两个数，而有的后端上报用量时不带窗口。
  // 界面这边从模型目录已经知道窗口了，同步过去当兜底（后端上报的优先）。
  const syncedContextWindowRef = useRef("");
  useEffect(() => {
    const contextWindow = currentModel?.contextWindow;
    if (!activeSessionId || !currentModel || !contextWindow) return;
    const key = [activeSessionId, currentModel.provider, currentModel.id, contextWindow].join(":");
    if (syncedContextWindowRef.current === key) return;
    syncedContextWindowRef.current = key;
    const sync = window.electronAPI.agentSyncContextWindow;
    if (typeof sync !== "function") return;
    void sync(activeSessionId, contextWindow, {
      provider: currentModel.provider,
      id: currentModel.id,
    }).catch(() => undefined);
  }, [activeSessionId, currentModel?.provider, currentModel?.id, currentModel?.contextWindow]);
  const activeSessionSupportsGuidance = supportsGuidance(activeSession?.agentId || activeAgentId);
  const activeSessionSupportsActions = supportsAgentActions(activeSession?.agentId || activeAgentId);
  const openSessions = useMemo(
    () => activeProject?.sessions.filter((session) => !session.closed) || [],
    [activeProject?.sessions]
  );
  const openSessionIds = useMemo(() => {
    const sessionIds = new Set<string>();
    for (const project of projects) {
      for (const session of project.sessions) {
        if (!session.closed) sessionIds.add(session.id);
      }
    }
    return sessionIds;
  }, [projects]);
  const [modelProviderOrder, setModelProviderOrder] = useState<string[]>([]);
  // 渠道 id → 渠道名：模型下拉的一级标题显示这个，不要暴露内部 id。
  const [modelProviderNames, setModelProviderNames] = useState<Record<string, string>>({});
  const modelProviders = useMemo(
    () => getOrderedModelProviders(
      availableModels.length > 0 ? includeCurrentModel(availableModels, currentModel) : [],
      modelProviderOrder,
    ),
    [availableModels, currentModel, modelProviderOrder]
  );

  const refreshModelProviderOrder = useCallback(async (agentId: string) => {
    try {
      const result = await window.electronAPI.agentConfigList(agentId);
      if (!result.success || !result.config) {
        setModelProviderOrder([]);
        setModelProviderNames({});
        return;
      }
      setModelProviderOrder(result.config.providers.map((provider) => provider.providerId));
      setModelProviderNames(Object.fromEntries(
        result.config.providers.map((provider) => [provider.providerId, provider.displayName || provider.providerId]),
      ));
    } catch {
      setModelProviderOrder([]);
      setModelProviderNames({});
    }
  }, []);

  useEffect(() => {
    void refreshModelProviderOrder(currentAgentId);
  }, [currentAgentId, refreshModelProviderOrder]);

  const inputValueRef = useRef("");
  const composerHistoryRef = useRef(new ComposerHistoryController());
  const inputHasTextRef = useRef(false);
  const [inputHasText, setInputHasText] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  const [zoomImage, setZoomImage] = useState<string | null>(null);
  const [zoomVideo, setZoomVideo] = useState<string | null>(null);
  const [videoContextMenu, setVideoContextMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [mediaBaseUrl, setMediaBaseUrl] = useState("");
  const [imageContextMenu, setImageContextMenu] = useState<{ x: number; y: number; src: string } | null>(null);
  const [previewFile, setPreviewFile] = useState<string | null>(null);
  const [userMsgHistoryOpen, setUserMsgHistoryOpen] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [planModeEnabled, setPlanModeEnabled] = useState(false);
  const [expandThinkingWhileRunning, setExpandThinkingWhileRunning] = useState(false);
  const [outputDetailLevel, setOutputDetailLevel] = useState<OutputDetailLevel>(DEFAULT_OUTPUT_DETAIL_LEVEL);
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>("auto");
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [modelConfigAgentId, setModelConfigAgentId] = useState<string | null>(null);
  const [agentReloadConfirmOpen, setAgentReloadConfirmOpen] = useState(false);
  const [contextUsageOpen, setContextUsageOpen] = useState(false);
  const contextRingRef = useRef<HTMLButtonElement>(null);
  const [tokenUsageOpen, setTokenUsageOpen] = useState(false);
  const tokenUsageRef = useRef<HTMLButtonElement>(null);
  // 重启/热重载后事件流不会重放：当前会话没有实时用量时，
  // 用磁盘里上次已知的值补一次，避免标题栏与弹窗显示空数据。
  useEffect(() => {
    if (!activeSessionId) return;
    if (useChatStore.getState().contextUsageBySession[activeSessionId]) return;
    const persisted = getSessionContextUsage(activeSessionId);
    if (persisted) useChatStore.getState().setSessionContextUsage(activeSessionId, persisted);
  }, [activeSessionId]);
  // 弹窗展示的是当前会话的用量，切会话时关闭，避免看到上一个会话的明细。
  useEffect(() => {
    setContextUsageOpen(false);
    setTokenUsageOpen(false);
  }, [activeSessionId]);
  const [agentReloading, setAgentReloading] = useState(false);
  const [agentReloadError, setAgentReloadError] = useState("");
  const [queueEditingId, setQueueEditingId] = useState<string | null>(null);
  const userMsgHistoryRef = useRef<HTMLDivElement>(null);
  const referenceRef = useRef<HTMLDivElement>(null);
  const chatPanelRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<InlineComposerEditorHandle>(null);
  const modelRef = useRef<HTMLDivElement>(null);
  const thinkingRef = useRef<HTMLDivElement>(null);
  const permissionRef = useRef<HTMLDivElement>(null);
  const sessionRuntimeRef = useRef<Record<string, SessionRuntime>>({});
  const forkingMessageIdRef = useRef<string | null>(null);
  const {
    attachmentError,
    addPendingImage: addPendingImageFile,
    clearAttachmentError,
    showAttachmentError,
    handlePaste,
  } = usePendingImages((image) => {
    addPendingImageToDraft(image);
  });

  useEffect(() => {
    const handleComposerInsert = (event: Event) => {
      const composerEvent = event as CustomEvent<ComposerInsertEventDetail>;
      const targetSessionId = composerEvent.detail?.sessionId || useProjectStore.getState().activeSessionId;
      if (!targetSessionId || targetSessionId !== useProjectStore.getState().activeSessionId) return;
      composerEvent.preventDefault();
      editorRef.current?.insertNode(composerEvent.detail.node);
      // 窗口刚从后台恢复时 rAF 会被冻结，先同步落一次焦点，下一帧再补一次。
      editorRef.current?.focus();
      requestAnimationFrame(() => editorRef.current?.focus());
    };
    window.addEventListener(COMPOSER_INSERT_EVENT, handleComposerInsert);
    return () => window.removeEventListener(COMPOSER_INSERT_EVENT, handleComposerInsert);
  }, []);

  useEffect(() => window.electronAPI.onComposerFocus(() => {
    // 全局唤起窗空内容回车时由主进程通知；等窗口恢复后再补一帧，
    // 避免刚从后台切回来时 rAF 尚未恢复导致焦点丢失。
    editorRef.current?.focus();
    requestAnimationFrame(() => editorRef.current?.focus());
  }), []);

  useEffect(() => {
    const handleSessionDataPurged = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionIds?: string[] }>).detail;
      for (const sessionId of detail?.sessionIds || []) composerHistoryRef.current.reset(sessionId);
    };
    window.addEventListener(SESSION_DATA_PURGED_EVENT, handleSessionDataPurged);
    return () => window.removeEventListener(SESSION_DATA_PURGED_EVENT, handleSessionDataPurged);
  }, []);

  useEffect(() => {
    for (const [sessionId, runtime] of Object.entries(sessionRuntimeRef.current)) {
      if (openSessionIds.has(sessionId)) continue;
      if (runtime.streamWatchdog) {
        clearTimeout(runtime.streamWatchdog);
        runtime.streamWatchdog = null;
      }
      if (runtime.activeCompactionId) {
        rememberSettledCompactionEvent(runtime, runtime.activeCompactionId);
        runtime.activeCompactionId = null;
        runtime.activeCompactionPresentation = null;
      }
      resetSessionRuntimeAfterTurn(runtime);
      const chatState = useChatStore.getState();
      const sessionMessages = chatState.sessionMessages[sessionId] || (
        chatState.activeSessionId === sessionId ? chatState.messages : []
      );
      const latestUserMessage = [...sessionMessages].reverse().find((message) => message.role === "user");
      markSessionRuntimeTurnSettled(runtime, "aborted", {
        userMessageId: latestUserMessage?.id,
      });
      const sessionStillExists = useProjectStore.getState().projects.some((project) =>
        project.sessions.some((session) => session.id === sessionId)
      );
      // Keep only a lightweight terminal tombstone for closed sessions so a
      // queued old event cannot revive them after reopen. Permanently deleted
      // sessions can release the runtime immediately.
      if (!sessionStillExists) delete sessionRuntimeRef.current[sessionId];
    }
  }, [openSessionIds]);

  useEffect(() => {
    if (!activeProject || !activeSessionId || legacySessionReferences.length === 0) return;
    const currentDraft = useChatStore.getState().sessionDrafts[activeSessionId];
    if (currentDraft?.sessionReferences.length) return;

    legacySessionReferences.forEach((reference) => {
      upsertDraftSessionReference(reference, activeSessionId);
      removePersistedSessionReference(activeProject.id, activeSessionId, reference.sourceSessionId);
    });
  }, [
    activeProject,
    activeSessionId,
    legacySessionReferences,
    removePersistedSessionReference,
    upsertDraftSessionReference,
  ]);

  const {
    pendingUIResponses,
    pendingUIResponse,
    getPendingUIResponse,
    clearPendingUIResponse,
    setPendingUIResponseState,
    isAwaitingUIResponse,
    activeConfirmation,
    activePermissionChoice,
    activeQuestionnaire,
  } = usePendingUIResponse(activeSessionId, openSessionIds);
  const activeInteraction = activeConfirmation || activePermissionChoice || activeQuestionnaire;
  const currentSessionRunning = activeSessionId ? activeSessionAgentStatus === "running" : isStreaming;
  const permissionModeSupported = supportsPermissionModes(activeSession?.agentId || activeAgentId);
  useEffect(() => {
    if (!permissionModeSupported) setPermissionOpen(false);
  }, [permissionModeSupported]);
  const isForkingSession = forkingMessageId !== null;
  const questionnaireResetKey = activeQuestionnaire
    ? `${activeQuestionnaire.sessionId}:${activeQuestionnaire.requestId || ""}:${activeQuestionnaire.entryId || ""}`
    : null;
  // 问卷弹出时，若窗口不在前台则发系统通知提醒（与任务完成通知一致，避免前台打扰）。
  const notifiedQuestionnaireKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!activeQuestionnaire || !questionnaireResetKey) return;
    if (notifiedQuestionnaireKeysRef.current.has(questionnaireResetKey)) return;
    if (
      typeof document === "undefined" ||
      (document.visibilityState === "visible" && document.hasFocus())
    ) {
      return;
    }
    notifiedQuestionnaireKeysRef.current.add(questionnaireResetKey);
    void window.electronAPI.showNotification({
      title: "有新的问题需要你回答",
      body: "Agent 正在等待你的选择，点击查看 Hpp",
    }).catch((error) => {
      console.error("[notification] questionnaire show failed:", error);
    });
  }, [activeQuestionnaire, questionnaireResetKey]);
  const {
    questionnairePaneHeight,
    handleQuestionnaireResizeStart,
  } = useQuestionnaireResize({
    panelRef: chatPanelRef,
    enabled: !!activeQuestionnaire,
    resetKey: questionnaireResetKey,
  });
  const chatVirtualizerRef = useRef<ChatVirtualizerHandle | null>(null);
  const getMessageIndex = useCallback(
    (messageId: string) => useChatStore.getState().messages.findIndex((message) => message.id === messageId),
    [],
  );
  const {
    scrollRef,
    showScrollBottom,
    handleMessagesScroll,
    scrollToBottom,
    scrollToBottomNow,
    scrollToMessage: scrollToMessageElement,
    preserveScrollDuringLayoutChange,
    preserveScrollDuringAutoLayoutChange,
    enableAutoFollow,
    handleContentChange,
  } = useChatScroll({
    activeSessionId,
    activeSessionInitialized,
    questionnairePaneHeight,
    virtualizerRef: chatVirtualizerRef,
    getMessageIndex,
  });
  const handleLoadOlderMessages = useCallback(
    () => activeSessionId ? loadOlderSessionMessages(activeSessionId) : Promise.resolve(false),
    [activeSessionId],
  );

  const computeScrollHeaderTitle = useCallback(() => {
    const el = scrollRef.current;
    if (!el || messages.length === 0) {
      setScrollHeaderTitle(null);
      setScrollHeaderMessageId(null);
      return;
    }
    const speechIndexes = messages.reduce<number[]>((indexes, message, index) => {
      if (isUserSpeechMessage(message)) indexes.push(index);
      return indexes;
    }, []);
    if (speechIndexes.length === 0) {
      setScrollHeaderTitle(null);
      setScrollHeaderMessageId(null);
      return;
    }
    const speechIndexSet = new Set(speechIndexes);
    const containerRect = el.getBoundingClientRect();
    const viewportBottom = containerRect.bottom - 1;
    const mountedRows = Array.from(el.querySelectorAll<HTMLElement>(
      ".chat-message-virtual-content > .chat-virtual-row",
    )).flatMap((row) => {
      const index = Number(row.dataset.index);
      if (!Number.isInteger(index) || index > messages.length) return [];
      return [{ row, index, rect: row.getBoundingClientRect() }];
    });
    // 找到视野内或视野上方的最后一个用户发言
    let lastSpeechAboveOrInView: number | null = null;
    for (const { index, rect } of mountedRows) {
      if (!speechIndexSet.has(index)) continue;
      if (rect.top < viewportBottom) {
        lastSpeechAboveOrInView = index;
      }
    }
    if (lastSpeechAboveOrInView === null) {
      setScrollHeaderTitle(null);
      setScrollHeaderMessageId(null);
      return;
    }
    const preview = getChatMessagePreviewText(messages[lastSpeechAboveOrInView]);
    setScrollHeaderTitle(preview || null);
    setScrollHeaderMessageId(messages[lastSpeechAboveOrInView].id);
  }, [messages, scrollRef]);

  const syncInputState = useCallback((value: string, hasContentOverride?: boolean) => {
    inputValueRef.current = value;
    const hasText = hasContentOverride ?? value.trim().length > 0;
    if (inputHasTextRef.current !== hasText) {
      inputHasTextRef.current = hasText;
      setInputHasText(hasText);
    }
  }, []);

  const syncInputValue = useCallback((value: string) => {
    syncInputState(value);
    const sessionId = useProjectStore.getState().activeSessionId;
    if (sessionId) setDraftText(sessionId, value);
  }, [setDraftText, syncInputState]);

  const syncComposerDocument = useCallback((document: ComposerDocument) => {
    const sessionId = useProjectStore.getState().activeSessionId;
    const text = getComposerPlainText(document);
    // 粘贴块不算“手打文本”，但它是实打实的内容：只粘一段日志时
    // 发送按钮必须亮起来，所以内容判断改用整份文档。
    syncInputState(text, composerDocumentHasContent(document));
    if (sessionId) setDraftDocument(sessionId, document);
  }, [setDraftDocument, syncInputState]);

  const setComposerInput = useCallback((value: string) => {
    const document = createComposerDocument(value
      ? [{ id: crypto.randomUUID(), type: "text", text: value }]
      : []);
    syncComposerDocument(document);
  }, [syncComposerDocument]);

  const resolveLegacyReference = useCallback<LegacyReferenceResolver>((reference) => {
    const projectState = useProjectStore.getState();
    const source = projectState.projects
      .flatMap((project) => project.sessions)
      .find((session) => session.id === reference.sourceSessionId);
    if (!source) return undefined;
    const chatState = useChatStore.getState();
    const sourceProject = projectState.projects.find((project) =>
      project.sessions.some((session) => session.id === reference.sourceSessionId));
    return createSessionReferenceSnapshot(source, chatState.sessionMessages[source.id] || [], sourceProject?.name);
  }, []);

  const getCurrentSessionDraft = useCallback((sessionId: string) => {
    const chatState = useChatStore.getState();
    const draft = cloneChatDraft(chatState.sessionDrafts[sessionId] || EMPTY_CHAT_DRAFT);
    if (draft.sessionReferences.length > 0) return draft;
    const projectState = useProjectStore.getState();
    const session = projectState.projects
      .flatMap((project) => project.sessions)
      .find((candidate) => candidate.id === sessionId);
    if (session?.references?.length) {
      draft.sessionReferences = session.references.map((reference) => ({ ...reference }));
    }
    return draft;
  }, []);

  const restoreComposerDraft = useCallback((sessionId: string, draft: ChatDraft) => {
    if (useProjectStore.getState().activeSessionId !== sessionId) return;
    replaceSessionDraft(sessionId, draft);
    syncInputState(draft.text);
    clearAttachmentError();
    requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
  }, [clearAttachmentError, replaceSessionDraft, syncInputState]);

  const handleEditMessage = useCallback((message: ChatMessage) => {
    const sessionId = useProjectStore.getState().activeSessionId;
    if (!sessionId) return;
    composerHistoryRef.current.reset(sessionId);
    const draft = draftFromMessage(message, resolveLegacyReference);
    if (
      !message.composerDraft &&
      (message.sessionReferences?.length || 0) > draft.sessionReferences.length
    ) {
      showFloatingToastMessage("部分旧引用会话已不存在，未能恢复");
    }
    restoreComposerDraft(sessionId, draft);
  }, [resolveLegacyReference, restoreComposerDraft]);

  useEffect(() => {
    const draftText = activeSessionId ? useChatStore.getState().sessionDrafts[activeSessionId]?.text || "" : "";
    syncInputState(draftText);
    clearAttachmentError();
  }, [activeSessionId, syncInputState, clearAttachmentError]);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.loadData("settings").then((data) => {
      const settings = asRecord(data);
      const general = asRecord(settings.general);
      if (!cancelled) {
        setPlanModeEnabled(!!getBooleanField(general, "planModeEnabled"));
        setExpandThinkingWhileRunning(getBooleanField(general, "expandThinkingWhileRunning") === true);
        setOutputDetailLevel(normalizeOutputDetailLevel(general.outputDetailLevel));
        setPermissionMode(normalizeAgentPermissionMode(general.permissionMode));
      }
    });

    const handleGeneralSettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{
        expandThinkingWhileRunning?: boolean;
        outputDetailLevel?: OutputDetailLevel;
      }>).detail;
      if (typeof detail?.expandThinkingWhileRunning === "boolean") {
        setExpandThinkingWhileRunning(detail.expandThinkingWhileRunning);
      }
      if (detail?.outputDetailLevel !== undefined) {
        setOutputDetailLevel(normalizeOutputDetailLevel(detail.outputDetailLevel));
      }
    };
    window.addEventListener(GENERAL_SETTINGS_UPDATED_EVENT, handleGeneralSettingsUpdated);

    const handleAgentSettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{
        planModeEnabled?: boolean;
        permissionMode?: AgentPermissionMode;
      }>).detail;
      if (typeof detail?.planModeEnabled === "boolean") {
        setPlanModeEnabled(detail.planModeEnabled);
      }
      if (detail?.permissionMode) setPermissionMode(normalizeAgentPermissionMode(detail.permissionMode));
    };
    window.addEventListener(AGENT_SETTINGS_UPDATED_EVENT, handleAgentSettingsUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(AGENT_SETTINGS_UPDATED_EVENT, handleAgentSettingsUpdated);
      window.removeEventListener(GENERAL_SETTINGS_UPDATED_EVENT, handleGeneralSettingsUpdated);
    };
  }, []);

  const savePlanModeEnabled = useCallback(async (nextPlanModeEnabled: boolean) => {
    setPlanModeEnabled(nextPlanModeEnabled);
    setModelOpen(false);
    setThinkingOpen(false);
    setPermissionOpen(false);
    setExpandedProvider(null);
    const data = await window.electronAPI.loadData("settings");
    const currentSettings = asRecord(data);
    const currentGeneral = asRecord(currentSettings.general);
    const nextSettings = {
      ...currentSettings,
      general: {
        ...currentGeneral,
        planModeEnabled: nextPlanModeEnabled,
      },
    };
    await window.electronAPI.saveData("settings", nextSettings);
    window.dispatchEvent(new CustomEvent(AGENT_SETTINGS_UPDATED_EVENT, {
      detail: { planModeEnabled: nextPlanModeEnabled },
    }));
  }, []);

  const savePermissionMode = useCallback(async (nextPermissionMode: AgentPermissionMode) => {
    const normalizedMode = normalizeAgentPermissionMode(nextPermissionMode);
    setPermissionMode(normalizedMode);
    setPermissionOpen(false);
    setModelOpen(false);
    setThinkingOpen(false);
    setExpandedProvider(null);
    const data = await window.electronAPI.loadData("settings");
    const currentSettings = asRecord(data);
    const currentGeneral = asRecord(currentSettings.general);
    await window.electronAPI.saveData("settings", {
      ...currentSettings,
      general: {
        ...currentGeneral,
        permissionMode: normalizedMode,
      },
    });
    window.dispatchEvent(new CustomEvent(AGENT_SETTINGS_UPDATED_EVENT, {
      detail: { permissionMode: normalizedMode },
    }));
  }, []);

  // 根据滚动位置更新标题栏显示的上一条发言
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(computeScrollHeaderTitle);
    };
    el.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [computeScrollHeaderTitle, scrollRef]);

  // Close user message history on outside click
  useEffect(() => {
    if (!userMsgHistoryOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (userMsgHistoryRef.current && !userMsgHistoryRef.current.contains(e.target as Node)) {
        setUserMsgHistoryOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [userMsgHistoryOpen]);

  useEffect(() => {
    if (!referenceOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (referenceRef.current && !referenceRef.current.contains(e.target as Node)) {
        setReferenceOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [referenceOpen]);

  useEffect(() => {
    setReferenceOpen(false);
    setModelOpen(false);
    setThinkingOpen(false);
    setPermissionOpen(false);
    setExpandedProvider(null);
    setUserMsgHistoryOpen(false);
    setQueueEditingId(null);
  }, [activeSessionId]);

  useEffect(() => {
    if (!imageContextMenu && !videoContextMenu) return;
    const close = () => {
      setImageContextMenu(null);
      setVideoContextMenu(null);
    };
    document.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [imageContextMenu, videoContextMenu]);

  useEffect(() => {
    setImageContextMenu(null);
    setVideoContextMenu(null);
  }, [activeSessionId]);

  const handleImageContextMenu = useCallback((event: React.MouseEvent, imageSrc: string) => {
    event.preventDefault();
    event.stopPropagation();
    setImageContextMenu({ x: event.clientX, y: event.clientY, src: imageSrc });
  }, []);

  const handleCopyImage = useCallback(async () => {
    const imageSrc = imageContextMenu?.src;
    setImageContextMenu(null);
    if (!imageSrc) return;
    const result = await window.electronAPI.writeImageToClipboard(imageSrc);
    if (!result.success) {
      // 复制失败只是当前操作的反馈，不该在回复中途插入系统消息把消息拆成两段。
      showFloatingToastMessage(`复制图片失败: ${result.error || "未知错误"}`);
    }
  }, [imageContextMenu, showFloatingToastMessage]);

  const handleOpenImage = useCallback((src: string) => {
    setZoomImage(src);
  }, []);

  const handleVideoContextMenu = useCallback((event: React.MouseEvent, videoPath: string) => {
    event.preventDefault();
    event.stopPropagation();
    setVideoContextMenu({ x: event.clientX, y: event.clientY, path: videoPath });
  }, []);

  const handleCopyVideo = useCallback(async () => {
    const targetPath = videoContextMenu?.path;
    setVideoContextMenu(null);
    if (!targetPath) return;
    const result = await window.electronAPI.writeFileToClipboard(targetPath);
    if (!result.success) {
      showFloatingToastMessage(`复制视频失败: ${result.error || "未知错误"}`);
      return;
    }
    if (result.mode === "path") {
      // PowerShell 拿不到文件剪贴板时（远程/非交互桌面）退化成路径，
      // 明确告诉用户复制到的是什么，避免粘贴时才发现不对。
      showFloatingToastMessage("文件剪贴板不可用，已复制视频路径");
    }
  }, [showFloatingToastMessage, videoContextMenu]);

  const handleCopyVideoPath = useCallback(() => {
    const targetPath = videoContextMenu?.path;
    setVideoContextMenu(null);
    if (!targetPath) return;
    void navigator.clipboard.writeText(targetPath).catch(() => {
      showFloatingToastMessage("复制视频路径失败");
    });
  }, [showFloatingToastMessage, videoContextMenu]);

  const handleRevealVideo = useCallback(() => {
    const targetPath = videoContextMenu?.path;
    setVideoContextMenu(null);
    if (!targetPath) return;
    void window.electronAPI.showItemInFolder(targetPath).catch(() => undefined);
  }, [videoContextMenu]);

  useEffect(() => {
    let cancelled = false;
    void ensureLocalMediaBaseUrl()
      .then((baseUrl) => {
        if (!cancelled && baseUrl) setMediaBaseUrl(baseUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // 视频预览统一走事件（消息列表/流程块/输入框都可能触发）。
  useEffect(() => {
    const handleOpenVideo = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string }>).detail;
      if (typeof detail?.path === "string" && detail.path) setZoomVideo(detail.path);
    };
    window.addEventListener(OPEN_VIDEO_PREVIEW_EVENT, handleOpenVideo);
    return () => window.removeEventListener(OPEN_VIDEO_PREVIEW_EVENT, handleOpenVideo);
  }, []);

  const handleOpenFile = useCallback(async (path: string, options: { preview?: boolean } = {}) => {
    const projectPath = activeWorkspacePath;
    let resolvedPath = resolveProjectFilePath(path, projectPath);
    // 直接解析不到时，按相对路径后缀在项目树里兜底找（模型常以代码根为基准写路径）。
    if (!(await window.electronAPI.fileExists(resolvedPath))) {
      const found = await window.electronAPI.findProjectFile(path, projectPath);
      if (found) resolvedPath = found;
    }
    if (options.preview === false) {
      useAppStore.getState().revealFile(resolvedPath, { preview: false });
      return;
    }
    // 聊天里的路径是模型写的文字，不保证真的存在（典型：只写了裸文件名，
    // 实际文件不在项目根；或者构建产物被下一次构建清理掉了）。先确认存在
    // 再开预览，否则给一条非阻塞提示，而不是弹一个空预览窗或阻塞弹窗。
    if (!(await window.electronAPI.fileExists(resolvedPath))) {
      showFloatingToastMessage(`找不到文件：${resolvedPath}（可能已被删除或重新生成）`);
      return;
    }
    setPreviewFile(resolvedPath);
  }, [activeWorkspacePath]);

  const scrollToMessage = useCallback((msgId: string) => {
    scrollToMessageElement(msgId);
    setUserMsgHistoryOpen(false);
  }, [scrollToMessageElement]);

  const scrollToMessageIfOutsideView = useCallback((msgId: string) => {
    const el = scrollRef.current;
    if (!el) return;
    const containerRect = el.getBoundingClientRect();
    const viewportTop = containerRect.top;
    const viewportBottom = containerRect.bottom;
    const messageEl = el.querySelector(`[data-msg-id="${msgId}"]`);
    if (messageEl) {
      const rect = messageEl.getBoundingClientRect();
      if (rect.top >= viewportTop && rect.bottom <= viewportBottom) return;
    }
    scrollToMessage(msgId);
  }, [scrollRef, scrollToMessage]);

  const handleAddOrRefreshReference = useCallback(async (sourceSession: ProjectSession) => {
    if (!activeProject || !activeSessionId || sourceSession.id === activeSessionId) return;
    // 非活动会话不再随启动加载；用户首次添加引用时再恢复其最近一页。
    await ensureSessionMessagesLoaded(sourceSession.id);
    if (useProjectStore.getState().activeSessionId !== activeSessionId) return;
    const sessionMessages = useChatStore.getState().sessionMessages;
    const reference = createSessionReferenceSnapshot(sourceSession, sessionMessages[sourceSession.id] || [], activeProject.name);
    const existing = activeComposerDocument.nodes.find((node) =>
      node.type === "session" && node.reference.sourceSessionId === sourceSession.id
    );
    if (existing) {
      syncComposerDocument(createComposerDocument(activeComposerDocument.nodes.map((node) =>
        node.type === "session" && node.reference.sourceSessionId === sourceSession.id
          ? { ...node, reference: { ...reference } }
          : node
      )));
    } else {
      const node = { id: crypto.randomUUID(), type: "session" as const, reference: { ...reference } };
      const inserted = editorRef.current?.insertNode(node) === true;
      if (!inserted) {
        syncComposerDocument(createComposerDocument([...activeComposerDocument.nodes, node]));
      }
    }
  }, [activeComposerDocument, activeProject, activeSessionId, ensureSessionMessagesLoaded, syncComposerDocument]);

  const handleRemoveReference = useCallback((sourceSessionId: string) => {
    if (!activeProject || !activeSessionId) return;
    const remainingNodes = activeComposerDocument.nodes.filter((node) =>
      node.type !== "session" || node.reference.sourceSessionId !== sourceSessionId
    );
    const hasVisibleContent = remainingNodes.some((node) => node.type !== "text" || node.text.trim().length > 0);
    syncComposerDocument(createComposerDocument(hasVisibleContent ? remainingNodes : []));
    removePersistedSessionReference(activeProject.id, activeSessionId, sourceSessionId);
  }, [activeComposerDocument, activeProject, activeSessionId, removePersistedSessionReference, syncComposerDocument]);

  const clearLegacySessionReferences = useCallback((sessionId: string, references: MessageSessionReferencePayload[]) => {
    if (!activeProject || references.length === 0) return;
    references.forEach((reference) => {
      removePersistedSessionReference(activeProject.id, sessionId, reference.sourceSessionId);
    });
  }, [activeProject, removePersistedSessionReference]);

  const addPathAttachmentFromPath = useCallback(async (path: string) => {
    const targetSessionId = useProjectStore.getState().activeSessionId;
    if (!targetSessionId) {
      showAttachmentError("当前没有可添加附件的会话");
      return false;
    }
    if (!path) {
      showAttachmentError("无法获取文件路径");
      return false;
    }

    const result = await window.electronAPI.statPath(path);
    if (!result.success || !result.attachment) {
      showAttachmentError(result.error ? `无法添加路径：${result.error}` : "无法添加路径");
      return false;
    }

    if (!activeComposerDocument.nodes.some((node) => node.type === "path" && node.path === result.attachment!.path)) {
      editorRef.current?.insertNode({ id: crypto.randomUUID(), type: "path", ...result.attachment });
    }
    clearAttachmentError();
    return true;
  }, [activeComposerDocument.nodes, clearAttachmentError, showAttachmentError]);

  const addIndexedFileAttachment = useCallback((attachment: Omit<PendingPathAttachment, "id">) => {
    const targetSessionId = useProjectStore.getState().activeSessionId;
    if (!targetSessionId) {
      showAttachmentError("当前没有可添加附件的会话");
      return;
    }
    if (!activeComposerDocument.nodes.some((node) => node.type === "path" && node.path === attachment.path)) {
      editorRef.current?.insertNode({ id: crypto.randomUUID(), type: "path", ...attachment });
    }
    clearAttachmentError();
  }, [activeComposerDocument.nodes, clearAttachmentError, showAttachmentError]);

  const getDroppedFilePath = useCallback((file: File) => {
    try {
      return window.electronAPI.getPathForFile(file);
    } catch {
      return "";
    }
  }, []);

  const getPathAttachmentDragData = useCallback((dataTransfer: DataTransfer): PathAttachmentDragData | null => {
    const raw = dataTransfer.getData(PATH_ATTACHMENT_DRAG_MIME);
    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw) as Partial<PathAttachmentDragData>;
      if (
        typeof parsed.name === "string" &&
        typeof parsed.path === "string" &&
        (parsed.kind === "file" || parsed.kind === "folder")
      ) {
        return parsed as PathAttachmentDragData;
      }
    } catch {
      return null;
    }

    return null;
  }, []);

  const handleAddInputFiles = useCallback((files: File[]) => {
    void (async () => {
      for (const file of files) {
        if (isSupportedImageAttachment(file)) {
          addPendingImageFile(file);
          continue;
        }

        // 视频和图片一样进输入框上方的预览条（缩略图 + 移除），不进文档正文；
        // 发送时再由 payload 注入 video 节点，消息气泡里仍是一张视频卡片。
        if (isVideoAttachment(file)) {
          const path = getDroppedFilePath(file);
          if (!path) {
            showAttachmentError(`无法获取视频路径：${file.name || "该文件"}`);
            continue;
          }
          const result = await window.electronAPI.statPath(path);
          if (!result.success || !result.attachment || result.attachment.kind !== "file") {
            showAttachmentError(result.error ? `无法添加视频：${result.error}` : "无法添加视频");
            continue;
          }
          addPendingVideoToDraft({
            id: crypto.randomUUID(),
            name: file.name || result.attachment.name,
            path,
            mimeType: file.type || "video/mp4",
          });
          continue;
        }

        await addPathAttachmentFromPath(getDroppedFilePath(file));
      }
    })();
  }, [addPathAttachmentFromPath, addPendingImageFile, addPendingVideoToDraft, getDroppedFilePath, showAttachmentError]);

  const handleOpenAttachmentFolder = useCallback(() => {
    void (async () => {
      const result = await window.electronAPI.openAttachmentFolder();
      if (result.canceled) return;
      if (!result.attachment) {
        showAttachmentError(result.error ? `无法添加文件夹：${result.error}` : "无法添加文件夹");
        return;
      }

      if (!activeComposerDocument.nodes.some((node) => node.type === "path" && node.path === result.attachment!.path)) {
        editorRef.current?.insertNode({ id: crypto.randomUUID(), type: "path", ...result.attachment });
      }
      clearAttachmentError();
    })();
  }, [activeComposerDocument.nodes, clearAttachmentError, showAttachmentError]);

  /**
   * 输入框粘贴：图片仍走图片附件（转 base64）；视频等其它文件按「路径附件」
   * 处理，和拖拽复用同一条 addInputFiles 通路（不读入内存、不复制文件）。
   * 从资源管理器复制文件后粘贴时，Electron 的 webUtils 能拿到真实路径。
   */
  const handleComposerPaste = useCallback((event: ReactClipboardEvent<HTMLDivElement>) => {
    const data = event.clipboardData;
    if (!data) {
      handlePaste(event as unknown as ReactClipboardEvent<HTMLTextAreaElement>);
      return;
    }
    const files = readClipboardFiles(data.items);
    const { otherFiles } = partitionPastedFiles(files, isSupportedImageAttachment);
    if (otherFiles.length > 0) {
      event.preventDefault();
      void handleAddInputFiles(otherFiles);
      return;
    }
    handlePaste(event as unknown as ReactClipboardEvent<HTMLTextAreaElement>);
  }, [handleAddInputFiles, handlePaste]);

  const handleDrop = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (forkingMessageIdRef.current) return;

    const pathAttachment = getPathAttachmentDragData(event.dataTransfer);
    if (pathAttachment) {
      void addPathAttachmentFromPath(pathAttachment.path);
      return;
    }

    const files = Array.from(event.dataTransfer.files);
    handleAddInputFiles(files);
  }, [addPathAttachmentFromPath, getPathAttachmentDragData, handleAddInputFiles]);

  const handleDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (forkingMessageIdRef.current) {
      event.dataTransfer.dropEffect = "none";
      return;
    }
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleToggleAssistantProcess = useCallback((messageId: string, anchor?: HTMLElement | null) => {
    preserveScrollDuringLayoutChange(() => toggleAssistantProcess(messageId), anchor);
  }, [preserveScrollDuringLayoutChange, toggleAssistantProcess]);

  const handleToggleAssistantProcessEntry = useCallback((messageId: string, entryId: string, anchor?: HTMLElement | null, expanded?: boolean) => {
    preserveScrollDuringLayoutChange(() => toggleAssistantProcessEntry(messageId, entryId, expanded), anchor);
  }, [preserveScrollDuringLayoutChange, toggleAssistantProcessEntry]);

  const { switchToSession, refreshModels } = useSessionModels({
    activeSessionId,
    activeSessionAgentId: activeSession?.agentId,
    activeSessionInitialized,
    setAvailableModels,
    setCurrentModel,
  });

  const handleForkFromMessage = useCallback(async (msg: ChatMessage) => {
    if (!activeProject || !activeSession || forkingMessageIdRef.current) return;
    forkingMessageIdRef.current = msg.id;
    setForkingMessageId(msg.id);
    try {
      await SessionCommandCoordinator.forkSession({
        sourceSessionId: activeSession.id,
        throughMessageId: msg.id,
        activate: true,
      });
      setUserMsgHistoryOpen(false);
      window.setTimeout(() => scrollToBottomNow(), 0);
    } finally {
      forkingMessageIdRef.current = null;
      setForkingMessageId(null);
    }
  }, [
    activeProject,
    activeSession,
    scrollToBottomNow,
  ]);

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.("[data-chat-toolbar-overlay]")) return;
      if (modelRef.current && !modelRef.current.contains(e.target as Node)) setModelOpen(false);
      if (thinkingRef.current && !thinkingRef.current.contains(e.target as Node)) setThinkingOpen(false);
      if (permissionRef.current && !permissionRef.current.contains(e.target as Node)) setPermissionOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  useEffect(() => {
    if (!isForkingSession) return;
    setModelOpen(false);
    setThinkingOpen(false);
    setPermissionOpen(false);
    setExpandedProvider(null);
    setReferenceOpen(false);
    setUserMsgHistoryOpen(false);
    setImageContextMenu(null);
  }, [isForkingSession]);

  // Persist active messages to sessionMessages without subscribing this component to every stream update.
  useEffect(() => {
    let lastMessages = useChatStore.getState().messages;
    const unsubscribe = useChatStore.subscribe((state) => {
      if (state.messages === lastMessages) return;
      lastMessages = state.messages;
      const sessionId = state.activeSessionId;
      if (
        sessionId &&
        state.messages.length > 0 &&
        state.sessionMessages[sessionId] !== state.messages
      ) {
        state.loadSessionMessages(sessionId, state.messages);
      }
    });
    return unsubscribe;
  }, []);

  const { refreshSessionWatchdog, requestManualAbort } = useAgentEvents({
    activeAgentId,
    sessionRuntimeRef,
    getPendingUIResponse,
    setPendingUIResponseState,
    setStreaming,
    preserveAssistantProcessCollapse: (sessionId, action) => {
      if (useProjectStore.getState().activeSessionId === sessionId) {
        preserveScrollDuringAutoLayoutChange(() => flushSync(action));
      } else {
        action();
      }
    },
    onContextCompactionSettled: (sessionId) => {
      // A compaction can keep the backend worker too busy for the initial
      // model fetch, leaving the picker empty after it settles. Re-fetch
      // models for the active session only when nothing is shown yet.
      if (useProjectStore.getState().activeSessionId !== sessionId) return;
      const chat = useChatStore.getState();
      if (chat.availableModels.length > 0 || chat.currentModel) return;
      refreshModels(sessionId);
    },
  });

  const prepareRemoteInteractionResponse = useCallback((sessionId: string) => {
    preparePendingQuestionContinuation(sessionId, sessionRuntimeRef);
  }, [sessionRuntimeRef]);

  const settleRemoteInteractionResponseFailure = useCallback(async (
    sessionId: string,
    pendingResponse: PendingUIResponseValue,
  ) => {
    await settleFailedPendingQuestionTurn(
      sessionId,
      pendingResponse,
      sessionRuntimeRef,
      setStreaming,
      (targetSessionId) => window.electronAPI.agentAbort(targetSessionId),
    );
  }, [sessionRuntimeRef, setStreaming]);

  useRemoteBridge({
    pendingInteractions: pendingUIResponses,
    getPendingInteraction: getPendingUIResponse,
    clearPendingInteraction: clearPendingUIResponse,
    abortSession: requestManualAbort,
    onInteractionResponsePrepared: prepareRemoteInteractionResponse,
    onInteractionResponseAccepted: refreshSessionWatchdog,
    onInteractionResponseFailed: settleRemoteInteractionResponseFailure,
  });

  const {
    handleConfirmUIResponse,
    handlePermissionChoiceUIResponse,
    handleSendUIResponse,
    handleSubmitQuestionnaire,
    handleCancelQuestionnaire,
  } = usePendingUIResponseActions({
    activeConfirmation,
    activePermissionChoice,
    activeQuestionnaire,
    addMessage,
    enableAutoFollow,
    inputValueRef,
    pendingUIResponse,
    refreshSessionWatchdog,
    sessionRuntimeRef,
    setComposerInput,
    setPendingUIResponseState,
    setStreaming,
  });

  const buildMessagePayload = useCallback(async (
    text: string,
    files: PendingFile[],
    images: PendingImage[],
    videos: PendingVideo[],
    pathAttachments: PendingPathAttachment[],
    sessionReferences: SessionReference[] = activeSessionReferences,
    action: AgentActionInvocation | undefined = activeDraft.action,
    forkContext: string | undefined = activeSessionForkContext?.context,
    document: ComposerDocument | undefined = activeComposerDocument,
  ): Promise<MessagePayload> => {
    return buildSessionMessagePayload({
      text,
      images: images.map((image) => ({
        id: image.id,
        src: image.src,
        name: image.name,
        mimeType: image.file.type || "image/png",
      })),
      pendingVideos: videos,
      pendingFiles: files,
      pendingPathAttachments: pathAttachments,
      sessionReferences,
      document,
      forkContext,
      action,
      readFile: (path) => window.electronAPI.readFile(path),
    });
  }, [activeComposerDocument, activeDraft.action, activeSessionForkContext?.context, activeSessionReferences]);

  const sendPayloadNow = useCallback(async (
    targetSessionId: string,
    payload: MessagePayload,
    options?: {
      onSendFailure?: (error: string) => void;
      planModeEnabled?: boolean;
      permissionMode?: AgentPermissionMode;
      queueIfRunning?: boolean;
      clientMessageId?: string;
      queuePosition?: "front" | "back";
    }
  ) => {
    const cleanupRuntime = (sessionId: string) => {
      const runtime = sessionRuntimeRef.current[sessionId] || createSessionRuntime();
      sessionRuntimeRef.current[sessionId] = runtime;
      if (runtime?.streamWatchdog) {
        clearTimeout(runtime.streamWatchdog);
        runtime.streamWatchdog = null;
      }
      resetSessionRuntimeAfterTurn(runtime);
      const chatState = useChatStore.getState();
      const sessionMessages = chatState.sessionMessages[sessionId] || (
        chatState.activeSessionId === sessionId ? chatState.messages : []
      );
      const latestUserMessage = [...sessionMessages].reverse().find((message) => message.role === "user");
      markSessionRuntimeTurnSettled(runtime, "error", {
        userMessageId: latestUserMessage?.id,
      });
      if (!useProjectStore.getState().projects.some((project) =>
        project.sessions.some((session) => session.id === sessionId))) {
        delete sessionRuntimeRef.current[sessionId];
      }
    };
    const clientMessageId = options?.clientMessageId || crypto.randomUUID();
    const result = await SessionCommandCoordinator.sendMessage({
      sessionId: targetSessionId,
      clientMessageId,
      queueIfRunning: options?.queueIfRunning === true,
      queuePosition: options?.queuePosition,
      message: {
        ...payload,
        planModeEnabled: !!options?.planModeEnabled,
        permissionMode: normalizeAgentPermissionMode(options?.permissionMode),
      },
      hooks: {
        isProcessActive: (sessionId) => sessionRuntimeRef.current[sessionId]?.processActive === true,
        commit: (action) => flushSync(action),
        onSendStarted: (sessionId) => {
          const runtime = sessionRuntimeRef.current[sessionId] || createSessionRuntime();
          sessionRuntimeRef.current[sessionId] = runtime;
          activateSessionRuntimeTurn(runtime, { userMessageId: clientMessageId });
          if (runtime.streamWatchdog) {
            clearTimeout(runtime.streamWatchdog);
            runtime.streamWatchdog = null;
          }
          runtime.streamBuffer = "";
          runtime.thinkingBuffer = "";
          runtime.thinkingEntryId = null;
          runtime.autoAbortReason = null;
          // The backend may accept the prompt but then emit nothing (stalled
          // worker, dropped first event). Arm the backend-state watchdog right
          // away so a silent turn cannot leave the session spinning as
          // "running" forever; it will settle against the authoritative state.
          refreshSessionWatchdog(sessionId);
        },
        onOptimisticMessage: () => {
          enableAutoFollow();
          scrollToBottomNow();
        },
        onReconcileCleanup: cleanupRuntime,
        onSendFailureCleanup: cleanupRuntime,
      },
    });
    if ("error" in result && result.error && options?.onSendFailure) options.onSendFailure(result.error);
    return result;
  }, [
    enableAutoFollow,
    refreshSessionWatchdog,
    scrollToBottomNow,
    sessionRuntimeRef,
  ]);

  const handleSend = useCallback(async (options?: { guideFront?: boolean }) => {
    const guideFront = options?.guideFront === true;
    if (forkingMessageIdRef.current) return;
    if (activeInteraction) return;
    // 后端唤醒期间发送按钮置灰，这里同步拦掉 Enter 等快捷路径。
    if (activeSessionInitializing) return;
    const targetSessionId = useProjectStore.getState().activeSessionId;

    if (isAwaitingUIResponse) {
      await handleSendUIResponse();
      return;
    }

    const rawText = inputValueRef.current;
    const text = rawText.trim();
    if (
      !targetSessionId ||
      (!composerDocumentHasContent(activeComposerDocument) &&
        pendingImages.length === 0 &&
        pendingVideos.length === 0 &&
        pendingFiles.length === 0 &&
        pendingPathAttachments.length === 0 &&
        activeSessionReferences.length === 0 &&
        !activeDraft.action)
    ) {
      return;
    }
    const modelForSend = getSessionModel(targetSessionId) || useChatStore.getState().currentModel;
    if (pendingImages.length > 0 && modelForSend?.supportsImages === false) {
      // This message would otherwise go straight to a queue while the agent is
      // running. Instead of queueing or silently dropping it, show a toast and
      // keep the (unsent) message in the composer.
      if (currentSessionRunning) {
        showFloatingToastMessage("当前模型不支持图片输入，无法发送该消息。");
        return;
      }
      // Each send attempt shows one red hint bubble; multiple images in a
      // single send still count as one. The message stays in the composer.
      addImageUnsupportedHint(targetSessionId);
      return;
    }

    const payload = await buildMessagePayload(rawText, pendingFiles, pendingImages, pendingVideos, pendingPathAttachments);
    composerHistoryRef.current.reset(targetSessionId);
    if (useProjectStore.getState().activeSessionId === targetSessionId) setComposerInput("");
    clearSessionDraft(targetSessionId);
    clearLegacySessionReferences(targetSessionId, payload.sessionReferences || []);
    const guideFrontMessageId = guideFront ? crypto.randomUUID() : undefined;
    const result = await sendPayloadNow(targetSessionId, payload, {
      planModeEnabled,
      permissionMode,
      queueIfRunning: true,
      queuePosition: guideFront ? ("front" as const) : undefined,
      clientMessageId: guideFrontMessageId,
    });
    // 运行中被入队时自动点一次引导；空闲时消息已直接发出，无需引导。
    if (
      guideFrontMessageId && result.queued &&
      activeSessionSupportsGuidance && !activeSessionCompactionBlocksGuidance
    ) {
      try {
        await SessionCommandCoordinator.guideQueuedMessage(targetSessionId, guideFrontMessageId);
      } catch (error) {
        showFloatingToastMessage(error instanceof Error ? error.message : String(error));
      }
    }
  }, [
    activeInteraction,
    activeSessionInitializing,
    activeSessionCompactionBlocksGuidance,
    activeSessionSupportsGuidance,
    activeDraft.action,
    activeComposerDocument,
    activeSessionReferences.length,
    addMessage,
    buildMessagePayload,
    clearLegacySessionReferences,
    clearSessionDraft,
    currentSessionRunning,
    handleSendUIResponse,
    isAwaitingUIResponse,
    pendingFiles,
    pendingImages,
    pendingVideos,
    pendingPathAttachments,
    planModeEnabled,
    permissionMode,
    sendPayloadNow,
    sessionRuntimeRef,
    setComposerInput,
  ]);

  // 重发某条发言：以新消息的形式重新提交原内容（含图片/引用/技能），
  // 用于发送失败后的一键重试；若原消息其实已送达会产生重复。
  const handleResendMessage = useCallback(async (msg: ChatMessage) => {
    if (msg.role !== "user" || forkingMessageIdRef.current) return;
    const targetSessionId = useProjectStore.getState().activeSessionId;
    if (!targetSessionId) return;
    // 图片仅还原 base64 data URL 的，其它来源静默跳过。
    const images = (msg.images || []).flatMap((image) => {
      const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,.+$/.exec(image.src || "");
      return match ? [{ id: image.id, name: image.name, mimeType: match[1], src: image.src }] : [];
    });
    try {
      const payload = await buildSessionMessagePayload({
        text: msg.content,
        images,
        pendingFiles: [],
        pendingPathAttachments: [],
        sessionReferences: (msg.sessionReferences || []).map((reference) => ({
          sourceSessionId: reference.sourceSessionId,
          sourceTitle: reference.sourceTitle,
          sourceAgentId: "",
          sourceUpdatedAt: "",
          addedAt: new Date(msg.timestamp).toISOString(),
          summary: "",
        })),
        document: msg.composerDocument,
        action: msg.action,
        readFile: (path) => window.electronAPI.readFile(path),
      });
      await sendPayloadNow(targetSessionId, payload, {
        planModeEnabled,
        permissionMode,
        queueIfRunning: true,
      });
    } catch (error) {
      showFloatingToastMessage(error instanceof Error ? error.message : String(error));
    }
  }, [permissionMode, planModeEnabled, sendPayloadNow]);

  const handleGuideQueuedMessage = useCallback(async (item: QueuedMessage) => {
    // 收尾型压缩期间没有回合会消费引导（按钮已隐藏，这里兼做兜底拦截）。
    if (!activeSessionSupportsGuidance || activeSessionCompactionBlocksGuidance) return;
    try {
      const result = await SessionCommandCoordinator.guideQueuedMessage(item.sessionId, item.id);
      if (result && "deferred" in result && result.deferred) {
        showFloatingToastMessage("当前回合刚结束，这条消息已排到下一回合发送");
      }
    } catch (error) {
      showFloatingToastMessage(error instanceof Error ? error.message : String(error));
    }
  }, [
    activeSessionCompactionBlocksGuidance,
    activeSessionSupportsGuidance,
  ]);

  const handleCancelQueuedGuidance = useCallback(async (item: QueuedMessage) => {
    try {
      await SessionCommandCoordinator.cancelQueuedGuidance(item.sessionId, item.id);
    } catch (error) {
      showFloatingToastMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const handleEditQueuedMessage = useCallback(async (item: QueuedMessage, draft: QueuedMessageEditableDraft) => {
    try {
      const payload = await buildSessionMessagePayload({
        text: draft.text,
        images: draft.images,
        pendingFiles: draft.pendingFiles,
        pendingPathAttachments: draft.pendingPathAttachments,
        sessionReferences: draft.sessionReferences,
        document: draft.document,
        forkContext: draft.forkContext,
        action: draft.action,
        readFile: (path) => window.electronAPI.readFile(path),
      });
      SessionCommandCoordinator.editQueuedMessage(item.sessionId, item.id, payload);
      return true;
    } catch (error) {
      showFloatingToastMessage(error instanceof Error ? error.message : String(error));
      return false;
    }
  }, []);

  const handleReorderQueuedMessage = useCallback((itemId: string, toIndex: number) => {
    if (!activeSessionId) return;
    const queue = useChatStore.getState().messageQueues[activeSessionId] || [];
    if (queue.length < 2) return;
    const boundedIndex = Math.max(0, Math.min(toIndex, queue.length - 1));
    try {
      SessionCommandCoordinator.reorderQueuedMessage(activeSessionId, itemId, boundedIndex);
    } catch (error) {
      showFloatingToastMessage(error instanceof Error ? error.message : String(error));
    }
  }, [activeSessionId]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;

    const historyDirection = matchShortcut(e, previousMessageKey)
      ? "previous"
      : matchShortcut(e, nextMessageKey)
        ? "next"
        : null;
    if (historyDirection) {
      if (activeInteraction || isForkingSession) return;
      const sessionId = useProjectStore.getState().activeSessionId;
      if (!sessionId) return;
      e.preventDefault();
      const currentDraft = getCurrentSessionDraft(sessionId);
      const chatState = useChatStore.getState();
      const messages = chatState.activeSessionId === sessionId
        ? chatState.messages
        : chatState.sessionMessages[sessionId] || [];
      const nextDraft = historyDirection === "previous"
        ? composerHistoryRef.current.previous(sessionId, currentDraft, messages, resolveLegacyReference)
        : composerHistoryRef.current.next(sessionId, currentDraft);
      if (nextDraft) restoreComposerDraft(sessionId, nextDraft);
      return;
    }

    // sendKey 决定 Enter / Ctrl+Enter 谁普通发送、谁引导发送；Shift+Enter 固定换行。
    // 引导发送：运行中把消息插到待发送区首位并立即引导，空闲时等价普通发送。
    if (e.key === "Enter" && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      const withModifier = e.ctrlKey || e.metaKey;
      const guide = sendKey === "guide" ? !withModifier : withModifier;
      if (guide) {
        handleSend({ guideFront: true });
      } else {
        handleSend();
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      editorRef.current?.insertLineBreak();
    }
  }, [
    activeInteraction,
    getCurrentSessionDraft,
    handleSend,
    isForkingSession,
    nextMessageKey,
    previousMessageKey,
    resolveLegacyReference,
    restoreComposerDraft,
    sendKey,
  ]);

  const handleAbort = useCallback(() => {
    const currentSessionId = useProjectStore.getState().activeSessionId;
    if (!currentSessionId) return;
    void SessionCommandCoordinator.abortSession(currentSessionId, {
      abortSession: requestManualAbort,
    }).catch(() => undefined);
  }, [requestManualAbort]);

  const handleSelectModel = async (model: ModelInfo) => {
    const previousModel = useChatStore.getState().currentModel;
    setModelOpen(false);
    const sessionId = useProjectStore.getState().activeSessionId;
    const agentId = activeSession?.agentId || activeAgentId;
    if (!sessionId) return;
    try {
      await SessionCommandCoordinator.setModel(sessionId, model, {
        models: availableModels,
        isProcessActive: (targetSessionId) => sessionRuntimeRef.current[targetSessionId]?.processActive === true,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "SESSION_BUSY") {
        showAppAlert("切换渠道或模型需要等当前运行结束后再操作。");
        return;
      }
      addMessage({
        id: crypto.randomUUID(),
        role: "system",
        content: `切换模型失败：${error instanceof Error ? error.message : String(error)}`,
        timestamp: Date.now(),
      }, sessionId);
      return;
    }
    const modelChanged =
      !previousModel ||
      previousModel.id !== model.id ||
      previousModel.provider !== model.provider;
    if (modelChanged) {
      showFloatingToastMessage(getModelSwitchToastText(agentId, model.provider, model.name || model.id));
    }
  };

  const handleModelConfigModelsUpdated = useCallback((agentId: string, models?: ModelInfo[], selectedProviderId?: string) => {
    if (!models) return;
    if (currentAgentId !== agentId) return;

    void refreshModelProviderOrder(agentId);
    const chatState = useChatStore.getState();
    chatState.setAvailableModels(models);
    if (models.length === 0) {
      useChatStore.setState({ currentModel: null });
      return;
    }
    const current = chatState.currentModel;
    const selectedProviderModel = selectedProviderId
      ? models.find((model) => model.provider === selectedProviderId)
      : undefined;
    const nextModel = selectedProviderModel || (current
      ? models.find((model) => model.id === current.id && model.provider === current.provider) || models[0]
      : models[0]);
    const sessionId = useProjectStore.getState().activeSessionId;
    if (sessionId) {
      void SessionCommandCoordinator.setModel(sessionId, nextModel, { models }).catch(() => undefined);
    }
    if (!sessionId) chatState.setCurrentModel(nextModel);
  }, [currentAgentId, refreshModelProviderOrder]);

  const openAgentReloadConfirm = useCallback(() => {
    setAgentReloadError("");
    setAgentReloadConfirmOpen(true);
  }, []);

  const closeAgentReloadConfirm = useCallback(() => {
    if (agentReloading) return;
    setAgentReloadConfirmOpen(false);
    setAgentReloadError("");
  }, [agentReloading]);

  const handleReloadCurrentAgent = useCallback(async () => {
    if (agentReloading || currentSessionRunning || !activeSessionId) return;
    setAgentReloading(true);
    setAgentReloadError("");
    try {
      const result = await SessionCommandCoordinator.reloadSession(activeSessionId);
      void refreshModelProviderOrder(currentAgentId);
      setAgentReloadConfirmOpen(false);
      showFloatingToastMessage(
        result.reloadedSessionIds?.includes(activeSessionId)
          ? `${getAgentName(currentAgentId)} 当前会话已重新打开`
          : `${getAgentName(currentAgentId)} 当前会话无需重载`
      );
    } catch (error) {
      setAgentReloadError(error instanceof Error ? error.message : String(error));
    } finally {
      setAgentReloading(false);
    }
  }, [activeSessionId, agentReloading, currentAgentId, currentSessionRunning, refreshModelProviderOrder]);

  useEffect(() => {
    if (!agentReloadConfirmOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !agentReloading) closeAgentReloadConfirm();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [agentReloadConfirmOpen, agentReloading, closeAgentReloadConfirm]);

  const handleSelectThinking = async (levelId: string) => {
    const sessionId = useProjectStore.getState().activeSessionId;
    setThinkingOpen(false);
    if (!sessionId) return;
    try {
      await SessionCommandCoordinator.setThinking(sessionId, levelId, {
        isProcessActive: (targetSessionId) => sessionRuntimeRef.current[targetSessionId]?.processActive === true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "SESSION_BUSY") {
        showAppAlert("调整思考级别需要等当前运行结束后再操作。");
      } else {
        // 不再静默：切换失败但不提示时，工具栏会停在旧值，看起来就像“点了没反应”。
        showAppAlert(`切换思考档位失败：${message}`);
      }
    }
  };

  // 手动压缩：各 Agent 走自己的压缩流程，进度由已有的 context_compaction 事件驱动，
  // 弹窗只需把结果错误反馈出来。按钮对所有 Agent 都开放，能力差异由后端回答。
  const handleCompactContext = async () => {
    if (!activeSessionId) {
      showFloatingToastMessage("先打开一个会话。");
      return false;
    }
    if (currentSessionRunning) {
      showFloatingToastMessage("回合运行中，结束后再压缩。");
      return false;
    }
    if (typeof window.electronAPI.agentCompactSession !== "function") {
      showFloatingToastMessage("当前版本不支持压缩，请重启客户端。");
      return false;
    }
    const result = await window.electronAPI.agentCompactSession(activeSessionId);
    if (!result?.success) {
      showFloatingToastMessage(result?.error || "压缩上下文失败");
      return false;
    }
    return true;
  };

  const contextWindow = activeSessionContextUsage?.contextWindow || currentModel?.contextWindow;
  const contextUsedTokens = activeSessionContextUsage?.model
    && currentModel
    && (activeSessionContextUsage.model.id !== currentModel.id
      || activeSessionContextUsage.model.provider !== currentModel.provider)
      ? undefined
      : activeSessionContextUsage?.usedTokens;
  const contextUsageRatio = contextWindow && contextUsedTokens !== undefined
    ? Math.min(1, contextUsedTokens / contextWindow)
    : undefined;
  // 状态栏环只在有用量数据时出现：完整数值放悬浮提示里，环旁只留占比。
  const contextPercentLabel = `${Math.round((contextUsageRatio ?? 0) * 100)}`;
  // 百分比太小（不足 0.5%）时取整会显示 0，仍应让环上留出可见进度。
  const contextRingProgress = contextUsageRatio !== undefined
    ? Math.max(contextUsageRatio, contextUsageRatio > 0 ? 0.02 : 0)
    : 0;
  const contextUsageTitle = formatContextUsageDetail({
    contextWindow,
    usedTokens: contextUsedTokens,
    precision: toContextUsagePrecision(activeSessionContextUsage?.source),
  });

  const modelThinkingLevels = getModelThinkingLevels(currentModel);
  // 下拉模式始终保留一个“关闭”入口：off 是 Hpp 的通用关闭态，不要求模型
  // 档位列表显式声明，否则只声明了可选档位的模型会没有关闭入口。
  const thinkingLevels = getEffectiveThinkingLevelMode(currentModel) === "levels"
    && !modelThinkingLevels.some((level) => level.id === "off")
    ? [{ id: "off", label: getThinkingLevelLabel("off") }, ...modelThinkingLevels]
    : modelThinkingLevels;
  const normalizedThinkingLevel = normalizeModelThinkingLevel(thinkingLevel, currentModel);
  // 当前档位可能是列表未声明的 off（只选一档的自定义模型、声明里没有 off 等）：
  // 这时也要如实显示“关闭”，不能回退到首个档位，否则工具栏会永远停在“开”。
  const currentThinking = thinkingLevels.find((level) => level.id === normalizedThinkingLevel)
    || (normalizedThinkingLevel === "off"
      ? { id: "off", label: getThinkingLevelLabel("off") }
      : thinkingLevels[0]);

  // No project open - show placeholder
  if (!activeProject) {
    return (
      <div className="chat-panel">
        <div className="chat-empty-state">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1" style={{ color: "var(--text-secondary)", marginBottom: 16, opacity: 0.5 }}>
            <path d="M4 6C4 4.89543 4.89543 4 6 4H10L12 7H18C19.1046 7 20 7.89543 20 9V18C20 19.1046 19.1046 20 18 20H6C4.89543 20 4 19.1046 4 18V6Z" strokeLinejoin="round" />
            <path d="M4 10H20" />
          </svg>
          <div className="chat-empty-title">未打开项目</div>
          <div className="chat-empty-desc">请在左侧创建或选择一个项目以开始对话</div>
          <button
            className="chat-empty-btn"
            onClick={() => triggerAddProject()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 5v14M5 12h14" strokeLinecap="round" />
            </svg>
            创建项目
          </button>
        </div>
      </div>
    );
  }

  // Project open but no session - show session selector hint
  if (!activeSession) {
    return (
      <div className="chat-panel">
        <div className="chat-header">
          <div className="chat-agent-dot" />
          <span className="chat-agent-name">{activeProject.name}</span>
        </div>
        <div className="chat-empty-state">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1" style={{ color: "var(--text-secondary)", marginBottom: 16, opacity: 0.5 }}>
            <rect x="2" y="3" width="20" height="18" rx="2" stroke="currentColor" strokeWidth="1.5" />
            <path d="M7 8L10 11L7 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M12 14H17" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <div className="chat-empty-title">选择或创建会话</div>
          <div className="chat-empty-desc">点击项目卡片上的 Agent 按钮新建会话，或点击下方已有会话</div>
          <SessionStarterList
            activeProject={activeProject}
            openSessions={openSessions}
            onSwitchSession={switchToSession}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      <MessageQueueDispatcher
        sessionRuntimeRef={sessionRuntimeRef}
        sendPayloadNow={sendPayloadNow}
        editingQueuedMessageId={queueEditingId}
      />
      <div
        ref={chatPanelRef}
        className={`chat-panel${isForkingSession ? " chat-panel-forking" : ""}`}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        aria-busy={isForkingSession}
      >
      {/* Header */}
      <div className="chat-header">
        <div className={`chat-agent-dot${currentSessionRunning ? " chat-agent-dot-running" : ""}`} />
        <span className="chat-agent-name" title={activeProject.name}>{activeProject.name}</span>
        <span className="chat-header-separator" aria-hidden="true">·</span>
        <button
          type="button"
          className="chat-agent-tag chat-agent-reload-trigger"
          onClick={openAgentReloadConfirm}
          title={`重载 ${getAgentName(currentAgentId)}`}
          aria-label={`重载 ${getAgentName(currentAgentId)}`}
        >
          <span>{getAgentName(currentAgentId)}</span>
          <RefreshCw size={10} strokeWidth={2} />
        </button>
        <span className="chat-header-separator" aria-hidden="true">·</span>
        {scrollHeaderTitle && scrollHeaderMessageId ? (
          <button
            type="button"
            className="chat-header-session-title chat-header-session-title-clickable"
            onClick={() => scrollToMessageIfOutsideView(scrollHeaderMessageId)}
            title={scrollHeaderTitle}
          >
            {scrollHeaderTitle}
          </button>
        ) : (
          <span className="chat-header-session-title" title={activeSessionTitle}>
            {activeSessionTitle}
          </span>
        )}
        {currentSessionRunning && <BrailleSpinner />}
        {activeSession?.workspace && (
          <WorktreeControl
            workspace={activeSession.workspace}
            running={currentSessionRunning}
            onUpdate={updateSessionWorkspace}
          />
        )}
        <div style={{ flex: 1 }} />
        {activeWorkspacePath && <ProjectOpenMenu projectPath={activeWorkspacePath} />}
      </div>

      {/* Messages */}
      <ChatMessagesView
        activeSessionId={activeSessionId}
        historyReady={activeSessionHistoryReady}
        sessionInitializing={activeSessionInitializing}
        currentSessionRunning={currentSessionRunning}
        currentSessionStatus={activeSessionAgentStatus || (currentSessionRunning ? "running" : "idle")}
        currentSessionCompacting={activeSessionCompacting}
        expandThinkingWhileRunning={expandThinkingWhileRunning}
        outputDetailLevel={outputDetailLevel}
        projectPath={activeWorkspacePath}
        scrollRef={scrollRef}
        showScrollBottom={showScrollBottom}
        userMsgHistoryOpen={userMsgHistoryOpen}
        userMsgHistoryRef={userMsgHistoryRef}
        onMessagesScroll={handleMessagesScroll}
        onLoadOlderMessages={handleLoadOlderMessages}
        onScrollToBottom={scrollToBottom}
        onContentChange={handleContentChange}
        onEditMessage={handleEditMessage}
        onImageContextMenu={handleImageContextMenu}
        onVideoContextMenu={handleVideoContextMenu}
        onOpenImage={handleOpenImage}
        onOpenFile={handleOpenFile}
        onToggleAssistantProcess={handleToggleAssistantProcess}
        onToggleAssistantProcessEntry={handleToggleAssistantProcessEntry}
        onPreserveScroll={preserveScrollDuringLayoutChange}
        onForkMessage={handleForkFromMessage}
        forkingMessageId={forkingMessageId}
        onResendMessage={handleResendMessage}
        onUserMsgHistoryOpenChange={setUserMsgHistoryOpen}
        onScrollToMessage={scrollToMessage}
        virtualizerRef={chatVirtualizerRef}
      />

      {activeQuestionnaire && (
        <div
          className="chat-questionnaire-resizer"
          role="separator"
          aria-label="调整问卷面板高度"
          aria-orientation="horizontal"
          title="拖动调整问卷高度"
          onPointerDown={handleQuestionnaireResizeStart}
        />
      )}

      {/* 发送队列：移到输入框上方、聊天输入框之外，避免挤在输入框内显得杂乱 */}
      <MessageQueuePanel
        items={activeQueuedMessages}
        canGuide={activeSessionSupportsGuidance}
        currentSessionRunning={currentSessionRunning}
        compactionBlocksGuidance={activeSessionCompactionBlocksGuidance}
        onGuide={handleGuideQueuedMessage}
        onCancelGuidance={handleCancelQueuedGuidance}
        onEdit={(item) => setQueueEditingId(item.id)}
        onReorder={handleReorderQueuedMessage}
        onRemove={(itemId) => {
          if (activeSessionId) SessionCommandCoordinator.removeQueuedMessage(activeSessionId, itemId);
        }}
      />

      {/* Input area */}
      <div
        className={`chat-input-area${activeInteraction ? " questionnaire-active" : ""}${activeQuestionnaire && questionnairePaneHeight !== null ? " questionnaire-resized" : ""}`}
        style={activeQuestionnaire && questionnairePaneHeight !== null ? { height: questionnairePaneHeight } : undefined}
      >
        <div className="chat-input-content">
        {activeConfirmation && (
          <ConfirmationPanel
            title={activeConfirmation.title}
            description={activeConfirmation.description}
            onConfirm={() => void handleConfirmUIResponse(true)}
            onReject={() => void handleConfirmUIResponse(false)}
          />
        )}

        {activePermissionChoice && (
          <PermissionChoicePanel
            title={activePermissionChoice.title}
            description={activePermissionChoice.description}
            question={activePermissionChoice.questions?.[0]}
            onSelect={(option) => void handlePermissionChoiceUIResponse(option)}
          />
        )}

        {activeQuestionnaire && (
          <QuestionnairePanel
            questions={activeQuestionnaire.questions || []}
            onSubmit={handleSubmitQuestionnaire}
            onCancel={handleCancelQuestionnaire}
          />
        )}

        <ChatComposer
          activeQuestionnaire={!!activeInteraction}
          currentSessionRunning={currentSessionRunning}
          compactionInProgress={activeSessionCompacting}
          interactionDisabled={isForkingSession}
          sessionInitializing={activeSessionInitializing}
          guidanceSupported={activeSessionSupportsGuidance}
          attachmentError={attachmentError}
          isAwaitingUIResponse={isAwaitingUIResponse}
          inputHasText={inputHasText}
          pendingFiles={pendingFiles}
          pendingImages={pendingImages}
          pendingVideos={pendingVideos}
          pendingPathAttachments={pendingPathAttachments}
          sessionReferences={activeSessionReferences}
          selectedAction={activeDraft.action}
          agentId={activeSession?.agentId || activeAgentId}
          actionSupported={activeSessionSupportsActions}
          actionContextKey={activeSessionId || ""}
          sendKey={sendKey}
          fileInputRef={fileInputRef}
          editorRef={editorRef}
          composerDocument={activeComposerDocument}
          onDocumentChange={syncComposerDocument}
          onAddInputFiles={handleAddInputFiles}
          onAddPathAttachment={addIndexedFileAttachment}
          onOpenAttachmentFolder={handleOpenAttachmentFolder}
          onOpenSessionReferences={() => {
            setModelOpen(false);
            setThinkingOpen(false);
            setReferenceOpen(true);
          }}
          onLoadActions={(reload) => activeSessionId
            ? SessionCommandCoordinator.getActions(activeSessionId, reload)
            : Promise.resolve([])}
          onSelectAction={(action) => {
            const sessionId = useProjectStore.getState().activeSessionId;
            if (sessionId) useChatStore.getState().setDraftAction(sessionId, action);
          }}
          onSelectedActionInvalid={() => {
            const sessionId = useProjectStore.getState().activeSessionId;
            if (sessionId) useChatStore.getState().setDraftAction(sessionId, undefined);
            showFloatingToastMessage("所选技能或命令已失效，已从草稿中移除");
          }}
          onClearAttachmentError={clearAttachmentError}
          onRemovePendingFile={removePendingFile}
          onRemovePendingImage={removePendingImage}
          onRemovePendingVideo={removePendingVideo}
          onRemovePathAttachment={removePendingPathAttachment}
          onRemoveSessionReference={handleRemoveReference}
          onOpenImage={handleOpenImage}
          onSyncInputValue={syncInputValue}
          onKeyDown={handleKeyDown}
          onPaste={handleComposerPaste}
          onPasteBlocked={showAttachmentError}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onSend={handleSend}
          onAbort={handleAbort}
        />

        {activeProject && activeSession && referenceOpen && (
          <div ref={referenceRef} className="chat-reference-floating-anchor">
            <SessionReferenceControl
              project={activeProject}
              activeSession={activeSession}
              references={activeSessionReferences}
              open={referenceOpen}
              showTrigger={false}
              onOpenChange={setReferenceOpen}
              onAddOrRefresh={handleAddOrRefreshReference}
              onRemove={handleRemoveReference}
              onCopy={copyReferenceHandoff}
            />
          </div>
        )}

        <ChatToolbar
          activeAgentId={activeAgentId}
          activeSessionAgentId={activeSession?.agentId}
          availableModels={availableModels}
          currentModel={currentModel}
          currentThinking={currentThinking}
          expandedProvider={expandedProvider}
          favoriteModels={favoriteModels}
          modelOpen={modelOpen}
          modelProviders={modelProviders}
          providerNames={modelProviderNames}
          planModeEnabled={planModeEnabled}
          permissionMode={permissionMode}
          permissionModeSupported={permissionModeSupported}
          permissionOpen={permissionOpen}
          thinkingLevel={normalizedThinkingLevel}
          thinkingLevels={thinkingLevels}
          thinkingOpen={thinkingOpen}
          modelRef={modelRef}
          thinkingRef={thinkingRef}
          permissionRef={permissionRef}
          leadingContent={null}
          getPlanModeTooltip={getAgentPlanModeTooltip}
          onExpandedProviderChange={setExpandedProvider}
          onModelOpenChange={(open) => {
            setModelOpen(open);
            if (open) void refreshModelProviderOrder(currentAgentId);
          }}
          onThinkingOpenChange={setThinkingOpen}
          onPermissionOpenChange={setPermissionOpen}
          onPlanModeChange={savePlanModeEnabled}
          onPermissionModeChange={savePermissionMode}
          onOpenModelConfig={() => {
            const agentId = activeSession?.agentId || activeAgentId;
            setModelOpen(false);
            setThinkingOpen(false);
            setPermissionOpen(false);
            setModelConfigAgentId(agentId);
          }}
          onSelectModel={handleSelectModel}
          onSelectThinking={handleSelectThinking}
          onToggleFavorite={toggleFavorite}
        />
        </div>

        {/* 空会话只留占位文案 + 上下文环；统计和生成摘要有消息后才出现。 */}
        <div className="chat-status-bar">
          {messages.length === 0 ? (
            <span className="chat-status-empty-label">暂无统计数据</span>
          ) : (
            <>
              {activeSessionId && <ChatSessionStatsItem sessionId={activeSessionId} />}
              <span className="chat-status-divider" aria-hidden="true" />
              {activeSessionId && (
                <ChatTokenUsageItem
                  sessionId={activeSessionId}
                  itemRef={tokenUsageRef}
                  open={tokenUsageOpen}
                  onOpen={() => setTokenUsageOpen(true)}
                />
              )}
            </>
          )}
          <span className="chat-status-divider" aria-hidden="true" />
          <button
            type="button"
            ref={contextRingRef}
            className={`chat-context-ring ${getContextUsageTone(contextUsageRatio)}`}
            data-tooltip={contextUsageTitle}
            aria-label={`上下文：${contextUsageTitle}`}
            onClick={() => setContextUsageOpen(true)}
          >
            <svg width={STATUS_RING_SIZE} height={STATUS_RING_SIZE} viewBox={`0 0 ${STATUS_RING_SIZE} ${STATUS_RING_SIZE}`} aria-hidden="true">
              <circle
                className="chat-context-ring-track"
                cx={STATUS_RING_SIZE / 2}
                cy={STATUS_RING_SIZE / 2}
                r={STATUS_RING_RADIUS}
                fill="none"
                strokeWidth={STATUS_RING_STROKE}
              />
              <circle
                className="chat-context-ring-progress"
                cx={STATUS_RING_SIZE / 2}
                cy={STATUS_RING_SIZE / 2}
                r={STATUS_RING_RADIUS}
                fill="none"
                strokeWidth={STATUS_RING_STROKE}
                strokeDasharray={STATUS_RING_CIRCUMFERENCE}
                strokeDashoffset={STATUS_RING_CIRCUMFERENCE * (1 - contextRingProgress)}
                transform={`rotate(-90 ${STATUS_RING_SIZE / 2} ${STATUS_RING_SIZE / 2})`}
              />
            </svg>
            {/* 环是常驻入口；只有拿到用量才补占比文字，没数据就只留一个空环。 */}
            {contextUsageRatio !== undefined && (
              <span className="chat-context-ring-value">{contextPercentLabel}%</span>
            )}
          </button>
          {messages.length > 0 && (
            <>
              <span className="chat-status-divider" aria-hidden="true" />
              <button
                type="button"
                className="chat-header-handoff"
                onClick={() => void copySessionHandoff()}
                title="生成摘要（换模型或换 Agent 时接续上下文，自动复制）"
                aria-label="生成摘要"
              >
                <ArrowRightLeft size={12} strokeWidth={2} />
                <span>生成摘要</span>
              </button>
            </>
          )}
        </div>
      </div>

      {isForkingSession && (
        <div
          className="chat-forking-overlay"
          role="status"
          aria-live="polite"
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "none";
          }}
        >
          <div className="chat-forking-card">
            <div className="chat-working-spinner" />
            <span>正在创建分叉会话...</span>
          </div>
        </div>
      )}

      {/* Image zoom modal */}
      {zoomImage && (
        <div className="chat-image-zoom-overlay" onClick={() => setZoomImage(null)}>
          <img src={zoomImage} className="chat-image-zoom" onClick={(e) => e.stopPropagation()} />
          <button className="chat-image-zoom-close" onClick={() => setZoomImage(null)}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}
      {zoomVideo && (
        <div className="chat-image-zoom-overlay" onClick={() => setZoomVideo(null)}>
          <video
            className="chat-video-zoom"
            src={toLocalMediaUrl(zoomVideo, mediaBaseUrl)}
            controls
            autoPlay
            onClick={(event) => event.stopPropagation()}
          />
          <button className="chat-image-zoom-close" onClick={() => setZoomVideo(null)}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}
      {imageContextMenu && (
        <div
          className="chat-image-context-menu"
          style={{ left: imageContextMenu.x, top: imageContextMenu.y }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <button className="chat-image-context-menu-btn" onClick={handleCopyImage}>
            复制图片
          </button>
        </div>
      )}
      {videoContextMenu && (
        <div
          className="chat-image-context-menu"
          style={{ left: videoContextMenu.x, top: videoContextMenu.y }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <button className="chat-image-context-menu-btn" onClick={handleCopyVideo}>
            复制视频
          </button>
          <button className="chat-image-context-menu-btn" onClick={handleCopyVideoPath}>
            复制视频路径
          </button>
          <button className="chat-image-context-menu-btn" onClick={handleRevealVideo}>
            在文件夹中显示
          </button>
        </div>
      )}
      <FilePreview filePath={previewFile} onClose={() => setPreviewFile(null)} />
      {queueEditingId && activeProject && activeSession && (() => {
        const item = activeQueuedMessages.find((queued) => queued.id === queueEditingId);
        return item ? (
          <QueueEditDialog
            key={item.id}
            item={item}
            project={activeProject}
            session={activeSession}
            onClose={() => setQueueEditingId(null)}
            onSave={(draft) => handleEditQueuedMessage(item, draft)}
            onOpenImage={handleOpenImage}
          />
        ) : null;
      })()}
      {contextUsageOpen && (
        <ContextUsageModal
          usage={activeSessionContextUsage}
          fallbackContextWindow={currentModel?.contextWindow}
          model={currentModel ? { provider: currentModel.provider, id: currentModel.id } : null}
          sessionId={activeSessionId}
          anchorRef={contextRingRef}
          onClose={() => setContextUsageOpen(false)}
          onCompact={handleCompactContext}
          compacting={activeSessionCompacting}
          compactDisabledReason={!activeSessionId
            ? "先打开一个会话"
            : currentSessionRunning
              ? "回合运行中，结束后再压缩"
              : undefined}
        />
      )}
      {tokenUsageOpen && activeSessionId && (
        <TokenUsageModal
          sessionId={activeSessionId}
          messages={sessionMessages}
          anchorRef={tokenUsageRef}
          onClose={() => setTokenUsageOpen(false)}
        />
      )}
      {modelConfigAgentId && (
        <AgentConfigModal
          agentId={modelConfigAgentId}
          agentName={getAgentName(modelConfigAgentId)}
          onClose={() => setModelConfigAgentId(null)}
          onModelsUpdated={handleModelConfigModelsUpdated}
        />
      )}
      {agentReloadConfirmOpen && (
        <div className="chat-agent-reload-overlay" onMouseDown={closeAgentReloadConfirm}>
          <div
            className="chat-agent-reload-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="chat-agent-reload-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="chat-agent-reload-header">
              <div>
                <h3 id="chat-agent-reload-title">重载 {getAgentName(currentAgentId)}</h3>
                <span>{currentAgentId}</span>
              </div>
              <button
                type="button"
                className="chat-agent-reload-close"
                onClick={closeAgentReloadConfirm}
                disabled={agentReloading}
                title="关闭"
                aria-label="关闭"
              >
                <X size={17} />
              </button>
            </div>
            <div className="chat-agent-reload-content">
              <p>是否重载当前会话？</p>
              {currentSessionRunning && (
                <div className="chat-agent-reload-warning">当前会话正在运行，请等待任务结束后再重载。</div>
              )}
              {agentReloadError && <div className="chat-agent-reload-error">{agentReloadError}</div>}
            </div>
            <div className="chat-agent-reload-actions">
              <button type="button" className="btn-action" onClick={closeAgentReloadConfirm} disabled={agentReloading}>
                取消
              </button>
              <button
                type="button"
                className="filter-add-btn chat-agent-reload-confirm"
                onClick={() => void handleReloadCurrentAgent()}
                disabled={agentReloading || currentSessionRunning}
              >
                <RefreshCw size={13} className={agentReloading ? "chat-agent-reload-spin" : undefined} />
                {agentReloading ? "重载中..." : "确认重载"}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </>
  );
}
