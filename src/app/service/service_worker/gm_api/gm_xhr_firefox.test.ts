import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGmXhrHarness } from "./gm_xhr_test_harness";

// 浏览器类型与扩展 origin 在模块加载时读取，须在导入前设定
vi.hoisted(() => {
  vi.stubGlobal("mozInnerScreenX", 0);
  //@ts-ignore
  chrome.runtime.__mockGetURLToExtensionTest = true;
});

describe("Firefox 后台的 GM_xmlhttpRequest", () => {
  const { rules, setup, restore, request, emit, settle } = createGmXhrHarness();
  beforeEach(setup);
  afterEach(restore);

  it("前一个请求没有触发 onBeforeRequest 也没有结束时，后续请求照常发出", async () => {
    await request({ url: "http://p.test:1/" });
    const second = await request({ url: "https://api.test/next" });

    second.resolve(new Response("ok"));

    await vi.waitFor(() => expect(second.messages.at(-1)?.action).toBe("onloadend"));
  });

  it("跟随重定向时，脚本得到最终响应的 URL 与 headers，且看不到标记", async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a#frag" });
    const hash = new URL(url).hash;
    const target = `https://api.test/b${hash}`;
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "location", value: "/b" }] });
    emit("onBeforeRedirect", "1", url, { redirectUrl: target });
    emit("onBeforeRequest", "1", target);
    emit("onBeforeSendHeaders", "1", target);

    resolve(new Response("ok", { headers: { "x-final": "yes" } }));
    await vi.waitFor(() => expect(messages.at(-1)?.action).toBe("onloadend"));

    const { data } = messages.find(({ action }) => action === "onload")!;
    expect(data.finalUrl).toBe("https://api.test/b#frag");
    expect(data.responseHeaders).toContain("x-final:yes");
    expect(JSON.stringify(messages)).not.toContain("sc-request-marker");
  });

  it.each([
    ["所有事件都未到达", false],
    ["只到达了重定向前一跳的事件", true],
  ])("响应先于 webRequest 事件到达（%s）时，finalUrl 与 headers 取自响应", async (_name, firstHop) => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a" });
    if (firstHop) {
      emit("onBeforeRequest", "1", url);
      emit("onBeforeSendHeaders", "1", url);
      emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "location", value: "/b" }] });
    }

    const response = new Response("ok", { headers: { "x-final": "yes" } });
    resolve(Object.defineProperty(response, "url", { value: "https://api.test/b" }));

    await vi.waitFor(() => expect(messages.at(-1)?.action).toBe("onloadend"));
    const { data } = messages.find(({ action }) => action === "onload")!;
    expect(data.finalUrl).toBe("https://api.test/b");
    expect(data.responseHeaders).toContain("x-final:yes");
    expect(data.responseHeaders).not.toContain("location");
  });

  it("浏览器的错误信息含有请求 URL 时，脚本看到的是原网址", async () => {
    const url = "https://user:pa$$@api.test/a#frag";
    const sent = await request({ url });

    sent.resolve(Promise.reject(new TypeError(`Window.fetch: ${sent.url} is an url with embedded credentials.`)));

    await vi.waitFor(() => expect(sent.messages.at(-1)?.action).toBe("onloadend"));
    const { data } = sent.messages.find(({ action }) => action === "onerror")!;
    expect(data.error).toBe(`Window.fetch: ${url} is an url with embedded credentials.`);
  });

  it("请求头发出后换成只匹配该请求的规则：重定向仍修改请求头，但不带 cookie", async () => {
    const { url } = await request({ url: "https://api.test/a", cookie: "a=1", headers: { "User-Agent": "UA" } });
    const filterOf = () => [...rules.values()].map((rule) => rule.condition.urlFilter);
    const headersOf = () => [...rules.values()].flatMap((rule) => rule.action.requestHeaders!.map((h) => h.header));
    expect(filterOf()).toEqual([`|${url}|`]);
    expect(headersOf()).toContain("cookie");

    emit("onBeforeRequest", "1", url);
    emit("onSendHeaders", "1", url);
    await settle();

    const [filter] = filterOf();
    const target = `https://other.test/b${new URL(url).hash}`;
    expect(target.endsWith(filter!.slice(0, -1))).toBe(true);
    expect(headersOf()).toContain("User-Agent");
    expect(headersOf()).not.toContain("cookie");

    // 目标继承了标记，收到重定向时不需要再替换规则
    const redirect = (value: string) =>
      emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "Location", value }] });
    redirect("https://other.test/b");
    await settle();
    expect(filterOf()).toEqual([filter]);

    // 目标自带 fragment 时没有标记，改为匹配目标 URL
    redirect("https://other.test/b#own");
    await settle();
    expect(filterOf()).toEqual(["|https://other.test/b#own|"]);
    expect(headersOf()).not.toContain("cookie");
  });
});
