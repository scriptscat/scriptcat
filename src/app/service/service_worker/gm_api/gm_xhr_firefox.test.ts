import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scXhrRequests } from "./gm_xhr";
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
  afterEach(() => {
    vi.useRealTimers();
    restore();
  });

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

  const responseFrom = (url: string, init?: ResponseInit) =>
    Object.defineProperty(new Response("ok", init), "url", { value: url });
  const loaded = async (messages: Awaited<ReturnType<typeof request>>["messages"]) => {
    await vi.waitFor(() => expect(messages.at(-1)?.action).toBe("onloadend"));
    return messages.find(({ action }) => action === "onload")!.data;
  };

  it("响应先于 onHeadersReceived 到达时等待该事件，脚本能读到只有它提供的 Set-Cookie", async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a#frag" });
    resolve(responseFrom("https://api.test/a"));
    await settle();
    expect(messages.map(({ action }) => action)).not.toContain("onload");

    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: "a=1" }] });

    const data = await loaded(messages);
    expect(data.responseHeaders).toBe("Set-Cookie:a=1");
    expect(data.finalUrl).toBe("https://api.test/a#frag");
  });

  it("只收到重定向前一跳的 onHeadersReceived 时继续等待最终响应的", async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a" });
    const target = `https://api.test/b${new URL(url).hash}`;
    resolve(responseFrom("https://api.test/b"));
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "location", value: "/b" }] });
    await settle();
    expect(messages.map(({ action }) => action)).not.toContain("onload");

    emit("onBeforeRequest", "1", target);
    emit("onBeforeSendHeaders", "1", target);
    emit("onHeadersReceived", "1", target, { statusCode: 200, responseHeaders: [{ name: "x-final", value: "yes" }] });

    expect((await loaded(messages)).responseHeaders).toBe("x-final:yes");
  });

  it('redirect: "manual" 时等待重定向响应的 onHeadersReceived，脚本能读到 Location', async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a", redirect: "manual" });
    const opaque = new Response(null);
    Object.defineProperties(opaque, {
      type: { value: "opaqueredirect" },
      status: { value: 0 },
      url: { value: "https://api.test/a" },
    });
    resolve(opaque);
    await settle();
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "Location", value: "/b" }] });

    expect((await loaded(messages)).responseHeaders).toBe("Location:/b");
  });

  it.each([
    ["全部", false, false],
    ["重定向前一跳以外的", true, false],
    ["已得知重定向目标，但目标网址的请求没有报告", true, true],
  ])(
    "webRequest 事件始终没有送达（%s）时不会一直等待，finalUrl 与 headers 取自响应",
    async (_n, firstHop, redirect) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { url, resolve, messages } = await request({ url: "https://api.test/a" });
      if (firstHop) {
        emit("onBeforeRequest", "1", url);
        emit("onBeforeSendHeaders", "1", url);
        emit("onHeadersReceived", "1", url, { statusCode: 302, responseHeaders: [{ name: "location", value: "/b" }] });
      }
      if (redirect) emit("onBeforeRedirect", "1", url, { redirectUrl: `https://api.test/b${new URL(url).hash}` });

      resolve(responseFrom("https://api.test/b", { headers: { "x-final": "yes" } }));

      await vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1000);
          expect(messages.at(-1)?.action).toBe("onloadend");
        },
        { interval: 5 }
      );
      const data = await loaded(messages);
      expect(data.finalUrl).toBe("https://api.test/b");
      expect(data.responseHeaders).toContain("x-final:yes");
      expect(data.responseHeaders).not.toContain("location");
    }
  );

  it.each([
    ["响应到达时已报告", true],
    ["等待期间才报告", false],
  ])("浏览器报告过该网址的请求（%s）时，onHeadersReceived 再晚也等到为止", async (_name, before) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { url, resolve, messages } = await request({ url: "https://api.test/a" });
    const report = () => {
      emit("onBeforeRequest", "1", url);
      emit("onBeforeSendHeaders", "1", url);
    };
    if (before) report();
    resolve(responseFrom("https://api.test/a"));
    await vi.advanceTimersByTimeAsync(100);
    if (!before) report();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(messages.map(({ action }) => action)).not.toContain("onload");

    emit("onHeadersReceived", "1", url, { statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: "a=1" }] });
    expect((await loaded(messages)).responseHeaders).toBe("Set-Cookie:a=1");
  });

  it("浏览器不报告的网站只在第一个请求等到时限，收到它的事件后恢复等待", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const send = async (path: string) => {
      const sent = await request({ url: `https://unreported.test/${path}` });
      sent.resolve(responseFrom(`https://unreported.test/${path}`));
      return sent;
    };
    const first = await send("1");
    await vi.advanceTimersByTimeAsync(1000);
    await loaded(first.messages);

    const second = await send("2");
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(second.messages.at(-1)?.action).toBe("onloadend");

    // 事件只是晚到：第一个请求自己的事件就能恢复等待
    emit("onBeforeSendHeaders", "1", first.url);
    const third = await send("3");
    await vi.advanceTimersByTimeAsync(500);
    expect(third.messages.map(({ action }) => action)).not.toContain("onload");
  });

  it.each([
    ["POST 后 303 回到原网址", 303],
    ["带账号密码重试", 401],
  ])("前后两次响应的网址相同（%s）时，等到最终响应的 headers 才交给脚本", async (_name, statusCode) => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a", method: "POST" });
    resolve(responseFrom("https://api.test/a"));
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode, responseHeaders: [{ name: "Set-Cookie", value: "previous=1" }] });
    await settle();
    expect(messages.map(({ action }) => action)).not.toContain("onload");

    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode: 200, responseHeaders: [{ name: "x-final", value: "yes" }] });

    expect((await loaded(messages)).responseHeaders).toBe("x-final:yes");
  });

  it("只等到相同网址的前一次响应时，headers 取自响应自身", async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a", method: "POST" });
    resolve(responseFrom("https://api.test/a", { headers: { "x-final": "yes" } }));
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, {
      statusCode: 303,
      responseHeaders: [{ name: "Set-Cookie", value: "previous=1" }],
    });
    emit("onCompleted", "1", url, { statusCode: 303 });

    const { responseHeaders } = await loaded(messages);
    expect(responseHeaders).toContain("x-final:yes");
    expect(responseHeaders).not.toContain("previous");
  });

  it("由 onResponseStarted 得到 headers 时，请求还没结束也不再等待", async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a" });
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    resolve(responseFrom("https://api.test/a"));
    await settle();
    emit("onResponseStarted", "1", url, { statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: "a=1" }] });

    expect((await loaded(messages)).responseHeaders).toBe("Set-Cookie:a=1");
  });

  it("浏览器报告请求已结束却没有给出 headers 时不再等待", async () => {
    const { url, resolve, messages } = await request({ url: "https://api.test/a" });
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    resolve(responseFrom("https://api.test/a", { headers: { "x-final": "yes" } }));
    await settle();
    emit("onCompleted", "1", url, { statusCode: 200 });

    expect((await loaded(messages)).responseHeaders).toContain("x-final:yes");
  });

  it("脚本在等待期间断开时放弃等待并收尾", async () => {
    scXhrRequests.clear();
    const { url, resolve, disconnect } = await request({ url: "https://api.test/a" });
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    resolve(responseFrom("https://api.test/a"));
    await settle();
    expect(scXhrRequests.size).toBeGreaterThan(0);

    disconnect();

    await vi.waitFor(() => expect(scXhrRequests.size).toBe(0));
  });

  it.each([
    ["重定向被拒绝：Firefox 视为正常完成，不触发 onErrorOccurred", 302, 408],
    ["响应完整但读取失败", 200, 0],
  ])('redirect: "error" 失败（%s）时，不必等到时限就得到状态码', async (_name, statusCode, expected) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { url, resolve, messages } = await request({ url: "https://api.test/a", redirect: "error" });
    resolve(Promise.reject(new TypeError("NetworkError when attempting to fetch resource.")));
    emit("onBeforeRequest", "1", url);
    emit("onBeforeSendHeaders", "1", url);
    emit("onHeadersReceived", "1", url, { statusCode, responseHeaders: [{ name: "Location", value: "/b" }] });
    emit("onCompleted", "1", url, { statusCode });

    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(messages.find(({ action }) => action === "onerror")?.data.status).toBe(expected);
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
