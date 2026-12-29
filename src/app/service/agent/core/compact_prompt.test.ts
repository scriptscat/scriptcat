import { describe, expect, it } from "vitest";
import { extractCompleteSummary, extractSummary, buildCompactUserPrompt } from "./compact_prompt";

describe("extractSummary", () => {
  it("extracts content from <summary> tags", () => {
    const response = `<summary>
1. **Task Overview**: Build a feature
2. **Current State**: Used React
</summary>`;
    const result = extractSummary(response);
    expect(result).toBe("1. **Task Overview**: Build a feature\n2. **Current State**: Used React");
  });

  it("returns full content when no <summary> tag found", () => {
    const response = "Just a plain summary without tags";
    expect(extractSummary(response)).toBe("Just a plain summary without tags");
  });

  it("handles empty <summary> tags", () => {
    expect(extractSummary("<summary></summary>")).toBe("");
  });
});

describe("extractCompleteSummary", () => {
  it("accepts a closed <summary> even when the provider hit its output limit", () => {
    expect(extractCompleteSummary("<analysis>ok</analysis><summary>完整摘要</summary>", "output_limit")).toBe(
      "完整摘要"
    );
  });

  it("rejects a truncated response without a closed <summary>", () => {
    expect(() => extractCompleteSummary("<analysis>The user first asked", "output_limit")).toThrow(
      "Compact summary was cut off by the output limit; conversation history was kept"
    );
  });

  it("reports the output limit when a truncated response has no text at all", () => {
    expect(() => extractCompleteSummary("", "output_limit")).toThrow(
      "Compact summary was cut off by the output limit; conversation history was kept"
    );
  });

  it("rejects a filtered response even when <summary> is closed", () => {
    expect(() => extractCompleteSummary("<summary>完整摘要</summary>", "content_filter")).toThrow(
      "Compact summary was blocked by the provider's content filter; conversation history was kept"
    );
  });

  it("rejects an empty summary", () => {
    expect(() => extractCompleteSummary("<summary></summary>")).toThrow(
      "Compact summary was empty; conversation history was kept"
    );
  });

  it("keeps accepting untagged non-empty content when the response was not truncated", () => {
    expect(extractCompleteSummary("Plain summary")).toBe("Plain summary");
  });
});

describe("buildCompactUserPrompt", () => {
  it("builds prompt without custom instruction", () => {
    const prompt = buildCompactUserPrompt();
    expect(prompt).toContain("continuation summary");
    expect(prompt).toContain("<summary>");
    expect(prompt).toContain("<analysis>");
    expect(prompt).not.toContain("Additional summarization instructions");
  });

  it("appends custom instruction when provided", () => {
    const prompt = buildCompactUserPrompt("只保留代码相关内容");
    expect(prompt).toContain("Additional summarization instructions from the user: 只保留代码相关内容");
  });
});
