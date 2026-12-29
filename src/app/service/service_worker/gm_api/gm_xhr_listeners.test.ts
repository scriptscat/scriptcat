import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GetSenderType, type IGetSender, Server } from "@Packages/message/server";
import type { Message, MessageConnect, TMessage } from "@Packages/message/types";
import { WindowMessageConnect } from "@Packages/message/window_message";
import { nativePageXHR } from "@App/app/service/offscreen/gm_api";
import ContentGMApi from "@App/app/service/content/gm_api/gm_api";
import type { ScriptRunResource } from "@App/app/repo/scripts";
import EventEmitter from "eventemitter3";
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

/** 以内存传递消息的一条连接的两端 */
const createConnection = () => {
  const [a, b] = [new EventEmitter<string, any>(), new EventEmitter<string, any>()];
  const postTo = (peer: EventEmitter<string, any>) => ({
    // 与真实通道一样在另一个任务中送达；用 microtask 会让断开抢在对方同一轮的后续消息之前
    postMessage: (body: { type: string; data: unknown }) =>
      void setTimeout(() => peer.emit(`${body.type}:id`, body.data)),
  });
  return [
    new WindowMessageConnect("id", a, postTo(b) as never),
    new WindowMessageConnect("id", b, postTo(a) as never),
  ] as const;
};

// Chrome 会为 webRequest 的每个注册唤醒 Service Worker，任意网页的 xhr/fetch 都算在内。
// 因此只有 GM_xmlhttpRequest 进行期间可以留有注册
describe("GM_xmlhttpRequest 的 webRequest 监听", () => {
  const registered = new Set<string>();
  const updateSessionRules = vi.fn();
  let respond: (response: Response) => void;
  let requestCount = 0;
  let gmApi: GMApi;
  const original = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    XMLHttpRequest: globalThis.XMLHttpRequest,
  };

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
    vi.stubGlobal("XMLHttpRequest", original.XMLHttpRequest);
  });

  const request = (details: Partial<GMSend.XHRDetails> = { anonymous: true }) => {
    const actions: (string | undefined)[] = [];
    const errors: (string | undefined)[] = [];
    const disconnectCallbacks: ((isSelf: boolean) => void)[] = [];
    const connect = {
      sendMessage: (message: TMessage) => {
        actions.push(message.action);
        if (message.action === "onerror") errors.push(message.data.error);
      },
      onDisconnect: (callback: (isSelf: boolean) => void) => disconnectCallbacks.push(callback),
      onMessage: () => {},
      disconnect: () => {},
    } as unknown as MessageConnect;
    const sender = {
      isType: (type: GetSenderType) => type === GetSenderType.CONNECT,
      getConnect: () => connect,
      getExtMessageSender: () => ({ tabId: -1 }),
    } as unknown as IGetSender;
    // 同一 URL 的请求会等前一个的 DNR 规则移除，每次用不同的 URL 以免受其它用例影响
    const params = [{ url: `https://api.test/data/${++requestCount}`, method: "GET", ...details }];
    return {
      actions,
      errors,
      closePage: () => disconnectCallbacks.forEach((callback) => callback(false)),
      done: gmApi.GM_xmlhttpRequest({ params } as GMApiRequest<[GMSend.XHRDetails]>, sender),
    };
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

  it("监听注册失败时向脚本报告错误，不留注册", async () => {
    chrome.webRequest.onSendHeaders.addListener = () => {
      throw new Error("registration failed");
    };

    const { actions, errors, done } = request();

    await expect(done).rejects.toThrow("registration failed");
    expect(actions).toEqual(["onerror", "onloadend"]);
    expect(errors[0]).toContain("registration failed");
    expect(registered.size).toBe(0);
  });

  // Chrome 的一般请求由 offscreen 以原生 XHR 发出，那里的失败只能经消息传回
  describe("由 offscreen 发出的请求", () => {
    class NativeXHR {
      static current: NativeXHR;
      readyState = 0;
      onloadend?: (event: { type: string }) => void;
      constructor() {
        NativeXHR.current = this;
      }
      open(method: string) {
        if (method.includes(" ")) throw new DOMException("invalid method", "SyntaxError");
        this.readyState = 1;
      }
      setRequestHeader() {}
      send() {}
      abort() {}
      getResponseHeader = () => null;
      getAllResponseHeaders = () => "";
    }

    let offscreenCon: WindowMessageConnect;

    beforeEach(() => {
      // Service Worker 没有 XMLHttpRequest，建立连接后才轮到 offscreen 执行
      vi.stubGlobal("XMLHttpRequest", undefined);
      const connect = async ({ data }: TMessage) => {
        const [con, peer] = createConnection();
        offscreenCon = peer;
        vi.stubGlobal("XMLHttpRequest", NativeXHR);
        void nativePageXHR(data, { getConnect: () => offscreenCon } as unknown as IGetSender);
        return con;
      };
      gmApi = new GMApi(
        {} as never,
        {} as never,
        {} as never,
        { connect } as never,
        {} as never,
        {} as never,
        {} as never
      );
      gmApi.handlerGmXhr();
    });

    it("正常结束后移除", async () => {
      const { actions, done } = request({});
      await done;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(registered.size).toBe(EVENTS.length);

      NativeXHR.current.onloadend?.({ type: "loadend" });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(actions).toContain("onloadend");
      expect(registered.size).toBe(0);
    });

    it("请求未能发出时脚本收到 onerror 与 onloadend，监听随后移除", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const { actions, errors, done } = request({ method: "BAD METHOD" as never });
      await done;
      await vi.advanceTimersByTimeAsync(6_000);
      consoleError.mockRestore();

      expect(actions).toEqual(["onerror", "onloadend"]);
      expect(errors).toEqual(["invalid method"]);
      expect(registered.size).toBe(0);
    });

    it.each([
      ["offscreen 仍连接", () => {}],
      ["offscreen 已先断开", () => offscreenCon.disconnect(true)],
    ])("页面关闭时移除：%s", async (_label, before) => {
      const { closePage, done } = request({});
      await done;
      before();
      await vi.advanceTimersByTimeAsync(100);

      expect(closePage).not.toThrow();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(registered.size).toBe(0);
    });

    // 从脚本调用到 offscreen 的完整一圈：后台与脚本各自正常，合起来仍可能让脚本一直等不到结束
    describe("脚本看到的结果", () => {
      const start = (details: Partial<GMTypes.XHRDetails> = {}) => {
        const events: string[] = [];
        const record = Object.fromEntries(
          ["onload", "onerror", "onabort", "ontimeout", "onloadend"].map((name) => [name, () => events.push(name)])
        );
        let dispatch: (message: TMessage, con: MessageConnect) => void = () => {};
        const server = new Server("sw", {
          onConnect: (callback: typeof dispatch) => (dispatch = callback),
          onMessage: () => {},
        } as unknown as Message);
        server.on("xhr", (params, sender) => gmApi.GM_xmlhttpRequest({ params } as never, sender));
        const api = new ContentGMApi(
          "test",
          {
            connect: async ({ data }: TMessage) => {
              const [page, worker] = createConnection();
              queueMicrotask(() => dispatch({ action: "sw/xhr", data: data.params }, worker));
              return page;
            },
          } as unknown as Message,
          { uuid: "xhr", value: {} } as ScriptRunResource
        );
        const request = { url: `https://api.test/data/${++requestCount}`, method: "GET", ...record, ...details };
        return { api, events, request: request as GMTypes.XHRDetails };
      };

      const settle = async (promise: Promise<unknown>) => {
        let state = "pending";
        promise.then(
          () => (state = "resolved"),
          () => (state = "rejected")
        );
        await vi.advanceTimersByTimeAsync(100);
        return () => state;
      };

      beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => {});
      });

      afterEach(() => {
        vi.mocked(console.error).mockRestore();
      });

      const failRegistration = () => {
        chrome.webRequest.onSendHeaders.addListener = () => {
          throw new Error("registration failed");
        };
      };
      const failRule = () => {
        updateSessionRules.mockRejectedValueOnce(new Error("rule limit"));
      };

      it.each([
        ["监听注册失败", failRegistration, {}],
        ["请求头规则写入失败", failRule, {}],
        ["浏览器拒绝请求参数", () => {}, { method: "BAD METHOD" as never }],
      ])("%s时 Promise 被拒绝，onerror 与 onloadend 各一次", async (_label, prepare, details) => {
        prepare();
        const { api, events, request } = start(details);

        const state = await settle(api["GM.xmlHttpRequest"](request));

        expect(events).toEqual(["onerror", "onloadend"]);
        expect(state()).toBe("rejected");
        await vi.advanceTimersByTimeAsync(6_000);
        expect(registered.size).toBe(0);
      });

      it("回调形式同样收到 onerror 与 onloadend，之后的请求正常完成", async () => {
        failRule();
        const failed = start();
        failed.api.GM_xmlhttpRequest(failed.request);
        await vi.advanceTimersByTimeAsync(100);
        expect(failed.events).toEqual(["onerror", "onloadend"]);

        const next = start({ url: failed.request.url, headers: { Cookie: "a=1" } });
        const state = await settle(next.api["GM.xmlHttpRequest"](next.request));
        NativeXHR.current.onloadend?.({ type: "loadend" });
        await vi.advanceTimersByTimeAsync(100);

        expect(state()).toBe("resolved");
        expect(next.events).toEqual(["onloadend"]);
      });

      it("offscreen 意外断开而页面仍开着：脚本收到错误，冲突的后续请求得以发出", async () => {
        const first = start();
        const state = await settle(first.api["GM.xmlHttpRequest"](first.request));
        const firstXhr = NativeXHR.current;
        // 同一 URL、不同的 Cookie：须等前一个请求的请求头规则移除
        const second = start({ url: first.request.url, headers: { Cookie: "a=1" } });
        await settle(second.api["GM.xmlHttpRequest"](second.request));
        expect(NativeXHR.current).toBe(firstXhr);

        offscreenCon.disconnect(true);
        await vi.advanceTimersByTimeAsync(100);

        expect(first.events).toEqual(["onerror", "onloadend"]);
        expect(state()).toBe("rejected");
        expect(NativeXHR.current).not.toBe(firstXhr);
        NativeXHR.current.onloadend?.({ type: "loadend" });
        await vi.advanceTimersByTimeAsync(6_000);
        expect(second.events).toEqual(["onloadend"]);
        expect(registered.size).toBe(0);
      });

      it("正常完成后 offscreen 断开不会多出回调", async () => {
        const { api, events, request } = start();
        const state = await settle(api["GM.xmlHttpRequest"](request));
        NativeXHR.current.onloadend?.({ type: "loadend" });
        await vi.advanceTimersByTimeAsync(100);
        offscreenCon.disconnect(true);
        await vi.advanceTimersByTimeAsync(6_000);

        expect(events).toEqual(["onloadend"]);
        expect(state()).toBe("resolved");
      });

      it("脚本取消时只有 onabort 与 onloadend", async () => {
        const { api, events, request } = start();
        const { abort } = api.GM_xmlhttpRequest(request);
        await vi.advanceTimersByTimeAsync(100);
        abort();
        await vi.advanceTimersByTimeAsync(6_000);

        expect(events).toEqual(["onabort", "onloadend"]);
        expect(registered.size).toBe(0);
      });

      // 与 1.6 相同：页面在后台准备期间关闭，请求照常发出，结束时收尾
      it("准备期间页面关闭时请求仍会发出，结束后移除监听", async () => {
        let finishRule = () => {};
        updateSessionRules.mockImplementationOnce(() => new Promise<void>((resolve) => (finishRule = resolve)));
        const before = NativeXHR.current;
        const { api, request } = start();
        const { abort } = api.GM_xmlhttpRequest(request);
        await vi.advanceTimersByTimeAsync(100);
        abort();
        await vi.advanceTimersByTimeAsync(100);
        finishRule();
        await vi.advanceTimersByTimeAsync(100);
        expect(NativeXHR.current).not.toBe(before);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(registered.size).toBe(EVENTS.length);

        NativeXHR.current.onloadend?.({ type: "loadend" });
        await vi.advanceTimersByTimeAsync(6_000);
        expect(registered.size).toBe(0);
      });
    });
  });
});
