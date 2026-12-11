import type { ComposerPasteStats } from "@shared/composer-document";
import { formatPastedTextSize } from "@/lib/paste-fold";

export type AttachmentKind = "file" | "folder" | string;
export type ProcessFileAction = "read" | "listed" | "written" | "edited" | "modified" | "presented" | undefined;
export type ProcessStepStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type CommandState = "running" | "completed" | "warning" | "error" | "interrupted" | undefined;
export type ToolSummaryKind =
  | "read_file"
  | "list_dir"
  | "write_file"
  | "edit_file"
  | "run_command"
  | "search_files"
  | "search_text"
  | "web_fetch"
  | "web_search"
  | "question"
  | "unknown";

export const uiText = {
  chatComposer: {
    creatingFork: "正在创建分叉会话",
    creatingForkWithEllipsis: "正在创建分叉会话...",
    submitQuestionnaire: "请在上方提交问卷",
    placeholderNormal: "Enter 发送，Ctrl+Enter 插话，Shift+Enter 换行，/ 选择技能",
    placeholderGuide: "Enter 插话，Ctrl+Enter 发送，Shift+Enter 换行，/ 选择技能",
    placeholderNormalQueue: "Enter 发送，Ctrl+Enter 优先排队，Shift+Enter 换行，/ 选择技能",
    placeholderGuideQueue: "Enter 优先排队，Ctrl+Enter 发送，Shift+Enter 换行，/ 选择技能",
    sendAnswer: "发送回答",
    queueSend: "加入发送队列",
    send: "发送",
    stop: "停止",
    remove: "移除",
    removeReferenceSession: "移除引用会话",
    removeFileSnippet: "移除文件片段",
    removeImage: "移除图片",
    closeAttachmentNotice: "关闭附件提示",
    addAttachment: "添加附件",
    file: "文件",
    folder: "文件夹",
    session: "会话",
    pasteTooLarge: "粘贴内容过大（超过 20 万字符），未插入输入框",
    pasteRemove: "移除粘贴内容",
    pasteExpandHint: "点击查看全文，可复制或另存为文件",
    pasteChipPrefix: "粘贴文本",
    pastePreviewTitle: "粘贴的文本",
    pasteCopy: "复制全文",
    pasteCopied: "已复制",
    pasteSave: "另存为 txt",
    pasteSaved: "已保存",
    pasteSaveFailed: "保存失败",
  },
  process: {
    narration: "正文输出",
    thinking: "思考中",
    waitingEvent: "等待事件",
    interrupted: "已中断",
    thinkingPrefix: "正在思考",
    operationUnit: "个操作",
    fileUnit: "个文件",
    eventUnit: "条事件",
    stepUnit: "步",
    completed: "已完成",
    progressTitle: "步骤进度",
    elapsed: "处理耗时",
    emptyEvents: "等待 agent 事件...",
    errorLabel: "错误",
    modelRequestFailed: "模型请求失败",
    commandGroupUnit: "条命令",
    inferredSteps: {
      analyze: "分析请求",
      operate: "执行操作",
      modify: "修改文件",
      verify: "验证总结",
    },
    status: {
      running: "进行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      pending: "待处理",
    },
    commandState: {
      running: "运行中",
      warning: "非零退出",
      error: "失败",
      interrupted: "已中断",
      completed: "完成",
    },
    question: {
      failed: "用户选择处理失败",
      waiting: "等待用户选择",
      submitted: "已提交选择",
    },
    confirmNegativeTokens: ["no", "n", "false", "否", "取消"],
  },
  review: {
    audit: "审核",
    splitView: "并排对比",
    unifiedView: "统一视图",
    viewMode: "视图模式",
    before: "修改前",
    after: "修改后",
    files: "文件",
    noChanges: "没有可审查的改动",
    noPatch: "此文件没有可对比的补丁",
    locate: "在文件管理器中定位",
    open: "打开文件",
    close: "关闭",
    collapseFiles: "收起文件列表",
    expandFiles: "展开文件列表",
    resizeFiles: "调整文件栏宽度",
    diffNav: "修改点导航",
    prevDiff: "上一个修改点",
    nextDiff: "下一个修改点",
    showDeleted: "在右侧显示被删除的行",
    hideDeleted: "隐藏右侧被删除的行",
    loading: "正在加载文件内容…",
    fileCount: (count: number) => `共 ${count} 个变更文件`,
    truncated: (limit: number) => `内容过长，仅显示前 ${limit} 行`,
  },
} as const;

export const getChatComposerPlaceholder = (
  interactionDisabled: boolean,
  activeQuestionnaire: boolean,
  sendKey: string,
  guidanceSupported = true,
) => {
  if (interactionDisabled) return uiText.chatComposer.creatingForkWithEllipsis;
  if (activeQuestionnaire) return uiText.chatComposer.submitQuestionnaire;
  if (!guidanceSupported) {
    return sendKey === "guide"
      ? uiText.chatComposer.placeholderGuideQueue
      : uiText.chatComposer.placeholderNormalQueue;
  }
  return sendKey === "guide"
    ? uiText.chatComposer.placeholderGuide
    : uiText.chatComposer.placeholderNormal;
};

export const getChatComposerSendTitle = (
  interactionDisabled: boolean,
  activeQuestionnaire: boolean,
  isAwaitingUIResponse: boolean,
  currentSessionRunning: boolean
) => {
  if (interactionDisabled) return uiText.chatComposer.creatingFork;
  if (activeQuestionnaire) return uiText.chatComposer.submitQuestionnaire;
  if (isAwaitingUIResponse) return uiText.chatComposer.sendAnswer;
  return currentSessionRunning ? uiText.chatComposer.queueSend : uiText.chatComposer.send;
};

export const getAttachmentKindLabel = (kind: AttachmentKind) =>
  kind === "folder" ? uiText.chatComposer.folder : uiText.chatComposer.file;

export const getRemovePathAttachmentLabel = (kind: AttachmentKind) =>
  `${uiText.chatComposer.remove}${getAttachmentKindLabel(kind)}`;

export const formatThinkingSummary = (preview: string) =>
  `${uiText.process.thinkingPrefix}: ${preview}`;

export const formatModelRequestFailure = (detail?: string) => {
  const normalizedDetail = detail?.trim();
  return normalizedDetail
    ? `${uiText.process.modelRequestFailed}：${normalizedDetail}`
    : `${uiText.process.modelRequestFailed}，请检查模型配置或网络连接后重试。`;
};

export const formatProcessCountSummary = (
  toolCount: number,
  diffCount: number,
  eventCount: number
) => {
  if (toolCount > 0 && diffCount > 0) {
    return `已执行 ${toolCount} ${uiText.process.operationUnit}, 修改 ${diffCount} ${uiText.process.fileUnit}`;
  }
  if (toolCount > 0) return `已执行 ${toolCount} ${uiText.process.operationUnit}`;
  if (diffCount > 0) return `已修改 ${diffCount} ${uiText.process.fileUnit}`;
  return `${eventCount} ${uiText.process.eventUnit}`;
};

export const formatStepProgress = (current: number, total: number) =>
  `第 ${current} / ${total} ${uiText.process.stepUnit}`;

export const formatCompletedStepProgress = (completed: number, total: number) =>
  `${uiText.process.completed} ${completed} / ${total}`;

export const getProcessStepStatusLabel = (status: ProcessStepStatus) =>
  uiText.process.status[status];

export const getProcessFileEntryTitle = (
  action: ProcessFileAction,
  count: number,
  running = false
) => {
  if (running) {
    switch (action) {
      case "read": return `正在读取 ${count} ${uiText.process.fileUnit}`;
      case "listed": return `正在查看 ${count} 个目录`;
      case "written": return `正在写入 ${count} ${uiText.process.fileUnit}`;
      case "edited": return `正在编辑 ${count} ${uiText.process.fileUnit}`;
      case "presented": return `正在呈现 ${count} 个产物`;
      default: return `正在修改 ${count} ${uiText.process.fileUnit}`;
    }
  }

  switch (action) {
    case "read": return `已读取 ${count} ${uiText.process.fileUnit}`;
    case "listed": return `已查看 ${count} 个目录`;
    case "written": return `已写入 ${count} ${uiText.process.fileUnit}`;
    case "edited": return `已编辑 ${count} ${uiText.process.fileUnit}`;
    case "presented": return `已呈现 ${count} 个产物`;
    default: return `已修改 ${count} ${uiText.process.fileUnit}`;
  }
};

export const getProcessFileActionLabel = (action: ProcessFileAction) => {
  switch (action) {
    case "read": return "已读取";
    case "listed": return "已查看";
    case "written": return "已写入";
    case "edited": return "已编辑";
    case "presented": return "已呈现";
    default: return "已修改";
  }
};

export const getCommandStateLabel = (state: CommandState) => {
  if (state === "running") return uiText.process.commandState.running;
  if (state === "warning") return uiText.process.commandState.warning;
  if (state === "error") return uiText.process.commandState.error;
  if (state === "interrupted") return uiText.process.commandState.interrupted;
  return uiText.process.commandState.completed;
};

export const getCommandNonZeroSummary = (exitCode?: number) =>
  typeof exitCode === "number"
    ? `命令返回非零退出码 ${exitCode}`
    : "命令返回非零状态";

export const formatCommandGroupTitle = (count: number) =>
  `已运行 ${count} ${uiText.process.commandGroupUnit}`;

export const getQuestionTitle = (running = false, isError = false) => {
  if (isError) return uiText.process.question.failed;
  return running ? uiText.process.question.waiting : uiText.process.question.submitted;
};

export const isNegativeConfirmResponse = (value: string) =>
  (uiText.process.confirmNegativeTokens as readonly string[]).includes(value.trim().toLowerCase());

export const getToolWarningSummary = (toolKind: ToolSummaryKind, toolName: string) => {
  switch (toolKind) {
    case "read_file": return "读取文件未成功";
    case "list_dir": return "读取目录未成功";
    case "write_file": return "写入文件未成功";
    case "edit_file": return "编辑文件未成功";
    case "run_command": return "命令执行未成功";
    case "search_files": return "文件搜索未成功";
    case "search_text": return "内容搜索未成功";
    case "web_fetch": return "网页获取未成功";
    case "web_search": return "网络搜索未成功";
    case "question": return getQuestionTitle(false, true);
    default: return `${toolName} 执行未成功`;
  }
};

export const getToolActionSummary = (
  toolKind: ToolSummaryKind,
  toolName: string,
  running = false
) => {
  const prefix = running ? "正在运行" : "已运行";
  const completedPrefix = running ? "正在" : "已完成";

  switch (toolKind) {
    case "run_command":
      return toolName ? `${prefix} ${toolName}` : `${prefix}命令`;
    case "search_files":
      return `${completedPrefix}搜索文件`;
    case "search_text":
      return `${completedPrefix}搜索内容`;
    case "web_fetch":
      return `${completedPrefix}获取网页内容`;
    case "web_search":
      return `${completedPrefix}搜索网络`;
    case "question":
      return getQuestionTitle(running, false);
    default:
      return toolName ? `${prefix} ${toolName}` : `${prefix}工具`;
  }
};

export const getPlanStepFallbackTitle = (index: number) =>
  `处理第 ${index + 1} 项任务：Agent 暂未提供具体执行说明`;

/**
 * 粘贴块标签：`粘贴文本 · 128 行 · 8.4 KB`。
 * 多行优先说行数，单行大文本则说字符数。
 */
export const getComposerPasteChipLabel = (stats: ComposerPasteStats) => {
  const head = stats.lines > 1 ? `${stats.lines} 行` : `${stats.chars} 字符`;
  return `${uiText.chatComposer.pasteChipPrefix} · ${head} · ${formatPastedTextSize(stats.bytes)}`;
};

/** 悬停/点击浮层的标题：内容量 + 字符数，让用户确认是不是要的那段。 */
export const getComposerPastePreviewTitle = (stats: ComposerPasteStats) =>
  `${stats.lines} 行 · ${stats.chars} 字符 · ${formatPastedTextSize(stats.bytes)}`;

/** 浮层底部的截断提示：只渲染了前 N 行。 */
export const getComposerPasteTruncatedNotice = (totalLines: number, shownLines: number) =>
  `仅显示前 ${shownLines} 行，共 ${totalLines} 行；完整内容仍会发送给 Agent`;
