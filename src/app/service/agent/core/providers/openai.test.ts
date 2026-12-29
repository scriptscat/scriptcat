import { describe, it, expect } from "vitest";
import { buildOpenAIRequest, parseOpenAIStream } from "./openai";
import type { AgentModelConfig } from "../types";
import type { ChatRequest, ChatStreamEvent } from "../types";

const config: AgentModelConfig = {
  id: "test",
  name: "Test",
  provider: "openai",
  apiBaseUrl: "https://api.openai.com/v1",
  apiKey: "sk-test",
  model: "gpt-4o",
};

describe("buildOpenAIRequest", () => {
  it("无 apiKey 时不包含 Authorization 头", () => {
    const noKeyConfig = { ...config, apiKey: "" };
    const { init } = buildOpenAIRequest(noKeyConfig, {
      conversationId: "c1",
      modelId: "test",
      messages: [{ role: "user", content: "hi" }],
    });
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBeUndefined();
  });

  it("自定义 apiBaseUrl 时使用自定义 URL", () => {
    const customConfig = { ...config, apiBaseUrl: "https://my-proxy.com/api" };
    const { url } = buildOpenAIRequest(customConfig, {
      conversationId: "c1",
      modelId: "test",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(url).toBe("https://my-proxy.com/api/chat/completions");
  });

  it("apiBaseUrl 为空时使用默认 URL", () => {
    const noBaseConfig = { ...config, apiBaseUrl: "" };
    const { url } = buildOpenAIRequest(noBaseConfig, {
      conversationId: "c1",
      modelId: "test",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("assistant 消息带 toolCalls 时应转换为 OpenAI 格式", () => {
    const request: ChatRequest = {
      conversationId: "c1",
      modelId: "test",
      messages: [
        { role: "user", content: "天气" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"北京"}' }],
        },
        { role: "tool", content: '{"temp":25}', toolCallId: "call_1" },
      ],
    };

    const { init } = buildOpenAIRequest(config, request);
    const body = JSON.parse(init.body as string);

    // assistant 消息应包含 tool_calls
    const assistantMsg = body.messages[1];
    expect(assistantMsg.tool_calls).toHaveLength(1);
    expect(assistantMsg.tool_calls[0].type).toBe("function");
    expect(assistantMsg.tool_calls[0].function.name).toBe("get_weather");
    expect(assistantMsg.tool_calls[0].function.arguments).toBe('{"city":"北京"}');

    // tool 消息应包含 tool_call_id
    const toolMsg = body.messages[2];
    expect(toolMsg.role).toBe("tool");
    expect(toolMsg.tool_call_id).toBe("call_1");
  });

  it("无 tools 时不包含 tools 字段", () => {
    const { init } = buildOpenAIRequest(config, {
      conversationId: "c1",
      modelId: "test",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = JSON.parse(init.body as string);
    expect(body.tools).toBeUndefined();
  });

  it("应设置 stream 和 stream_options", () => {
    const { init } = buildOpenAIRequest(config, {
      conversationId: "c1",
      modelId: "test",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = JSON.parse(init.body as string);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("未建模音频能力时应稳定使用 OPFS 文本引用而不内联二进制", () => {
    const { init } = buildOpenAIRequest(
      config,
      {
        conversationId: "c1",
        modelId: "test",
        messages: [
          {
            role: "user",
            content: [{ type: "audio", attachmentId: "shared.wav", mimeType: "audio/wav", name: "sample.wav" }],
          },
        ],
      },
      () => "data:audio/wav;base64,AAAA"
    );

    const body = JSON.parse(init.body as string);
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "[Audio: sample.wav, OPFS path: uploads/shared.wav]" },
    ]);
  });
});

// 辅助函数：创建 mock ReadableStreamDefaultReader
function createMockReader(chunks: string[]): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    read: async () => {
      if (index < chunks.length) {
        return { done: false, value: encoder.encode(chunks[index++]) };
      }
      return { done: true, value: undefined } as any;
    },
    cancel: async () => {},
    closed: Promise.resolve(undefined),
    releaseLock: () => {},
  };
}

describe("parseOpenAIStream", () => {
  it("应正确解析 content_delta 事件", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" World"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: "content_delta", delta: "Hello" });
    expect(events[1]).toEqual({ type: "content_delta", delta: " World" });
    expect(events[2]).toEqual({ type: "done" });
  });

  it("finish_reason=length 时应在 done 事件标记 output_limit", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"<analysis>partial"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events.at(-1)).toEqual({ type: "done", incompleteReason: "output_limit" });
  });

  it("finish_reason=content_filter 时应在 done 事件标记 content_filter", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"<summary>partial"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events.at(-1)).toEqual({ type: "done", incompleteReason: "content_filter" });
  });

  it("没有 [DONE] 且 finish_reason=length 时也应在 done 事件标记 output_limit", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"<analysis>partial"},"finish_reason":"length"}]}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events.at(-1)).toEqual({ type: "done", incompleteReason: "output_limit" });
  });

  it("应正确解析 tool_call_start 和 tool_call_delta", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"get_weather","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\\"city\\""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":":\\"北京\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events[0].type).toBe("tool_call_start");
    if (events[0].type === "tool_call_start") {
      expect(events[0].toolCall.name).toBe("get_weather");
      expect(events[0].toolCall.id).toBe("call_1");
    }
    expect(events[1].type).toBe("tool_call_delta");
    expect(events[2].type).toBe("tool_call_delta");
  });

  it("应正确处理 usage 信息", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(2);
    expect(events[1].type).toBe("done");
    if (events[1].type === "done") {
      expect(events[1].usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    }
  });

  it("应正确处理含 cached_tokens 的 usage 信息", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
      'data: {"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":80}}}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(2);
    expect(events[1].type).toBe("done");
    if (events[1].type === "done") {
      expect(events[1].usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80 });
    }
  });

  it("应正确处理 API 错误响应", async () => {
    const reader = createMockReader(['data: {"error":{"message":"Rate limit exceeded"}}\n\n']);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("error");
    if (events[0].type === "error") {
      expect(events[0].message).toBe("Rate limit exceeded");
    }
  });

  it("已知 usage 后收到 API 错误帧时应把用量保留在终态事件", async () => {
    const reader = createMockReader([
      'data: {"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n',
      'data: {"error":{"message":"Rate limit exceeded"}}\n\n',
    ]);
    const events: ChatStreamEvent[] = [];

    await parseOpenAIStream(reader, (event) => events.push(event), new AbortController().signal);

    expect(events.at(-1)).toMatchObject({
      type: "error",
      usage: { inputTokens: 12, outputTokens: 4 },
    });
  });

  it("应忽略无 choices 的事件", async () => {
    const reader = createMockReader([
      'data: {"id":"chatcmpl-xxx","object":"chat.completion.chunk"}\n\n',
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "content_delta", delta: "ok" });
  });

  it("应忽略无法解析的 JSON", async () => {
    const reader = createMockReader([
      "data: {invalid json\n\n",
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "content_delta", delta: "ok" });
  });

  it("signal 已中止时应停止读取并 reject，而不是静默 resolve（否则外层 callLLM 永远挂起）", async () => {
    const controller = new AbortController();
    controller.abort();

    const reader = createMockReader(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n']);

    const events: ChatStreamEvent[] = [];
    await expect(parseOpenAIStream(reader, (e) => events.push(e), controller.signal)).rejects.toThrow("Aborted");

    expect(events).toHaveLength(0);
  });

  it("abort 前已经收到过 usage chunk 时，reject 的错误应携带这部分已知 usage", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    let index = 0;
    const chunks = [
      'data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n',
    ];
    const reader = {
      read: async () => {
        if (index < chunks.length) {
          return { done: false, value: encoder.encode(chunks[index++]) };
        }
        // 第一个带 usage 的 chunk 读取完毕后才 abort，模拟"取消发生在已经拿到部分 usage 之后"
        controller.abort();
        throw new Error("Aborted");
      },
      cancel: async () => {},
      closed: Promise.resolve(undefined),
      releaseLock: () => {},
    } as any;

    const events: ChatStreamEvent[] = [];
    await expect(parseOpenAIStream(reader, (e) => events.push(e), controller.signal)).rejects.toMatchObject({
      message: "Aborted",
      usage: { inputTokens: 10, outputTokens: 3 },
    });
  });

  it("读取错误时应发送 error 事件", async () => {
    const reader = {
      read: async () => {
        throw new Error("Network error");
      },
      cancel: async () => {},
      closed: Promise.resolve(undefined),
      releaseLock: () => {},
    } as any;

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("error");
    if (events[0].type === "error") {
      expect(events[0].message).toBe("Network error");
    }
  });

  it("读取错误但 signal 已中止时应 reject 而不是发送 error 事件", async () => {
    const controller = new AbortController();
    const reader = {
      read: async () => {
        controller.abort();
        throw new Error("Aborted");
      },
      cancel: async () => {},
      closed: Promise.resolve(undefined),
      releaseLock: () => {},
    } as any;

    const events: ChatStreamEvent[] = [];
    await expect(parseOpenAIStream(reader, (e) => events.push(e), controller.signal)).rejects.toThrow("Aborted");

    expect(events).toHaveLength(0);
  });

  it("应正确解析 reasoning_content 为 thinking_delta 事件", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":"让我思考"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"一下这个问题"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"这是答案"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(4);
    expect(events[0]).toEqual({ type: "thinking_delta", delta: "让我思考" });
    expect(events[1]).toEqual({ type: "thinking_delta", delta: "一下这个问题" });
    expect(events[2]).toEqual({ type: "content_delta", delta: "这是答案" });
    expect(events[3]).toEqual({ type: "done" });
  });

  it("reasoning_content 和 content 同时存在时应同时发出两个事件", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"reasoning_content":"思考中","content":"回答"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: "thinking_delta", delta: "思考中" });
    expect(events[1]).toEqual({ type: "content_delta", delta: "回答" });
  });

  it("最后一个 chunk 同时包含 usage 和 choices 时应先处理 choices 再处理 usage", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"search","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\\"q\\":\\"test\\"}"}}]}}]}\n\n',
      // 最后一个 chunk 同时包含 choices（finish_reason）和 usage
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    // tool_call_start, tool_call_delta, done(with usage)
    expect(events).toHaveLength(3);
    expect(events[0].type).toBe("tool_call_start");
    expect(events[1].type).toBe("tool_call_delta");
    expect(events[2].type).toBe("done");
    if (events[2].type === "done") {
      expect(events[2].usage).toEqual({ inputTokens: 100, outputTokens: 20 });
    }
  });

  it("最后一个 chunk 同时包含 usage 和 tool_call 增量时不应丢失 tool_call 数据", async () => {
    // 模拟实际场景：最后一个 chunk 携带 tool_call arguments 增量 + usage
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"dom_read_page","arguments":"{\\"tabId\\":123"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":",\\"mode\\":\\"summary\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40010,"completion_tokens":154}}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(4);
    expect(events[0].type).toBe("tool_call_start");
    if (events[0].type === "tool_call_start") {
      expect(events[0].toolCall.name).toBe("dom_read_page");
      // 新行为：start 事件的 args 永远为空，首 chunk 的 args 通过 delta 发出
      expect(events[0].toolCall.arguments).toBe("");
    }
    expect(events[1].type).toBe("tool_call_delta");
    if (events[1].type === "tool_call_delta") {
      expect(events[1].delta).toBe('{"tabId":123'); // 故意的 — 模拟 streaming 还没收完的状态
    }
    // 关键：最后的 tool_call_delta 不应被 usage 检查吞掉
    expect(events[2].type).toBe("tool_call_delta");
    if (events[2].type === "tool_call_delta") {
      expect(events[2].delta).toBe(',"mode":"summary"}');
    }
    expect(events[3].type).toBe("done");
    if (events[3].type === "done") {
      expect(events[3].usage).toEqual({ inputTokens: 40010, outputTokens: 154 });
    }
  });

  it("每个 chunk 都带 usage 时不应提前终止流（Grok 兼容）", async () => {
    // Grok API 在每个 chunk 都附带 usage，不应被当作结束信号
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"很"},"finish_reason":null,"index":0}],"usage":{"prompt_tokens":100,"completion_tokens":1}}\n\n',
      'data: {"choices":[{"delta":{"content":"抱"},"finish_reason":null,"index":0}],"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\n',
      'data: {"choices":[{"delta":{"content":"歉"},"finish_reason":null,"index":0}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    // 应收到 3 个 content_delta + 1 个 done（带最终 usage）
    expect(events).toHaveLength(4);
    expect(events[0]).toEqual({ type: "content_delta", delta: "很" });
    expect(events[1]).toEqual({ type: "content_delta", delta: "抱" });
    expect(events[2]).toEqual({ type: "content_delta", delta: "歉" });
    expect(events[3].type).toBe("done");
    if (events[3].type === "done") {
      expect(events[3].usage).toEqual({ inputTokens: 100, outputTokens: 3 });
    }
  });

  it("每个 chunk 都带 usage 且无 [DONE] 时应在流结束时发出 done", async () => {
    // 某些 API 在所有 chunk 带 usage 但不发 [DONE]
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}],"usage":{"prompt_tokens":50,"completion_tokens":1}}\n\n',
      'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":null}],"usage":{"prompt_tokens":50,"completion_tokens":2}}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":2}}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: "content_delta", delta: "你好" });
    expect(events[1]).toEqual({ type: "content_delta", delta: "世界" });
    expect(events[2].type).toBe("done");
    if (events[2].type === "done") {
      expect(events[2].usage).toEqual({ inputTokens: 50, outputTokens: 2 });
    }
  });

  it("EOF 前从未见过 finish_reason 时不应当作成功完成——网络中断和正常结束无法区分", async () => {
    // 只有内容 delta，没有任何 chunk 带 finish_reason，也没有 [DONE]：模拟网络中断
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"部分"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"回答"}}]}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(3);
    expect(events[2].type).toBe("error");
  });

  it("应解析单个 chunk 内的 <think>...</think> 标签", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"before<think>reasoning</think>after"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toEqual([
      { type: "content_delta", delta: "before" },
      { type: "thinking_delta", delta: "reasoning" },
      { type: "content_delta", delta: "after" },
      { type: "done" },
    ]);
  });

  it("应处理 <think> 标签被 SSE chunk 拆开的情况", async () => {
    // 标签跨 chunk：chunk1 以 "<th" 结尾，chunk2 以 "ink>" 开头
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"before<th"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ink>thought</think>after"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    // 拼接所有 content_delta 与 thinking_delta 以验证内容未泄露标签片段
    const contentParts = events.filter((e) => e.type === "content_delta").map((e: any) => e.delta);
    const thinkingParts = events.filter((e) => e.type === "thinking_delta").map((e: any) => e.delta);
    expect(contentParts.join("")).toBe("beforeafter");
    expect(thinkingParts.join("")).toBe("thought");
  });

  it("应处理 </think> 标签被 SSE chunk 拆开的情况", async () => {
    // 结束标签跨 chunk：chunk1 末尾是 "</thi"，chunk2 开头是 "nk>"
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"content":"<think>thinking</thi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"nk>normal"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    const contentParts = events.filter((e) => e.type === "content_delta").map((e: any) => e.delta);
    const thinkingParts = events.filter((e) => e.type === "thinking_delta").map((e: any) => e.delta);
    expect(contentParts.join("")).toBe("normal");
    expect(thinkingParts.join("")).toBe("thinking");
  });

  it("应处理 <think> 标签逐字符跨 chunk 到达", async () => {
    // 每个字符独立到达，模拟 token 级别拆分
    const chunks = "before<think>reasoning</think>after"
      .split("")
      .map((ch) => `data: {"choices":[{"delta":{"content":${JSON.stringify(ch)}}}]}\n\n`);
    chunks.push("data: [DONE]\n\n");
    const reader = createMockReader(chunks);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    const contentParts = events.filter((e) => e.type === "content_delta").map((e: any) => e.delta);
    const thinkingParts = events.filter((e) => e.type === "thinking_delta").map((e: any) => e.delta);
    expect(contentParts.join("")).toBe("beforeafter");
    expect(thinkingParts.join("")).toBe("reasoning");
  });

  it("流结束时仍停留在标签残片则原样作为 content 输出", async () => {
    // 看起来像 <think> 的残片，但后续再也没有到达 -> 按内容输出
    const reader = createMockReader(['data: {"choices":[{"delta":{"content":"hello <th"}}]}\n\n', "data: [DONE]\n\n"]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    const contentParts = events.filter((e) => e.type === "content_delta").map((e: any) => e.delta);
    expect(contentParts.join("")).toBe("hello <th");
  });

  it("reasoning_content 后跟 tool_calls 应都正确解析", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":"分析页面"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"结构"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"dom_read_page","arguments":"{\\"selector\\":\\".item\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":500,"completion_tokens":50}}\n\n',
    ]);

    const events: ChatStreamEvent[] = [];
    const controller = new AbortController();

    await parseOpenAIStream(reader, (e) => events.push(e), controller.signal);

    expect(events).toHaveLength(5);
    expect(events[0]).toEqual({ type: "thinking_delta", delta: "分析页面" });
    expect(events[1]).toEqual({ type: "thinking_delta", delta: "结构" });
    expect(events[2].type).toBe("tool_call_start");
    if (events[2].type === "tool_call_start") {
      expect(events[2].toolCall.name).toBe("dom_read_page");
      expect(events[2].toolCall.arguments).toBe("");
    }
    expect(events[3].type).toBe("tool_call_delta");
    if (events[3].type === "tool_call_delta") {
      expect(events[3].delta).toBe('{"selector":".item"}');
    }
    expect(events[4].type).toBe("done");
    if (events[4].type === "done") {
      expect(events[4].usage).toEqual({ inputTokens: 500, outputTokens: 50 });
    }
  });

  it("首 chunk 同时带 name 和 arguments 时：start 事件 args 为空，首 chunk args 作为 delta 发出", async () => {
    const reader = createMockReader([
      // gateway / 某些 model 会先发一个 arguments="{}" 占位再送真正 JSON
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","function":{"name":"agent","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"description\\":\\"r\\""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":",\\"prompt\\":\\"do\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const events: ChatStreamEvent[] = [];
    await parseOpenAIStream(reader, (e) => events.push(e), new AbortController().signal);

    expect(events[0].type).toBe("tool_call_start");
    if (events[0].type === "tool_call_start") {
      // 关键断言：start 事件里的 args 必须为空，不能是 "{}"（避免前缀污染）
      expect(events[0].toolCall.arguments).toBe("");
      expect(events[0].toolCall.name).toBe("agent");
    }
    // 首 chunk 的 "{}" 作为第一段 delta 原样透传（模型问题：整体非合法 JSON，但解析器不吞字符）
    const deltas = events.filter((e) => e.type === "tool_call_delta");
    expect(deltas).toHaveLength(3);
    expect(deltas[0].type === "tool_call_delta" && deltas[0].delta).toBe("{}");
    expect(deltas[1].type === "tool_call_delta" && deltas[1].delta).toBe('{"description":"r"');
    expect(deltas[2].type === "tool_call_delta" && deltas[2].delta).toBe(',"prompt":"do"}');
  });

  it("并发多个 tool_call（不同 index）arguments 不应互相串扰", async () => {
    const reader = createMockReader([
      // 两个 tool 同时开始
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"f1","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","function":{"name":"f2","arguments":""}}]}}]}\n\n',
      // 然后交错发 arguments delta（只带 index，不带 id）
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\\"y\\":2}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const events: ChatStreamEvent[] = [];
    await parseOpenAIStream(reader, (e) => events.push(e), new AbortController().signal);
    // 基础断言：两个 start + 两个 delta + done
    const starts = events.filter((e) => e.type === "tool_call_start");
    expect(starts).toHaveLength(2);
    // （完整的 index 匹配需要 ChatStreamEvent 增加 index 字段，这里先确保 parser 不丢 event）
  });

  it("并行 tool_call 按 index 正确分派 arguments", async () => {
    const reader = createMockReader([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"f1","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","function":{"name":"f2","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\\"y\\":2}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const events: ChatStreamEvent[] = [];
    await parseOpenAIStream(reader, (e) => events.push(e), new AbortController().signal);

    const deltas = events.filter((e) => e.type === "tool_call_delta");
    expect(deltas).toHaveLength(2);
    // 第一个 delta 对应 index=1（因为到达顺序）
    expect((deltas[0] as any).index).toBe(1);
    expect((deltas[0] as any).delta).toBe('{"y":2}');
    expect((deltas[1] as any).index).toBe(0);
    expect((deltas[1] as any).delta).toBe('{"x":1}');
  });
});
