import { beforeEach, describe, expect, it } from "vitest";
import { hasOpenAssistantProcessState, useChatStore } from "./chat-store";

describe("chat process entry defaults", () => {
  beforeEach(() => {
    useChatStore.setState({
      messages: [],
      sessionMessages: {},
      activeSessionId: null,
      compactingSessions: {},
    });
  });

  it("keeps running command entries collapsed regardless of agent hints", () => {
    useChatStore.getState().appendLastAssistantProcessEntry({
      id: "command",
      type: "tool",
      title: "正在运行 Execute",
      detail: "$ git status\noutput",
      toolKind: "run_command",
      command: "git status",
      timestamp: Date.now(),
      state: "running",
      expanded: true,
    });

    expect(useChatStore.getState().messages[0].process?.entries[0].expanded).toBe(false);
  });

  it("keeps other running tool entries collapsed by default", () => {
    useChatStore.getState().appendLastAssistantProcessEntry({
      id: "search",
      type: "tool",
      title: "正在搜索",
      detail: "query",
      toolKind: "search_text",
      timestamp: Date.now(),
      state: "running",
    });

    expect(useChatStore.getState().messages[0].process?.entries[0].expanded).toBe(false);
  });

  it("leaves thinking entries expanded unset by default", () => {
    useChatStore.getState().appendLastAssistantProcessEntry({
      id: "thinking",
      type: "thinking",
      title: "正在思考",
      detail: "**Inspecting** the project",
      timestamp: Date.now(),
      state: "running",
    });

    // 未手动操作时思考条目的 expanded 保持未设置，默认展开状态由设置
    // expandThinkingWhileRunning 决定（见 ProcessBlock）。
    expect(useChatStore.getState().messages[0].process?.entries[0].expanded).toBeUndefined();
  });

  it("collapses thinking entries when the last process is collapsed", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "thinking",
      type: "thinking",
      title: "正在思考",
      detail: "**Inspecting** the project",
      timestamp: 1,
      state: "running",
    });
    store.appendLastAssistantProcessEntry({
      id: "search",
      type: "tool",
      title: "正在搜索",
      detail: "query",
      toolKind: "search_text",
      timestamp: 2,
      state: "running",
    });
    // 手动展开非思考条目，验证折叠执行过程时不受影响
    store.updateLastAssistantProcessEntry("search", { expanded: true });

    useChatStore.getState().collapseLastAssistantProcess();

    const process = useChatStore.getState().messages[0].process;
    expect(process?.expanded).toBe(false);
    expect(process?.entries.find((entry) => entry.id === "thinking")?.expanded).toBe(false);
    // 非思考条目不受影响
    expect(process?.entries.find((entry) => entry.id === "search")?.expanded).toBe(true);
  });

  it("keeps thinking entries expanded when manually toggling the process", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "thinking",
      type: "thinking",
      title: "正在思考",
      detail: "**Inspecting** the project",
      timestamp: 1,
      state: "running",
    });
    const messageId = useChatStore.getState().messages[0].id;

    // 手动折叠执行过程不影响思考过程的状态（思考的展开状态由设置
    // expandThinkingWhileRunning 决定，未手动操作时 expanded 为 undefined）
    useChatStore.getState().toggleAssistantProcess(messageId);

    let process = useChatStore.getState().messages[0].process;
    expect(process?.expanded).toBe(false);
    expect(process?.entries.find((entry) => entry.id === "thinking")?.expanded).toBeUndefined();

    // 重新展开执行过程时思考过程仍保持原状态
    useChatStore.getState().toggleAssistantProcess(messageId);
    process = useChatStore.getState().messages[0].process;
    expect(process?.expanded).toBe(true);
    expect(process?.entries.find((entry) => entry.id === "thinking")?.expanded).toBeUndefined();
  });

  it("toggles thinking entries toward an explicit target state", () => {
    useChatStore.getState().appendLastAssistantProcessEntry({
      id: "thinking",
      type: "thinking",
      title: "正在思考",
      detail: "**Inspecting** the project",
      timestamp: Date.now(),
      state: "running",
    });
    const messageId = useChatStore.getState().messages[0].id;
    const thinkingExpanded = () => (
      useChatStore.getState().messages[0].process?.entries.find((entry) => entry.id === "thinking")?.expanded
    );

    // 思考条目的显示状态可能由设置决定（expanded 未设置），因此 UI 层会
    // 显式传入目标状态：点击折叠中的思考应直接展开，而不是翻转 undefined。
    useChatStore.getState().toggleAssistantProcessEntry(messageId, "thinking", true);
    expect(thinkingExpanded()).toBe(true);

    useChatStore.getState().toggleAssistantProcessEntry(messageId, "thinking", false);
    expect(thinkingExpanded()).toBe(false);

    // 未传目标状态时保持原有翻转语义。
    useChatStore.getState().toggleAssistantProcessEntry(messageId, "thinking");
    expect(thinkingExpanded()).toBe(true);
  });

  it("keeps error details collapsed by default", () => {
    useChatStore.getState().appendLastAssistantProcessEntry({
      id: "error",
      type: "error",
      title: "执行失败",
      detail: "failure detail",
      timestamp: Date.now(),
      state: "error",
      expanded: true,
    });

    expect(useChatStore.getState().messages[0].process?.entries[0].expanded).toBe(false);
  });

  it("streams commentary independently from the final assistant content", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantCommentaryDelta("commentary-1", "先检查", 1);
    store.appendLastAssistantCommentaryDelta("commentary-1", "项目配置", 2);
    store.appendLastAssistantCommentaryDelta("commentary-2", "再运行测试", 3);
    store.finishLastAssistantCommentary("commentary-1", "先检查项目配置。", 4);
    store.finishLastAssistantCommentary("commentary-2", "", 5);

    expect(useChatStore.getState().messages[0]).toMatchObject({
      content: "",
      commentary: [
        { id: "commentary-1", content: "先检查项目配置。", isStreaming: false },
        { id: "commentary-2", content: "再运行测试", isStreaming: false },
      ],
    });
  });

  it("marks unfinished commentary complete when the assistant process ends", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantCommentaryDelta("commentary-1", "处理中", 1);
    store.updateLastAssistantProcessMeta({
      planSteps: [
        { id: "pending", title: "等待", status: "pending" },
        { id: "running", title: "执行", status: "running" },
      ],
    });
    store.finishLastAssistantProcess(2);

    expect(useChatStore.getState().messages[0].commentary?.[0].isStreaming).toBe(false);
    expect(useChatStore.getState().messages[0].process?.planSteps?.map((step) => step.status))
      .toEqual(["completed", "completed"]);
  });

  it("backfills readable subagent identity and finalizes active lifecycle state", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "spawn",
      type: "subagent",
      title: "已开始工作",
      timestamp: 1,
      state: "completed",
      subagents: [{ id: "thread-1", label: "Agent thread-1", status: "running" }],
    });
    store.appendLastAssistantProcessEntry({
      id: "activity",
      type: "subagent",
      title: "已更新",
      timestamp: 2,
      state: "running",
      subagents: [{
        id: "thread-1",
        label: "backend commentary",
        path: "/root/backend_commentary",
        status: "running",
      }],
    });

    let entries = useChatStore.getState().messages[0].process?.entries || [];
    expect(entries[0].subagents?.[0]).toEqual(expect.objectContaining({
      label: "backend commentary",
      path: "/root/backend_commentary",
    }));

    useChatStore.getState().finishLastAssistantProcess(3, "completed");
    entries = useChatStore.getState().messages[0].process?.entries || [];
    expect(entries.flatMap((entry) => entry.subagents || []).map((subagent) => subagent.status))
      .toEqual(["completed", "completed"]);
  });

  it("does not treat running background subagents as an open assistant turn", () => {
    const message = (backgroundStatus: "running" | "completed") => ({
      id: "assistant-1",
      role: "assistant" as const,
      content: "",
      timestamp: 1,
      isStreaming: false,
      process: {
        startedAt: 1,
        endedAt: 2,
        entries: [{
          id: "call-bg",
          type: "subagent" as const,
          title: "后台任务",
          timestamp: 1,
          state: "completed" as const,
          subagents: [{
            id: "sa_1:1",
            label: "后台",
            status: backgroundStatus,
            background: true,
            taskId: "sa_1",
          }],
        }],
      },
    });

    expect(hasOpenAssistantProcessState(message("running") as never)).toBe(false);
    // 前台子任务仍然属于未结束的回合。
    const foreground = message("running");
    foreground.process.entries[0].subagents[0].background = false as never;
    expect(hasOpenAssistantProcessState(foreground as never)).toBe(true);
  });

  it("writes plan meta to the current open assistant process after compaction", () => {
    useChatStore.setState({
      messages: [{
        id: "sealed",
        role: "assistant",
        content: "压缩前",
        timestamp: 1,
        isStreaming: false,
        process: { startedAt: 1, endedAt: 2, entries: [] },
      }],
      sessionMessages: {},
      activeSessionId: null,
    });

    useChatStore.getState().updateLastAssistantProcessMeta({
      planSteps: [{ id: "1", title: "继续", status: "running" }],
    });

    const messages = useChatStore.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0].process?.planSteps).toBeUndefined();
    expect(messages[1].isStreaming).toBe(true);
    expect(messages[1].process?.planSteps).toEqual([{ id: "1", title: "继续", status: "running" }]);
  });

  it("can explicitly clear plan steps", () => {
    useChatStore.getState().appendLastAssistantProcessEntry({
      id: "step-entry",
      type: "status",
      title: "步骤",
      timestamp: 1,
    });
    useChatStore.getState().updateLastAssistantProcessMeta({
      planSteps: [{ id: "1", title: "任务", status: "running" }],
    });
    useChatStore.getState().updateLastAssistantProcessMeta({ planSteps: [] });
    expect(useChatStore.getState().messages[0].process?.planSteps).toEqual([]);
  });

  it("keeps background subagents running when the parent process ends", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "spawn-bg",
      type: "subagent",
      title: "已开始工作",
      timestamp: 1,
      state: "running",
      subagents: [
        { id: "sa_1:1", label: "后台", status: "running", background: true, taskId: "sa_1" },
        { id: "call-1:1", label: "前台", status: "running" },
      ],
    });

    store.finishLastAssistantProcess(3, "completed");

    const entries = useChatStore.getState().messages[0].process?.entries || [];
    expect(entries[0].subagents?.map((subagent) => subagent.status)).toEqual(["running", "completed"]);
  });

  it("空闲态更新计划时不新建助手消息", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "plan-entry",
      type: "status",
      title: "步骤",
      timestamp: 1,
      state: "completed",
    });
    store.finishLastAssistantProcess(3, "completed");
    const before = useChatStore.getState().messages.length;

    // 后台任务在主回合结束后改计划：只能写回既有消息，不能为了放计划
    // 新建一条只有计划条的空气泡。
    store.updateLastAssistantProcessMeta({
      planSteps: [{ id: "1", title: "旧任务", status: "pending" }],
      planStepsSource: "native",
    }, undefined, { createIfMissing: false });

    const messages = useChatStore.getState().messages;
    expect(messages).toHaveLength(before);
    expect(messages[0].process?.planSteps).toEqual([{ id: "1", title: "旧任务", status: "pending" }]);
  });

  it("已封口消息的后台进度不会把条目改回 running", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "bg-entry",
      type: "subagent",
      title: "后台",
      timestamp: 1,
      state: "completed",
      subagents: [{ id: "sa_1:1", label: "后台", status: "completed", background: true, taskId: "sa_1" }],
    });
    store.finishLastAssistantProcess(3, "completed");

    store.updateLastAssistantProcessEntry("bg-entry", {
      state: "running",
      phase: "started",
      subagents: [{ id: "sa_1:1", label: "后台", status: "running", background: true, taskId: "sa_1" }],
    });

    const message = useChatStore.getState().messages[0];
    const entry = message.process?.entries[0];
    // 条目不回退成 running，但子任务自己的 running 状态照常更新。
    expect(entry?.state).toBe("completed");
    expect(entry?.phase).toBeUndefined();
    expect(entry?.subagents?.[0].status).toBe("running");
    expect(hasOpenAssistantProcessState(message)).toBe(false);
  });

  it("merges partial subagent updates that share one lifecycle id", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "spawn-group",
      type: "subagent",
      title: "已开始工作",
      timestamp: 1,
      state: "running",
      subagents: [
        { id: "thread-1", label: "Backend", status: "running" },
        { id: "thread-2", label: "Frontend", status: "running" },
      ],
    });
    store.updateLastAssistantProcessEntry("spawn-group", {
      state: "completed",
      subagents: [{ id: "thread-1", label: "Backend", status: "completed" }],
    });

    expect(useChatStore.getState().messages[0].process?.entries[0]).toEqual(expect.objectContaining({
      timestamp: 1,
      state: "completed",
      subagents: [
        expect.objectContaining({ id: "thread-1", status: "completed" }),
        expect.objectContaining({ id: "thread-2", status: "running" }),
      ],
    }));
  });

  it("drops stale duplicate entries of the same completed background task", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "bg-dup",
      type: "subagent",
      title: "后台",
      timestamp: 1,
      state: "running",
      subagents: [
        { id: "sa_dup:1", label: "后台", status: "completed", background: true, taskId: "sa_dup" },
        { id: "sa_dup:2", label: "后台", status: "running", background: true, taskId: "sa_dup" },
      ],
    });
    store.updateLastAssistantProcessEntry("bg-dup", {
      state: "completed",
      subagents: [{ id: "sa_dup:1", label: "后台", status: "completed", background: true, taskId: "sa_dup" }],
    });

    expect(useChatStore.getState().messages[0].process?.entries[0].subagents?.map((subagent) => subagent.id))
      .toEqual(["sa_dup:1"]);
  });

  // 增量事件常常只带状态：不能把已经收到的输出抹成 undefined，也不能把 running 打回 pending。
  it("keeps previously received subagent output on status-only updates", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantProcessEntry({
      id: "live",
      type: "subagent",
      title: "正在工作",
      timestamp: 1,
      state: "running",
      subagents: [{
        id: "call-2:1",
        label: "Reviewer",
        status: "running",
        message: "正在读取文件",
        liveOutput: "尾巴",
        startedAt: 100,
        lastActivityAt: 120,
      }],
    });
    store.updateLastAssistantProcessEntry("live", {
      subagents: [{ id: "call-2:1", label: "Reviewer", status: "pending" }],
    });

    expect(useChatStore.getState().messages[0].process?.entries[0].subagents?.[0]).toEqual(
      expect.objectContaining({
        status: "running",
        message: "正在读取文件",
        liveOutput: "尾巴",
        startedAt: 100,
        lastActivityAt: 120,
      }),
    );
  });

  it("finishes the process containing a questionnaire without ending a newer process", () => {
    useChatStore.setState({ activeSessionId: "session-1" });
    const store = useChatStore.getState();
    store.startAssistantProcess(1, "session-1");
    store.appendLastAssistantProcessEntry({
      id: "analyze",
      type: "status",
      title: "正在分析请求并生成响应",
      timestamp: 1,
      state: "running",
    }, "session-1");
    store.appendLastAssistantProcessEntry({
      id: "question",
      type: "question",
      title: "正在询问用户",
      timestamp: 1,
      state: "running",
    }, "session-1");
    store.addMessage({ id: "answer", role: "user", content: "选项 A", timestamp: 2 }, "session-1");
    store.startAssistantProcess(3, "session-1");
    store.appendLastAssistantProcessEntry({
      id: "continued",
      type: "status",
      title: "继续处理回答",
      timestamp: 3,
      state: "running",
    }, "session-1");

    const latestStore = useChatStore.getState();
    latestStore.updateLastAssistantProcessEntry("question", { state: "completed" }, "session-1");
    latestStore.finishAssistantProcessContainingEntry("question", 4, "completed", "session-1");

    const assistants = useChatStore.getState().messages.filter((message) => message.role === "assistant");
    expect(assistants[0].process?.endedAt).toBe(4);
    expect(assistants[0].process?.entries.map((entry) => entry.state)).toEqual(["completed", "completed"]);
    expect(assistants[1].isStreaming).toBe(true);
    expect(assistants[1].process?.entries[0].state).toBe("running");
  });

  it("settles an unfinished orphan at its own last activity when a later turn starts", () => {
    useChatStore.setState({ activeSessionId: "session-superseded" });
    const store = useChatStore.getState();
    store.startAssistantProcess(1, "session-superseded");
    store.appendLastAssistantProcessEntry({
      id: "old-thinking",
      type: "thinking",
      title: "正在思考",
      timestamp: 1,
      state: "running",
    }, "session-superseded");
    store.addMessage({ id: "next-user", role: "user", content: "继续", timestamp: 2_000_000 }, "session-superseded");
    store.startAssistantProcess(3_000_000, "session-superseded");

    const assistants = useChatStore.getState().messages.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0]).toMatchObject({
      isStreaming: false,
      process: { endedAt: 1, expanded: false, entries: [{ state: "completed" }] },
    });
    expect(assistants[1]).toMatchObject({
      isStreaming: true,
      process: { startedAt: 3_000_000 },
    });
  });

  it("settles every open process and repairs nested running state under an existing end time", () => {
    const messages = [{
      id: "open",
      role: "assistant" as const,
      content: "",
      timestamp: 1,
      isStreaming: true,
      commentary: [{ id: "note", content: "处理中", timestamp: 2, isStreaming: true }],
      process: {
        startedAt: 1,
        entries: [{
          id: "tool",
          type: "tool" as const,
          title: "正在写入",
          timestamp: 2,
          state: "running" as const,
          subagents: [{ id: "child", label: "Child", status: "pending" as const }],
        }],
        planSteps: [{ id: "step", title: "写入", status: "running" as const }],
      },
    }, {
      id: "inconsistent-ended",
      role: "assistant" as const,
      content: "已完成",
      timestamp: 10,
      process: {
        startedAt: 10,
        endedAt: 20,
        entries: [{
          id: "subagent",
          type: "subagent" as const,
          title: "子代理",
          timestamp: 11,
          state: "completed" as const,
          subagents: [{ id: "child-2", label: "Child 2", status: "running" as const }],
        }],
        planSteps: [{ id: "step-2", title: "收尾", status: "pending" as const }],
      },
    }];
    useChatStore.setState({
      activeSessionId: "session-all",
      messages,
      sessionMessages: { "session-all": messages },
    });

    useChatStore.getState().finishAllAssistantProcesses(50, "interrupted", "session-all");

    const settled = useChatStore.getState().messages;
    expect(settled[0]).toMatchObject({
      isStreaming: false,
      commentary: [{ isStreaming: false }],
      process: {
        endedAt: 2,
        entries: [{ state: "interrupted", subagents: [{ status: "interrupted" }] }],
        planSteps: [{ status: "cancelled" }],
      },
    });
    expect(settled[1]).toMatchObject({
      process: {
        endedAt: 20,
        entries: [{ state: "completed", subagents: [{ status: "interrupted" }] }],
        planSteps: [{ status: "cancelled" }],
      },
    });
    expect(useChatStore.getState().sessionMessages["session-all"]).toEqual(settled);
  });

  it("uses local activity times for old orphans and the terminal time only for the current turn", () => {
    const messages = [{
      id: "old-orphan-one",
      role: "assistant" as const,
      content: "",
      timestamp: 100,
      process: {
        startedAt: 100,
        entries: [{
          id: "old-tool-one",
          type: "tool" as const,
          title: "old one",
          timestamp: 120,
          state: "running" as const,
        }],
      },
    }, {
      id: "old-orphan-two",
      role: "assistant" as const,
      content: "",
      timestamp: 200,
      process: {
        // The process start itself is its newest valid activity and must be
        // retained even if an entry carried an earlier timestamp.
        startedAt: 250,
        entries: [{
          id: "old-tool-two",
          type: "tool" as const,
          title: "old two",
          timestamp: 240,
          state: "running" as const,
        }],
      },
    }, {
      id: "latest-user",
      role: "user" as const,
      content: "current request",
      timestamp: 300,
    }, {
      id: "current-turn",
      role: "assistant" as const,
      content: "",
      timestamp: 310,
      process: {
        startedAt: 310,
        entries: [{
          id: "current-tool",
          type: "tool" as const,
          title: "current",
          timestamp: 330,
          state: "running" as const,
        }],
      },
    }];
    useChatStore.setState({
      activeSessionId: "mixed-orphans",
      messages,
      sessionMessages: { "mixed-orphans": messages },
    });

    useChatStore.getState().finishAllAssistantProcesses(1_000, "completed", "mixed-orphans");

    const assistantEndTimes = useChatStore.getState().messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.process?.endedAt);
    expect(assistantEndTimes).toEqual([120, 250, 1_000]);
  });

  it("never records a process end before its start", () => {
    const messages = [{
      id: "invalid-terminal-order",
      role: "assistant" as const,
      content: "",
      timestamp: 100,
      isStreaming: true,
      process: {
        startedAt: 500,
        endedAt: 400,
        entries: [],
      },
    }];
    useChatStore.setState({
      activeSessionId: "invalid-terminal-order",
      messages,
      sessionMessages: { "invalid-terminal-order": messages },
    });

    useChatStore.getState().finishAllAssistantProcesses(450, "interrupted", "invalid-terminal-order");

    expect(useChatStore.getState().messages[0].process?.endedAt).toBe(500);
  });

  it("recognizes and settles a phase-only started process entry", () => {
    const messages = [{
      id: "phase-only",
      role: "assistant" as const,
      content: "",
      timestamp: 1,
      isStreaming: false,
      process: {
        startedAt: 1,
        entries: [{
          id: "phase-only-tool",
          type: "tool" as const,
          title: "started without state",
          timestamp: 2,
          phase: "started" as const,
        }],
      },
    }];
    useChatStore.setState({
      activeSessionId: "phase-only-session",
      messages,
      sessionMessages: { "phase-only-session": messages },
    });

    useChatStore.getState().finishAllAssistantProcesses(3, "interrupted", "phase-only-session");

    expect(useChatStore.getState().messages[0].process).toMatchObject({
      endedAt: 3,
      entries: [{
        state: "interrupted",
        phase: "completed",
        completedAt: 3,
      }],
    });
  });

  it("settles an inactive session without replacing the active message list", () => {
    const activeMessages = [{ id: "active", role: "user" as const, content: "active", timestamp: 1 }];
    useChatStore.setState({
      activeSessionId: "active-session",
      messages: activeMessages,
      sessionMessages: {
        "active-session": activeMessages,
        "background-session": [{
          id: "background",
          role: "assistant",
          content: "",
          timestamp: 2,
          isStreaming: true,
          process: {
            startedAt: 2,
            entries: [{
              id: "thinking",
              type: "thinking",
              title: "正在思考",
              timestamp: 2,
              state: "running",
            }],
          },
        }],
      },
    });

    useChatStore.getState().finishAllAssistantProcesses(3, "completed", "background-session");

    expect(useChatStore.getState().messages).toBe(activeMessages);
    expect(useChatStore.getState().sessionMessages["background-session"][0]).toMatchObject({
      isStreaming: false,
      process: { endedAt: 3, entries: [{ state: "completed" }] },
    });
  });

  it("updates one context compaction divider from running to completed", () => {
    useChatStore.setState({ activeSessionId: "session-1" });
    const store = useChatStore.getState();
    store.setSessionCompacting("session-1", true);
    store.appendContextCompactionDivider("compact-1", "session-1", "running");

    expect(useChatStore.getState().messages).toEqual([
      expect.objectContaining({
        eventId: "compact-1",
        content: "上下文压缩中",
        compactionState: "running",
      }),
    ]);
    expect(useChatStore.getState().compactingSessions["session-1"]).toBe(true);

    store.setSessionCompacting("session-1", false);
    store.appendContextCompactionDivider("compact-1", "session-1", "completed");

    expect(useChatStore.getState().messages).toEqual([
      expect.objectContaining({
        eventId: "compact-1",
        content: "上下文已自动压缩",
        compactionState: "completed",
      }),
    ]);
    expect(useChatStore.getState().compactingSessions["session-1"]).toBeUndefined();
  });

  it("tracks per-session context usage and drops it with the session", () => {
    useChatStore.setState({ activeSessionId: "session-1" });
    const store = useChatStore.getState();

    store.setSessionContextUsage("session-1", {
      contextWindow: 200000,
      usedTokens: 50000,
      remainingTokens: 150000,
      usageRatio: 0.25,
      source: "estimated",
      model: { provider: "test", id: "model-a" },
      updatedAt: 1,
    });
    expect(useChatStore.getState().contextUsageBySession["session-1"]).toMatchObject({
      contextWindow: 200000,
      usedTokens: 50000,
      remainingTokens: 150000,
    });

    store.clearSessionContextUsage("session-1");
    expect(useChatStore.getState().contextUsageBySession["session-1"]).toBeUndefined();

    // 会话被删除后不能残留上下文用量，否则重建同名会话会显示旧数据。
    store.setSessionContextUsage("session-1", {
      contextWindow: 200000,
      usedTokens: 50000,
      source: "estimated",
      updatedAt: 1,
    });
    store.deleteSessionMessages("session-1");
    expect(useChatStore.getState().contextUsageBySession["session-1"]).toBeUndefined();
  });

  it("records whether a session is compacting after the turn already ended", () => {
    useChatStore.setState({ activeSessionId: "session-1" });
    const store = useChatStore.getState();

    store.setSessionCompactionPostTurn("session-1", false);
    expect(useChatStore.getState().compactionPostTurnSessions["session-1"]).toBe(false);

    store.setSessionCompactionPostTurn("session-1", true);
    expect(useChatStore.getState().compactionPostTurnSessions["session-1"]).toBe(true);

    store.setSessionCompactionPostTurn("session-1", undefined);
    expect(useChatStore.getState().compactionPostTurnSessions["session-1"]).toBeUndefined();
    expect("session-1" in useChatStore.getState().compactionPostTurnSessions).toBe(false);
  });

  it("atomically interrupts only running compaction dividers for one session", () => {
    useChatStore.getState().switchSession("session-compaction-interrupt");
    const store = useChatStore.getState();
    store.setSessionCompacting("session-compaction-interrupt", true);
    store.appendContextCompactionDivider("running-1", "session-compaction-interrupt", "running");
    store.appendContextCompactionDivider("completed", "session-compaction-interrupt", "completed");
    store.appendContextCompactionDivider("running-2", "session-compaction-interrupt", "running");

    store.interruptSessionCompaction("session-compaction-interrupt");

    const dividers = useChatStore.getState().messages;
    expect(dividers.map((message) => message.compactionState))
      .toEqual(["interrupted", "completed", "interrupted"]);
    expect(dividers.map((message) => message.content)).toEqual([
      "上下文压缩已中断",
      "上下文已自动压缩",
      "上下文压缩已中断",
    ]);
    expect(useChatStore.getState().compactingSessions["session-compaction-interrupt"]).toBeUndefined();
    expect(useChatStore.getState().sessionMessages["session-compaction-interrupt"]).toEqual(dividers);
  });

  it.each([1, 2])("压缩后在 %i 条分隔线下方续写且只创建一条新消息", (dividerCount) => {
    const sid = "compaction-stream";
    const store = useChatStore.getState();
    store.switchSession(sid);
    store.startAssistantProcess(100, sid);
    const originalId = useChatStore.getState().messages[0].id;
    for (let i = 0; i < dividerCount; i++) {
      store.appendContextCompactionDivider(`compact-${i}`, sid);
    }
    for (let i = 0; i < 20; i++) {
      store.appendLastAssistantCommentaryDelta("commentary", "续写", 200 + i, sid);
      store.startAssistantProcess(200 + i, sid);
    }
    store.finishLastAssistantCommentary("commentary", "完整续写", 250, sid);
    store.appendLastAssistantProcessEntry({
      id: "tool-after", timestamp: 300, type: "tool", title: "读取文件", state: "completed",
    }, sid);
    store.addAssistantTokenUsage(10, 20, 0, sid);
    store.updateLastAssistant("最终回答", sid);
    store.finishLastAssistantProcess(500, "completed", sid);
    const messages = useChatStore.getState().messages;
    expect(messages).toHaveLength(2 + dividerCount);
    expect(messages[0].id).toBe(originalId);
    expect(messages.at(-1)?.id).not.toBe(originalId);
    expect(messages.at(-1)).toMatchObject({
      content: "最终回答", isStreaming: false,
      process: { startedAt: 200, endedAt: 500, entries: [{ id: "tool-after" }] },
      commentary: [{ id: "commentary", content: "完整续写" }],
      tokenUsage: { input: 10, output: 20 },
    });
    expect(messages.slice(1, -1).every((message) => message.systemType === "context_compaction")).toBe(true);
    // 新的用户消息必须开启新回复，不能跨越用户消息复用旧 process。
    store.addMessage({ id: "next-user", role: "user", content: "继续", timestamp: 600 }, sid);
    store.startAssistantProcess(700, sid);
    expect(useChatStore.getState().messages.at(-1)?.id).not.toBe(originalId);
  });

  it("keeps a post-compaction assistant continuation after the divider", () => {
    useChatStore.getState().switchSession("session-compaction-order");
    useChatStore.getState().addMessage({
      id: "assistant-before",
      role: "assistant",
      content: "压缩前正文",
      timestamp: 1,
      isStreaming: false,
    }, "session-compaction-order");
    useChatStore.getState().appendContextCompactionDivider(
      "compaction-order",
      "session-compaction-order",
      "running",
    );

    useChatStore.getState().startAssistantProcess(2, "session-compaction-order");
    useChatStore.getState().updateLastAssistant("压缩后续写正文", "session-compaction-order");

    const messages = useChatStore.getState().sessionMessages["session-compaction-order"];
    expect(messages.map((message) => message.role)).toEqual(["assistant", "system", "assistant"]);
    expect(messages[2].content).toBe("压缩后续写正文");
    expect(messages[1]).toMatchObject({
      systemType: "context_compaction",
      compactionState: "running",
    });
  });
});

describe("session model isolation", () => {
  it("clears the previous session model and catalog on session switch", () => {
    const staleModel = {
      id: "old-model",
      name: "Old model",
      provider: "old-provider",
      reasoning: false,
    };
    useChatStore.setState({
      activeSessionId: "old-session",
      messages: [],
      sessionMessages: {},
      currentModel: staleModel,
      availableModels: [staleModel],
      thinkingLevel: "high",
    });

    useChatStore.getState().switchSession("new-session");

    expect(useChatStore.getState()).toMatchObject({
      activeSessionId: "new-session",
      currentModel: null,
      availableModels: [],
      thinkingLevel: "medium",
    });
  });
});

describe("session draft replacement", () => {
  it("atomically clones every composer field", () => {
    const draft = {
      text: "draft",
      pendingImages: [],
      pendingFiles: [{ id: "file", fileName: "a.ts", filePath: "C:\\a.ts", startLine: 1, endLine: 2 }],
      pendingPathAttachments: [{ id: "folder", name: "src", path: "C:\\src", kind: "folder" as const }],
      sessionReferences: [],
      action: { kind: "skill" as const, name: "review" },
    };
    useChatStore.getState().replaceSessionDraft("session", draft);
    draft.pendingFiles[0].fileName = "mutated.ts";
    draft.action.name = "mutated";
    expect(useChatStore.getState().sessionDrafts.session).toMatchObject({
      text: "draft",
      pendingFiles: [{ fileName: "a.ts" }],
      pendingPathAttachments: [{ kind: "folder" }],
      action: { kind: "skill", name: "review" },
    });
  });
});

describe("appendLastAssistantDiffs per-file upsert", () => {
  const diffOf = (file: string, patch: string) => ({
    file,
    patch,
    additions: 1,
    deletions: 1,
    status: "modified" as const,
  });

  beforeEach(() => {
    useChatStore.setState({
      messages: [],
      sessionMessages: {},
      activeSessionId: null,
      compactingSessions: {},
    });
    useChatStore.getState().addMessage({
      id: "assistant-1",
      role: "assistant",
      content: "改动完成",
      timestamp: 1,
    });
  });

  it("同一文件的重复 diff_update 只保留最新一份（累计快照语义）", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantDiffs([
      diffOf("a.txt", "patch-v1"),
      diffOf("b.txt", "patch-b"),
    ]);
    // 第二次 tool_end：a.txt 的累计补丁更新为 v2
    store.appendLastAssistantDiffs([diffOf("a.txt", "patch-v2")]);

    const diffs = useChatStore.getState().messages[0].diffs;
    expect(diffs).toHaveLength(2);
    // b.txt 不受影响；a.txt 替换为最新累计补丁
    expect(diffs?.map((diff) => [diff.file, diff.patch])).toEqual([
      ["a.txt", "patch-v2"],
      ["b.txt", "patch-b"],
    ]);
  });

  it("不同文件依次追加且保持首次出现顺序", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantDiffs([diffOf("a.txt", "patch-a")]);
    store.appendLastAssistantDiffs([diffOf("c.txt", "patch-c")]);
    store.appendLastAssistantDiffs([diffOf("b.txt", "patch-b")]);

    expect(useChatStore.getState().messages[0].diffs?.map((diff) => diff.file)).toEqual([
      "a.txt",
      "c.txt",
      "b.txt",
    ]);
  });

  it("同批次内同文件重复时后到者胜出", () => {
    useChatStore.getState().appendLastAssistantDiffs([
      diffOf("a.txt", "old"),
      diffOf("a.txt", "new"),
    ]);
    const diffs = useChatStore.getState().messages[0].diffs;
    expect(diffs).toHaveLength(1);
    expect(diffs?.[0].patch).toBe("new");
  });
});

describe("assistant token usage", () => {
  beforeEach(() => {
    useChatStore.setState({
      messages: [],
      sessionMessages: {},
      activeSessionId: "session-1",
      currentModel: null,
    });
  });

  it("accumulates turn usage and records the reporting channel/model", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantContent("回复", "session-1");

    store.addAssistantTokenUsage(100, 20, 30, "session-1", { provider: "channel-a", id: "model-x" });
    store.addAssistantTokenUsage(50, 10, 5, "session-1", { provider: "channel-a", id: "model-x" });

    expect(useChatStore.getState().messages[0]).toMatchObject({
      modelProvider: "channel-a",
      modelId: "model-x",
      tokenUsage: { input: 150, output: 30, cacheInput: 35 },
    });
  });

  it("refreshes the recorded model when a later usage event reports another one", () => {
    const store = useChatStore.getState();
    store.appendLastAssistantContent("回复", "session-1");
    store.addAssistantTokenUsage(100, 20, 0, "session-1", { provider: "channel-a", id: "model-x" });
    // 回合创建时可能用了当前活跃会话的模型快照；后端用量事件才是实际计费模型。
    store.addAssistantTokenUsage(10, 1, 0, "session-1", { provider: "channel-b", id: "model-y" });

    expect(useChatStore.getState().messages[0]).toMatchObject({
      modelProvider: "channel-b",
      modelId: "model-y",
      tokenUsage: { input: 110, output: 21, cacheInput: 0 },
    });
  });
});

describe("turn terminal state", () => {
  it("records the turn outcome instead of leaving it to entry states", () => {
    const messages: ChatMessage[] = [{
      id: "turn-state-1",
      role: "assistant",
      content: "审查完成",
      timestamp: 10,
      process: {
        startedAt: 10,
        entries: [{
          id: "sub-1",
          type: "subagent",
          title: "审查代码",
          timestamp: 11,
          state: "interrupted",
          subagents: [{ id: "s1", label: "审查代码", status: "interrupted" }],
        }],
      },
    }];
    useChatStore.setState({
      activeSessionId: "turn-state",
      messages,
      sessionMessages: { "turn-state": messages },
    });

    // 子 Agent 被中断，但主回合是正常收尾的：回合终态记 completed。
    useChatStore.getState().finishAllAssistantProcesses(50, "completed", "turn-state");
    expect(useChatStore.getState().messages[0].process?.turnState).toBe("completed");

    // 整轮被中止时记 interrupted。
    useChatStore.setState({ messages, sessionMessages: { "turn-state": messages } });
    useChatStore.getState().finishAllAssistantProcesses(50, "interrupted", "turn-state");
    expect(useChatStore.getState().messages[0].process?.turnState).toBe("interrupted");
  });
});
