import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTestService, createMockSenderWithCallbacks, makeSSEResponse } from "./test-helpers";

// ---- Compact 功能测试 ----

describe("Compact 功能", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function makeTextResponseWithTokens(text: string, promptTokens = 10): Response {
    return makeSSEResponse([
      `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}]}\n\n`,
      `data: {"usage":{"prompt_tokens":${promptTokens},"completion_tokens":5}}\n\n`,
    ]);
  }

  function createMockSender() {
    const sentMessages: any[] = [];
    const mockConn = {
      sendMessage: (msg: any) => sentMessages.push(msg),
      onMessage: vi.fn(),
      onDisconnect: vi.fn(),
    };
    const sender = {
      isType: (type: any) => type === 1,
      getConnect: () => mockConn,
    };
    return { sender, sentMessages };
  }

  const BASE_CONV = {
    id: "conv-1",
    title: "Test",
    modelId: "test-openai",
    createtime: Date.now(),
    updatetime: Date.now(),
  };

  it("手动 compact：LLM 返回带 <summary> 的摘要", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages } = createMockSender();

    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    mockRepo.getMessages.mockResolvedValue([
      { id: "m1", conversationId: "conv-1", role: "user", content: "Hello", createtime: 1 },
      { id: "m2", conversationId: "conv-1", role: "assistant", content: "Hi there!", createtime: 2 },
    ]);

    const summaryText =
      "<analysis>Some analysis</analysis>\n<summary>User said hello. Assistant greeted back.</summary>";
    fetchSpy.mockResolvedValueOnce(makeTextResponseWithTokens(summaryText));

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "", compact: true }, sender);

    // 验证 saveMessages 被调用，替换为摘要消息
    expect(mockRepo.saveMessages).toHaveBeenCalledTimes(1);
    const savedMessages = mockRepo.saveMessages.mock.calls[0][1];
    expect(savedMessages).toHaveLength(1);
    expect(savedMessages[0].content).toContain("[Conversation Summary]");
    expect(savedMessages[0].content).toContain("User said hello. Assistant greeted back.");
    expect(savedMessages[0].role).toBe("user");

    // 验证发送了 compact_done 和 done 事件
    const events = sentMessages.map((m) => m.data);
    const compactDone = events.find((e: any) => e.type === "compact_done");
    expect(compactDone).toBeDefined();
    expect(compactDone.summary).toBe("User said hello. Assistant greeted back.");
    expect(compactDone.originalCount).toBe(2);
    expect(events.some((e: any) => e.type === "done")).toBe(true);
  });

  it("手动 compact：Stop 恰好落在摘要提交之后时不应以旧快照回滚新历史", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages, simulateMessage } = createMockSenderWithCallbacks();

    const original = [
      { id: "m1", conversationId: "conv-1", role: "user", content: "Hello", createtime: 1 },
      { id: "m2", conversationId: "conv-1", role: "assistant", content: "Hi there!", createtime: 2 },
    ];
    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    mockRepo.getMessages.mockResolvedValue(original);

    const saveCalls: any[][] = [];
    mockRepo.saveMessages.mockImplementation(async (_id: string, messages: any[]) => {
      saveCalls.push(messages);
      // 模拟 Stop 恰好落在 close() 提交窗口：写入已生效，signal 事后才被观察到
      if (saveCalls.length === 1) simulateMessage({ action: "stop" });
    });

    fetchSpy.mockResolvedValueOnce(makeTextResponseWithTokens("<summary>迟到的压缩</summary>"));

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "", compact: true }, sender);

    // 摘要已通过 CAS 提交，取消只能影响终态；旧历史不能再覆盖这次已提交写入。
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]).toEqual([expect.objectContaining({ content: expect.stringContaining("迟到的压缩") })]);
    const events = sentMessages.map((m: any) => m.data);
    expect(events.some((e: any) => e.type === "compact_done")).toBe(false);
  });

  it("手动 compact：带自定义指令", async () => {
    const { service, mockRepo } = createTestService();
    const { sender } = createMockSender();

    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    mockRepo.getMessages.mockResolvedValue([
      { id: "m1", conversationId: "conv-1", role: "user", content: "Test", createtime: 1 },
    ]);

    fetchSpy.mockResolvedValueOnce(makeTextResponseWithTokens("<summary>Custom summary</summary>"));

    await (service as any).handleConversationChat(
      { conversationId: "conv-1", message: "", compact: true, compactInstruction: "只保留代码" },
      sender
    );

    // 验证 LLM 请求中包含自定义指令
    const fetchCall = fetchSpy.mock.calls[0];
    const body = JSON.parse(fetchCall[1].body as string);
    const lastUserMsg = body.messages[body.messages.length - 1];
    expect(lastUserMsg.content).toContain("只保留代码");
  });

  it("手动 compact：先过滤错误占位消息并裁剪超出上下文阈值的旧工具结果", async () => {
    const { service, mockRepo, mockModelRepo } = createTestService();
    const { sender } = createMockSender();
    mockModelRepo.getModel.mockResolvedValue({
      id: "test-openai",
      name: "Test",
      provider: "openai",
      apiBaseUrl: "",
      apiKey: "",
      model: "gpt-4o",
      // 40000 窗口 + 未配置 maxTokens：默认输出预留 min(16384, 窗口/4)=10000（见 model_context.ts），
      // 输入预算 = 40000 - 10000 - 4000(10% 安全边际) = 26000 token；下面 6 条约 7200 token 的
      // 工具结果远超预算，保证"裁剪旧工具结果"场景稳定触发
      contextWindow: 40000,
    });
    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    const messages: any[] = [];
    for (let i = 0; i < 6; i++) {
      messages.push({
        id: `a${i}`,
        conversationId: "conv-1",
        role: "assistant",
        content: "",
        toolCalls: [{ id: `tc${i}`, name: "tool", arguments: "{}" }],
        createtime: i,
      });
      messages.push({
        id: `t${i}`,
        conversationId: "conv-1",
        role: "tool",
        content: "工具结果".repeat(1200),
        toolCallId: `tc${i}`,
        createtime: i,
      });
    }
    messages.push({
      id: "error",
      conversationId: "conv-1",
      role: "assistant",
      content: "",
      error: "Reply was generated but failed to save",
      errorCode: "persist_failed",
      createtime: 99,
    });
    mockRepo.getMessages.mockResolvedValue(messages);
    fetchSpy.mockResolvedValueOnce(makeTextResponseWithTokens("<summary>压缩完成</summary>"));

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "", compact: true }, sender);

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(
      body.messages.some(
        (message: any) => message.role === "assistant" && message.content === "" && !message.tool_calls
      )
    ).toBe(false);
    expect(
      body.messages.some((message: any) => typeof message.content === "string" && message.content.includes("elided"))
    ).toBe(true);
  });

  it("手动 compact：空消息时返回错误", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages } = createMockSender();

    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    mockRepo.getMessages.mockResolvedValue([]);

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "", compact: true }, sender);

    // 不应调用 saveMessages
    expect(mockRepo.saveMessages).not.toHaveBeenCalled();
    // 不应调用 fetch
    expect(fetchSpy).not.toHaveBeenCalled();
    // 应发送 error 事件
    const events = sentMessages.map((m) => m.data);
    const errorEvent = events.find((e: any) => e.type === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent.message).toBe("No messages to compact");
  });

  it("手动 compact：会话不存在时返回错误", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages } = createMockSender();

    mockRepo.listConversations.mockResolvedValue([]);

    await (service as any).handleConversationChat(
      { conversationId: "nonexistent", message: "", compact: true },
      sender
    );

    const events = sentMessages.map((m) => m.data);
    expect(events.some((e: any) => e.type === "error" && e.message === "Conversation not found")).toBe(true);
  });

  it("自动 compact：usage 超过 80% 阈值时触发", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages } = createMockSender();

    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    mockRepo.getMessages.mockResolvedValue([]);

    // gpt-4o contextWindow = 128000
    // 第一次 LLM 调用：返回文本但 inputTokens 超过 80% (110000/128000 ≈ 86%)
    fetchSpy.mockResolvedValueOnce(
      makeSSEResponse([
        `data: {"choices":[{"delta":{"content":"Some response"},"finish_reason":"stop"}]}\n\n`,
        `data: {"usage":{"prompt_tokens":110000,"completion_tokens":100}}\n\n`,
      ])
    );

    // 第二次 LLM 调用：autoCompact 的摘要请求
    fetchSpy.mockResolvedValueOnce(makeTextResponseWithTokens("<summary>Auto compacted summary</summary>"));

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "test message" }, sender);

    // 验证 autoCompact 被触发：saveMessages 应被调用（用摘要替换历史）
    expect(mockRepo.saveMessages).toHaveBeenCalled();
    const savedMessages = mockRepo.saveMessages.mock.calls[0][1];
    expect(savedMessages).toHaveLength(1);
    expect(savedMessages[0].content).toContain("[Conversation Summary]");

    // 验证发送了 compact_done 事件
    const events = sentMessages.map((m) => m.data);
    const compactDone = events.find((e: any) => e.type === "compact_done");
    expect(compactDone).toBeDefined();
    expect(compactDone.originalCount).toBe(-1); // 自动 compact 标记
  });

  it("手动 compact：输出上限截断的未闭合摘要不得覆盖原历史", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages } = createMockSender();
    const original = [
      {
        id: "m1",
        conversationId: "conv-1",
        role: "user",
        content: "Book the 9:40 flight, not the 8:15",
        createtime: 1,
      },
      { id: "m2", conversationId: "conv-1", role: "assistant", content: "Booked 9:40, ref QX7", createtime: 2 },
    ];
    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    await mockRepo.saveMessages("conv-1", original);
    mockRepo.saveMessages.mockClear();

    fetchSpy.mockResolvedValueOnce(
      makeSSEResponse([
        `data: {"choices":[{"delta":{"content":"<analysis>The user first asked"},"finish_reason":null}]}\n\n`,
        `data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n`,
        `data: [DONE]\n\n`,
      ])
    );

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "", compact: true }, sender);

    expect(mockRepo.saveMessages).not.toHaveBeenCalled();
    const stored = await mockRepo.getMessages("conv-1");
    expect(stored.slice(0, 2).map((m: any) => m.content)).toEqual([
      "Book the 9:40 flight, not the 8:15",
      "Booked 9:40, ref QX7",
    ]);
    const events = sentMessages.map((m) => m.data);
    expect(events.some((e: any) => e.type === "compact_done")).toBe(false);
    expect(events.some((e: any) => e.type === "done")).toBe(false);
    expect(events.find((e: any) => e.type === "error")?.message).toContain("cut off by the output limit");
  });

  it("手动 compact：被内容过滤中断的摘要不得覆盖原历史", async () => {
    const { service, mockRepo } = createTestService();
    const { sender, sentMessages } = createMockSender();
    const original = [
      {
        id: "m1",
        conversationId: "conv-1",
        role: "user",
        content: "Book the 9:40 flight, not the 8:15",
        createtime: 1,
      },
      { id: "m2", conversationId: "conv-1", role: "assistant", content: "Booked 9:40, ref QX7", createtime: 2 },
    ];
    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    await mockRepo.saveMessages("conv-1", original);
    mockRepo.saveMessages.mockClear();

    fetchSpy.mockResolvedValueOnce(
      makeSSEResponse([
        `data: {"choices":[{"delta":{"content":"<summary>The user first asked"},"finish_reason":null}]}\n\n`,
        `data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n`,
        `data: [DONE]\n\n`,
      ])
    );

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "", compact: true }, sender);

    expect(mockRepo.saveMessages).not.toHaveBeenCalled();
    const stored = await mockRepo.getMessages("conv-1");
    expect(stored.slice(0, 2).map((m: any) => m.content)).toEqual([
      "Book the 9:40 flight, not the 8:15",
      "Booked 9:40, ref QX7",
    ]);
    const events = sentMessages.map((m) => m.data);
    expect(events.some((e: any) => e.type === "compact_done")).toBe(false);
    expect(events.some((e: any) => e.type === "done")).toBe(false);
    expect(events.find((e: any) => e.type === "error")?.message).toContain("blocked by the provider's content filter");
  });

  it("自动 compact：usage 低于 80% 阈值不触发", async () => {
    const { service, mockRepo } = createTestService();
    const { sender } = createMockSender();

    mockRepo.listConversations.mockResolvedValue([BASE_CONV]);
    mockRepo.getMessages.mockResolvedValue([]);

    // inputTokens = 50000, contextWindow(gpt-4o) = 128000, 39% < 80%
    fetchSpy.mockResolvedValueOnce(
      makeSSEResponse([
        `data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n`,
        `data: {"usage":{"prompt_tokens":50000,"completion_tokens":5}}\n\n`,
      ])
    );

    await (service as any).handleConversationChat({ conversationId: "conv-1", message: "test" }, sender);

    // saveMessages 不应被调用（没有 compact）
    expect(mockRepo.saveMessages).not.toHaveBeenCalled();
    // fetch 只调用 1 次（正常 LLM 调用）
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
