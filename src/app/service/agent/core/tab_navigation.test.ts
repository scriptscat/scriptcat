import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigateAndWait } from "./tab_navigation";

const URL_A = "https://a.test/a";
const URL_B = "https://a.test/b";

// 按浏览器中的先后记录：开始导航、导航出错、标签页状态（变化内容，当时的网址）
type Event =
  | ["navigate", string]
  | ["error", string]
  | ["updated", { status?: string; url?: string; discarded?: boolean }, string];

describe("navigateAndWait 发起导航并等待新页面加载完成", () => {
  const createEvent = () => {
    const listeners = new Set<(...args: any[]) => unknown>();
    return {
      listeners,
      addListener: (listener: () => void) => listeners.add(listener),
      removeListener: (listener: () => void) => listeners.delete(listener),
      emit: (...args: unknown[]) => Promise.all([...listeners].map((listener) => listener(...args))),
    };
  };
  const onUpdated = createEvent();
  const onBeforeNavigate = createEvent();
  const onErrorOccurred = createEvent();
  const listenerCount = () =>
    onUpdated.listeners.size + onBeforeNavigate.listeners.size + onErrorOccurred.listeners.size;
  const emit = async (tabId: number, ...events: Event[]) => {
    for (const [type, value, tabUrl] of events) {
      if (type === "updated") await onUpdated.emit(tabId, value, { id: tabId, url: tabUrl });
      else await (type === "navigate" ? onBeforeNavigate : onErrorOccurred).emit({ tabId, frameId: 0, url: value });
    }
  };

  const tab = { id: 1 } as chrome.tabs.Tab;
  const original = { tabs: chrome.tabs, webNavigation: chrome.webNavigation };
  const getTab = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    getTab.mockResolvedValue({ id: 1, status: "loading" });
    Object.assign(chrome, { tabs: { get: getTab, onUpdated }, webNavigation: { onBeforeNavigate, onErrorOccurred } });
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const event of [onUpdated, onBeforeNavigate, onErrorOccurred]) event.listeners.clear();
    Object.assign(chrome, original);
  });

  // 事件顺序录自 Firefox 159 与 Chrome 157；最后一个事件才代表新页面加载完成
  it.each<[string, string, Event[]]>([
    [
      "Firefox 中旧页面的 loading 与 complete 都在发起导航之后才送达",
      URL_B,
      [
        ["navigate", URL_A],
        ["updated", { status: "loading" }, "about:blank"],
        ["error", URL_A],
        ["updated", { status: "complete" }, "about:blank"],
        ["navigate", URL_B],
        ["updated", { status: "loading" }, "about:blank"],
        ["updated", { status: "loading", url: URL_B }, URL_B],
        ["updated", { status: "complete" }, URL_B],
      ],
    ],
    [
      "Chrome 中旧页面在新导航开始后才提交",
      URL_B,
      [
        ["navigate", URL_B],
        ["updated", { status: "loading", url: URL_A }, URL_A],
        ["updated", { status: "loading", url: URL_B }, URL_B],
        ["updated", { status: "complete" }, URL_B],
      ],
    ],
    [
      "重定向到其他网址",
      URL_A,
      [
        ["navigate", URL_A],
        ["updated", { status: "loading", url: URL_B }, URL_B],
        ["updated", { status: "complete" }, URL_B],
      ],
    ],
    [
      "浏览器升级到 https 并去除跟踪参数",
      "http://a.test/b?fbclid=1",
      [
        ["navigate", URL_B],
        ["updated", { status: "complete" }, URL_B],
      ],
    ],
    [
      "只改 hash 时没有开始导航的事件",
      `${URL_A}#x`,
      [
        ["updated", { status: "complete" }, URL_A],
        ["updated", { status: "complete", url: `${URL_A}#x` }, `${URL_A}#x`],
      ],
    ],
    [
      "Firefox 恢复已丢弃的标签页，先为旧页面补发 complete",
      URL_A,
      [
        ["updated", { discarded: false }, "about:blank"],
        ["updated", { status: "complete", url: URL_A }, URL_A],
        ["navigate", URL_A],
        ["updated", { status: "loading" }, URL_A],
        ["error", URL_A],
        ["navigate", URL_A],
        ["updated", { status: "loading", url: URL_A }, URL_A],
        ["updated", { status: "complete" }, URL_A],
      ],
    ],
  ])("%s", async (_name, url, events) => {
    const done = vi.fn();
    const waiting = navigateAndWait(url, async () => tab, 30_000).then(done);
    await vi.advanceTimersByTimeAsync(0);
    await emit(2, ["navigate", url], ["updated", { status: "complete" }, url]);
    await emit(1, ...events.slice(0, -1));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();

    await emit(1, events.at(-1)!);
    await waiting;
    expect(done).toHaveBeenCalledWith({ tabId: 1, loaded: true });
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Chrome 中返回 204 或触发下载时只有出错事件，标签页停在原页面，不必等到超时", async () => {
    const waiting = navigateAndWait(URL_B, async () => tab, 30_000);
    await vi.advanceTimersByTimeAsync(0);
    await emit(1, ["navigate", URL_B]);
    getTab.mockResolvedValue({ id: 1, status: "complete" });
    await emit(1, ["error", URL_B]);

    expect(await waiting).toEqual({ tabId: 1, loaded: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  const load: Event[] = [
    ["navigate", URL_B],
    ["updated", { status: "complete" }, URL_B],
  ];

  it("导航调用返回之前就已加载完成时不会错过", async () => {
    const navigate = async () => {
      await emit(1, ...load);
      return tab;
    };
    expect(await navigateAndWait(URL_B, navigate, 30_000)).toEqual({ tabId: 1, loaded: true });
  });

  it.each([
    ["仍在加载", "loading", false],
    ["已是完成状态", "complete", true],
  ])("到超时也没有收到事件时，以标签页当时的状态为准（%s）", async (_name, status, loaded) => {
    getTab.mockResolvedValue({ id: 1, status });
    const waiting = navigateAndWait(URL_B, async () => tab, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await waiting).toEqual({ tabId: 1, loaded });
    expect(listenerCount()).toBe(0);
  });

  it.each([
    ["导航调用返回之前就已中止", true],
    ["加载完成后、返回结果前中止", false],
  ])("%s时抛出错误，即使页面已加载完成", async (_name, early) => {
    const controller = new AbortController();
    const navigate = async () => {
      if (early) controller.abort();
      await emit(1, ...load);
      if (!early) queueMicrotask(() => controller.abort());
      return tab;
    };
    await expect(navigateAndWait(URL_B, navigate, 30_000, controller.signal)).rejects.toThrow("Aborted");
    expect(listenerCount()).toBe(0);
  });

  it("等待期间中止或导航失败时抛出错误，并移除监听", async () => {
    const controller = new AbortController();
    const aborted = expect(navigateAndWait(URL_B, async () => tab, 30_000, controller.signal)).rejects.toThrow(
      "Aborted"
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await aborted;
    await expect(navigateAndWait(URL_B, () => Promise.reject(new Error("No tab")), 30_000)).rejects.toThrow("No tab");
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
