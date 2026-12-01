import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../../../src/types/ipc";
import { ClaudeSDKAgent } from "./backend";

interface ClaudeInternals {
  activePromptId: string | null;
  turnActive: boolean;
  handleWorkerMessage: (message: Record<string, unknown>) => void;
}

const getSubagentEvents = (events: AgentEvent[]) =>
  events.filter((event) => event.type === "subagent_event");

describe("Claude subagent bridge", () => {
  it("maps Task lifecycle metadata to subagent_event and suppresses generic tool entries", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-one", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;
    internals.activePromptId = "prompt-one";
    internals.turnActive = true;

    internals.handleWorkerMessage({
      type: "tool_execution_start",
      toolUseId: "tool-task-1",
      toolName: "Task",
      input: {
        description: "Inspect the backend",
        prompt: "Inspect the backend and report findings.",
        subagent_type: "Explore",
        model: "claude-sonnet-4-6",
      },
    });
    internals.handleWorkerMessage({
      type: "subagent_started",
      toolUseId: "tool-task-1",
      taskId: "agent-explore-1",
      taskType: "explore",
      description: "Inspect the backend",
      prompt: "Inspect the backend and report findings.",
      model: "claude-sonnet-4-6",
      status: "running",
    });
    internals.handleWorkerMessage({
      type: "tool_execution_end",
      toolUseId: "tool-task-1",
      toolName: "Task",
      input: {
        description: "Inspect the backend",
        prompt: "Inspect the backend and report findings.",
        subagent_type: "Explore",
        model: "claude-sonnet-4-6",
      },
      toolUseResult: {
        agentId: "agent-explore-1",
        agentType: "explore",
        status: "completed",
        usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 80 },
      },
      output: {
        agentId: "agent-explore-1",
        status: "completed",
      },
    });
    internals.handleWorkerMessage({
      type: "tool_execution_start",
      toolUseId: "task-output-1",
      toolName: "TaskOutput",
      input: { task_id: "agent-explore-1", block: true },
    });
    internals.handleWorkerMessage({
      type: "tool_execution_end",
      toolUseId: "task-output-1",
      toolName: "TaskOutput",
      toolUseResult: {
        retrieval_status: "success",
        task: {
          task_id: "agent-explore-1",
          status: "completed",
          result: "Backend inspection complete.",
          output: "Backend inspection complete.",
        },
      },
    });

    const subagentEvents = getSubagentEvents(events);
    expect(subagentEvents.at(-1)).toEqual(expect.objectContaining({
      id: "tool-task-1",
      toolCallId: "tool-task-1",
      phase: "completed",
      action: "spawnAgent",
      tool: "spawnAgent",
      state: "completed",
      detail: "Inspect the backend",
      prompt: "Inspect the backend and report findings.",
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-task-1",
        taskId: "agent-explore-1",
        label: "Explore",
        // Task 没有 title 参数，description 简述被当界面标题透传。
        title: "Inspect the backend",
        status: "completed",
        model: "claude-sonnet-4-6",
        message: "Backend inspection complete.",
        usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 80 },
      })],
    }));
    expect(events.some((event) =>
      (event.type === "tool_start" || event.type === "tool_end")
      && (event.toolCallId === "tool-task-1" || event.toolCallId === "task-output-1")
    )).toBe(false);
  });

  it("keeps background Claude tasks running after the top-level tool returns", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-one", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;

    internals.handleWorkerMessage({
      type: "tool_execution_start",
      toolUseId: "tool-background-1",
      toolName: "Agent",
      input: {
        description: "Research asynchronously",
        prompt: "Research the issue.",
        subagent_type: "research",
        run_in_background: true,
      },
    });
    internals.handleWorkerMessage({
      type: "tool_execution_end",
      toolUseId: "tool-background-1",
      toolName: "Agent",
      input: {
        description: "Research asynchronously",
        prompt: "Research the issue.",
        subagent_type: "research",
      },
      toolUseResult: {
        taskId: "task-background-1",
        status: "running",
      },
    });

    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      phase: "started",
      state: "running",
      background: true,
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-background-1",
        taskId: "task-background-1",
        label: "Research",
        status: "running",
        background: true,
      })],
    }));
  });

  it("honors the SDK's is_backgrounded flag and keeps the task visible after the turn", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-background-flag", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;
    internals.activePromptId = "prompt-one";
    internals.turnActive = true;

    internals.handleWorkerMessage({
      type: "subagent_started",
      toolUseId: "tool-background-2",
      taskId: "task-background-2",
      taskType: "local_agent",
      description: "搜索硬编码兜底",
      status: "running",
      is_backgrounded: true,
    });

    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      background: true,
      state: "running",
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-background-2",
        taskId: "task-background-2",
        status: "running",
        background: true,
      })],
    }));

    // 主回合结束后，后台任务仍可能完成；更新不能被 turnActive 闸门挡住。
    internals.activePromptId = null;
    internals.turnActive = false;
    internals.handleWorkerMessage({
      type: "subagent_update",
      toolUseId: "tool-background-2",
      taskId: "task-background-2",
      taskType: "local_agent",
      status: "completed",
    });

    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      background: true,
      state: "completed",
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-background-2",
        taskId: "task-background-2",
        status: "completed",
        background: true,
      })],
    }));
  });

  it("keeps a status-less background update running until a terminal status arrives", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-background-progress", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;
    internals.activePromptId = "prompt-one";
    internals.turnActive = true;

    // SDK 的后台 Agent 常常只发 task_progress/task_updated，不带 status。
    internals.handleWorkerMessage({
      type: "subagent_update",
      toolUseId: "tool-background-progress",
      taskId: "task-background-progress",
      taskType: "local_agent",
      description: "读取布局文件",
      is_backgrounded: true,
    });

    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      background: true,
      state: "running",
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-background-progress",
        taskId: "task-background-progress",
        status: "running",
        background: true,
      })],
    }));

    internals.handleWorkerMessage({
      type: "subagent_update",
      toolUseId: "tool-background-progress",
      taskId: "task-background-progress",
      taskType: "local_agent",
      status: "completed",
    });

    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      state: "completed",
      subagents: [expect.objectContaining({ status: "completed" })],
    }));
  });

  it("ignores task events for non-agent background work", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-bash", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;
    internals.turnActive = true;

    // 超过 60s 被挪到后台的 Bash 也会走 task_started/task_notification。
    // 旧版 worker 漏筛时，这里必须不产生任何子 Agent 卡片。
    internals.handleWorkerMessage({
      type: "subagent_started",
      toolUseId: "tool-bash-1",
      taskId: "bash-task-1",
      taskType: "local_bash",
      description: "确认 present 扩展引用并定位 pi SDK 安装",
      status: "running",
    });
    internals.handleWorkerMessage({
      type: "subagent_update",
      toolUseId: "tool-bash-1",
      taskId: "bash-task-1",
      taskType: "local_bash",
      status: "stopped",
    });

    expect(getSubagentEvents(events)).toEqual([]);
  });

  it("prefers the worker-forwarded title over the Task description", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-title", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;
    internals.turnActive = true;

    internals.handleWorkerMessage({
      type: "subagent_started",
      toolUseId: "tool-title-1",
      taskId: "agent-title-1",
      taskType: "worker",
      description: "Run Claude plugin related tests to verify the changes",
      title: "审查风险",
      prompt: "运行测试并验证插件改动",
      status: "running",
    });

    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-title-1",
        taskId: "agent-title-1",
        title: "审查风险",
      })],
    }));
  });

  it("keeps a background Agent running after its launch receipt", () => {
    const events: AgentEvent[] = [];
    const agent = new ClaudeSDKAgent("session-bg-receipt", (event) => events.push(event as AgentEvent));
    const internals = agent as unknown as ClaudeInternals;
    internals.turnActive = true;

    const input = {
      description: "后台搜索",
      prompt: "搜索硬编码兜底",
      subagent_type: "Explore",
      run_in_background: true,
    };
    internals.handleWorkerMessage({
      type: "tool_execution_start",
      toolUseId: "tool-bg-receipt",
      toolName: "Agent",
      input,
    });
    internals.handleWorkerMessage({
      type: "tool_execution_end",
      toolUseId: "tool-bg-receipt",
      toolName: "Agent",
      input,
      toolUseResult: { agentId: "agent-bg-receipt" },
      output: {
        content: "Async agent launched successfully. The agent is working in the background.",
      },
    });

    // 启动回执不是终态；监视窗必须继续看到 running，直到 task_notification。
    expect(getSubagentEvents(events).at(-1)).toEqual(expect.objectContaining({
      background: true,
      state: "running",
      subagents: [expect.objectContaining({
        id: "claude-subagent-tool-bg-receipt",
        taskId: "agent-bg-receipt",
        status: "running",
        background: true,
      })],
    }));
  });
});
