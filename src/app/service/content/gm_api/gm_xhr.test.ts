import { describe, expect, it, vi } from "vitest";
import type { Message, MessageConnect, TMessage } from "@Packages/message/types";
import type { ScriptRunResource } from "@App/app/repo/scripts";
import GMApi from "./gm_api";

type Details = Partial<GMTypes.XHRDetails>;

/** 由用例扮演后台：respond 送回后台的消息 */
const createApi = () => {
  let receive: ((message: TMessage) => void) | undefined;
  let establish: () => void;
  const established = new Promise<void>((resolve) => (establish = resolve));
  const disconnect = vi.fn();
  const connection = {
    onMessage: (callback) => (receive = callback),
    sendMessage: vi.fn(),
    onDisconnect: vi.fn(),
    disconnect,
  } satisfies MessageConnect;
  const connect = vi.fn(() => established.then(() => connection));
  const api = new GMApi("test", { connect } as unknown as Message, { uuid: "xhr", value: {} } as ScriptRunResource);
  const respond = (action: string, data: object = {}) =>
    receive!({ action, data: { readyState: 4, status: 200, statusText: "", responseHeaders: "", ...data } });
  const connected = async () => {
    establish();
    await vi.waitFor(() => expect(receive).toBeDefined());
  };
  return { api, connect, establish: establish!, connected, disconnect, respond };
};

const recordEvents = () => {
  const events: string[] = [];
  const names = ["onload", "onerror", "onabort", "ontimeout", "onloadend"] as const;
  const handlers = Object.fromEntries(names.map((name) => [name, () => events.push(name)])) as Details;
  return { events, handlers };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("取消 GM_xmlhttpRequest", () => {
  it("发起后立即取消时不发出请求，依次触发 onabort 与 onloadend", async () => {
    const { api, connect } = createApi();
    const { events, handlers } = recordEvents();

    api.GM_xmlhttpRequest({ url: "https://example.com/", ...handlers }).abort();
    await vi.waitFor(() => expect(events).toEqual(["onabort", "onloadend"]));

    expect(connect).not.toHaveBeenCalled();
  });

  it("正在建立连接时取消，连接建立后立即断开", async () => {
    const { api, connect, establish, disconnect } = createApi();
    const { events, handlers } = recordEvents();
    const request = api.GM_xmlhttpRequest({ url: "https://example.com/", ...handlers });
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());

    request.abort();
    establish();

    await vi.waitFor(() => expect(events).toEqual(["onabort", "onloadend"]));
    expect(disconnect).toHaveBeenCalled();
  });

  it("重复取消、完成后再取消都不会再次触发回调", async () => {
    const { api, connected, respond } = createApi();
    const { events, handlers } = recordEvents();
    const request = api.GM_xmlhttpRequest({ url: "https://example.com/", ...handlers });
    await connected();
    respond("onload");
    respond("onloadend");
    await flush();

    request.abort();
    request.abort();
    await flush();

    expect(events).toEqual(["onload", "onloadend"]);
  });

  it.each([
    ["发起后立即取消", false],
    ["连接建立后取消", true],
  ])("没有设置 onabort 时，%s后 GM.xmlHttpRequest 的 Promise 不会结束", async (_, waitForConnection) => {
    const { api, connected } = createApi();
    const settled = vi.fn();
    const onloadend = vi.fn();
    const request = api["GM.xmlHttpRequest"]({ url: "https://example.com/", onloadend });
    request.then(settled, settled);
    if (waitForConnection) await connected();

    request.abort();

    await vi.waitFor(() => expect(onloadend).toHaveBeenCalledOnce());
    await flush();
    expect(settled).not.toHaveBeenCalled();
  });

  it("设置了 onabort 时，取消使 GM.xmlHttpRequest 的 Promise 以 AbortError 拒绝", async () => {
    const { api, connected } = createApi();
    const onabort = vi.fn();
    const request = api["GM.xmlHttpRequest"]({ url: "https://example.com/", onabort });
    await connected();

    request.abort();

    await expect(request).rejects.toBe("AbortError");
    expect(onabort).toHaveBeenCalledOnce();
  });
});

describe("responseType 为 stream 时的响应", () => {
  const openStream = async () => {
    const background = createApi();
    let response: ReadableStream<Uint8Array> | undefined;
    const request = background.api.GM_xmlhttpRequest({
      url: "https://example.com/",
      responseType: "stream",
      onloadstart: (r) => (response = r.response as unknown as ReadableStream<Uint8Array>),
    });
    await background.connected();
    background.respond("onloadstart", { readyState: 2 });
    background.respond("append_chunk_stream", { chunk: btoa("a") });
    await vi.waitFor(() => expect(response).toBeDefined());
    return { ...background, request, reader: response!.getReader() };
  };

  it("请求完成后，读完数据即结束", async () => {
    const { respond, reader } = await openStream();
    respond("onreadystatechange");
    respond("onload");
    respond("onloadend");

    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([97]) });
    expect((await reader.read()).done).toBe(true);
  });

  it.each([
    ["onerror", { error: "network" }, "network"],
    ["ontimeout", {}, "TimeoutError"],
  ])("请求以 %s 结束时，读取以错误结束，不会被当成完整的数据", async (action, data, message) => {
    const { respond, reader } = await openStream();
    await reader.read();
    const next = reader.read();
    respond("onreadystatechange", { status: 0 });
    respond(action, data);
    respond("onloadend");

    await expect(next).rejects.toMatchObject({ message });
  });

  it("取消请求时，读取以 AbortError 结束", async () => {
    const { request, reader } = await openStream();
    await reader.read();
    const next = reader.read();
    request.abort();

    await expect(next).rejects.toMatchObject({ name: "AbortError" });
  });

  it("脚本提前停止读取后，其余数据与 onloadend 不受影响", async () => {
    const { api, connected, respond } = createApi();
    const onloadend = vi.fn();
    api.GM_xmlhttpRequest({
      url: "https://example.com/",
      responseType: "stream",
      onloadstart: (r) => void (r.response as unknown as ReadableStream).cancel(),
      onloadend,
    });
    await connected();
    respond("onloadstart", { readyState: 2 });
    respond("append_chunk_stream", { chunk: btoa("a") });
    respond("onloadend");

    await vi.waitFor(() => expect(onloadend).toHaveBeenCalledOnce());
  });
});
