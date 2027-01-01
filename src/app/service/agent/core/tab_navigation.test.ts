import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigateAndWait } from "./tab_navigation";

type Change = { status?: string; url?: string; discarded?: boolean };

describe("navigateAndWait 发起导航并等待新页面加载完成", () => {
  const listeners = new Set<(tabId: number, change: Change) => void>();
  const emit = (tabId: number, ...changes: Change[]) =>
    changes.forEach((change) => listeners.forEach((listener) => listener(tabId, change)));
  const tab = { id: 1 } as chrome.tabs.Tab;
  const original = chrome.tabs;
  const getTab = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    getTab.mockResolvedValue({ id: 1, status: "loading" });
    (chrome as any).tabs = {
      get: getTab,
      onUpdated: {
        addListener: (listener: () => void) => listeners.add(listener),
        removeListener: (listener: () => void) => listeners.delete(listener),
      },
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    (chrome as any).tabs = original;
  });

  // 事件顺序取自真实浏览器
  it.each<[string, Change[], Change[]]>([
    [
      "Firefox 普通导航，旧页面先完成",
      [{ status: "complete" }],
      [{ status: "loading" }, { status: "loading", url: "https://a.test/b" }, { status: "complete" }],
    ],
    ["Firefox 只改 hash，没有 loading", [{ status: "complete" }], [{ status: "complete", url: "https://a.test/a#x" }]],
    [
      "Firefox 恢复已丢弃的标签页，先补发旧页面的完成状态",
      [{ discarded: false }, { status: "complete", url: "https://a.test/a" }],
      [{ status: "loading" }, { status: "loading", url: "https://a.test/a" }, { status: "complete" }],
    ],
    ["Chrome 普通导航", [], [{ status: "loading", url: "https://a.test/b" }, { status: "complete" }]],
  ])("%s", async (_name, stale, changes) => {
    const done = vi.fn();
    const waiting = navigateAndWait(async () => tab, 30_000).then(done);
    await vi.advanceTimersByTimeAsync(0);
    emit(1, ...stale);
    emit(2, { status: "loading" }, { status: "complete" });
    emit(1, ...changes.slice(0, -1));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();

    emit(1, changes.at(-1)!);
    await waiting;
    expect(done).toHaveBeenCalledWith({ tabId: 1, loaded: true });
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("导航调用返回之前就已加载完成时不会错过", async () => {
    const result = await navigateAndWait(async () => {
      emit(1, { status: "loading" }, { status: "complete" });
      return tab;
    }, 30_000);
    expect(result).toEqual({ tabId: 1, loaded: true });
  });

  it("超时后返回未加载完成，并移除监听", async () => {
    const waiting = navigateAndWait(async () => tab, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await waiting).toEqual({ tabId: 1, loaded: false });
    expect(listeners.size).toBe(0);
  });

  it("没有任何事件但标签页已是完成状态时，超时后视为完成", async () => {
    getTab.mockResolvedValue({ id: 1, status: "complete" });
    const waiting = navigateAndWait(async () => tab, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await waiting).toEqual({ tabId: 1, loaded: true });
  });

  it("中止或导航失败时抛出错误，并移除监听", async () => {
    const controller = new AbortController();
    const aborted = expect(navigateAndWait(async () => tab, 30_000, controller.signal)).rejects.toThrow("Aborted");
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await aborted;
    await expect(navigateAndWait(() => Promise.reject(new Error("No tab")), 30_000)).rejects.toThrow("No tab");
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
