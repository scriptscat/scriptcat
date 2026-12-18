import { describe, expect, it } from "vitest";
import { COMPACT_SYSTEM_PROMPT, extractSummary, buildCompactUserPrompt } from "./compact_prompt";

describe("COMPACT_SYSTEM_PROMPT", () => {
  it("要求忠实记录失败、歧义和更正历史", () => {
    expect(COMPACT_SYSTEM_PROMPT).toContain("**Fidelity requirement:**");
    expect(COMPACT_SYSTEM_PROMPT).toContain("If a step failed, record the failure");
    expect(COMPACT_SYSTEM_PROMPT).toContain("If a result was ambiguous, record the ambiguity");
    expect(COMPACT_SYSTEM_PROMPT).toContain("record both");
    expect(COMPACT_SYSTEM_PROMPT).toContain("Do not revise history");
  });
});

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
