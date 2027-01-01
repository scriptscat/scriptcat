import { expect, vi } from "vitest";
import { GetSenderType, type IGetSender } from "@Packages/message/server";
import type { MessageConnect, TMessage } from "@Packages/message/types";
import type { GMApiRequest } from "../types";
import GMApi from "./gm_api";
import { unreportedOrigins } from "./gm_xhr";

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
  "onCompleted",
] as const;

/** 以记录下来的浏览器事件驱动 GM_xmlhttpRequest；请求由 stub 的 fetch 发出，由用例决定何时响应 */
export const createGmXhrHarness = () => {
  const handlers = new Map<string, (details: Details) => void>();
  const rules = new Map<number, Rule>();
  let fetches: { url: string; headers: Headers; resolve: (response: Response | Promise<Response>) => void }[];
  const original = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  let gmApi: GMApi;
  let origin: string;

  const setup = () => {
    handlers.clear();
    unreportedOrigins.clear();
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
    vi.stubGlobal(
      "fetch",
      (url: string, { headers }: { headers: Headers }) =>
        new Promise<Response>((resolve) => fetches.push({ url, headers, resolve }))
    );
    gmApi = new GMApi({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    gmApi.handlerGmXhr();
  };

  const restore = () => {
    vi.stubGlobal("chrome", original.chrome);
    vi.stubGlobal("fetch", original.fetch);
  };

  const request = async (details: Partial<GMSend.XHRDetails>) => {
    const messages: TMessage[] = [];
    const onDisconnects: (() => void)[] = [];
    const connect = {
      sendMessage: (message: TMessage) => messages.push(message),
      onDisconnect: (fn: () => void) => onDisconnects.push(fn),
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
    return { ...fetches[count], messages, disconnect: () => onDisconnects.forEach((fn) => fn()) };
  };

  const emit = (name: (typeof EVENTS)[number], requestId: string, url: string, extra: Details = {}) =>
    handlers.get(name)!({ tabId: -1, requestId, url, originUrl: `${origin}/bg.html`, documentUrl: origin, ...extra });

  const settle = () => new Promise((resolve) => setTimeout(resolve));

  return { rules, setup, restore, request, emit, settle };
};
