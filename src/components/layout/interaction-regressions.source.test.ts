import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import chatComposerSource from "./ChatComposer.tsx?raw";
import chatPanelSource from "./ChatPanel.tsx?raw";
import fileSearchSource from "../shared/FileSearch.tsx?raw";
import fileMentionPickerSource from "./ComposerFileMentionPicker.tsx?raw";
import questionnaireSource from "./QuestionnairePanel.tsx?raw";
import confirmationSource from "./ConfirmationPanel.tsx?raw";
import permissionChoiceSource from "./PermissionChoicePanel.tsx?raw";
import pendingUIResponseSource from "./usePendingUIResponse.ts?raw";
import agentEventsSource from "./useAgentEvents.ts?raw";
import chatScrollSource from "./useChatScroll.ts?raw";
import chatVirtualizerSource from "./useChatVirtualizer.ts?raw";
import agentEventControllerSource from "./agentEventController.ts?raw";
import processBlockSource from "./ProcessBlock.tsx?raw";
import inlineComposerEditorSource from "../shared/InlineComposerEditor.tsx?raw";
import chatStoreSource from "../../stores/chat-store.ts?raw";

const chatPanelStyles = readFileSync(
  resolve(process.cwd(), "src/components/layout/ChatPanel.css"),
  "utf8",
);
const fileSearchStyles = readFileSync(
  resolve(process.cwd(), "src/components/shared/FileSearch.css"),
  "utf8",
);

describe("video attachments", () => {
  it("renders videos as standalone media blocks instead of inline chips", () => {
    expect(chatPanelSource).toContain('className="chat-videos"');
    expect(chatPanelSource).toContain('className="chat-video"');
    expect(chatPanelSource).toContain("onVideoContextMenu");
    // 正文流里不再重复渲染视频卡片。
    expect(chatPanelSource).toContain("withoutComposerVideos");
  });

  it("offers copy actions in the video context menu", () => {
    expect(chatPanelSource).toContain("复制视频");
    expect(chatPanelSource).toContain("复制视频路径");
    expect(chatPanelSource).toContain("writeFileToClipboard");
    expect(chatPanelSource).toContain("showItemInFolder");
  });
});

describe("chat interaction regression constraints", () => {
  it("keeps spellcheck off the prompt editor", () => {
    // contenteditable 默认参与拼写检查：中文里夹的 subagent / Hpp 这类词会被
    // Chromium 画红波浪线。窗口级 spellcheck 不能关（会影响整个 app）。
    expect(inlineComposerEditorSource).toContain("spellCheck={false}");
    expect(inlineComposerEditorSource).toContain('autoCorrect="off"');
  });

  it("does not leave persisted-message debug payloads in the production render path", () => {
    expect(chatPanelSource).not.toContain("title={JSON.stringify({");
    expect(chatPanelSource).not.toContain("doc: sourceComposerDocument?.nodes.map");
  });

  it("virtualizes expensive message subtrees with measured rows", () => {
    expect(chatPanelSource).toContain("useChatVirtualizer");
    expect(chatPanelSource).toContain("getVirtualItems()");
    expect(chatPanelSource).toContain("chat-virtual-row");
    expect(chatPanelSource).toContain("estimateChatMessageHeight");
    expect(chatPanelSource).toContain("onContentChange();");
    expect(chatVirtualizerSource).toContain("useVirtualizer");
    expect(chatVirtualizerSource).toContain("anchorTo = \"end\"");
    expect(chatVirtualizerSource).toContain("rangeExtractor");
    expect(chatVirtualizerSource).toContain("scrollToEnd");
    const messageViewportSource = chatPanelSource.slice(
      chatPanelSource.indexOf("const VirtualMessagesViewport"),
      chatPanelSource.indexOf("const ChatMessagesView"),
    );
    expect(messageViewportSource).toContain('anchorTo: "start"');
  });

  it("keeps switched sessions at the bottom while virtual row measurements settle", () => {
    const settlingSource = chatScrollSource.slice(
      chatScrollSource.indexOf("const bottomLockSessionRef"),
      chatScrollSource.indexOf("const scrollToBottom ="),
    );
    expect(settlingSource).toContain("bottomLockSessionRef.current = activeSessionId");
    expect(settlingSource).toContain("if (isBottomLocked())");
    expect(settlingSource).toContain("const observer = new ResizeObserver(scheduleKeepAtBottom)");
    expect(settlingSource).toContain("observer.observe(content)");
    expect(settlingSource).toContain('el.addEventListener("wheel", handleWheel');
    expect(settlingSource).toContain('el.addEventListener("pointerdown", handlePointerDown');
    expect(settlingSource).not.toContain("setTimeout");
  });

  // 展开合并的命令/查看文件会把内容撑高，虚拟行重测量还会晚一两拍才生效；
  // 这段静默期内必须按锚点校正而不是贴底，否则阅读位置会被拽走。
  // JSX 文本节点里的 `;` 会原样渲染出来（曾经在处理过程底部多出一个分号）。
  it("does not leave stray punctuation in jsx children", () => {
    expect(processBlockSource).not.toContain(")};</>");
    expect(processBlockSource).toContain("))}</>;");
  });

  it("keeps the reading position after an intentional layout change", () => {
    expect(chatScrollSource).toContain("const layoutGuardRef = useRef<{");
    expect(chatScrollSource).toContain("if (layoutGuardRef.current !== guard) return;");
    const layoutChangeSource = chatScrollSource.slice(
      chatScrollSource.indexOf("const keepAtBottomAfterLayout"),
      chatScrollSource.indexOf("const scheduleKeepAtBottom"),
    );
    expect(layoutChangeSource).toContain("const guard = layoutGuardRef.current");
    expect(layoutChangeSource).toContain("current.scrollTop += nextTop - anchor.top");
    // 合并摘要与文件链接必须走滚动保持，不能直接切换展开状态。
    expect(processBlockSource).toContain("const action = () => onToggleOperationSummary?.(entry.id);");
    expect(processBlockSource).toContain("onPreserveScroll(action, event.currentTarget)");
    expect(processBlockSource).not.toContain("onClick={() => onOpenFile(file.file, { preview })}");
  });

  it("gives user scrolling ownership over streaming layout changes", () => {
    const userScrollSource = chatScrollSource.slice(
      chatScrollSource.indexOf("const startUserScroll"),
      chatScrollSource.indexOf("const keepAtBottom"),
    );
    const scrollEventSource = chatScrollSource.slice(
      chatScrollSource.indexOf("const handleMessagesScroll"),
      chatScrollSource.indexOf("// A selected session remains bottom-locked"),
    );
    const autoLayoutSource = chatScrollSource.slice(
      chatScrollSource.indexOf("const preserveScrollDuringAutoLayoutChange"),
      chatScrollSource.indexOf("return {"),
    );
    expect(userScrollSource).toContain("autoFollowBottomRef.current = false");
    expect(chatScrollSource).toContain('el.addEventListener("scrollend", finishUserScroll)');
    expect(chatScrollSource).toContain("getDistanceFromScrollBottom(el) <= AUTO_FOLLOW_BOTTOM_EPSILON");
    expect(chatScrollSource).toContain('el.addEventListener("pointermove", handlePointerMove');
    expect(scrollEventSource).not.toContain("autoFollowBottomRef.current = !awayFromBottom");
    expect(autoLayoutSource).toContain("scrollOperationRef.current !== operation");
    expect(autoLayoutSource).toContain("const userOwnsScroll = userScrollInProgressRef.current");
    expect(autoLayoutSource).toContain("if (!userOwnsScroll) requestAnimationFrame(correctReadingAnchor)");
    expect(chatScrollSource).not.toContain("suppressAutoScrollUntilRef");
  });

  it("keeps history jumps stable while virtual rows are materialized", () => {
    const scrollToMessageSource = chatScrollSource.slice(
      chatScrollSource.indexOf("const scrollToMessage"),
      chatScrollSource.indexOf("const preserveScrollDuringLayoutChange"),
    );
    expect(scrollToMessageSource).toContain("autoFollowBottomRef.current = false");
    expect(scrollToMessageSource).toContain("const operation = stopAutoFollow()");
    expect(scrollToMessageSource).toContain("scrollOperationRef.current !== operation");
    expect(scrollToMessageSource).toContain('querySelector<HTMLElement>(".chat-bubble.user")');
    expect(scrollToMessageSource).toContain("scrollTargetToTop");
  });

  it("virtualizes the user message history popup with anchored rows", () => {
    expect(chatPanelSource).toContain("chat-user-history-list");
    expect(chatPanelSource).toContain("historyVirtualizer.getTotalSize()");
    expect(chatPanelSource).toContain("historyVirtualizer.getVirtualItems()");
    expect(chatPanelSource).toContain('className="chat-virtual-row chat-user-history-item"');
    expect(chatPanelSource).toContain("USER_HISTORY_ITEM_ESTIMATED_HEIGHT");
    expect(chatPanelSource).toContain("anchorTo: \"start\"");
  });

  it("keeps virtualized overlays pinned while their popover is open", () => {
    expect(chatPanelSource).toContain("pinnedMessageIndex");
    expect(chatPanelSource).toContain("onDiffOpenChange");
    expect(chatVirtualizerSource).toContain("pinnedIndexes");
  });

  it("does not let portaled sticky process controls shrink the top scroll range", () => {
    const portaledStickyStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-process-sticky-layer > .chat-process-sticky"),
      chatPanelStyles.indexOf(".chat-process-sticky-inner"),
    );
    expect(portaledStickyStyles).toContain("margin-bottom: 0");
  });

  it("shows one global sticky button that jumps to the previous user bubble", () => {
    // 返回按钮从“每个处理过程”改为全局一个，常驻吸顶；目标按主消息行的真实几何位置计算。
    expect(chatPanelSource).toContain("chat-sticky-previous-message");
    expect(chatPanelSource).toContain("refreshPreviousUserTarget");
    expect(chatPanelSource).toContain("chat-message-virtual-content");
    expect(chatPanelSource).toContain("visibleSpeechIndex");
    expect(chatPanelSource).toContain("resolvePreviousUserTargetIndex");
    expect(chatPanelSource).toContain("返回我的上一条发言");
    // 处理过程吸顶条不再携带返回按钮/跳转目标，避免每个处理过程各渲染一个按钮。
    expect(processBlockSource).not.toContain("previousUserMessageId");
    expect(processBlockSource).not.toContain("onScrollToMessage");
    expect(processBlockSource).not.toContain("scrollToPreviousUserMessage");
  });

  it("shows the previous user message text in the global sticky toggle tooltip", () => {
    // 悬浮提示（title）显示上一条用户发言内容，而非处理耗时。
    expect(chatPanelSource).toContain("previousUserTargetPreview");
    expect(chatPanelSource).toContain("getChatMessagePreviewText(previousUserTarget)");
  });

  it("reserves a rail below the global sticky button for thinking locators", () => {
    expect(chatPanelStyles).toContain(".chat-sticky-previous-message");
    expect(chatPanelStyles).toContain("--chat-previous-message-rail-height");
  });

  it("does not reserve the previous-message rail when the button is absent", () => {
    // 没有「返回上一条发言」按钮时收起该轨道高度，处理过程按钮自动上移，
    // 不在发言记录按钮与思考/操作按钮之间留出一整行空白。
    expect(chatPanelSource).toContain(
      'data-previous-message-visible={previousUserTarget ? "true" : "false"}',
    );
    expect(chatPanelStyles).toContain('.chat-messages[data-previous-message-visible="false"]');
    expect(chatPanelStyles).toContain("--chat-previous-message-rail-height: 0px;");
  });

  it("excludes UI responses (questionnaire submissions) from speech history and the previous-speech button", () => {
    // 发言记录与「返回上一条发言」按钮只统计用户真实发言，问卷/UI 应答不参与。
    expect(chatStoreSource).toContain("export const isUserSpeechMessage");
    expect(chatStoreSource).toContain("message.role === \"user\" && !message.uiGenerated");
    expect(chatPanelSource).toContain("state.messages.filter((message) => isUserSpeechMessage(message))");
    expect(chatPanelSource).toContain("const speechIndexes = messages.reduce<number[]>(");
    expect(chatPanelSource).toContain("isUserSpeechMessage(message)");
    expect(pendingUIResponseSource).toContain("uiGenerated: true");
  });

  it("clears questionnaire options and custom text in both directions", () => {
    expect(questionnaireSource).toContain('setCustomText((current) => ({ ...current, [questionIndex]: "" }))');
    expect(questionnaireSource).toContain('setSingleChoice((current) => ({ ...current, [questionIndex]: "" }))');
    expect(questionnaireSource).toContain('setMultiChoice((current) => ({ ...current, [questionIndex]: [] }))');
  });

  it("renders confirm interactions as explicit allow or reject actions", () => {
    expect(confirmationSource).toContain(">拒绝</button>");
    expect(confirmationSource).toContain(">允许</button>");
    expect(pendingUIResponseSource).toContain('const isConfirmation = normalizedMethod === "confirm"');
    expect(chatPanelSource).toContain("<ConfirmationPanel");
  });

  it("renders permission choices separately from questionnaires", () => {
    expect(pendingUIResponseSource).toContain('normalizedMethod.includes("permission")');
    expect(pendingUIResponseSource).toContain("activePermissionChoice");
    expect(permissionChoiceSource).toContain("question?.options || []");
    expect(permissionChoiceSource).toContain("onClick={() => onSelect(option)}");
    expect(chatPanelSource).toContain("<PermissionChoicePanel");
  });

  it("notifies once per questionnaire when the window is in the background", () => {
    // 问卷弹出时发系统通知（后台才弹，与任务完成通知一致）；按 key 去重避免重复提醒。
    expect(chatPanelSource).toContain("notifiedQuestionnaireKeysRef");
    expect(chatPanelSource).toContain(
      'document.visibilityState === "visible" && document.hasFocus()',
    );
    expect(chatPanelSource).toContain('window.electronAPI.showNotification({');
    expect(chatPanelSource).toContain('title: "有新的问题需要你回答"');
    expect(chatPanelSource).toContain(
      'notifiedQuestionnaireKeysRef.current.has(questionnaireResetKey)',
    );
  });

  it("settles renderer state when an abort request throws", () => {
    const failureBranch = agentEventsSource.slice(agentEventsSource.indexOf("} catch (error) {"));
    expect(failureBranch).toContain("finishManualAbort(sessionId)");
  });

  it("shows message copy feedback", () => {
    expect(chatPanelSource).toContain('showFloatingToastMessage("已复制")');
    expect(chatPanelSource).toContain("copyMessageText(msg.content)");
  });

  it("opens explicit local Markdown links according to their real type", () => {
    expect(chatPanelSource).toContain("getLocalMarkdownFilePath");
    expect(chatPanelSource).toContain('target.closest<HTMLAnchorElement>("a.md-link")');
    expect(chatPanelSource).toContain("window.electronAPI.statPath(targetPath)");
    // 模型常漏掉一层目录（Tauri 的 src-tauri/target），精确路径失败后要
    // 在项目树里按后缀兜底找，不能直接把「找不到文件」丢给用户。
    expect(chatPanelSource).toContain("window.electronAPI.findProjectFile(path, projectPath");
    expect(chatPanelSource).toContain("onClick={handleMessageMarkdownLinkClick}");
    expect(chatPanelSource).toContain('preview: result.attachment.kind === "file"');
  });

  it("keeps inline paths clickable without guessing paths from fenced code blocks", () => {
    const markdownRendererSource = readFileSync(resolve(process.cwd(), "src/components/shared/MarkdownRenderer.tsx"), "utf8");
    expect(markdownRendererSource).toContain('md-inline-code${localPath ? " md-path-reference" : ""}');
    expect(markdownRendererSource).not.toContain('code className={`${className || ""}${localPath');
    expect(chatPanelSource).toContain('code.md-inline-code.md-path-reference');
  });

  it("never lets a message link spawn an Electron window", () => {
    const markdownRendererSource = readFileSync(resolve(process.cwd(), "src/components/shared/MarkdownRenderer.tsx"), "utf8");
    // 无 preload 的新窗口 = 黑屏，所以只有 http(s) 才允许 target="_blank"（主进程转给系统浏览器），
    // 其余 href 一律拦掉默认跳转。
    expect(markdownRendererSource).not.toContain('target="_blank"\n                rel="noopener noreferrer"');
    expect(markdownRendererSource).toContain('{...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}');
    expect(markdownRendererSource).toContain("if (external) return;");
    expect(markdownRendererSource).toContain("event.preventDefault();");
    // 默认 URL 清洗会把 Windows 盘符路径清成空 href，空 href 解析成当前页面 → 又开一个自己。
    expect(markdownRendererSource).toContain("urlTransform={keepLocalHref}");
    expect(markdownRendererSource).toContain("const SCRIPT_HREF = /^\\s*(?:javascript|data|vbscript):/i;");
  });

  it("denies new Electron windows in the main process and sends http(s) to the browser", () => {
    const mainSource = readFileSync(resolve(process.cwd(), "electron/main.ts"), "utf8");
    expect(mainSource).toContain("setWindowOpenHandler");
    expect(mainSource).toContain('return { action: "deny" };');
    expect(mainSource).toContain("shell.openExternal(url)");
    expect(mainSource).toContain('mainWindow.webContents.on("will-navigate"');
  });

  it("allows @ mentions to attach files and folders", () => {
    expect(chatComposerSource).not.toContain("includeDirectories: false");
    expect(chatComposerSource).toContain('kind: item.isDirectory ? "folder" : "file"');
    expect(fileMentionPickerSource).toContain("item.isDirectory");
    expect(fileMentionPickerSource).toContain("<Folder");
    expect(fileMentionPickerSource).toContain('aria-label="选择要引用的文件或文件夹"');
  });

  it("keeps mention icons unchanged when an item is selected", () => {
    expect(chatPanelStyles).toContain(".chat-file-mention-item.folder > svg");
    expect(chatPanelStyles).not.toContain(".chat-file-mention-item.selected > svg");
  });

  it("coalesces file searches and keeps result versions attached to their rows", () => {
    expect(chatComposerSource).toContain("scheduleAbortableTask");
    expect(chatComposerSource).toContain("FILE_MENTION_SEARCH_DEBOUNCE_MS = 100");
    expect(chatComposerSource).toContain("fileMentionResultState.query !== fileMention.query");
    expect(fileSearchSource).toContain("scheduleAbortableTask");
    expect(fileSearchSource).toContain("FILE_SEARCH_DEBOUNCE_MS = 100");
    expect(fileSearchSource).toContain("resultState.query !== query");
    expect(fileSearchSource).toContain('searchError ? "无法读取项目内容"');
    expect(fileSearchSource).toContain('<Folder className="fs-item-icon folder" size={15} strokeWidth={1.8}');
    expect(fileSearchSource).toContain('<FileText className="fs-item-icon" size={15} strokeWidth={1.8}');
    expect(fileSearchStyles).toContain(".fs-item-icon.folder");
    expect(fileSearchStyles).toContain("color: #DCAB5F");
  });

  it("does not subscribe the full chat panel to draft text keystrokes", () => {
    expect(chatPanelSource).toContain("pendingPathAttachments: draft.pendingPathAttachments");
    expect(chatPanelSource).toContain("useChatStore.getState().sessionDrafts[activeSessionId]?.text");
  });

  it("keeps the header context usage compact with a ring and hover details", () => {
    expect(chatPanelSource).toContain("className={`chat-context-ring ${getContextUsageTone(contextUsageRatio)}`}");
    expect(chatPanelSource).toContain('className="chat-context-ring-value"');
    // 详情放在主题气泡里（data-tooltip），不用系统原生 title。
    expect(chatPanelSource).toContain("data-tooltip={contextUsageTitle}");
    expect(chatPanelSource).toContain("formatContextUsageDetail({");
    // 点击圆环打开上下文用量弹窗。
    expect(chatPanelSource).toContain("onClick={() => setContextUsageOpen(true)}");
    expect(chatPanelSource).toContain("<ContextUsageModal");
    expect(chatPanelSource).toContain("anchorRef={contextRingRef}");
    // 重启/热重载后事件流不重放：会话激活时用磁盘记录补一次用量。
    expect(chatPanelSource).toContain("const persisted = getSessionContextUsage(activeSessionId);");
    expect(chatPanelStyles).toContain(".chat-context-ring-value");
    expect(chatPanelStyles).toContain(".chat-context-ring[data-tooltip]::after");
    // 完整数值只保留在悬浮提示里，不再铺回标题栏。
    expect(chatPanelStyles).not.toContain(".chat-context-usage");
  });

  it("folds long user messages rendered as plain text or as a composer document", () => {
    expect(chatPanelSource).toContain("const COLLAPSED_USER_MESSAGE_LINES = 10");
    expect(chatPanelSource).toContain("truncateComposerDocumentLines(orderedComposerDocument, COLLAPSED_USER_MESSAGE_LINES)");
    expect(chatPanelSource).toContain("<ComposerMessageFlow");
    expect(chatPanelSource).toContain("document={displayedComposerDocument}");
    expect(chatPanelSource).not.toContain("document={orderedComposerDocument}");
    expect(chatPanelSource).toContain('userMessageExpanded ? "收起" : "显示更多"');
  });

  it("allows sending during context compaction and admits the message through the queue", () => {
    expect(chatComposerSource).toContain("if (compactionInProgress && hasPendingContent)");
    expect(chatComposerSource).toContain("SessionCommandCoordinator perform authoritative admission");
    expect(chatComposerSource).toContain("(currentSessionRunning || compactionInProgress)");
    expect(chatComposerSource).toContain('placeholder={placeholder}');
    expect(chatComposerSource).not.toContain("sendDisabled && !(compactionInProgress && hasPendingContent)");
    expect(chatPanelSource).toContain("queueIfRunning: true");
    // 运行中压缩（压缩完继续对话）仍提供引导按钮；只有收尾型压缩（本轮已结束）才隐藏。
    expect(chatPanelSource).toContain("canGuide && !compactionBlocksGuidance && !item.action");
    expect(chatPanelSource).toContain("compactionBlocksGuidance={activeSessionCompactionBlocksGuidance}");
    expect(chatPanelSource).toContain("state.compactionPostTurnSessions[activeSessionId] !== false");
    expect(chatPanelSource).not.toContain('showFloatingToastMessage("上下文正在压缩，请等待压缩完成后发送")');
  });

  it("keeps the queue edit dialog composer contained and its placeholder anchored to the editor", () => {
    // 队列编辑弹窗使用 Lexical contenteditable（InlineComposerEditor），
    // 旧的 `> textarea` 规则不生效：必须给实际渲染的 .inline-composer-editor
    // 补齐尺寸、换行与纵向滚动，并让 .inline-composer-placeholder 相对输入框定位，
    // 避免占位文字飘到标题区域形成“重影”。
    const queueComposerStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-queue-edit-composer {"),
      chatPanelStyles.indexOf(".chat-queue-edit-section {"),
    );
    expect(queueComposerStyles).toContain("position: relative");
    expect(queueComposerStyles).toContain(".chat-queue-edit-composer > .inline-composer-editor");
    expect(queueComposerStyles).toContain("overflow-y: auto");
    expect(queueComposerStyles).toContain("overflow-x: hidden");
    expect(queueComposerStyles).toContain("overflow-wrap: anywhere");
    expect(queueComposerStyles).toContain(".chat-queue-edit-composer .inline-composer-placeholder");
    // 主输入框（ChatComposer）传入 className="chat-textarea"，编辑器根自身即定位祖先，
    // 占位文字锚定到输入框内部，不会飘到视口左上角。
    const mainComposerStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-textarea.inline-composer-editor {"),
      chatPanelStyles.indexOf(".chat-textarea.inline-composer-editor:focus-within"),
    );
    expect(mainComposerStyles).toContain("position: relative");
  });

  it("moves a still-running compaction below the final response body", () => {
    expect(agentEventControllerSource).toContain("promoteContextCompactionToDivider(currentSessionId)");
    expect(agentEventControllerSource).toContain("removeLastAssistantProcessEntries([compactionId], sessionId)");
    expect(agentEventControllerSource).toContain('appendContextCompactionDivider(compactionId, sessionId, "running")');
    expect(agentEventControllerSource).toContain("runtime.activeCompactionId || eventId");
  });

  it("rechecks compaction before dispatching an existing queued message", () => {
    const dispatcherSource = chatPanelSource.slice(
      chatPanelSource.indexOf("const MessageQueueDispatcher"),
      chatPanelSource.indexOf("const ChatMessagesViewport"),
    );
    expect(dispatcherSource).toContain("compactingSessions[sessionId]");
    expect(dispatcherSource).toContain("queueIfRunning: true");
    expect(dispatcherSource).toContain("clientMessageId: nextItem.id");
    expect(dispatcherSource).toContain("if (result.queued)");
    expect(dispatcherSource).toContain("scheduleQueueRetry(sessionId)");
    expect(dispatcherSource).toContain("Renderer lifecycle events can be delayed or lost");
    expect(dispatcherSource).toContain("if (!isOpenQueueSession(sessionId))");
    const beforeBackendAdmission = dispatcherSource.slice(0, dispatcherSource.indexOf("void sendPayloadNow"));
    expect(beforeBackendAdmission).not.toContain("removeQueuedMessage(sessionId, nextItem.id)");
  });

  it("pauses dispatching the queue head while the user is editing it", () => {
    const dispatcherSource = chatPanelSource.slice(
      chatPanelSource.indexOf("const MessageQueueDispatcher"),
      chatPanelSource.indexOf("const ChatMessagesViewport"),
    );
    expect(dispatcherSource).toContain("editingQueuedMessageId");
    expect(dispatcherSource).toContain("queueEditLocks[nextItem.id]");
    const headGuard = dispatcherSource.slice(
      dispatcherSource.indexOf("const nextItem = queue.find"),
      dispatcherSource.indexOf("const runtime = sessionRuntimeRef.current[sessionId]"),
    );
    expect(headGuard).toContain("if (nextItem.id === editingQueuedMessageId || queueEditLocks[nextItem.id]) continue;");
    // 编辑中的队首消息只能等待，不能跳过它去派发后面的消息。
    expect(headGuard).not.toContain("queue.filter");
    expect(chatPanelSource).toContain("editingQueuedMessageId={queueEditingId}");
  });

  it("preserves the visible reading anchor when the process auto-collapses", () => {
    expect(chatScrollSource).toContain("preserveScrollDuringAutoLayoutChange");
    expect(chatScrollSource).toContain("document.elementFromPoint");
    expect(chatScrollSource).toContain('candidate.closest<HTMLElement>(".chat-process-output")');
    expect(chatScrollSource).toContain('querySelector<HTMLElement>(".chat-bubble-content")');
    expect(chatScrollSource).toContain("responseAnchor?.processElement.isConnected");
    expect(chatScrollSource).toContain("targetY - responseAnchor.viewportY");
    expect(chatScrollSource).toContain("anchor.getBoundingClientRect().top - anchorTop");
    expect(chatScrollSource).toContain("scrollOperationRef.current !== operation");
    expect(chatScrollSource).toContain("const userOwnsScroll = userScrollInProgressRef.current");
    expect(chatScrollSource).toContain("correctReadingAnchor();");
    expect(chatPanelSource).toContain("preserveAssistantProcessCollapse");
    expect(chatPanelSource).toContain("preserveScrollDuringAutoLayoutChange(() => flushSync(action))");
    expect(agentEventsSource).toContain("preserveAssistantProcessCollapse: (sessionId, action)");
  });

  it("keeps the final response on the same horizontal reading axis as process narration", () => {
    expect(chatPanelStyles).toContain("--chat-assistant-body-inset: 2px");
    expect(chatPanelStyles).toContain("padding: 6px 0 4px var(--chat-assistant-body-inset)");
    expect(chatPanelStyles).toContain("padding-left: var(--chat-assistant-body-inset)");
    expect(chatPanelStyles).toContain(".chat-commentary-item {");
    expect(chatPanelStyles).toContain(".chat-process-toggle > span:first-child {");
    expect(chatPanelStyles).toContain("padding-left: 2px;");
  });

  it("aligns the composer and message stream to the same centered content column", () => {
    expect(chatPanelSource).toContain('<div className="chat-input-content">');
    expect(chatPanelStyles).toContain("--chat-content-horizontal-gutter: 104px");
    expect(chatPanelStyles).toContain("width: calc(100% - var(--chat-content-horizontal-gutter))");
    expect(chatPanelStyles).not.toContain("--chat-content-max-width");
    expect(chatPanelStyles).toContain(".chat-input-content {");
    expect(chatPanelStyles).toContain(".chat-msg-wrapper {");
  });

  it("keeps thinking Markdown gray and regular-weight even when it contains emphasis", () => {
    const thinkingStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-process-thinking-output {"),
      chatPanelStyles.indexOf(".chat-process-entry.thinking .chat-process-entry-detail"),
    );
    expect(thinkingStyles).toContain("color: var(--text-secondary)");
    expect(thinkingStyles).toContain("font-weight: 400");
    expect(thinkingStyles).toContain(":is(strong, b)");
    expect(thinkingStyles).toContain("color: inherit");
    expect(thinkingStyles).toContain("font-weight: inherit");
  });

  it("keeps the user-message history popup isolated from the conversation scroller", () => {
    expect(chatPanelSource).not.toContain('className="chat-user-history-header"');
    expect(chatPanelSource).toContain('onWheel={(event) => event.stopPropagation()}');
    expect(chatScrollSource).toContain('target.closest(".chat-user-history-popup")');
    const popupStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-user-history-popup {"),
      chatPanelStyles.indexOf(".chat-header-history-anchor .chat-user-history-popup")
    );
    const listStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-user-history-list {"),
      chatPanelStyles.indexOf(".chat-user-history-item")
    );
    expect(popupStyles).toContain("pointer-events: auto");
    expect(popupStyles).toContain("overscroll-behavior: contain");
    expect(listStyles).toContain("overflow-y: auto");
    expect(listStyles).toContain("max-height: 400px");
    expect(listStyles).toContain("overscroll-behavior-y: contain");
  });

  it("contains long thinking code lines without widening the conversation scroller", () => {
    const messageScrollerStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-messages {"),
      chatPanelStyles.indexOf(".chat-messages-area.has-todo-summary"),
    );
    const processContentStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-process-content {"),
      chatPanelStyles.indexOf(".chat-process-guidance-row"),
    );
    const thinkingBodyStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-process-thinking-body {"),
      chatPanelStyles.indexOf(".chat-process-thinking-preview {\n  min-width: 0"),
    );
    expect(messageScrollerStyles).toContain("overflow-x: hidden");
    expect(processContentStyles).toContain("min-width: 0");
    expect(processContentStyles).toContain("max-width: 100%");
    expect(thinkingBodyStyles).toContain("min-width: 0");
    expect(thinkingBodyStyles).toContain("max-width: 100%");
    expect(thinkingBodyStyles).toContain("overflow: hidden");
  });

  it("vertically centers the guidance label beside its message bubble", () => {
    const guidanceStyles = chatPanelStyles.slice(
      chatPanelStyles.indexOf(".chat-process-guidance-content {"),
      chatPanelStyles.indexOf(".chat-process-guidance-label {"),
    );
    expect(guidanceStyles).toContain("align-items: center");
    expect(guidanceStyles).not.toContain("align-items: flex-end");
  });

  it("keeps pending interactions isolated by session across desktop and remote clients", () => {
    expect(chatPanelSource).toContain("usePendingUIResponse(activeSessionId, openSessionIds)");
    expect(chatPanelSource).toContain("pendingInteractions: pendingUIResponses");
    expect(chatPanelSource).toContain("getPendingInteraction: getPendingUIResponse");
    expect(chatPanelSource).toContain("clearPendingInteraction: clearPendingUIResponse");
    expect(pendingUIResponseSource).toContain("retainPendingUIResponses(next, openSessionIds)");
  });

  it("closes only the confirmation entry without ending the running turn", () => {
    const confirmBlock = pendingUIResponseSource.slice(
      pendingUIResponseSource.indexOf("const handleConfirmUIResponse"),
      pendingUIResponseSource.indexOf("const handlePermissionChoiceUIResponse"),
    );
    // 权限/项目审批发生在工具执行过程中；确认后整个助手过程仍在继续。
    // 如果这里调用 finishPendingQuestionTurn，并行中的 foreground 子任务会
    // 被 normalizeAssistantProcessTerminalState 一起标成完成/中断。
    expect(confirmBlock).toContain("finishPendingQuestionEntry(targetSessionId, pendingResponse);");
    expect(confirmBlock).not.toContain("finishPendingQuestionTurn(");
  });

  it("shows a subagent failure reason in the summary card instead of hiding it in a tooltip", () => {
    expect(processBlockSource).toContain("expanded.stopDetail?.trim() || expanded.message?.trim()");
    expect(processBlockSource).toContain("chat-subagent-failure");
    expect(chatPanelStyles).toContain(".chat-subagent-failure");
  });

  it("uses the desktop lifecycle settlement for remote interaction responses", () => {
    expect(chatPanelSource).toContain("preparePendingQuestionContinuation(sessionId, sessionRuntimeRef)");
    expect(chatPanelSource).toContain("onInteractionResponseAccepted: refreshSessionWatchdog");
    expect(chatPanelSource).toContain("settleFailedPendingQuestionTurn(");
    expect(chatPanelSource).toContain("onInteractionResponseFailed: settleRemoteInteractionResponseFailure");
  });

  it("stops stale process timers and running decorations after the session settles", () => {
    expect(chatPanelSource).toContain("getActiveAssistantTurnId(messages, currentSessionRunning)");
    expect(chatPanelSource).toContain("turnRunning={message.id === activeTurnId}");
    expect(chatPanelSource).toContain("running={processRunning}");
    expect(processBlockSource).toContain("normalizeProcessForView(process");
    expect(processBlockSource).toContain("useProcessTicker(processRunning)");
    // 输出内容详细等级会先过滤掉「简洁」模式下隐藏的条目，因此这里用渲染用的
    // renderedEntries 判断：没有可展示条目且未运行时，不渲染空的处理过程区域。
    // hasEntriesHiddenByLevel：条目被等级过滤掉时不能当成“还没事件”去显示空状态。
    expect(processBlockSource).toContain("renderedEntries.length > 0 || (processRunning && !hasEntriesHiddenByLevel)");
  });

  it("shows the current native todo title without the completed-total counter", () => {
    expect(chatPanelSource).toContain("const getCurrentTodoStep = (steps: AgentProcessStep[])");
    expect(chatPanelSource).toContain('steps.find((step) => step.status === "running")');
    expect(chatPanelSource).toContain('className={`chat-todo-summary-dot ${currentStep?.status || ""}`}');
    expect(chatPanelSource).toContain('className="chat-todo-summary-text" title={currentStep?.title || "任务处理中"}');
    expect(chatPanelSource).toContain('className="chat-diff-add"');
    expect(chatPanelSource).toContain('className="chat-diff-del"');
    expect(chatPanelSource).not.toContain("步骤 {completedCount}/{steps.length}");
    expect(chatPanelStyles).toContain(".chat-todo-summary-dot.running {");
    expect(chatPanelStyles).toContain("animation: chat-todo-summary-spin 850ms linear infinite, chat-agent-dot-pulse 1.6s ease-in-out infinite;");
    expect(chatPanelStyles).toContain(".chat-todo-summary-dot.completed {");
    expect(chatPanelStyles).toContain(".chat-todo-summary-dot.failed {");
    expect(chatPanelStyles).toContain(".chat-todo-summary-dot.cancelled {");
    expect(chatPanelStyles).toContain("align-items: center;");
    expect(chatPanelStyles).not.toContain(".chat-todo-summary-dot.completed::after");
    expect(chatPanelStyles).toContain(".chat-todo-summary-text {");
    expect(chatPanelStyles).toContain("text-overflow: ellipsis;");
  });
});

describe("questionnaire custom answers", () => {
  it("only shows the custom box when the field allows it", () => {
    // OpenCode 2.x 的字段没声明 custom 时，服务端会拒收选项之外的自由文本；
    // 前端不能无条件展示「自定义回答」输入框。
    expect(questionnaireSource).toContain("question.allowCustom !== false");
    // 提交失败时要把后端的具体校验错误（Invalid option / Missing required）带回聊天。
    expect(pendingUIResponseSource).toContain("failureDetail ? `${failureMessage}：${failureDetail}` : failureMessage");
  });
});
