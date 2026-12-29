import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GetSenderType, type IGetSender } from "@Packages/message/server";
import type { MessageConnect, TMessage } from "@Packages/message/types";
import type { GMApiRequest } from "../types";
import GMApi from "./gm_api";

// 浏览器类型与扩展 origin 在模块加载时读取，须在导入前设定
vi.hoisted(() => {
  vi.stubGlobal("mozInnerScreenX", 0);
  //@ts-ignore
  chrome.runtime.__mockGetURLToExtensionTest = true;
});

type Rule = chrome.declarativeNetRequest.Rule;
type Details = Record<string, unknown>;

const EVENTS = [
  "onBeforeRequest",
  "onBeforeRedirect",
  "onErrorOccurred",
  "onBeforeSendHeaders",
  "onSendHeaders",
  "onHeadersReceived",
  "onResponseStarted",
] as const;

describe("Firefox 后台的 GM_xmlhttpRequest", () => {
  const handlers = new Map<string, (details: Details) => void>();
  const rules = new Map<number, Rule>();
  let fetches: { url: string; resolve: (response: Response) => void }[];
  const original = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  let gmApi: GMApi;
  let origin: string;

  beforeEach(() => {
    handlers.clear();
    rules.clear();
    fetches = [];
    origin = new URL(original.chrome.runtime.getURL("/")).origin;
    vi.stubGlobal("chrome", {
      ...original.chrome,
      webRequest: Object.fromEntries(
        EVENTS.map((name) => [name, { addListener: (fn: (details: Details) => void) => handlers.set(name, fn) }])
      ),
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async ({
          removeRuleIds = [],
          addRules = [],
        }: chrome.declarativeNetRequest.UpdateRuleOptions) => {
          removeRuleIds.forEach((id) => rules.delete(id));
          addRules.forEach((rule) => rules.set(rule.id, rule));
        },
      },
    });
    vi.stubGlobal("fetch", (url: string) => new Promise<Response>((resolve) => fetches.push({ url, resolve })));
    gmApi = new GMApi({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    gmApi.handlerGmXhr();
  });

  afterEach(() => {
    vi.stubGlobal("chrome", original.chrome);
    vi.stubGlobal("fetch", original.fetch);
  });

  const request = async (details: Partial<GMSend.XHRDetails>) => {
    const messages: TMessage[] = [];
    const connect = {
      sendMessage: (message: TMessage) => messages.push(message),
      onDisconnect: () => {},
    } as unknown as MessageConnect;
    const sender = {
      isType: (type: GetSenderType) => type === GetSenderType.CONNECT,
      getConnect: () => connect,
      getExtMessageSender: () => ({ tabId: -1 }),
    } as unknown as IGetSender;
    const count = fetches.length;
    const params = [{ method: "GET", anonymous: true, ...details }];
    await gmApi.GM_xmlhttpRequest({ params } as GMApiRequest<[GMSend.XHRDetails]>, sender);
    await vi.waitFor(() => expect(fetches.length).toBe(count + 1));
    return { ...fetches[count], messages };
  };

  const emit = (name: (typeof EVENTS)[number], requestId: string, url: string, extra: Details = {}) =>
    handlers.get(name)!({ tabId: -1, requestId, url, originUrl: `${origin}/bg.html`, documentUrl: origin, ...extra });

  const settle = () => new Promise((resolve) => setTimeout(resolve));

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

    resolve(new Response("ok", { headers: { "x-final": "yes" } }));
    await vi.waitFor(() => expect(messages.at(-1)?.action).toBe("onloadend"));

    const { data } = messages.find(({ action }) => action === "onload")!;
    expect(data.finalUrl).toBe("https://api.test/b#frag");
    expect(data.responseHeaders).toContain("x-final:yes");
    expect(JSON.stringify(messages)).not.toContain("sc-request-marker");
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
