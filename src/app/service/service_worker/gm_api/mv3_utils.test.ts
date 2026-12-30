import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChromiumHeaderMarkerLinker, FirefoxWebRequestLinker, exactUrlFilter, stripRequestMarker } from "./mv3_utils";
import { scXhrRequests } from "./gm_xhr";

describe("GM XHR request linker", () => {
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

  it("Chrome 的请求 URL 不变", () => {
    expect(new ChromiumHeaderMarkerLinker().requestUrl("https://example.com/a#b", "MARKER::abc")).toBe(
      "https://example.com/a#b"
    );
  });

  describe("Firefox", () => {
    const linker = new FirefoxWebRequestLinker();
    const emit = (requestId: string, url: string) => {
      const documentUrl = chrome.runtime.getURL("/_generated_background_page.html");
      const details = { tabId: -1, requestId, url, documentUrl, originUrl: documentUrl, timeStamp: Date.now() };
      (chrome.webRequest.onBeforeRequest as any).EE.emit("onBeforeRequest", details);
    };
    const prepare = (url: string, markerID: string) => {
      linker.prepareRequest({ url } as GMSend.XHRDetails, {}, markerID);
      return linker.requestUrl(url, markerID);
    };

    beforeEach(() => {
      (chrome.webRequest as any).reset();
      scXhrRequests.clear();
      //@ts-ignore
      chrome.runtime.__mockGetURLToExtensionTest = true;
      new FirefoxWebRequestLinker().setup({ cleanupOnAPIError: () => undefined });
    });

    afterEach(() => {
      //@ts-ignore
      chrome.runtime.__mockGetURLToExtensionTest = false;
    });

    it.each([
      "https://example.com/api?q=one",
      "https://example.com/api?q=one#frag",
      "https://user:pass@example.com/",
      "https://example.com/#a~sc-request-marker~b",
      "https://example.com/#frag#",
      "https://example.com/##",
    ])("标记只在 fragment 中，还原后与原 URL 相同：%s", (url) => {
      const marked = linker.requestUrl(url, "MARKER::abc");
      expect(marked).not.toBe(url);
      expect(marked.split("#")[0]).toBe(url.split("#")[0]);
      expect(stripRequestMarker(marked, "MARKER::abc")).toBe(url);
    });

    it.each([
      "https://example.com/?q=~sc-request-marker~value#frag",
      "https://example.com/#a~sc-request-marker~b",
      "https://example.com/#~sc-request-marker~MARKER::other",
    ])("不是以本请求的标记结尾的 URL 保持不变：%s", (url) => {
      expect(stripRequestMarker(url, "MARKER::abc")).toBe(url);
    });

    it("data: 地址与没有 markerID 的请求不加标记", () => {
      expect(linker.requestUrl("data:text/plain,hi", "MARKER::abc")).toBe("data:text/plain,hi");
      expect(linker.requestUrl("https://example.com/", "")).toBe("https://example.com/");
    });

    it("同 URL 的并发请求各自关联，与事件到达的顺序无关", () => {
      const url = "https://example.com/api";
      const first = prepare(url, "MARKER::1");
      const second = prepare(url, "MARKER::2");
      emit("20", second);
      emit("10", first);
      expect(scXhrRequests.get("10")).toBe("MARKER::1");
      expect(scXhrRequests.get("MARKER::1")).toBe("10");
      expect(scXhrRequests.get("20")).toBe("MARKER::2");
    });

    it("重定向到没有标记的 URL 时保留原关联", () => {
      emit("10", prepare("https://example.com/a", "MARKER::1"));
      emit("10", "https://example.com/b#own");
      expect(scXhrRequests.get("10")).toBe("MARKER::1");
    });

    it("请求收尾后才送达的事件不留下记录", () => {
      const marked = prepare("https://example.com/a", "MARKER::1");
      scXhrRequests.delete("MARKER::1");
      emit("10", marked);
      expect(scXhrRequests.size).toBe(0);
    });
  });
});
