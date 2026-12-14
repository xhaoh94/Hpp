import { describe, expect, it, vi } from "vitest";
import { buildStreamJsonUserMessage, CodebuddyAgent, resolveCodebuddyAutocompactPercent } from "./backend";

type MutableCodebuddyAgent = {
  turnActive: boolean;
  turnRevision: number;
  turnKind: "chat" | "compact";
  modelId: string;
  providerId: string | null;
  models: Array<{ id: string; contextWindow?: number }>;
  compactId: string | null;
  compactBoundarySeen: boolean;
  compactError: string | null;
  compactResolve: (() => void) | null;
  handleLine: (line: string, revision: number) => void;
  handleClose: (revision: number, code: number | null) => void;
  loadProviderConfig: (initializing?: boolean) => Promise<void>;
  resolveSelectedSkill: (action?: { kind?: string; name?: string }) => unknown;
  proc: { stdin: { write: (text: string) => void; writableEnded: boolean; destroyed: boolean; end: () => void }; exitCode: number | null } | null;
  pendingGuidance: number;
  _sessionFilePath: string | null;
  planModeActive: boolean;
  finishPlanTurn: () => void;
  scheduleCloseAfterBackground: () => void;
  rejectPendingSteers: (reason: string) => void;
  killProcess: () => void;
  stdoutTail: string;
  stderrTail: string;
  resultSeen: boolean;
  autoCompactedDuringTurn: boolean;
  compactionResumeAttempts: number;
};

const mutable = (agent: CodebuddyAgent) => agent as unknown as MutableCodebuddyAgent;

const startChatTurn = (agent: CodebuddyAgent) => {
  Object.assign(mutable(agent), {
    turnActive: true,
    turnRevision: 1,
    turnKind: "chat",
    modelId: "glm-5.3",
    models: [{ id: "glm-5.3", contextWindow: 1_000_000 }],
  });
};

const line = (payload: Record<string, unknown>) => JSON.stringify(payload);

describe("CodebuddyAgent token usage", () => {
  it("assistant 与 result 不重复累加同一份用量", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30 };
    mutable(agent).handleLine(line({
      type: "assistant",
      message: { content: [{ type: "text", text: "hi" }], usage },
    }), 1);
    mutable(agent).handleLine(line({ type: "result", is_error: false, usage }), 1);

    const usages = events.filter((event) => event.type === "token_usage");
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cacheInputTokens: 30,
      // 上下文 = input + cache_read（+ cache_creation），窗口取模型真实值。
      contextTokens: 130,
      contextWindow: 1_000_000,
      contextPrecision: "estimated",
    });
  });

  it("没有 assistant 用量时用 result 兜底一次", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "result",
      is_error: false,
      usage: { input_tokens: 12, output_tokens: 3 },
    }), 1);

    expect(events.filter((event) => event.type === "token_usage")).toHaveLength(1);
  });

  it("usage_update 上报精确上下文与分类明细", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "system",
      subtype: "usage_update",
      _meta: {
        "codebuddy.ai/contextUsed": 26_186,
        "codebuddy.ai/usageByCategory": {
          systemPrompt: 1_588,
          conversation: 1_019,
          tools: 23_561,
          mcp: 0,
          skills: 18,
          version: 1,
        },
      },
    }), 1);

    const usage = events.find((event) => event.type === "token_usage");
    expect(usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 26_186,
      contextWindow: 1_000_000,
      contextPrecision: "exact",
    });
    expect(usage?.contextBreakdown).toEqual([
      { id: "codebuddy-context-systemPrompt", label: "System prompt", tokens: 1_588 },
      { id: "codebuddy-context-conversation", label: "对话", tokens: 1_019 },
      { id: "codebuddy-context-tools", label: "工具定义", tokens: 23_561 },
      { id: "codebuddy-context-skills", label: "技能", tokens: 18 },
    ]);
  });
});

describe("CodebuddyAgent subagent bridge", () => {
  it("maps the native Agent tool to a background subagent event", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "tool-agent-1",
          name: "Agent",
          input: {
            subagent_type: "general-purpose",
            description: "搜索硬编码",
            prompt: "搜索硬编码兜底",
            run_in_background: true,
          },
        }],
        usage: {},
      },
    }), 1);

    expect(events.find((event) => event.type === "subagent_event")).toMatchObject({
      id: "tool-agent-1",
      background: true,
      state: "running",
      subagents: [expect.objectContaining({
        background: true,
        status: "running",
        title: "搜索硬编码",
      })],
    });
    // Agent 工具不能再变成普通工具卡片。
    expect(events.some((event) => event.type === "tool_start")).toBe(false);
  });

  it("updates the subagent from task events and suppresses its child text", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "tool-agent-2",
          name: "Agent",
          input: { subagent_type: "Explore", description: "检查后端", prompt: "检查" },
        }],
        usage: {},
      },
    }), 1);
    mutable(agent).handleLine(line({
      type: "system",
      subtype: "task_started",
      task_id: "task-agent-2",
      tool_use_id: "tool-agent-2",
      task_type: "Agent",
      description: "检查后端",
    }), 1);
    mutable(agent).handleLine(line({
      type: "assistant",
      parent_tool_use_id: "tool-agent-2",
      message: { content: [{ type: "text", text: "子 Agent 内部输出" }], usage: {} },
    }), 1);
    mutable(agent).handleLine(line({
      type: "system",
      subtype: "task_notification",
      task_id: "task-agent-2",
      tool_use_id: "tool-agent-2",
      status: "completed",
      summary: "检查完成",
    }), 1);

    expect(events.some((event) => event.type === "stream_delta" && event.delta === "子 Agent 内部输出")).toBe(false);
    // 所有进度/终态事件都必须沿用同一个子任务 id，否则渲染层旧 id 会永远 running。
    expect(events
      .filter((event) => event.type === "subagent_event")
      .flatMap((event) => (event.subagents as Array<{ id?: string }>) || [])
      .every((subagent) => subagent.id === "codebuddy-subagent-tool-agent-2"))
      .toBe(true);
    expect(events.filter((event) => event.type === "subagent_event").at(-1)).toMatchObject({
      id: "tool-agent-2",
      state: "completed",
      subagents: [expect.objectContaining({
        id: "codebuddy-subagent-tool-agent-2",
        taskId: "task-agent-2",
        status: "completed",
        message: "检查完成",
      })],
    });
  });

  it("keeps stdin open after result while a background subagent is running", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);
    const end = vi.fn();
    Object.assign(mutable(agent), {
      proc: { stdin: { write: vi.fn(), writableEnded: false, destroyed: false, end }, exitCode: null },
    });

    mutable(agent).handleLine(line({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "tool-agent-bg",
          name: "Agent",
          input: {
            subagent_type: "general-purpose",
            description: "后台搜索",
            prompt: "搜索",
            run_in_background: true,
          },
        }],
        usage: {},
      },
    }), 1);
    mutable(agent).handleLine(line({ type: "result", is_error: false, usage: {} }), 1);

    expect(end).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: "stream_end" }));
  });
});

describe("buildStreamJsonUserMessage", () => {
  it("把图片编码成 stream-json 的 image block", () => {
    const payload = JSON.parse(buildStreamJsonUserMessage("看图", [
      { data: "YWJj", mimeType: "image/png" },
    ]));
    expect(payload).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } },
        ],
      },
    });
  });

  it("没有文字时只发图片", () => {
    const payload = JSON.parse(buildStreamJsonUserMessage("", [
      { data: "YWJj", mimeType: "image/jpeg" },
    ]));
    expect(payload.message.content).toHaveLength(1);
    expect(payload.message.content[0].type).toBe("image");
  });
});

describe("CodebuddyAgent thinking", () => {  it("流式已发过思考时，助手消息不再重复整段内容并正确收尾", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先想一下" } },
    }), 1);
    mutable(agent).handleLine(line({
      type: "stream_event",
      event: { type: "content_block_stop" },
    }), 1);
    mutable(agent).handleLine(line({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "先想一下" },
          { type: "text", text: "结果是 2" },
        ],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }), 1);

    expect(events.filter((event) => event.type === "thinking_delta")).toHaveLength(1);
    expect(events.filter((event) => event.type === "thinking_end")).toHaveLength(1);
  });

  it("没有流式增量时用助手消息里的思考补发并收尾", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "assistant",
      message: {
        content: [{ type: "thinking", thinking: "完整思考" }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }), 1);

    expect(events.map((event) => event.type)).toEqual(["thinking_delta", "thinking_end"]);
  });
});

describe("CodebuddyAgent compaction", () => {
  it("手动压缩的 boundary 归到 started 同一个 id", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "compact",
      compactId: "compact-one",
    });

    mutable(agent).handleLine(line({
      type: "system",
      subtype: "compact_boundary",
      uuid: "boundary-uuid",
      compact_metadata: { trigger: "manual" },
    }), 1);

    expect(events).toContainEqual(expect.objectContaining({
      type: "context_compaction",
      id: "compact-one",
      phase: "completed",
    }));
    expect(mutable(agent).compactBoundarySeen).toBe(true);
  });

  it("普通回合里的自动压缩按 boundary uuid 单独成条", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "system",
      subtype: "compact_boundary",
      uuid: "auto-boundary",
      compact_metadata: { trigger: "auto" },
    }), 1);

    expect(events).toContainEqual(expect.objectContaining({
      type: "context_compaction",
      id: "auto-boundary",
      phase: "completed",
    }));
  });

  it("result 成功但没有 boundary 时，进程退出后判失败并唤醒等待方", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    const resolve = vi.fn();
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "compact",
      compactId: "compact-two",
      compactResolve: resolve,
    });

    mutable(agent).handleLine(line({ type: "result", is_error: false }), 1);
    // 结果可能先于 boundary 到达，此时不能立刻判失败。
    expect(resolve).not.toHaveBeenCalled();
    expect(mutable(agent).compactError).toBeNull();

    mutable(agent).handleClose(1, 0);

    expect(events).toContainEqual(expect.objectContaining({
      type: "context_compaction",
      id: "compact-two",
      phase: "failed",
    }));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(mutable(agent).turnActive).toBe(false);
    expect(mutable(agent).compactError).toMatch(/进程退出/);
  });

  it("boundary 已到但进程直接退出时按成功收尾", () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    const resolve = vi.fn();
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "compact",
      compactId: "compact-three",
      compactBoundarySeen: true,
      compactResolve: resolve,
    });

    mutable(agent).handleClose(1, 0);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(mutable(agent).compactError).toBeNull();
    expect(events.some((event) => event.type === "context_compaction" && event.phase === "failed")).toBe(false);
  });

  it("忙碌时拒绝再次压缩", async () => {
    const agent = new CodebuddyAgent("session-one");
    Object.assign(mutable(agent), { turnActive: true });
    await expect(agent.compact()).rejects.toThrow("SESSION_BUSY");
  });

  it("用户取消压缩时发 interrupted 而不是 failed", async () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "compact",
      compactId: "compact-cancel",
    });
    await agent.abort();
    expect(events).toContainEqual(expect.objectContaining({
      type: "context_compaction",
      id: "compact-cancel",
      phase: "interrupted",
    }));
  });

  it("压缩卡住时会超时收尾，不会让会话永久 SESSION_BUSY", async () => {
    vi.useFakeTimers();
    try {
      const events: Record<string, unknown>[] = [];
      const agent = new CodebuddyAgent("session-one", (event) => events.push(event));
      Object.assign(mutable(agent), {
        _sessionFilePath: "session-1",
        turnActive: false,
        turnRevision: 0,
        turnKind: "chat",
      });
      vi.spyOn(agent as unknown as { resolveCli: () => unknown }, "resolveCli")
        .mockReturnValue({ scriptPath: "fake-codebuddy", bundled: false });
      vi.spyOn(agent as unknown as { loadProviderConfig: () => Promise<void> }, "loadProviderConfig")
        .mockResolvedValue(undefined);
      vi.spyOn(agent as unknown as { spawnTurn: () => unknown }, "spawnTurn")
        .mockReturnValue({ ok: true });

      const promise = agent.compact();
      const failure = expect(promise).rejects.toThrow(/超时/);
      await vi.advanceTimersByTimeAsync(180_000);
      await failure;

      expect(events).toContainEqual(expect.objectContaining({
        type: "context_compaction",
        phase: "failed",
        detail: expect.stringContaining("超时"),
      }));
      expect(mutable(agent).turnActive).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CodebuddyAgent provider switch", () => {
  it("同一模型 ID 换渠道也要发 model_changed", async () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event), {
      getConfigState: async () => ({
        activeProviderId: "codebuddy-b",
        providers: [
          { providerId: "codebuddy-a", models: [{ id: "hy4flash-free" }] },
          { providerId: "codebuddy-b", models: [{ id: "hy4flash-free" }] },
        ],
      }),
    });
    Object.assign(mutable(agent), {
      providerId: "codebuddy-a",
      modelId: "hy4flash-free",
      models: [{ id: "hy4flash-free" }],
    });

    await mutable(agent).loadProviderConfig();

    expect(mutable(agent).providerId).toBe("codebuddy-b");
    expect(events).toContainEqual(expect.objectContaining({
      type: "model_changed",
      model: { id: "hy4flash-free", provider: "codebuddy-b" },
    }));
  });

  it("空模型渠道不再回退内置列表，也不发 model_changed", async () => {
    const events: Record<string, unknown>[] = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event), {
      getConfigState: async () => ({
        activeProviderId: "codebuddy-empty",
        providers: [{ providerId: "codebuddy-empty", models: [] }],
      }),
    });
    Object.assign(mutable(agent), {
      providerId: "codebuddy-empty",
      modelId: "old-model",
      models: [{ id: "old-model" }],
    });

    await mutable(agent).loadProviderConfig();

    // 渠道没有模型时保持空列表：不能让内置硬编码模型伪装成可用。
    expect(mutable(agent).models).toEqual([]);
    expect(mutable(agent).modelId).toBe("old-model");
    expect(events).not.toContainEqual(expect.objectContaining({ type: "model_changed" }));
  });

  it("没有模型时 getModels 返回空列表", async () => {
    const agent = new CodebuddyAgent("session-one");
    await expect(agent.getModels()).resolves.toEqual([]);
  });
});

describe("CodebuddyAgent skills", () => {
  it("listActions 返回数组（无技能时为空）", async () => {
    const agent = new CodebuddyAgent("session-one");
    await expect(agent.listActions()).resolves.toEqual(expect.any(Array));
  });

  it("选中不存在的技能时报 ACTION_NOT_FOUND", () => {
    const agent = new CodebuddyAgent("session-one");
    expect(() => mutable(agent).resolveSelectedSkill({ kind: "skill", name: "definitely-not-a-skill-xyz" }))
      .toThrow("ACTION_NOT_FOUND");
  });

  it("非技能动作不注入，交给普通消息处理", () => {
    const agent = new CodebuddyAgent("session-one");
    expect(mutable(agent).resolveSelectedSkill(undefined)).toBeNull();
    expect(mutable(agent).resolveSelectedSkill({ kind: "command", name: "loop" })).toBeNull();
  });
});

describe("CodebuddyAgent guidance（stream-json steer）", () => {
  const makeSteerAgent = () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    const writes: string[] = [];
    const stdin = {
      write: vi.fn((text: string) => { writes.push(text); }),
      writableEnded: false,
      destroyed: false,
      end: vi.fn(),
    };
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "chat",
      resultSeen: false,
      pendingGuidance: 0,
      _sessionFilePath: "cb-session-1",
      proc: { stdin, exitCode: null },
    });
    return { agent, events, writes, stdin };
  };

  const steerResponse = (requestId: string, response: Record<string, unknown>) => line({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  });

  it("用 control_request/steer 注入当前回合，收到 control_response 后确认", async () => {
    const { agent, events, writes } = makeSteerAgent();
    const promise = agent.sendGuidance("改为只回复 999", undefined, { clientMessageId: "client-msg-1" });

    expect(writes).toHaveLength(1);
    const payload = JSON.parse(writes[0]);
    expect(payload).toMatchObject({
      type: "control_request",
      request: {
        subtype: "steer",
        session_id: "cb-session-1",
        content_blocks: [{ type: "text", text: "改为只回复 999" }],
        client_user_message_id: "client-msg-1",
      },
    });

    mutable(agent).handleLine(steerResponse(payload.request_id, {
      session_id: "cb-session-1",
      steered: true,
    }), 1);

    await expect(promise).resolves.toEqual({ guidanceId: payload.request_id });
    expect(mutable(agent).pendingGuidance).toBe(0);
    expect(events).toContainEqual(expect.objectContaining({ type: "guidance_response_started" }));
  });

  it("CLI 返回 steered:false/idle 时让队列走新回合", async () => {
    const { agent, writes } = makeSteerAgent();
    const promise = agent.sendGuidance("插话");
    const payload = JSON.parse(writes[0]);

    mutable(agent).handleLine(steerResponse(payload.request_id, { steered: false, reason: "idle" }), 1);

    await expect(promise).rejects.toThrow("SESSION_NOT_RUNNING");
    expect(mutable(agent).pendingGuidance).toBe(0);
  });

  it("control_response 报错时拒绝插话", async () => {
    const { agent, writes } = makeSteerAgent();
    const promise = agent.sendGuidance("插话");
    const payload = JSON.parse(writes[0]);

    mutable(agent).handleLine(line({
      type: "control_response",
      response: { subtype: "error", request_id: payload.request_id, error: "boom" },
    }), 1);

    await expect(promise).rejects.toThrow("boom");
    expect(mutable(agent).pendingGuidance).toBe(0);
  });

  it("control_response 超时时拒绝插话，不杀进程", async () => {
    vi.useFakeTimers();
    try {
      const { agent, writes } = makeSteerAgent();
      const promise = agent.sendGuidance("插话");
      const settled = promise.catch((error) => error);

      await vi.advanceTimersByTimeAsync(15_000);

      const error = await settled;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("GUIDANCE_TIMEOUT");
      expect(mutable(agent).pendingGuidance).toBe(0);
      expect(writes).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("旧插话的失败收尾不会影响新回合", async () => {
    const { agent, writes, stdin } = makeSteerAgent();
    const promise = agent.sendGuidance("插话");
    const settled = promise.catch((error) => error);
    expect(writes).toHaveLength(1);

    // 模拟用户 abort 后立刻开始新回合：新回合有自己的待确认插话。
    Object.assign(mutable(agent), {
      turnRevision: 2,
      pendingGuidance: 1,
      resultSeen: false,
      proc: { stdin, exitCode: null },
    });
    mutable(agent).rejectPendingSteers("回合已结束");

    const error = await settled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("回合已结束");
    // 旧插话的 finally 不能减新回合的计数，也不能关新回合的 stdin。
    expect(mutable(agent).pendingGuidance).toBe(1);
    expect(stdin.end).not.toHaveBeenCalled();
  });

  it("取消引导时明确告知无法撤回", async () => {
    const agent = new CodebuddyAgent("session-one");
    await expect(agent.cancelGuidance("g1")).resolves.toEqual({
      cancelled: false,
      reason: expect.stringContaining("无法撤回"),
    });
  });
});

describe("CodebuddyAgent fork", () => {
  it("生成 fork 描述符，包含源会话和新会话 ID", async () => {
    const agent = new CodebuddyAgent("session-one");
    const result = await agent.forkSession({
      newSessionId: "new-session-id",
      sourceSessionFilePath: "source-session-id",
      sourceUserMessageIndex: 0,
      targetTurnId: "turn-1",
    });
    expect(result.supported).toBe(true);
    expect(result.success).toBe(true);
    expect(result.sessionFilePath).toMatch(/^hpp-codebuddy-fork:v1:/);
    const encoded = result.sessionFilePath!.slice("hpp-codebuddy-fork:v1:".length);
    expect(Buffer.from(encoded, "base64url").toString("utf8")).toContain("new-session-id");
  });

  it("缺少会话 ID 时 fork 失败", async () => {
    const agent = new CodebuddyAgent("session-one");
    const result = await agent.forkSession({ newSessionId: "", sourceUserMessageIndex: 0 });
    expect(result.success).toBe(false);
    expect(result.reason).toContain("缺少");
  });

  it("会话 ID 含非法字符时拒绝 fork", async () => {
    const agent = new CodebuddyAgent("session-one");
    const result = await agent.forkSession({
      newSessionId: "bad id with space",
      sourceSessionFilePath: "source",
      sourceUserMessageIndex: 0,
    });
    expect(result.success).toBe(false);
    expect(result.reason).toContain("非法字符");
  });
});

describe("CodebuddyAgent plan", () => {
  it("TaskCreate 转成 plan_update 步骤，不发普通工具卡片", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    const line = (payload: Record<string, unknown>) => JSON.stringify(payload);

    mutable(agent).turnKind = "chat";
    mutable(agent).handleLine(line({
      type: "assistant",
      message: { content: [{
        type: "tool_use", id: "task-1", name: "TaskCreate",
        input: { subject: "添加记住我复选框" },
      }] },
    }), 0);

    expect(events).toContainEqual(expect.objectContaining({ type: "plan_update" }));
    const plan = events.find((e) => e.type === "plan_update") as { steps: Array<{ title: string; status: string }> };
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].title).toBe("添加记住我复选框");
    expect(plan.steps[0].status).toBe("pending");
    expect(events.some((e) => e.type === "tool_start")).toBe(false);
  });

  it("TaskUpdate 更新对应步骤状态", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    const line = (payload: Record<string, unknown>) => JSON.stringify(payload);

    mutable(agent).turnKind = "chat";
    mutable(agent).handleLine(line({ type: "assistant", message: { content: [
      { type: "tool_use", id: "t1", name: "TaskCreate", input: { subject: "步骤一" } },
      { type: "tool_use", id: "t2", name: "TaskCreate", input: { subject: "步骤二" } },
    ] } }), 0);
    mutable(agent).handleLine(line({ type: "assistant", message: { content: [
      { type: "tool_use", id: "t3", name: "TaskUpdate", input: { taskId: "2", status: "in_progress" } },
    ] } }), 0);

    const plans = events.filter((e) => e.type === "plan_update") as Array<{ steps: Array<{ title: string; status: string }> }>;
    const last = plans[plans.length - 1];
    expect(last.steps.map((s) => [s.title, s.status])).toEqual([
      ["步骤一", "pending"],
      ["步骤二", "running"],
    ]);
  });
});

describe("CodebuddyAgent 提前退出诊断", () => {
  it("stderr 里的网络诊断会给出可操作提示", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);
    mutable(agent).stderrTail = "TLS handshake failed: certificate verify error\n";

    mutable(agent).handleClose(1, 1);

    const error = events.find((event) => event.type === "process_event" && event.entryType === "error");
    expect(error).toMatchObject({ title: "CodeBuddy CLI 无法连接服务" });
    expect(String(error?.detail)).toContain("TLS handshake failed");
    expect(String(error?.detail)).toContain("代理");
    expect(mutable(agent).turnActive).toBe(false);
  });

  it("stdout 里的工具输出只作为线索，不误判成网络故障", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);
    // Agent 自己跑 bash 打印的 handshake 日志不能当成 CLI 连不上服务。
    mutable(agent).stdoutTail = "entries all fail handshake: unexpected EOF\n";

    mutable(agent).handleClose(1, 1);

    const error = events.find((event) => event.type === "process_event" && event.entryType === "error");
    expect(error).toMatchObject({ title: "CodeBuddy CLI 提前退出" });
    expect(String(error?.detail)).toContain("entries all fail handshake");
    expect(String(error?.detail)).not.toContain("代理");
  });

  it("认证失败时换标题并提示重新登录", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);
    mutable(agent).stderrTail = "HTTP 401 Unauthorized: invalid token\n";

    mutable(agent).handleClose(1, 1);

    const error = events.find((event) => event.type === "process_event" && event.entryType === "error");
    expect(error).toMatchObject({ title: "CodeBuddy CLI 认证失败" });
    expect(String(error?.detail)).toContain("重新登录");
  });

  it("result 已经到达时正常收尾，不报提前退出", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);
    mutable(agent).resultSeen = true;

    mutable(agent).handleClose(1, 0);

    expect(events.some((event) => event.type === "process_event" && event.entryType === "error")).toBe(false);
    expect(events.some((event) => event.type === "agent_end")).toBe(true);
  });

  it("没有输出时也说明退出码和排查方向", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);

    mutable(agent).handleClose(1, 2);

    const error = events.find((event) => event.type === "process_event" && event.entryType === "error");
    expect(error).toMatchObject({ title: "CodeBuddy CLI 提前退出" });
    expect(String(error?.detail)).toContain("code=2");
    expect(String(error?.detail)).toContain("网络连接");
  });

  it("CLI 正常退出且正文已流出时不再误报提前退出", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "assistant",
      message: { content: [{ type: "text", text: "已完成。" }] },
    }), 1);
    // 某些 CLI 版本收尾时只退出、不发 result；正文完整时不应弹红错。
    mutable(agent).handleClose(1, 0);

    expect(events.some((event) => event.type === "process_event" && event.entryType === "error")).toBe(false);
    expect(events.some((event) => event.type === "agent_end")).toBe(true);
  });

  it("非 0 退出时即使有正文也保留错误", () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    startChatTurn(agent);

    mutable(agent).handleLine(line({
      type: "assistant",
      message: { content: [{ type: "text", text: "写了一半。" }] },
    }), 1);
    mutable(agent).handleClose(1, 1);

    const error = events.find((event) => event.type === "process_event" && event.entryType === "error");
    expect(error).toMatchObject({ title: "CodeBuddy CLI 提前退出" });
  });
});

describe("CodebuddyAgent 插话与收尾竞态", () => {
  const makeStdIn = () => ({
    write: vi.fn(),
    writableEnded: false,
    destroyed: false,
    end: vi.fn(),
  });

  const makeGuidanceAgent = () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    const stdin = makeStdIn();
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "chat",
      resultSeen: false,
      pendingGuidance: 0,
      proc: { stdin, exitCode: null },
    });
    return { agent, events, stdin };
  };

  it("result 后拒绝插话，让队列改走新回合", async () => {
    const agent = new CodebuddyAgent("session-one");
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "chat",
      resultSeen: true,
      proc: { stdin: makeStdIn(), exitCode: null },
    });

    await expect(agent.sendGuidance("插话")).rejects.toThrow("SESSION_NOT_RUNNING");
  });

  it("result 后留出插话窗口，不立即关闭 stdin", () => {
    vi.useFakeTimers();
    try {
      const agent = new CodebuddyAgent("session-one");
      const stdin = makeStdIn();
      Object.assign(mutable(agent), {
        turnActive: true,
        turnRevision: 1,
        turnKind: "chat",
        proc: { stdin, exitCode: null },
      });

      mutable(agent).handleLine(line({ type: "result", is_error: false }), 1);
      expect(stdin.end).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      expect(stdin.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("后台任务收尾时仍有插话排队，不关闭 stdin", () => {
    vi.useFakeTimers();
    try {
      const { agent, stdin } = makeGuidanceAgent();
      Object.assign(mutable(agent), { resultSeen: true, pendingGuidance: 1 });

      mutable(agent).scheduleCloseAfterBackground();
      vi.advanceTimersByTime(2_000);

      // 2s 兜底不能截断还在 CLI 队列里的插话。
      expect(stdin.end).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("CodebuddyAgent 计划回合超时", () => {
  const makeStdIn = () => ({
    write: vi.fn(),
    writableEnded: false,
    destroyed: false,
    end: vi.fn(),
  });

  it("ExitPlanMode 关 stdin 后，计时器不会误杀下一个回合", () => {
    vi.useFakeTimers();
    try {
      const events: Array<Record<string, unknown>> = [];
      const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
      const killProcess = vi.fn();
      Object.assign(mutable(agent), {
        turnActive: true,
        turnRevision: 1,
        turnKind: "chat",
        resultSeen: false,
        planModeActive: true,
        proc: { stdin: makeStdIn(), exitCode: null },
        killProcess,
      });

      mutable(agent).finishPlanTurn();
      // CLI 很快退出，回合正常结束。
      mutable(agent).handleClose(1, 0);
      expect(events.some((event) => event.type === "agent_end")).toBe(true);

      // 用户立刻发了下一条消息，开始了新回合。
      Object.assign(mutable(agent), {
        turnActive: true,
        resultSeen: false,
        proc: { stdin: makeStdIn(), exitCode: null },
      });

      vi.advanceTimersByTime(5_000);
      // 旧计划回合的强制结束计时器不能杀新回合的进程。
      expect(killProcess).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CodebuddyAgent 上下文压缩中断恢复", () => {
  const makeAgent = () => {
    const events: Array<Record<string, unknown>> = [];
    const agent = new CodebuddyAgent("session-one", (event) => events.push(event as Record<string, unknown>));
    const spawnTurn = vi.fn(() => ({ ok: true as const }));
    Object.assign(mutable(agent), {
      turnActive: true,
      turnRevision: 1,
      turnKind: "chat",
      lastTurnOptions: { permissionMode: "auto" },
      resolveCli: () => ({ scriptPath: "codebuddy", bundled: false }),
      spawnTurn,
    });
    return { agent, events, spawnTurn };
  };

  it("compact_boundary 后进程退出会提示并自动续跑一次", () => {
    vi.useFakeTimers();
    try {
      const { agent, events, spawnTurn } = makeAgent();
      mutable(agent).handleLine(line({ type: "system", subtype: "compact_boundary", uuid: "auto-1" }), 1);
      mutable(agent).handleClose(1, 0);

      expect(events.some((event) => (
        event.type === "process_event"
        && event.entryType === "info"
        && String(event.title).includes("正在自动继续")
      ))).toBe(true);
      // 这是“压缩后接上”，不是任务失败，不能弹红错。
      expect(events.some((event) => event.type === "process_event" && event.entryType === "error")).toBe(false);

      vi.advanceTimersByTime(1);
      expect(spawnTurn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("error result 里的 CompactionAbortError 同样走续跑", () => {
    vi.useFakeTimers();
    try {
      const { agent, events, spawnTurn } = makeAgent();
      mutable(agent).handleLine(line({ type: "system", subtype: "compact_boundary", uuid: "auto-2" }), 1);
      mutable(agent).handleLine(line({
        type: "result",
        is_error: true,
        errors: ["SessionCompactionAbortError: Session aborted by context compaction"],
      }), 1);
      mutable(agent).handleClose(1, 0);

      expect(events.some((event) => (
        event.type === "process_event" && String(event.title).includes("正在自动继续")
      ))).toBe(true);
      expect(events.some((event) => event.type === "process_event" && event.entryType === "error")).toBe(false);

      vi.advanceTimersByTime(1);
      expect(spawnTurn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("压缩后正常给出 result 时不再续跑", () => {
    vi.useFakeTimers();
    try {
      const { agent, events, spawnTurn } = makeAgent();
      mutable(agent).handleLine(line({ type: "system", subtype: "compact_boundary", uuid: "auto-3" }), 1);
      mutable(agent).handleLine(line({ type: "result", is_error: false }), 1);
      mutable(agent).handleClose(1, 0);

      expect(events.some((event) => (
        event.type === "process_event" && String(event.title).includes("正在自动继续")
      ))).toBe(false);
      vi.advanceTimersByTime(1);
      expect(spawnTurn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("同一用户回合只自动续跑一次，避免压缩死循环", () => {
    vi.useFakeTimers();
    try {
      const { agent, events, spawnTurn } = makeAgent();
      mutable(agent).compactionResumeAttempts = 1;
      mutable(agent).handleLine(line({ type: "system", subtype: "compact_boundary", uuid: "auto-4" }), 1);
      mutable(agent).handleClose(1, 0);

      expect(events.some((event) => (
        event.type === "process_event" && String(event.title).includes("正在自动继续")
      ))).toBe(false);
      // 不能静默停住：连续压缩中断时要让用户知道可以手动发“继续”。
      expect(events.some((event) => (
        event.type === "process_event" && String(event.title).includes("任务仍未继续")
      ))).toBe(true);
      vi.advanceTimersByTime(1);
      expect(spawnTurn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("resolveCodebuddyAutocompactPercent", () => {
  it("启用原生后台压缩，宿主环境指定了独立阈值时交回 Hpp 判定", () => {
    const agent = new CodebuddyAgent();
    try {
      vi.stubEnv("CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE", undefined);
      expect(agent.nativeCompactionMode).toBe("background");
      vi.stubEnv("CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE", "75");
      expect(agent.nativeCompactionMode).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("把 Hpp 的会话阈值原样下发给 CLI", () => {
    expect(resolveCodebuddyAutocompactPercent(40)).toBe("40");
    expect(resolveCodebuddyAutocompactPercent(60)).toBe("60");
  });

  it("未设置时保留 CLI 适配器默认值，显式 100% 不提前压缩", () => {
    expect(resolveCodebuddyAutocompactPercent(undefined)).toBe("85");
    expect(resolveCodebuddyAutocompactPercent(null)).toBe("85");
    expect(resolveCodebuddyAutocompactPercent(100)).toBe("100");
  });

  it("限制在 CLI 可接受的范围内", () => {
    expect(resolveCodebuddyAutocompactPercent(5)).toBe("10");
    expect(resolveCodebuddyAutocompactPercent(99)).toBe("99");
    expect(resolveCodebuddyAutocompactPercent(Number.NaN)).toBe("85");
  });
});
