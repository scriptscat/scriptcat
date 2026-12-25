import { describe, expect, it } from "vitest";
import { keepVisible, summarizeSelection, toggleAllVisible } from "./selection";

const ids = (set: Set<string>) => [...set].sort();

describe("跨搜索累积的选择状态", () => {
  it("被筛掉的选中项计入 hiddenCount，且不影响「可见项已全选」的判断", () => {
    const selected = new Set(["a", "b", "x"]);
    expect(summarizeSelection(["a", "b"], selected)).toEqual({ allSelected: true, hiddenCount: 1 });
    expect(summarizeSelection(["a", "b", "c"], selected)).toEqual({ allSelected: false, hiddenCount: 1 });
  });

  it("选中数恰好等于可见数但并非同一批时，不算已全选", () => {
    expect(summarizeSelection(["a", "b"], new Set(["a", "x"])).allSelected).toBe(false);
  });

  it("列表为空时不算已全选", () => {
    expect(summarizeSelection([], new Set(["x"]))).toEqual({ allSelected: false, hiddenCount: 1 });
  });

  it("全选补上全部可见项，再次点击只取消可见项，看不见的选中项始终保留", () => {
    const all = toggleAllVisible(new Set(["a", "x"]), ["a", "b"]);
    expect(ids(all)).toEqual(["a", "b", "x"]);
    expect(ids(toggleAllVisible(all, ["a", "b"]))).toEqual(["x"]);
  });

  it("取消看不见的选中项后只留下可见的", () => {
    expect(ids(keepVisible(new Set(["a", "x"]), ["a", "b"]))).toEqual(["a"]);
  });
});
