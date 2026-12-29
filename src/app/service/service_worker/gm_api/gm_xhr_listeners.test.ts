import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GetSenderType, type IGetSender } from "@Packages/message/server";
import type { MessageConnect, TMessage } from "@Packages/message/types";
import GMApi from "./gm_api";
import type { GMApiRequest } from "../types";

const EVENTS = [
  "onBeforeRedirect",
  "onErrorOccurred",
  "onBeforeSendHeaders",
  "onSendHeaders",
  "onHeadersReceived",
  "onResponseStarted",
] as const;

// Chrome 会为 webRequest 的每个注册唤醒 Service Worker，任意网页的 xhr/fetch 都算在内。
// 因此只有 GM_xmlhttpRequest 进行期间可以留有注册
describe("GM_xmlhttpRequest 的 webRequest 监听", () => {
  const registered = new Set<string>();
  const updateSessionRules = vi.fn();
  let respond: (response: Response) => void;
  let gmApi: GMApi;
  const original = { chrome: globalThis.chrome, fetch: globalThis.fetch };

  beforeEach(() => {
    vi.useFakeTimers();
    registered.clear();
    updateSessionRules.mockReset().mockImplementation((_options, done?: () => void) => {
      done?.();
      return Promise.resolve();
    });
    const event = (name: string) => ({
      addListener: () => registered.add(name),
      removeListener: () => registered.delete(name),
    });
    vi.stubGlobal("chrome", {
      ...original.chrome,
      webRequest: Object.fromEntries(EVENTS.map((name) => [name, event(name)])),
      declarativeNetRequest: { updateSessionRules, getSessionRules: async () => [] },
    });
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (respond = resolve)));

    gmApi = new GMApi({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    gmApi.handlerGmXhr();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.stubGlobal("chrome", original.chrome);
    vi.stubGlobal("fetch", original.fetch);
  });

  const request = () => {
    const actions: (string | undefined)[] = [];
    const connect = {
      sendMessage: (message: TMessage) => actions.push(message.action),
      onDisconnect: () => {},
      onMessage: () => {},
      disconnect: () => {},
    } as unknown as MessageConnect;
    const sender = {
      isType: (type: GetSenderType) => type === GetSenderType.CONNECT,
      getConnect: () => connect,
      getExtMessageSender: () => ({ tabId: -1 }),
    } as unknown as IGetSender;
    const params = [{ url: "https://api.test/data", method: "GET", anonymous: true }];
    return { actions, done: gmApi.GM_xmlhttpRequest({ params } as GMApiRequest<[GMSend.XHRDetails]>, sender) };
  };

  it("没有请求时不留注册", () => {
    expect([...registered]).toEqual([]);
  });

  it("请求发出前已注册，全部结束并经过保留时间后移除", async () => {
    const seen: number[] = [];
    updateSessionRules.mockImplementation(async () => void seen.push(registered.size));

    const first = request();
    await first.done;
    const respondFirst = respond;
    expect(seen[0]).toBe(EVENTS.length);
    const second = request();
    await second.done;
    await vi.advanceTimersByTimeAsync(0);
    const respondSecond = respond;

    respondFirst(new Response("a"));
    await vi.waitFor(() => expect(first.actions).toContain("onloadend"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registered.size).toBe(EVENTS.length);

    respondSecond(new Response("b"));
    await vi.waitFor(() => expect(second.actions).toContain("onloadend"));
    expect(registered.size).toBe(EVENTS.length);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registered.size).toBe(0);
  });

  it("保留时间内有新请求时不移除", async () => {
    const first = request();
    await first.done;
    await vi.advanceTimersByTimeAsync(0);
    respond(new Response("a"));
    await vi.waitFor(() => expect(first.actions).toContain("onloadend"));
    await vi.advanceTimersByTimeAsync(4_000);

    await request().done;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(registered.size).toBe(EVENTS.length);
  });

  it("请求未能发出时也会移除", async () => {
    updateSessionRules.mockRejectedValue(new Error("rule limit"));

    await expect(request().done).rejects.toThrow("rule limit");
    expect(registered.size).toBe(EVENTS.length);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(registered.size).toBe(0);
  });
});
