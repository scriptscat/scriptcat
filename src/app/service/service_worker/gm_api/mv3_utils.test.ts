import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChromiumHeaderMarkerLinker,
  FirefoxWebRequestLinker,
  exactUrlFilter,
  normalizeBackgroundRequestUrl,
} from "./mv3_utils";
import { scXhrRequests } from "./gm_xhr";
import { FetchXHR } from "@App/pkg/utils/xhr/fetch_xhr";

describe("GM XHR request linker", () => {
  it("keep query strings when normalizing Firefox background request URLs", () => {
    expect(normalizeBackgroundRequestUrl("https://test-example.com/api/search")).toBe(
      "https://test-example.com/api/search"
    );
    expect(normalizeBackgroundRequestUrl("https://user:@example.com/api/search")).toBe(
      "https://example.com/api/search"
    );
    expect(normalizeBackgroundRequestUrl("https://user:pass@example.com/api/search")).toBe(
      "https://example.com/api/search"
    );
    expect(normalizeBackgroundRequestUrl("https://example.com/api/search?q=one&a=1")).toBe(
      "https://example.com/api/search?q=one&a=1"
    );
    expect(normalizeBackgroundRequestUrl("https://user:@example.com/api/search?a=2&q=two")).toBe(
      "https://example.com/api/search?a=2&q=two"
    );
    expect(normalizeBackgroundRequestUrl("https://user:pass@example.com/api/search?q=one&a=3")).toBe(
      "https://example.com/api/search?q=one&a=3"
    );
    expect(normalizeBackgroundRequestUrl("https://user:pass@example.com/api/search?a=4&q=two")).toBe(
      "https://example.com/api/search?a=4&q=two"
    );
  });

  it("DNR urlFilter 首尾锚定到规范化后的完整 URL，不再按子串命中更长的 URL", () => {
    expect(exactUrlFilter("https://user:pass@Example.com:443/api?q=1#frag")).toBe(
      "|https://user:pass@example.com/api?q=1#frag|"
    );
    // URL 中间的 | 在 urlFilter 语法里是锚点，改用通配 * 匹配
    expect(exactUrlFilter("https://example.com/a?x=1|2")).toBe("|https://example.com/a?x=1*2|");
  });

  it("adds Chromium marker header before the request is sent", () => {
    const linker = new ChromiumHeaderMarkerLinker();
    const headers: Record<string, string> = {};

    linker.prepareRequest({ url: "https://example.com/" } as GMSend.XHRDetails, headers, "MARKER::abc");

    expect(headers["x-sc-request-marker"]).toBe("MARKER::abc");
  });

  it("installs Chromium DNR cleanup rule for the temporary marker header", async () => {
    const linker = new ChromiumHeaderMarkerLinker();

    linker.setup({ cleanupOnAPIError: () => undefined });

    const rules = await chrome.declarativeNetRequest.getSessionRules();
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 999,
          action: expect.objectContaining({
            requestHeaders: [
              {
                header: "x-sc-request-marker",
                operation: "remove",
              },
            ],
          }),
        }),
      ])
    );
  });

  it("delegates Chromium send without extra request matching", () => {
    const linker = new ChromiumHeaderMarkerLinker();
    const xhr = {
      send: vi.fn().mockReturnValue("sent"),
    } as unknown as XMLHttpRequest;

    const result = linker.send(xhr, "body", { markerID: "MARKER::abc", url: "https://example.com/" });

    expect(result).toBe("sent");
    expect(xhr.send).toHaveBeenCalledWith("body");
  });

  it("links Firefox requestId to markerID via webRequest.onBeforeRequest", async () => {
    //@ts-ignore
    chrome.runtime.__mockGetURLToExtensionTest = true;
    const RID_1 = "9470";
    const documentUrl = chrome.runtime.getURL("/_generated_background_page.html");
    try {
      const linker = new FirefoxWebRequestLinker();
      linker.setup({ cleanupOnAPIError: () => undefined });

      const xhr = { send: vi.fn() } as unknown as XMLHttpRequest;
      const markerID = "MARKER::abc";
      const url = "https://example.com/api/search?q=one";
      const sendPromise = linker.send(xhr, null, { markerID, url });

      // trigger mock webRequest event
      const wbr = chrome.webRequest.onBeforeRequest as any;
      wbr.EE.emit("onBeforeRequest", {
        tabId: -1,
        requestId: RID_1,
        url,
        documentUrl: documentUrl,
        originUrl: documentUrl,
        timeStamp: Date.now(),
      });

      await sendPromise;

      expect(scXhrRequests.get(RID_1)).toBe(markerID);
      expect(scXhrRequests.get(markerID)).toBe(RID_1);
    } finally {
      //@ts-ignore
      chrome.runtime.__mockGetURLToExtensionTest = false;
    }
  });
});

describe("Firefox 后台请求队列的释放", () => {
  const url = "https://example.com/api";
  let linker: FirefoxWebRequestLinker;
  let links: Map<string, string>;

  type FakeXhr = { send: ReturnType<typeof vi.fn>; status: number; onloadend: ((evt: any) => void) | null };
  const createXhr = (send: () => unknown = () => undefined): FakeXhr => ({
    send: vi.fn(send),
    status: 0,
    onloadend: null,
  });
  const send = (xhr: FakeXhr | FetchXHR, markerID: string, target = url): Promise<unknown> =>
    linker.send(xhr as unknown as XMLHttpRequest, null, { markerID, url: target });
  const emitBeforeRequest = (requestId: string, timeStamp = Date.now(), target = url) => {
    const documentUrl = chrome.runtime.getURL("/_generated_background_page.html");
    (chrome.webRequest.onBeforeRequest as any).EE.emit("onBeforeRequest", {
      tabId: -1,
      requestId,
      url: target,
      documentUrl,
      originUrl: documentUrl,
      timeStamp,
    });
  };
  const flush = () => vi.advanceTimersByTimeAsync(50);

  beforeEach(async () => {
    vi.useFakeTimers();
    (chrome.webRequest as any).reset();
    //@ts-ignore
    chrome.runtime.__mockGetURLToExtensionTest = true;
    // 队列是模块级状态：每个用例重新加载模块，避免前一用例卡住的队列影响后一用例
    vi.resetModules();
    const mod = await import("./mv3_utils.js");
    links = (await import("./gm_xhr.js")).scXhrRequests;
    linker = new mod.FirefoxWebRequestLinker();
    linker.setup({ cleanupOnAPIError: () => undefined });
  });

  afterEach(() => {
    //@ts-ignore
    chrome.runtime.__mockGetURLToExtensionTest = false;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("请求结束时仍没有 onBeforeRequest（如被封锁的端口），后续请求照常发出并关联", async () => {
    const first = createXhr();
    const onloadend = vi.fn();
    first.onloadend = onloadend;
    const second = createXhr();
    const firstSent = send(first, "MARKER::1", "http://p.test:1/");
    const secondSent = send(second, "MARKER::2");
    await flush();
    expect(second.send).not.toHaveBeenCalled();

    first.onloadend?.({ type: "loadend" });
    await flush();

    expect(onloadend).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    await firstSent;
    emitBeforeRequest("2");
    await secondSent;
    expect(links.get("2")).toBe("MARKER::2");
    expect(links.has("MARKER::1")).toBe(false);
  });

  it.each([
    [
      "抛出异常",
      () => {
        throw new Error("send failed");
      },
    ],
    ["返回的 Promise 被拒绝", () => Promise.reject(new Error("send failed"))],
  ])("send() %s时把错误交给调用方，并清理标记、放行后续请求", async (_, failingSend) => {
    const second = createXhr();
    const firstSent = expect(send(createXhr(failingSend), "MARKER::1")).rejects.toThrow("send failed");
    const secondSent = send(second, "MARKER::2", "https://example.com/other");
    await flush();

    expect(second.send).toHaveBeenCalledTimes(1);
    await firstSent;
    // 标记已移除：同 URL 的事件不会再关联到失败的请求
    emitBeforeRequest("1");
    expect(links.has("1")).toBe(false);
    emitBeforeRequest("2", Date.now(), "https://example.com/other");
    await secondSent;
    expect(links.get("2")).toBe("MARKER::2");
  });

  it.each(["BAD METHOD", ""])("fetch 方式的 method 为 %j 时，后续请求照常发出", async (method) => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("invalid method"));
    const first = new FetchXHR(false, vi.fn(), vi.fn());
    first.open(method, url);
    const second = createXhr();
    const firstSent = send(first, "MARKER::1").catch(() => undefined);
    const secondSent = send(second, "MARKER::2");
    await flush();

    expect(second.send).toHaveBeenCalledTimes(1);
    await firstSent;
    emitBeforeRequest("2");
    await secondSent;
    expect(links.get("2")).toBe("MARKER::2");
  });

  it("上一请求迟到的 onBeforeRequest 不会关联到同 URL 的下一请求", async () => {
    const first = createXhr();
    const second = createXhr();
    const firstSent = send(first, "MARKER::1");
    const secondSent = send(second, "MARKER::2");
    await flush();
    const firstEventTime = Date.now();
    first.onloadend?.({ type: "loadend" });
    // 逐毫秒推进，在下一请求刚发出的时刻投递迟到事件
    for (let i = 0; i < 50 && !second.send.mock.calls.length; i++) await vi.advanceTimersByTimeAsync(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    await firstSent;

    emitBeforeRequest("1", firstEventTime);
    expect(links.has("1")).toBe(false);
    expect(links.has("MARKER::2")).toBe(false);

    emitBeforeRequest("2");
    await secondSent;
    expect(links.get("2")).toBe("MARKER::2");
    expect(links.get("MARKER::2")).toBe("2");
  });

  it("已收到响应的请求结束时 onBeforeRequest 尚未送达，队列等到事件并完成关联", async () => {
    const first = createXhr();
    const second = createXhr();
    const firstSent = send(first, "MARKER::1");
    void send(second, "MARKER::2");
    await flush();
    first.status = 200;
    first.onloadend?.({ type: "loadend" });
    await flush();
    expect(second.send).not.toHaveBeenCalled();

    emitBeforeRequest("1");
    await firstSent;
    await flush();

    expect(links.get("1")).toBe("MARKER::1");
    expect(second.send).toHaveBeenCalledTimes(1);
    // 前一请求的兜底计时到期时，不影响仍在等待事件的下一请求
    await vi.advanceTimersByTimeAsync(5000);
    emitBeforeRequest("2");
    expect(links.get("2")).toBe("MARKER::2");
  });

  it("已收到响应但 onBeforeRequest 始终不来（如没有站点访问权限），队列仍会释放", async () => {
    const first = createXhr();
    const second = createXhr();
    void send(first, "MARKER::1", "https://restricted.test/");
    void send(second, "MARKER::2");
    await flush();
    first.status = 200;
    first.onloadend?.({ type: "loadend" });
    await vi.advanceTimersByTimeAsync(5000);

    expect(second.send).toHaveBeenCalledTimes(1);
  });

  it("data: 等不经网络的地址不触发 webRequest，结束后立即释放队列", async () => {
    const first = createXhr();
    const second = createXhr();
    void send(first, "MARKER::1", "data:text/plain,hi");
    void send(second, "MARKER::2");
    await flush();
    first.status = 200;
    first.onloadend?.({ type: "loadend" });
    await flush();

    expect(second.send).toHaveBeenCalledTimes(1);
  });

  it("fetch 的响应头先于 onBeforeRequest 到达时，仍等待并完成关联", async () => {
    const first = createXhr(() => Promise.resolve());
    const second = createXhr();
    const firstSent = send(first, "MARKER::1");
    void send(second, "MARKER::2");
    await flush();
    expect(second.send).not.toHaveBeenCalled();

    emitBeforeRequest("1");
    await flush();
    await firstSent;

    expect(links.get("1")).toBe("MARKER::1");
    expect(second.send).toHaveBeenCalledTimes(1);
    // 关联后的 loadend 不再影响后续请求
    first.onloadend?.({ type: "loadend" });
    emitBeforeRequest("2");
    expect(links.get("2")).toBe("MARKER::2");
  });
});
