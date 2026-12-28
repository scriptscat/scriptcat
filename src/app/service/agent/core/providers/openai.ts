import type { ChatStreamEvent, ChatRequest, ContentBlock, IncompleteReason } from "../types";
import type { AgentModelConfig } from "../types";
import { isContentBlocks } from "../content_utils";
import {
  generateAttachmentId,
  convertTextBlock,
  convertFileBlock,
  imageBlockFallback,
  audioBlockFallback,
  readSSEStream,
} from "./content_utils";

// 将 ContentBlock[] 转换为 OpenAI content 数组格式
function convertContentBlocks(
  blocks: ContentBlock[],
  attachmentResolver?: (id: string) => string | null
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        result.push(convertTextBlock(block));
        break;
      case "image": {
        const data = attachmentResolver?.(block.attachmentId);
        if (data) {
          // OpenAI 格式：image_url
          result.push({ type: "image_url", image_url: { url: data } });
        } else {
          result.push(imageBlockFallback(block));
        }
        break;
      }
      case "file":
        result.push(convertFileBlock(block));
        break;
      case "audio": {
        // Audio capability is not modeled or admitted by attachment preflight. Keep the durable OPFS reference
        // as text instead of exposing an unreachable binary branch that request accounting cannot budget.
        result.push(audioBlockFallback(block));
        break;
      }
    }
  }
  return result;
}

// 构造 OpenAI 兼容格式的请求
export function buildOpenAIRequest(
  config: AgentModelConfig,
  request: ChatRequest,
  attachmentResolver?: (id: string) => string | null
): { url: string; init: RequestInit } {
  const baseUrl = config.apiBaseUrl || "https://api.openai.com/v1";
  const url = `${baseUrl}/chat/completions`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
  }

  const messages = request.messages.map((m) => {
    const msg: Record<string, unknown> = { role: m.role };
    // 处理 ContentBlock[] 格式的消息内容
    if (isContentBlocks(m.content)) {
      msg.content = convertContentBlocks(m.content, attachmentResolver);
    } else {
      msg.content = m.content;
    }
    if (m.toolCallId) {
      msg.tool_call_id = m.toolCallId;
    }
    // assistant 消息带 tool_calls 时，转换为 OpenAI 格式
    if (m.toolCalls && m.toolCalls.length > 0) {
      msg.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments },
      }));
    }
    return msg;
  });

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };

  // config.maxTokens > 0 而非直接 truthy 判断：负数在 JS 里是 truthy，会绕过校验原样发给 provider
  if (typeof config.maxTokens === "number" && Number.isFinite(config.maxTokens) && config.maxTokens > 0) {
    body.max_tokens = Math.floor(config.maxTokens);
  }

  // 添加工具定义
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  return {
    url,
    init: {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
  };
}

// 返回 input 末尾与 tag 前缀匹配的最长长度（用于跨 chunk 缓存被拆开的标签残片）
function longestTagPrefixSuffix(input: string, tag: string): number {
  const max = Math.min(input.length, tag.length - 1);
  for (let i = max; i > 0; i--) {
    if (input.endsWith(tag.slice(0, i))) {
      return i;
    }
  }
  return 0;
}

// 解析 OpenAI SSE 流，生成 ChatStreamEvent
export function parseOpenAIStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onEvent: (event: ChatStreamEvent) => void,
  signal: AbortSignal
): Promise<void> {
  // 记录最新的 usage 数据（某些 API 如 Grok 在每个 chunk 都带 usage，而非仅最后一个）
  let lastUsage:
    | { inputTokens: number; outputTokens: number; cacheCreationInputTokens?: number; cacheReadInputTokens?: number }
    | undefined;
  // 标记是否已通过 [DONE] 信号发出了 done 事件，避免 .then() 再次发出
  let doneSent = false;
  // 标记是否观察到过 provider 的完成标记（finish_reason 非空）。
  // reader EOF 但没有 [DONE] 时，只有见过 finish_reason 才能确认是"提前不发 [DONE] 的
  // 非标准 provider"；否则无法区分"网络中断"与"正常结束"，不应把截断的部分内容当作
  // 完整答案持久化。
  let sawFinishReason = false;
  // 内容不完整的原因，必须随 done 传给调用方
  let incompleteReason: IncompleteReason | undefined;

  // 跨 chunk 追踪 <think>...</think> 块状态（用于把思考混在 content 里的模型）
  let inThinkBlock = false;
  // 跨 chunk 保留可能属于标签前缀的残片（例如 chunk 末尾 "<th"，等待下一个 chunk 的 "ink>"）
  let thinkTagCarry = "";

  // 流结束时将未匹配到完整标签的残片原样输出，避免丢内容
  const flushThinkCarry = () => {
    if (thinkTagCarry.length > 0) {
      onEvent({
        type: inThinkBlock ? "thinking_delta" : "content_delta",
        delta: thinkTagCarry,
      });
      thinkTagCarry = "";
    }
  };

  return readSSEStream(
    reader,
    signal,
    (sseEvent) => {
      if (sseEvent.data === "[DONE]") {
        flushThinkCarry();
        doneSent = true;
        onEvent({ type: "done", usage: lastUsage, ...(incompleteReason ? { incompleteReason } : {}) });
        return true;
      }

      try {
        const json = JSON.parse(sseEvent.data);

        // 处理 API 错误响应
        if (json.error) {
          doneSent = true;
          onEvent({
            type: "error",
            message: json.error.message || JSON.stringify(json.error),
            usage: lastUsage,
          });
          return true;
        }

        const choice = json.choices?.[0];
        if (choice) {
          if (choice.finish_reason != null) {
            sawFinishReason = true;
            if (choice.finish_reason === "length") incompleteReason = "output_limit";
            else if (choice.finish_reason === "content_filter") incompleteReason = "content_filter";
          }
          const delta = choice.delta;
          if (delta) {
            // 思考过程增量（reasoning_content 兼容 deepseek / openai o-series）
            if (delta.reasoning_content) {
              onEvent({ type: "thinking_delta", delta: delta.reasoning_content });
            }

            // 内容增量（可能是字符串或数组，GPT-4o 图片生成时为数组）
            if (delta.content) {
              if (Array.isArray(delta.content)) {
                for (const part of delta.content) {
                  if (part.type === "text" && part.text) {
                    onEvent({ type: "content_delta", delta: part.text });
                  } else if (part.type === "image_url" && part.image_url?.url) {
                    // 模型生成的图片，通过 content_block_complete 事件传递 data URL
                    const dataUrl: string = part.image_url.url;
                    const mimeMatch = dataUrl.match(/^data:([^;]+);/);
                    const mimeType = mimeMatch ? mimeMatch[1] : "image/png";
                    const ext = mimeType.split("/")[1] || "png";
                    onEvent({
                      type: "content_block_complete",
                      block: {
                        type: "image",
                        attachmentId: generateAttachmentId(ext),
                        mimeType,
                        name: "generated-image",
                      },
                      data: dataUrl,
                    });
                  }
                }
              } else {
                // 处理 <think>...</think> 内联标签（reasoning 模型）
                // 思考内容路由为 thinking_delta，避免裸露标签出现在对话里
                // 标签可能被 SSE chunk 拆开（如 "<th" + "ink>"），用 carry 保留末尾可能的标签前缀
                let remaining: string = thinkTagCarry + delta.content;
                thinkTagCarry = "";

                while (remaining.length > 0) {
                  const tag = inThinkBlock ? "</think>" : "<think>";
                  const idx = remaining.indexOf(tag);
                  if (idx === -1) {
                    // 未找到完整标签，保留末尾可能匹配标签前缀的残片
                    const carryLen = longestTagPrefixSuffix(remaining, tag);
                    const emittable = remaining.slice(0, remaining.length - carryLen);
                    if (emittable.length > 0) {
                      onEvent({
                        type: inThinkBlock ? "thinking_delta" : "content_delta",
                        delta: emittable,
                      });
                    }
                    thinkTagCarry = remaining.slice(remaining.length - carryLen);
                    remaining = "";
                  } else {
                    // 找到标签：标签前的部分按当前状态输出，之后切换状态
                    if (idx > 0) {
                      onEvent({
                        type: inThinkBlock ? "thinking_delta" : "content_delta",
                        delta: remaining.slice(0, idx),
                      });
                    }
                    inThinkBlock = !inThinkBlock;
                    remaining = remaining.slice(idx + tag.length);
                  }
                }
              }
            }

            // 工具调用
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                // OpenAI 约定：第一个 chunk 带 id + function.name，后续 chunk 只带 index + function.arguments
                if (tc.function?.name) {
                  onEvent({
                    type: "tool_call_start",
                    toolCall: {
                      id: tc.id || `tc_${Date.now()}_${tc.index ?? 0}`,
                      name: tc.function.name,
                      arguments: "", // 永远空启动，避免首 chunk 的 "{}" 作为 prefix 污染
                    },
                  });
                }
                // 首 chunk 带 arguments 也作为 delta 处理（不 else if！）
                if (tc.function?.arguments !== undefined && tc.function.arguments !== "") {
                  onEvent({
                    type: "tool_call_delta",
                    id: tc.id || "", // 后续 chunk 大概率无 id，这里只保留接口兼容
                    index: tc.index, // 用于匹配的字段
                    delta: tc.function.arguments,
                  });
                }
              }
            }
          }
        }

        // 记录 usage（不作为结束信号，兼容每个 chunk 都带 usage 的 API）
        if (json.usage) {
          const cachedTokens = json.usage.prompt_tokens_details?.cached_tokens;
          lastUsage = {
            inputTokens: json.usage.prompt_tokens || 0,
            outputTokens: json.usage.completion_tokens || 0,
            ...(cachedTokens ? { cacheReadInputTokens: cachedTokens } : {}),
          };
        }
      } catch {
        // 解析失败忽略
      }
      return false;
    },
    (message) => {
      doneSent = true;
      onEvent({ type: "error", message, usage: lastUsage });
    }
  )
    .then(() => {
      // 流正常结束但没收到 [DONE]。只有见过 finish_reason（某些 API 提前不发 [DONE] 但仍会
      // 标出完成原因）才能确认这是真正的完整回答；否则无法与网络中断区分，按未预期断连报错，
      // 不能把可能截断的部分内容当作成功答案持久化
      if (!signal.aborted && !doneSent) {
        flushThinkCarry();
        if (sawFinishReason) {
          onEvent({ type: "done", usage: lastUsage, ...(incompleteReason ? { incompleteReason } : {}) });
        } else {
          onEvent({ type: "error", message: "Stream ended unexpectedly without a finish reason", usage: lastUsage });
        }
      }
    })
    .catch((error) => {
      // readSSEStream 只在 abort 时才 reject（见 content_utils.ts）；把已知的部分 usage
      // （如某些 provider 每个 chunk 都带 usage）带在 abort 错误上，避免取消时把这部分
      // 已经产生的花费从终态 usage 里丢掉
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { usage: lastUsage });
    });
}

// ---- LLMProvider 接口适配 ----

import type { LLMProvider } from "./types";

/** OpenAI 兼容格式的 Provider 实现（注册在 providers/index.ts） */
export const openaiProvider: LLMProvider = {
  name: "openai",
  buildRequest: (input) => buildOpenAIRequest(input.model, input.request, input.resolver),
  parseStream: (reader, onEvent, signal) => parseOpenAIStream(reader, onEvent, signal),
};
