import type { IncompleteReason } from "./types";

export const COMPACT_SYSTEM_PROMPT = `You are a conversation summarizer. Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions. This summary will replace the conversation history, enabling efficient task resumption in a new context window.`;

export function buildCompactUserPrompt(customInstruction?: string): string {
  let prompt = `Write a structured, concise, and actionable continuation summary of the conversation so far. First analyze the conversation in <analysis> tags, then write the summary in <summary> tags.

Include the following sections in your <summary>:

1. **Task Overview**
   - The user's core request and success criteria
   - Any clarifications or constraints they specified

2. **Current State**
   - What has been completed so far
   - Pages visited, data extracted, or actions performed (with URLs/selectors if relevant)
   - Key outputs or artifacts produced

3. **User Messages**
   - List ALL user messages that are not tool results, in order
   - **Mid-task corrections are highest priority** — if the user interrupted an ongoing operation with a correction (e.g. "stop", "do it differently", "that's wrong"), record these verbatim. These messages are the most commonly lost in long conversations and the most damaging to skip: a resumed agent will repeat the exact mistake that was already corrected.
   - Include preference changes, clarifications, and any instruction that overrides an earlier one

4. **Errors and Fixes**
   - All errors encountered and how they were resolved
   - User feedback on errors (especially "do it differently" instructions)
   - What approaches were tried that didn't work (and why)

5. **Important Discoveries**
   - Technical constraints or site-specific quirks uncovered
   - Decisions made and their rationale
   - Selectors, page structures, or API endpoints discovered that may be needed again

6. **Current Work**
   - Precisely what was being worked on immediately before this summary
   - Include specific details: which page, which step, what was the last action
   - If a sub-agent was running, what was its task and status

7. **Next Steps**
   - Specific actions needed to complete the task
   - Any blockers or open questions to resolve
   - Priority order if multiple steps remain
   - If there is a next step, describe exactly where you left off to prevent task drift

8. **Context to Preserve**
   - User preferences or style requirements
   - Domain-specific details that aren't obvious
   - Any promises or commitments made to the user

Be concise but complete — err on the side of including information that would prevent duplicate work or repeated mistakes.`;

  if (customInstruction) {
    prompt += `\n\nAdditional summarization instructions from the user: ${customInstruction}`;
  }

  return prompt;
}

/** 从 LLM 响应中提取 <summary> 标签内容，跳过 <analysis> 部分 */
export function extractSummary(content: string): string {
  const match = content.match(/<summary>([\s\S]*?)<\/summary>/);
  return match ? match[1].trim() : content.trim();
}

/** 摘要会覆盖整段历史，不完整或为空时必须抛错。 */
export function extractCompleteSummary(content: string, incompleteReason?: IncompleteReason): string {
  // 被过滤的回复可能缺任意一段，<summary> 闭合也不代表完整
  if (incompleteReason === "content_filter") {
    throw new Error("Compact summary was blocked by the provider's content filter; conversation history was kept");
  }
  // 先判断截断：额度全用在思考上时正文为空，报“空摘要”会掩盖真正原因
  if (incompleteReason === "output_limit" && !/<summary>[\s\S]*?<\/summary>/.test(content)) {
    throw new Error("Compact summary was cut off by the output limit; conversation history was kept");
  }
  const summary = extractSummary(content);
  if (!summary) {
    throw new Error("Compact summary was empty; conversation history was kept");
  }
  return summary;
}
