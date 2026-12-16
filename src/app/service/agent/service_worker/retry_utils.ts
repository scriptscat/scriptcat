// provider 侧因上下文过长拒绝请求时的常见措辞（OpenAI/Anthropic 及兼容实现）。
// 本地的字节数估算是保守启发式，可能低估真实 token 数：估算认为"能放下"
// 而放行的请求仍可能被 provider 真正拒绝。没有逐 provider 精确计数的前提下，把这类错误
// 识别出来并归到与本地预判一致的 errorCode，是唯一可行的兜底恢复路径——至少能让调用方
// （UI/自动压缩）用同一套"上下文超限"处理逻辑响应，而不是当成不透明的 api_error。
const CONTEXT_LENGTH_ERROR_PATTERN =
  /context.{0,20}(length|window|too long|exceed)|exceed.{0,20}context|maximum context length|too many tokens|prompt is too long|input is too long/i;

const STRUCTURED_ERROR_CODES = new Set(["context_too_large", "persist_indeterminate", "tool_timeout"]);

// 将 Error 分类为 errorCode 字符串
export function classifyErrorCode(e: Error): string {
  // 受信任的内部错误码比错误文案更精确；未知值不能直接透传，避免把外部错误对象的任意字段
  // 当作对外协议错误码。
  const structuredErrorCode = (e as Error & { errorCode?: unknown }).errorCode;
  if (typeof structuredErrorCode === "string" && STRUCTURED_ERROR_CODES.has(structuredErrorCode)) {
    return structuredErrorCode;
  }
  const msg = e.message;
  if (CONTEXT_LENGTH_ERROR_PATTERN.test(msg)) return "context_too_large";
  if (/429/.test(msg)) return "rate_limit";
  if (/401|403/.test(msg)) return "auth";
  if (/timed out/.test(msg)) return "tool_timeout";
  return "api_error";
}
