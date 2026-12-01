import { useChatStore, type AgentProcessEntry } from "@/stores/chat-store";
import type { AgentEvent } from "@/types";
import {
  createProcessEntryId,
  getQuestionTitle,
  getToolDetail,
  getToolKey,
  getToolName,
  getToolProcessFiles,
  getTodoPlanStepIdsFromToolResult,
  getToolSummary,
  getPlanStepsSnapshotFromToolResult,
  isCommandNonZeroExit,
  isTodoPlanToolEvent,
  normalizeToolKind,
  type SessionRuntime,
} from "./agentEventUtils";
import type { AgentEventHandlerContext } from "./agentEventTypes";
import { normalizeQuestionEventState } from "./agentQuestionHandlers";

const normalizeToolFileKey = (filePath: string) => filePath.replace(/\\/g, "/").trim().toLowerCase();

export function resolveActiveToolKey(
  requestedKey: string,
  toolFiles: Array<{ file: string }>,
  toolKind: ReturnType<typeof normalizeToolKind>,
  runtime: Pick<SessionRuntime, "activeToolEntry" | "activeToolFile" | "activeToolKind">
) {
  if (runtime.activeToolEntry[requestedKey]) return requestedKey;
  const activeKeys = Object.keys(runtime.activeToolEntry);
  const sameKindKeys = activeKeys.filter(
    (key) => runtime.activeToolKind[key] === toolKind,
  );
  if (toolFiles.length > 0) {
    const completedFiles = new Set(toolFiles.map((file) => normalizeToolFileKey(file.file)));
    const matchingKeys = sameKindKeys.filter((key) => {
      const activeFiles = runtime.activeToolFile[key] || [];
      if (activeFiles.length !== completedFiles.size) return false;
      return activeFiles.every((file) => completedFiles.has(normalizeToolFileKey(file.file)));
    });
    if (matchingKeys.length === 1) return matchingKeys[0];
  }

  // Some providers omit the original call id and file arguments on tool_end.
  // Correlating is still unambiguous when exactly one tool of that kind is
  // active; with concurrent peers, keep the end event separate rather than
  // guessing and completing the wrong row.
  if (sameKindKeys.length === 1) return sameKindKeys[0];

  // A few adapters omit both the original id and toolKind on tool_end. The
  // single globally active tool is still an unambiguous match; its recorded
  // kind is recovered by handleToolEndEvent after resolving this key.
  return activeKeys.length === 1 ? activeKeys[0] : requestedKey;
}

export function handleToolStartEvent(
  event: AgentEvent,
  currentSessionId: string,
  runtime: SessionRuntime,
  ctx: AgentEventHandlerContext
) {
  ctx.ensureAssistantContinuation(currentSessionId);
  ctx.updateInferredPlanSteps(currentSessionId, "operate");
  ctx.finishAssistantProcessText(currentSessionId);
  ctx.finishThinkingEntry(currentSessionId);
  const key = getToolKey(event);
  if (normalizeToolKind(event.toolKind) === "question") {
    // Question adapters are subject to the same start/end id drift as file
    // tools. Record their kind as well so an otherwise unambiguous terminal
    // event can resolve the original running row instead of leaving the
    // question (and its pending UI state) open forever.
    runtime.activeToolKind[key] = "question";
    if (!runtime.activeToolEntry[key]) {
      const entryId = createProcessEntryId();
      runtime.activeToolEntry[key] = entryId;
      ctx.setPendingUIResponse(ctx.getPendingUIFromEvent(event, currentSessionId, entryId));
      ctx.appendProcessEntry(currentSessionId, {
        id: entryId,
        type: "question",
        title: getQuestionTitle(true),
        state: "running",
        expanded: false,
      });
    }
    return;
  }

  const existingEntryId = runtime.activeToolEntry[key];
  const toolFiles = getToolProcessFiles(event);
  if (toolFiles.length > 0) runtime.activeToolFile[key] = toolFiles;
  if (toolFiles.some((file) => file.action === "edited" || file.action === "written" || file.action === "modified")) {
    ctx.updateInferredPlanSteps(currentSessionId, "modify");
  }
  const toolDetail = getToolDetail(event);
  const toolKind = normalizeToolKind(event.toolKind);
  runtime.activeToolKind[key] = toolKind;
  const eventDescription = typeof event.description === "string" ? event.description.trim() : "";
  if (eventDescription) runtime.activeToolDescription[key] = eventDescription;
  const entryType: AgentProcessEntry["type"] = toolKind === "question" ? "question" : "tool";
  const toolSummary = getToolSummary(event, true);
  if (existingEntryId) {
    useChatStore.getState().updateLastAssistantProcessEntry(existingEntryId, {
      title: toolSummary,
      detail: toolDetail || undefined,
      files: toolFiles.length > 0 ? toolFiles : undefined,
      toolKind,
      command: typeof event.command === "string" ? event.command : undefined,
      description: runtime.activeToolDescription[key] || undefined,
      state: "running",
      type: entryType,
    }, currentSessionId);
  } else {
    const entryId = createProcessEntryId();
    runtime.activeToolEntry[key] = entryId;
    ctx.appendProcessEntry(currentSessionId, {
      id: entryId,
      type: entryType,
      title: toolSummary,
      detail: toolDetail || undefined,
      files: toolFiles.length > 0 ? toolFiles : undefined,
      toolKind,
      command: typeof event.command === "string" ? event.command : undefined,
      description: runtime.activeToolDescription[key] || undefined,
      state: "running",
      expanded: false,
      // 工具行自身的「运行时间」和会话统计里的「工具调用用时」都靠这对时间戳，
      // 不记录的话耗时永远是 0。
      startedAt: Date.now(),
    });
  }
}

export function handleToolEndEvent(
  event: AgentEvent,
  currentSessionId: string,
  runtime: SessionRuntime,
  ctx: AgentEventHandlerContext
) {
  // A few adapters can recover an end/result event after their start event was
  // lost. Preserve that completed operation in a real turn instead of letting
  // appendProcessEntry silently no-op against an inactive runtime.
  ctx.ensureAssistantContinuation(currentSessionId);
  ctx.finishAssistantProcessText(currentSessionId);
  ctx.finishThinkingEntry(currentSessionId);
  const requestedKey = getToolKey(event);
  const incomingToolFiles = getToolProcessFiles(event);
  const incomingToolKind = normalizeToolKind(event.toolKind);
  const key = resolveActiveToolKey(requestedKey, incomingToolFiles, incomingToolKind, runtime);
  const entryId = runtime.activeToolEntry[key];
  const recordedToolKind = entryId ? runtime.activeToolKind[key] : undefined;
  const effectiveToolKind = incomingToolKind === "unknown" && recordedToolKind
    ? recordedToolKind
    : incomingToolKind;
  const effectiveEvent = effectiveToolKind !== incomingToolKind
    ? { ...event, toolKind: effectiveToolKind }
    : event;
  const toolFiles = getToolProcessFiles(effectiveEvent);
  if (effectiveToolKind === "question") {
    const pending = ctx.getPendingUIResponse(currentSessionId);
    const requestIds = [event.requestId, event.id, event.toolCallId]
      .filter((value): value is string => typeof value === "string" && !!value.trim());
    const pendingMatches = pending?.sessionId === currentSessionId && (
      (!!entryId && pending.entryId === entryId) ||
      (!!pending.requestId && requestIds.includes(pending.requestId))
    );
    const questionEntryId = entryId || (pendingMatches ? pending.entryId : undefined);
    const normalizedState = normalizeQuestionEventState(effectiveEvent);
    const terminalState = normalizedState && normalizedState !== "running"
      ? normalizedState
      : "completed";
    if (questionEntryId) {
      useChatStore.getState().updateLastAssistantProcessEntry(questionEntryId, {
        title: getQuestionTitle(false, terminalState === "error" || terminalState === "interrupted"),
        state: terminalState,
        expanded: false,
      }, currentSessionId);
    }
    if (pendingMatches) {
      ctx.setPendingUIResponse((current) => {
        if (current?.sessionId !== currentSessionId) return current;
        if (questionEntryId && current.entryId !== questionEntryId) return current;
        return null;
      });
    }
    delete runtime.activeToolEntry[key];
    delete runtime.activeToolFile[key];
    delete runtime.activeToolKind[key];
    delete runtime.activeToolDescription[key];
    return;
  }

  const toolName = getToolName(effectiveEvent);
  const commandExitWarning = isCommandNonZeroExit(effectiveEvent);
  const toolWarning = effectiveEvent.isError === true;
  const preservedToolFiles = toolFiles.length > 0 ? toolFiles : runtime.activeToolFile[key] || [];
  const displayedToolFiles = toolWarning
    ? preservedToolFiles.filter((file) =>
        file.changed !== true &&
        file.action !== "edited" &&
        file.action !== "written" &&
        file.action !== "modified" &&
        typeof file.patch !== "string" &&
        typeof file.additions !== "number" &&
        typeof file.deletions !== "number"
      )
    : preservedToolFiles;
  const changedToolFiles = preservedToolFiles
    .filter((file) =>
      file.action === "edited" ||
      file.action === "written" ||
      file.action === "modified" ||
      typeof file.patch === "string" ||
      typeof file.additions === "number" ||
      typeof file.deletions === "number"
    )
    .map((file) => {
      const patch = typeof file.patch === "string"
        ? file.patch
        : typeof effectiveEvent.patch === "string" ? effectiveEvent.patch : "";
      return {
        ...file,
        patch: patch || undefined,
        statusExplicit: file.statusExplicit === true,
        changeKey: [
          "diff",
          file.file,
          patch,
          typeof file.additions === "number" ? file.additions : "",
          typeof file.deletions === "number" ? file.deletions : "",
          file.statusExplicit === true ? "explicit-status" : "inferred-status",
        ].join("|"),
      };
    });
  if (changedToolFiles.length > 0 && !toolWarning) {
    ctx.recordProcessFiles(currentSessionId, changedToolFiles, "modify");
  } else {
    ctx.updateInferredPlanSteps(currentSessionId, "operate");
  }

  // Some extensions expose a structured task snapshot in their tool result
  // instead of emitting a separate plan_update event. Promote that snapshot to
  // HPP's existing native plan UI. The parser is intentionally based on the
  // result shape (for example `{ details: { tasks } }`), not on a package name,
  // so other Pi extensions can integrate without an adapter.
  const planSnapshot = getPlanStepsSnapshotFromToolResult(effectiveEvent);
  if (planSnapshot !== null) {
    let planSteps = planSnapshot;
    let shouldUpdate = true;
    if (isTodoPlanToolEvent(effectiveEvent)) {
      const changedIds = getTodoPlanStepIdsFromToolResult(effectiveEvent);
      if (changedIds.length === 0) {
        // 显式空快照 = 清空计划；非空但内容里没有 #id 的是历史快照，保持旧行为不展示。
        shouldUpdate = planSnapshot.length === 0;
        planSteps = [];
      } else {
        const currentTurnIds = new Set(runtime.nativeTodoPlanStepIds);
        for (const id of changedIds) currentTurnIds.add(id);
        runtime.nativeTodoPlanStepIds = Array.from(currentTurnIds);
        planSteps = planSnapshot.filter((step) => currentTurnIds.has(step.id));
      }
    }
    if (shouldUpdate) ctx.updateProcessPlanSteps(currentSessionId, planSteps, true);
  }

  const toolDetail = getToolDetail(effectiveEvent);
  const toolSummary = getToolSummary({
    ...effectiveEvent,
    files: displayedToolFiles.length > 0 ? displayedToolFiles : undefined,
    // pi 的 tool_execution_end 不带 args：沿用工具开始时的意图描述，
    // 否则命令一结束标题就从「看空闲时长」退回「已运行 bash」。
    ...(typeof effectiveEvent.description === "string" && effectiveEvent.description.trim()
      ? {}
      : { description: runtime.activeToolDescription[key] }),
  }, false);
  const entryType: AgentProcessEntry["type"] = "tool";
  const patch = {
    title: toolSummary,
    detail: toolDetail || undefined,
    files: displayedToolFiles.length > 0 ? displayedToolFiles : undefined,
    toolKind: effectiveToolKind,
    // pi 的 tool_execution_end 不带 args：没有命令文本时不要下发 undefined，
    // 否则 {...entry, ...patch} 会把工具开始时存下的原始命令覆盖掉。
    ...(typeof effectiveEvent.command === "string" && effectiveEvent.command
      ? { command: effectiveEvent.command }
      : {}),
    // claude 流式 tool_start 的 input 为空，description 只在 end 事件里才到；
    // 只认 start 缓存会把它丢掉，导致展开明细退化为裸命令。用 end 自带的先兜底。
    description: (typeof effectiveEvent.description === "string" && effectiveEvent.description.trim()
      ? effectiveEvent.description
      : undefined) || runtime.activeToolDescription[key] || undefined,
    exitCode: typeof effectiveEvent.exitCode === "number" ? effectiveEvent.exitCode : undefined,
    state: toolWarning || commandExitWarning ? "warning" : "completed",
    type: entryType,
    expanded: false,
    // 与 startedAt 配对，让工具行能显示本次调用耗时，会话统计也能累加。
    completedAt: Date.now(),
  } satisfies Partial<Omit<AgentProcessEntry, "id">>;

  if (entryId) {
    useChatStore.getState().updateLastAssistantProcessEntry(entryId, patch, currentSessionId);
    delete runtime.activeToolEntry[key];
    delete runtime.activeToolFile[key];
    delete runtime.activeToolKind[key];
    delete runtime.activeToolDescription[key];
  } else {
    ctx.appendProcessEntry(currentSessionId, {
      type: entryType,
      title: patch.title || (toolWarning ? `${toolName} 执行未成功` : `已完成 ${toolName}`),
      detail: patch.detail,
      files: patch.files,
      toolKind: patch.toolKind,
      command: patch.command,
      exitCode: patch.exitCode,
      state: patch.state,
      expanded: patch.expanded,
      // 没收到开始事件时算不出耗时，但仍要落下完成时间，避免后续把它当未结束。
      completedAt: patch.completedAt,
    });
  }
}
