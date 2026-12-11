import type {
  ChangeEvent,
  DragEvent,
  KeyboardEvent,
  ClipboardEvent,
  RefObject,
} from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FileText, Folder, Link2, RefreshCw, Search, Square, WandSparkles, X } from "lucide-react";
import { VideoThumbnail } from "@/components/shared/VideoThumbnail";
import { openVideoPreview } from "@/lib/media-preview";
import { useFileFilters } from "@/hooks/useFileFilters";
import { parseActiveFileMention, type ActiveFileMention } from "@/lib/file-mention";
import { queryProjectFileIndex, type ProjectFileIndexItem } from "@/lib/project-file-index";
import { scheduleAbortableTask } from "@/lib/abortable-task-scheduler";
import type { PendingFile, PendingImage, PendingPathAttachment, PendingVideo } from "@/stores/chat-store";
import { useProjectStore, type SessionReference } from "@/stores/project-store";
import { getFileFilterKey } from "@shared/file-filters";
import {
  getAgentActionDisplayDescription,
  type AgentActionCatalogEntry,
  type AgentActionInvocation,
} from "@shared/agent-actions";
import { getComposerAction, type ComposerAction } from "@shared/composer-action";
import {
  getChatComposerPlaceholder,
  getChatComposerSendTitle,
  getRemovePathAttachmentLabel,
  uiText,
} from "@/i18n/text";
import { ComposerFileMentionPicker } from "./ComposerFileMentionPicker";
import { AttachmentPreviewText } from "@/components/shared/AttachmentPreviewText";
import {
  InlineComposerEditor,
  type InlineComposerEditorHandle,
} from "@/components/shared/InlineComposerEditor";
import type { ComposerDocument } from "@shared/composer-document";
import { composerDocumentHasContent, createComposerDocument } from "@shared/composer-document";

const FILE_MENTION_LIST_ID = "chat-composer-file-mentions";
const FILE_MENTION_RESULT_LIMIT = 12;
const FILE_MENTION_SEARCH_DEBOUNCE_MS = 100;

interface FileMentionResultState {
  items: ProjectFileIndexItem[];
  query: string | null;
}

function areFileMentionsEqual(
  left: ActiveFileMention | null,
  right: ActiveFileMention | null,
) {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.start === right.start
    && left.end === right.end
    && left.query === right.query;
}

type ChatComposerProps = {
  activeQuestionnaire: boolean;
  attachmentError: string | null;
  currentSessionRunning: boolean;
  compactionInProgress?: boolean;
  interactionDisabled?: boolean;
  sessionInitializing?: boolean;
  /** 当前 Agent 是否支持真正的中途插话；不支持时快捷键退化为优先排队。 */
  guidanceSupported?: boolean;
  isAwaitingUIResponse: boolean;
  inputHasText: boolean;
  pendingFiles: PendingFile[];
  pendingImages: PendingImage[];
  pendingVideos: PendingVideo[];
  pendingPathAttachments: PendingPathAttachment[];
  sessionReferences: SessionReference[];
  selectedAction?: AgentActionInvocation;
  agentId?: string;
  actionSupported: boolean;
  actionContextKey: string;
  sendKey: string;
  fileInputRef: RefObject<HTMLInputElement | null>;
  editorRef: RefObject<InlineComposerEditorHandle | null>;
  composerDocument: ComposerDocument;
  onDocumentChange: (document: ComposerDocument) => void;
  onAddInputFiles: (files: File[]) => void;
  onAddPathAttachment: (attachment: Omit<PendingPathAttachment, "id">) => void;
  onOpenAttachmentFolder: () => void;
  onOpenSessionReferences: () => void;
  onLoadActions: (reload: boolean) => Promise<AgentActionCatalogEntry[]>;
  onSelectAction: (action?: AgentActionInvocation) => void;
  onSelectedActionInvalid: () => void;
  onClearAttachmentError: () => void;
  onRemovePendingFile: (id: string) => void;
  onRemovePendingImage: (id: string) => void;
  onRemovePendingVideo: (id: string) => void;
  onRemovePathAttachment: (id: string) => void;
  onRemoveSessionReference: (sourceSessionId: string) => void;
  onOpenImage: (src: string) => void;
  onSyncInputValue: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  /** 粘贴内容超出发送上限时的提示（由 ChatPanel 弹现有附件提示条）。 */
  onPasteBlocked?: (message: string) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onSend: () => void;
  onAbort: () => void;
};

export const ChatComposer = memo(function ChatComposer({
  activeQuestionnaire,
  attachmentError,
  currentSessionRunning,
  compactionInProgress = false,
  interactionDisabled = false,
  sessionInitializing = false,
  guidanceSupported = true,
  isAwaitingUIResponse,
  inputHasText,
  pendingFiles,
  pendingImages,
  pendingVideos,
  pendingPathAttachments,
  sessionReferences,
  selectedAction,
  agentId,
  actionSupported,
  actionContextKey,
  sendKey,
  fileInputRef,
  editorRef,
  composerDocument,
  onDocumentChange,
  onAddInputFiles,
  onAddPathAttachment,
  onOpenAttachmentFolder,
  onOpenSessionReferences,
  onLoadActions,
  onSelectAction,
  onSelectedActionInvalid,
  onClearAttachmentError,
  onRemovePendingFile,
  onRemovePendingImage,
  onRemovePendingVideo,
  onRemovePathAttachment,
  onRemoveSessionReference,
  onOpenImage,
  onSyncInputValue,
  onKeyDown,
  onPaste,
  onPasteBlocked,
  onDrop,
  onDragOver,
  onSend,
  onAbort,
}: ChatComposerProps) {
  const hasPendingContent =
    inputHasText ||
    pendingImages.length > 0 ||
    pendingVideos.length > 0 ||
    pendingFiles.length > 0 ||
    pendingPathAttachments.length > 0 ||
    sessionReferences.length > 0 ||
    !!selectedAction;
  const inputDisabled = activeQuestionnaire || interactionDisabled;
  const showAbortButton = !interactionDisabled && currentSessionRunning && !isAwaitingUIResponse && !hasPendingContent;
  const queueSend = !interactionDisabled && !isAwaitingUIResponse && hasPendingContent && (currentSessionRunning || compactionInProgress);
  const sendDisabled = sessionInitializing
    ? true
    : interactionDisabled
    ? true
    : activeQuestionnaire
      ? true
      : isAwaitingUIResponse
        ? !inputHasText
        : !hasPendingContent;
  const placeholder = compactionInProgress
    ? "上下文压缩中，发送后将进入队列"
    : getChatComposerPlaceholder(interactionDisabled, activeQuestionnaire, sendKey, guidanceSupported);
  const sendTitle = sessionInitializing
    ? "会话后端启动中，就绪后可发送"
    : compactionInProgress
    ? "发送后加入队列"
    : getChatComposerSendTitle(
      interactionDisabled,
      activeQuestionnaire,
      isAwaitingUIResponse,
      currentSessionRunning
    );
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const [actionPickerOpen, setActionPickerOpen] = useState(false);
  const [actionSearch, setActionSearch] = useState("");
  const [actionCatalog, setActionCatalog] = useState<AgentActionCatalogEntry[]>([]);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState("");
  /** 键盘导航高亮项：/ 打开面板后可以直接 ↑↓ + Enter，不必用鼠标。 */
  const [actionActiveIndex, setActionActiveIndex] = useState(0);
  /**
   * 面板是不是由正文里的「/」唤起的。
   *
   * `/` 不再被吞掉：先落进正文再弹面板，所以输入框里能看见它。
   * - 选中技能：把这一格删掉，消息里不留孤零零的斜杠；
   * - 直接关掉面板：保留 `/`，等同于用户真的输入了一个斜杠。
   */
  const slashInsertedRef = useRef(false);
  const actionListRef = useRef<HTMLDivElement | null>(null);
  const [fileMention, setFileMention] = useState<ActiveFileMention | null>(null);
  const [fileMentionResultState, setFileMentionResultState] = useState<FileMentionResultState>({
    items: [],
    query: null,
  });
  const fileMentionResults = fileMentionResultState.items;
  const [fileMentionSelectedIndex, setFileMentionSelectedIndex] = useState(0);
  const [fileMentionLoading, setFileMentionLoading] = useState(false);
  const [fileMentionError, setFileMentionError] = useState(false);
  const uploadMenuRef = useRef<HTMLDivElement>(null);
  const inputContainerRef = useRef<HTMLDivElement>(null);
  const primaryActionIntentRef = useRef<ComposerAction | null>(null);
  const fileMentionRequestRef = useRef(0);
  const composingRef = useRef(false);
  const projects = useProjectStore((state) => state.projects);
  const activeProjectId = useProjectStore((state) => state.activeProjectId);
  const activeSessionId = useProjectStore((state) => state.activeSessionId);
  const activeProject = projects.find((project) => project.id === activeProjectId);
  const activeSession = activeProject?.sessions.find((session) => session.id === activeSessionId);
  const activeProjectPath = activeSession?.workspace?.rootPath || activeProject?.path || "";
  const fileFilters = useFileFilters();
  const fileFilterKey = getFileFilterKey(fileFilters);
  const fileMentionOpen = fileMention !== null;

  const resolvePrimaryAction = () => {
    if (interactionDisabled || activeQuestionnaire) return "none" as const;
    const text = composerDocument.nodes.filter((node) => node.type === "text").map((node) => node.text).join("");
    if (isAwaitingUIResponse) {
      return text.trim() || composerDocumentHasContent(composerDocument) ? "send" as const : "none" as const;
    }
    return getComposerAction({
      text,
      // 粘贴块只显示标签，靠这个标记让「只有粘了一段文本」也能点亮发送。
      documentHasContent: composerDocumentHasContent(composerDocument),
      imageCount: pendingImages.length,
      fileCount: pendingFiles.length,
      pathAttachmentCount: pendingPathAttachments.length,
      referenceCount: sessionReferences.length,
      actionCount: selectedAction ? 1 : 0,
      running: currentSessionRunning,
    });
  };

  const handlePrimaryAction = () => {
    if (compactionInProgress && hasPendingContent) {
      primaryActionIntentRef.current = null;
      // Let SessionCommandCoordinator perform authoritative admission and put
      // the message into the existing queue while compaction is still active.
      onSend();
      return;
    }
    const action = primaryActionIntentRef.current || resolvePrimaryAction();
    primaryActionIntentRef.current = null;
    setFileMention(null);
    if (action === "send") onSend();
    if (action === "abort" && currentSessionRunning) onAbort();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (interactionDisabled) {
      event.target.value = "";
      return;
    }
    onAddInputFiles(Array.from(event.target.files || []));
    event.target.value = "";
  };

  useEffect(() => {
    if (!uploadMenuOpen && !actionPickerOpen && !fileMention) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (uploadMenuRef.current && !uploadMenuRef.current.contains(event.target as Node)) {
        setUploadMenuOpen(false);
        setActionPickerOpen(false);
        // 点到别处 = 放弃选择：正文里的 / 保留，不再需要选中时清理。
        slashInsertedRef.current = false;
      }
      if (inputContainerRef.current && !inputContainerRef.current.contains(event.target as Node)) {
        setFileMention(null);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        const wasPickerOpen = actionPickerOpen;
        setUploadMenuOpen(false);
        setActionPickerOpen(false);
        setFileMention(null);
        // 关掉面板时正文里的 / 保留：等同于用户输入的就是一个斜杠。
        if (wasPickerOpen) slashInsertedRef.current = false;
        // 焦点在面板的搜索框里：关掉后把焦点还给输入框，不然会掉到 body 上，
        // 用户得再点一次才能继续打字。
        if (wasPickerOpen) requestAnimationFrame(() => editorRef.current?.focus());
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [actionPickerOpen, fileMentionOpen, uploadMenuOpen]);

  useEffect(() => {
    if (inputDisabled || isAwaitingUIResponse) {
      setUploadMenuOpen(false);
      setActionPickerOpen(false);
      setFileMention(null);
      slashInsertedRef.current = false;
    }
  }, [inputDisabled, isAwaitingUIResponse]);

  useEffect(() => {
    primaryActionIntentRef.current = null;
    setUploadMenuOpen(false);
    setActionPickerOpen(false);
    setActionSearch("");
    slashInsertedRef.current = false;
    setActionCatalog([]);
    setActionError("");
    setFileMention(null);
    setFileMentionResultState({ items: [], query: null });
    setFileMentionSelectedIndex(0);
    setFileMentionLoading(false);
    setFileMentionError(false);
    fileMentionRequestRef.current += 1;
  }, [actionContextKey]);

  useEffect(() => {
    setFileMention(null);
  }, [activeProjectPath]);

  useEffect(() => {
    const requestId = fileMentionRequestRef.current + 1;
    fileMentionRequestRef.current = requestId;
    setFileMentionSelectedIndex(0);
    setFileMentionError(false);

    if (!fileMention || !activeProjectPath) {
      setFileMentionResultState({ items: [], query: null });
      setFileMentionLoading(false);
      return;
    }

    setFileMentionLoading(true);
    const scheduledSearch = scheduleAbortableTask((signal) => {
      void queryProjectFileIndex({
        projectPath: activeProjectPath,
        filters: fileFilters,
        query: fileMention.query,
        limit: FILE_MENTION_RESULT_LIMIT,
        signal,
      }).then((results) => {
        if (fileMentionRequestRef.current !== requestId || signal.aborted) return;
        setFileMentionSelectedIndex(0);
        setFileMentionResultState({ items: results, query: fileMention.query });
      }).catch(() => {
        if (fileMentionRequestRef.current !== requestId || signal.aborted) return;
        setFileMentionResultState({ items: [], query: fileMention.query });
        setFileMentionError(true);
      }).finally(() => {
        if (fileMentionRequestRef.current === requestId && !signal.aborted) {
          setFileMentionLoading(false);
        }
      });
    }, FILE_MENTION_SEARCH_DEBOUNCE_MS);

    return scheduledSearch.cancel;
  }, [activeProjectPath, fileFilterKey, fileFilters, fileMention?.query]);

  const updateFileMentionFromEditor = useCallback(() => {
    if (inputDisabled || isAwaitingUIResponse || composingRef.current) {
      setFileMention(null);
      return;
    }

    const activeText = editorRef.current?.getActiveText();
    const mention = activeText
      ? parseActiveFileMention(activeText.text, activeText.start, activeText.end)
      : null;
    setFileMention((current) => areFileMentionsEqual(current, mention) ? current : mention);
    if (mention) {
      setUploadMenuOpen(false);
      setActionPickerOpen(false);
    }
  }, [editorRef, inputDisabled, isAwaitingUIResponse]);

  const handleSelectFileMention = useCallback((
    item: ProjectFileIndexItem,
    mentionOverride?: ActiveFileMention,
  ) => {
    const targetMention = mentionOverride || fileMention;
    if (!editorRef.current || !targetMention) return;
    if (!mentionOverride && fileMention && fileMentionResultState.query !== fileMention.query) return;
    if (fileMentionResultState.query !== targetMention.query) return;

    const activeText = editorRef.current.getActiveText();
    const currentMention = activeText
      ? parseActiveFileMention(activeText.text, activeText.start, activeText.end)
      : null;
    if (!currentMention || currentMention.start !== targetMention.start) {
      updateFileMentionFromEditor();
      return;
    }

    setFileMention(null);
    editorRef.current.replaceActiveText(currentMention.start, currentMention.end, {
      id: crypto.randomUUID(),
      type: "path",
      name: item.name,
      path: item.path,
      kind: item.isDirectory ? "folder" : "file",
    });
    requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
  }, [editorRef, fileMention, fileMentionResultState.query, updateFileMentionFromEditor]);

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingRef.current) {
      // IME owns the keystroke. Swallow it entirely — and crucially prevent the
      // browser's default text insertion so a racing keystroke cannot leak into
      // the composer as a plain letter. This never affects the composition
      // commit itself (that arrives via input events, not keydown defaults).
      if (composingRef.current) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }

    if (event.key === "Enter") {
      event.stopPropagation();
    }

    // CLI 习惯：空输入框里输入「/」唤出技能/命令面板。
    // 不拦默认行为：斜杠是用户输入的一部分，先落进正文，再弹面板。
    // 只在整段为空时触发 —— 正文里的路径（src/main.ts）、日期（11/23）照常输入。
    if (
      event.key === "/"
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && !event.shiftKey
      && actionSupported
      && !composerDocumentHasContent(composerDocument)
    ) {
      slashInsertedRef.current = true;
      // 面板会自动聚焦搜索框：等这一帧把 / 插进正文再打开，
      // 否则字符可能落进搜索框。也不阻止冒泡，编辑器照常收键。
      requestAnimationFrame(() => openActionPicker(true));
      return;
    }

    // Ctrl/Cmd+Enter（引导发送）由 ChatPanel 处理，@ 文件提及弹窗不能吞掉这个组合键。
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      onKeyDown(event);
      return;
    }

    const activeText = editorRef.current?.getActiveText();
    const currentMention = activeText
      ? parseActiveFileMention(activeText.text, activeText.start, activeText.end)
      : null;
    const activeMention = activeText ? currentMention : fileMention;

    if (activeMention) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        if (fileMentionResults.length > 0) {
          const direction = event.key === "ArrowDown" ? 1 : -1;
          setFileMentionSelectedIndex((index) => (
            (index + direction + fileMentionResults.length) % fileMentionResults.length
          ));
        }
        return;
      }

      if (event.key === "Enter" || event.key === "Tab") {
        const selected = fileMentionResults[fileMentionSelectedIndex];
        if (!selected) {
          // No match to pick (including an @ mention that found nothing):
          // fall through to the default key handling so Enter still sends
          // the message instead of being swallowed by the mention picker.
          onKeyDown(event);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (fileMentionResultState.query === activeMention.query) {
          handleSelectFileMention(selected, activeMention);
        }
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setFileMention(null);
        return;
      }
    }

    onKeyDown(event);
  };

  const handleChooseFiles = () => {
    if (interactionDisabled) return;
    setFileMention(null);
    setUploadMenuOpen(false);
    fileInputRef.current?.click();
  };

  const handleChooseFolder = () => {
    if (interactionDisabled) return;
    setFileMention(null);
    setUploadMenuOpen(false);
    onOpenAttachmentFolder();
  };

  const handleChooseSession = () => {
    if (interactionDisabled) return;
    setFileMention(null);
    setUploadMenuOpen(false);
    onOpenSessionReferences();
  };

  const loadActions = async (reload: boolean) => {
    setActionLoading(true);
    setActionError("");
    try {
      const actions = await onLoadActions(reload);
      setActionCatalog(actions);
      if (selectedAction && !actions.some((entry) => entry.kind === selectedAction.kind && entry.name === selectedAction.name)) {
        onSelectedActionInvalid();
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionLoading(false);
    }
  };

  const openActionPicker = (fromSlash: boolean) => {
    if (interactionDisabled || !actionSupported) return;
    // 面板已经开着（例如 / 打开后又点了「技能」按钮）：保持原来的触发来源，
    // 否则会把「选中后清斜杠」这件事丢掉，正文里会剩一个孤零零的 /。
    if (!fromSlash && actionPickerOpen) return;
    setFileMention(null);
    setUploadMenuOpen(false);
    // 只有「/ 触发」才需要在选中时清掉正文里的那一格；按钮打开时正文与面板无关。
    slashInsertedRef.current = fromSlash;
    // 每次打开都从空查询开始：上次搜过 "test" 时，这次按 / 不该只剩一条结果。
    setActionSearch("");
    setActionActiveIndex(0);
    setActionPickerOpen(true);
    void loadActions(false);
  };

  const handleChooseAction = () => openActionPicker(false);

  /** 面板由 `/` 唤起时，把正文里那一格斜杠删掉（只在文档确实只剩它时动手）。 */
  const clearSlashTrigger = () => {
    if (!slashInsertedRef.current) return;
    slashInsertedRef.current = false;
    const [only] = composerDocument.nodes;
    if (composerDocument.nodes.length === 1 && only?.type === "text" && only.text === "/") {
      onDocumentChange(createComposerDocument([]));
    }
  };

  const handleSelectAction = (entry: AgentActionCatalogEntry) => {
    // 先清斜杠再挂技能：顺序反过来的话，编辑器重渲染会把技能 chip 顶掉。
    clearSlashTrigger();
    onSelectAction({ kind: entry.kind, name: entry.name });
    setActionPickerOpen(false);
    setUploadMenuOpen(false);
    setActionSearch("");
    requestAnimationFrame(() => editorRef.current?.focus());
  };

  const normalizedSearch = actionSearch.trim().toLowerCase();
  const visibleActions = actionCatalog.filter((entry) => {
    const description = getAgentActionDisplayDescription(agentId, entry);
    return !normalizedSearch || `${entry.name} ${description} ${entry.description || ""}`.toLowerCase().includes(normalizedSearch);
  });
  const skillActions = visibleActions.filter((entry) => entry.kind === "skill");
  const commandActions = visibleActions.filter((entry) => entry.kind === "command");
  /** 键盘导航的扁平顺序，必须和下面的渲染顺序一致：技能在前、命令在后。 */
  const orderedActions = [...skillActions, ...commandActions];

  // 过滤条件变了就回到第一项；列表变短时把高亮夹回范围内。
  useEffect(() => setActionActiveIndex(0), [normalizedSearch]);
  useEffect(() => {
    setActionActiveIndex((index) => (
      orderedActions.length === 0 ? 0 : Math.min(index, orderedActions.length - 1)
    ));
  }, [orderedActions.length]);
  // 键盘移动高亮时把它带进可视区（列表可能比面板高）。
  useEffect(() => {
    if (!actionPickerOpen) return;
    actionListRef.current
      ?.querySelector<HTMLElement>(".chat-action-item.active")
      ?.scrollIntoView({ block: "nearest" });
  }, [actionActiveIndex, actionPickerOpen]);

  return (
    <>
      {selectedAction && (
        <div className="chat-preview-bar">
          {selectedAction && (
            <div className="chat-preview-chip chat-preview-chip-action">
              <WandSparkles size={12} strokeWidth={2} className="chat-preview-icon" />
              <span className="chat-preview-label">
                {selectedAction.kind === "skill" ? "技能" : "命令"} · {selectedAction.name}
              </span>
              <button
                type="button"
                className="chat-preview-remove"
                onClick={() => onSelectAction(undefined)}
                disabled={interactionDisabled}
                title="移除"
                aria-label="移除技能或命令"
              >
                <X size={12} />
              </button>
            </div>
          )}
        </div>
      )}

      {attachmentError && (
        <div className="chat-attachment-alert" role="status">
          <span>{attachmentError}</span>
          <button type="button" onClick={onClearAttachmentError} aria-label={uiText.chatComposer.closeAttachmentNotice}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      <div
        ref={inputContainerRef}
        className="chat-input-container"
        onDrop={(event) => {
          event.stopPropagation();
          onDrop(event);
        }}
        onDragOver={(event) => {
          event.stopPropagation();
          onDragOver(event);
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: "none" }}
          onChange={handleFileInputChange}
          disabled={interactionDisabled}
        />
        {pendingImages.length > 0 && (
          <div className="chat-input-image-previews">
            {pendingImages.map((image) => (
              <div className="chat-input-image-preview" key={image.id}>
                <img src={image.src} alt={image.name} onClick={() => onOpenImage(image.src)} />
                <button
                  type="button"
                  onClick={() => onRemovePendingImage(image.id)}
                  disabled={interactionDisabled}
                  title="移除图片"
                  aria-label="移除图片"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        {pendingVideos.length > 0 && (
          <div className="chat-input-image-previews">
            {pendingVideos.map((video) => (
              <div className="chat-input-image-preview" key={video.id}>
                <button
                  type="button"
                  className="chat-input-video-preview"
                  onClick={() => openVideoPreview(video.path)}
                  title="点击预览视频"
                  aria-label={`预览视频 ${video.name}`}
                >
                  <VideoThumbnail path={video.path} name={video.name} />
                  <span className="chat-input-video-name">{video.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onRemovePendingVideo(video.id)}
                  disabled={interactionDisabled}
                  title="移除视频"
                  aria-label="移除视频"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        {fileMention && fileMentionResults.length > 0 && (
          <ComposerFileMentionPicker
            id={FILE_MENTION_LIST_ID}
            error={fileMentionError}
            interactive={fileMentionResultState.query === fileMention.query}
            loading={fileMentionLoading}
            projectPath={activeProjectPath}
            query={fileMention.query}
            results={fileMentionResults}
            selectedIndex={fileMentionSelectedIndex}
            onHighlight={(index) => {
              if (fileMentionResultState.query === fileMention.query) {
                setFileMentionSelectedIndex(index);
              }
            }}
            onSelect={handleSelectFileMention}
          />
        )}
        <div className="chat-input-actions-left">
          <div ref={uploadMenuRef} className="chat-upload-control">
            <button
              type="button"
              className="chat-input-btn"
              title={uiText.chatComposer.addAttachment}
              aria-haspopup="menu"
              aria-expanded={uploadMenuOpen}
              onClick={() => {
                setFileMention(null);
                setUploadMenuOpen((open) => !open);
              }}
              disabled={interactionDisabled}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 5v14M5 12h14" strokeLinecap="round" />
              </svg>
            </button>
            {uploadMenuOpen && (
              <div className="chat-upload-menu" role="menu">
                <button type="button" role="menuitem" onClick={handleChooseFiles}>
                  <FileText size={13} />
                  <span>{uiText.chatComposer.file}</span>
                </button>
                <button type="button" role="menuitem" onClick={handleChooseFolder}>
                  <Folder size={13} />
                  <span>{uiText.chatComposer.folder}</span>
                </button>
                <button type="button" role="menuitem" onClick={handleChooseSession}>
                  <Link2 size={13} />
                  <span>{uiText.chatComposer.session}</span>
                </button>
                {actionSupported && (
                  <button type="button" role="menuitem" onClick={handleChooseAction}>
                    <WandSparkles size={13} />
                    <span>技能</span>
                  </button>
                )}
              </div>
            )}
            {actionPickerOpen && (
              <div className="chat-action-picker" role="dialog" aria-label="选择技能或命令">
                <div className="chat-action-picker-header">
                  <strong>技能与命令</strong>
                  <div>
                    <button type="button" onClick={() => void loadActions(true)} disabled={actionLoading} title="刷新">
                      <RefreshCw size={13} className={actionLoading ? "spin" : undefined} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActionPickerOpen(false);
                        // 与 Esc 一致：正文里的 / 保留，用户继续往后打字即可。
                        slashInsertedRef.current = false;
                        requestAnimationFrame(() => editorRef.current?.focus());
                      }}
                      title="关闭（保留已输入的 /）"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
                <label className="chat-action-search">
                  <Search size={13} />
                  <input
                    value={actionSearch}
                    onChange={(event) => setActionSearch(event.target.value)}
                    onKeyDown={(event) => {
                      // 中文输入法用 Enter 上屏：那是输入法在提交，不是选中。
                      if (event.nativeEvent.isComposing) return;
                      // CLI 习惯：↑↓ 移动、Enter 选中。放在搜索框上，/ 打开后
                      // 不用把焦点挪来挪去。
                      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        event.preventDefault();
                        if (orderedActions.length === 0) return;
                        const direction = event.key === "ArrowDown" ? 1 : -1;
                        setActionActiveIndex((index) => (
                          (index + direction + orderedActions.length) % orderedActions.length
                        ));
                        return;
                      }
                      if (event.key === "Enter") {
                        const entry = orderedActions[actionActiveIndex];
                        if (!entry) return;
                        event.preventDefault();
                        handleSelectAction(entry);
                      }
                    }}
                    placeholder="搜索技能或命令"
                    autoFocus
                  />
                </label>
                <div className="chat-action-list" ref={actionListRef}>
                  {actionLoading && actionCatalog.length === 0 ? (
                    <div className="chat-action-state">正在加载...</div>
                  ) : actionError ? (
                    <div className="chat-action-state error">加载失败：{actionError}</div>
                  ) : visibleActions.length === 0 ? (
                    <div className="chat-action-state">{normalizedSearch ? "没有匹配项" : "当前 Agent 没有可用技能或命令"}</div>
                  ) : (
                    <>
                      {skillActions.length > 0 && <div className="chat-action-group-title">技能</div>}
                      {skillActions.map((entry, index) => {
                        const description = getAgentActionDisplayDescription(agentId, entry);
                        return (
                          <button
                            type="button"
                            className={`chat-action-item ${index === actionActiveIndex ? "active" : ""}`}
                            key={`skill:${entry.name}`}
                            onMouseEnter={() => setActionActiveIndex(index)}
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={() => handleSelectAction(entry)}
                          >
                            <span>{entry.name}</span>
                            {description && <small>{description}</small>}
                          </button>
                        );
                      })}
                      {commandActions.length > 0 && <div className="chat-action-group-title">命令</div>}
                      {commandActions.map((entry, index) => {
                        const description = getAgentActionDisplayDescription(agentId, entry);
                        const itemIndex = skillActions.length + index;
                        return (
                          <button
                            type="button"
                            className={`chat-action-item ${itemIndex === actionActiveIndex ? "active" : ""}`}
                            key={`command:${entry.name}`}
                            onMouseEnter={() => setActionActiveIndex(itemIndex)}
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={() => handleSelectAction(entry)}
                          >
                            <span>/{entry.name}</span>
                            {description && <small>{description}</small>}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
                <div className="chat-action-picker-footer">
                  回车选中后 / 会被替换；直接关闭则保留 / 继续输入
                </div>
              </div>
            )}
          </div>
        </div>
        <InlineComposerEditor
          ref={editorRef}
          value={composerDocument}
          onChange={(nextDocument) => {
            onDocumentChange(nextDocument);
            updateFileMentionFromEditor();
          }}
          onKeyDown={handleEditorKeyDown}
          onKeyUp={(event) => {
            if (event.key !== "Escape") updateFileMentionFromEditor();
          }}
          onClick={updateFileMentionFromEditor}
          onCompositionStart={() => {
            composingRef.current = true;
            setFileMention(null);
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            requestAnimationFrame(updateFileMentionFromEditor);
          }}
          onBlur={(event) => {
            const nextTarget = event.relatedTarget as Node | null;
            if (!nextTarget || !inputContainerRef.current?.contains(nextTarget)) setFileMention(null);
          }}
          onPaste={onPaste}
          onPasteBlocked={onPasteBlocked}
          onOpenImage={onOpenImage}
          placeholder={placeholder}
          className="chat-textarea"
          disabled={inputDisabled}
        />
        <button
          type="button"
          onPointerDown={() => { primaryActionIntentRef.current = resolvePrimaryAction(); }}
          onPointerCancel={() => { primaryActionIntentRef.current = null; }}
          onPointerLeave={(event) => { if (event.buttons !== 0) primaryActionIntentRef.current = null; }}
          onClick={handlePrimaryAction}
          disabled={showAbortButton ? false : sendDisabled}
          aria-disabled={!showAbortButton && sendDisabled}
          className={`chat-send-btn ${showAbortButton ? "abort" : queueSend ? "queue" : ""}`}
          title={showAbortButton ? uiText.chatComposer.stop : sendTitle}
        >
          {showAbortButton
            ? <Square size={14} fill="currentColor" strokeWidth={0} />
            : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5" />
              <path d="M5 12l7-7 7 7" />
            </svg>
              )}
        </button>
      </div>
    </>
  );
});
