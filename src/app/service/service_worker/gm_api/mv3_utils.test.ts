import { describe, expect, it, vi } from "vitest";
import { ChromiumHeaderMarkerLinker, FirefoxWebRequestLinker, normalizeBackgroundRequestUrl } from "./mv3_utils";
import { scXhrRequests } from "./gm_xhr";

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

  it("does not dispatch a Firefox request canceled while waiting for the marker queue", async () => {
    //@ts-ignore
    chrome.runtime.__mockGetURLToExtensionTest = true;
    const firstRequestId = "9471";
    const documentUrl = chrome.runtime.getURL("/_generated_background_page.html");
    try {
      const linker = new FirefoxWebRequestLinker();
      linker.setup({ cleanupOnAPIError: () => undefined });

      const firstXHR = { send: vi.fn().mockReturnValue("first-sent") } as unknown as XMLHttpRequest;
      const canceledXHR = { send: vi.fn().mockReturnValue("canceled-sent") } as unknown as XMLHttpRequest;
      const firstUrl = "https://example.com/api/first";
      const canceledUrl = "https://example.com/api/canceled";
      const first = linker.send(firstXHR, null, { markerID: "MARKER::first", url: firstUrl });
      const controller = new AbortController();
      let isCancelled = false;
      const canceled = linker.send(canceledXHR, null, {
        markerID: "MARKER::canceled",
        url: canceledUrl,
        signal: controller.signal,
        isCancelled: () => isCancelled,
      });
      let canceledBeforeFirstRequest = false;
      void canceled.catch(() => {
        canceledBeforeFirstRequest = true;
      });
      isCancelled = true;
      controller.abort();
      await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
      const wasCancelledBeforeFirstRequest = canceledBeforeFirstRequest;

      const wbr = chrome.webRequest.onBeforeRequest as any;
      wbr.EE.emit("onBeforeRequest", {
        tabId: -1,
        requestId: firstRequestId,
        url: firstUrl,
        documentUrl,
        originUrl: documentUrl,
        timeStamp: Date.now(),
      });

      await expect(first).resolves.toBe("first-sent");
      expect(wasCancelledBeforeFirstRequest).toBe(true);
      expect(firstXHR.send).toHaveBeenCalledExactlyOnceWith(null);
      expect(canceledXHR.send).not.toHaveBeenCalled();
      scXhrRequests.delete(firstRequestId);
      scXhrRequests.delete("MARKER::first");
    } finally {
      //@ts-ignore
      chrome.runtime.__mockGetURLToExtensionTest = false;
    }
  });
});
