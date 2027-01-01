import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGmXhrHarness } from "./gm_xhr_test_harness";

describe("Chrome 后台以 fetch 发出的 GM_xmlhttpRequest", () => {
  const { setup, restore, request, emit } = createGmXhrHarness();
  beforeEach(() => {
    //@ts-ignore
    chrome.runtime.__mockGetURLToExtensionTest = true;
    setup();
  });
  afterEach(() => {
    restore();
    //@ts-ignore
    chrome.runtime.__mockGetURLToExtensionTest = false;
  });

  // 事件顺序取自真实 Chromium：manual 时同样触发 onBeforeRedirect，但不会再有下一跳
  const redirectOnce = async (redirect: "manual" | "follow") => {
    const url = "https://api.test/a";
    const sent = await request({ url, redirect });
    const requestHeaders = [...sent.headers].map(([name, value]) => ({ name, value }));
    emit("onBeforeSendHeaders", "1", url, { requestHeaders });
    emit("onSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "Location", value: "/dest" }] });
    emit("onBeforeRedirect", "1", url, { redirectUrl: "https://api.test/dest" });
    return sent;
  };
  const loadedHeaders = async ({ messages }: Awaited<ReturnType<typeof request>>) => {
    await vi.waitFor(() => expect(messages.at(-1)?.action).toBe("onloadend"));
    return messages.find(({ action }) => action === "onload")!.data.responseHeaders;
  };

  it('redirect: "manual" 时脚本能读到重定向响应的 Location', async () => {
    const sent = await redirectOnce("manual");
    emit("onErrorOccurred", "1", "https://api.test/a", { error: "net::ERR_ABORTED" });

    // 浏览器交给 fetch 的是 opaqueredirect：没有 headers 与 body
    const opaque = new Response(null);
    Object.defineProperties(opaque, {
      type: { value: "opaqueredirect" },
      status: { value: 0 },
      url: { value: "https://api.test/a" },
    });
    sent.resolve(opaque);

    expect(await loadedHeaders(sent)).toBe("Location:/dest");
  });

  it("跟随重定向时脚本得到最终响应的 headers", async () => {
    const sent = await redirectOnce("follow");
    emit("onBeforeSendHeaders", "1", "https://api.test/dest", { requestHeaders: [] });

    sent.resolve(new Response("ok", { headers: { "x-final": "yes" } }));

    const headers = await loadedHeaders(sent);
    expect(headers).toContain("x-final:yes");
    expect(headers).not.toContain("Location");
  });
});
