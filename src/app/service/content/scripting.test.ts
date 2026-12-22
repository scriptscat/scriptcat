import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IGetSender, Server } from "@Packages/message/server";
import type { MessageConnect, MessageSend, TMessage } from "@Packages/message/types";
import type { CustomEventMessage } from "@Packages/message/custom_event_message";
import ScriptingRuntime from "./scripting";
import type { ValueUpdateDataEncoded } from "./types";

type Handler = (data: any) => any;

type ConnectHandler = (data: unknown, sender: IGetSender) => unknown;

const createServer = () => {
  const handlers = new Map<string, Handler & ConnectHandler>();
  return {
    server: {
      on: (name: string, fn: Handler & ConnectHandler) => handlers.set(name, fn),
    } as unknown as Server,
    handlers,
  };
};

// SW 向本 frame 打开的 Port：首条消息路由到 runtime/valueUpdates 处理器，之后每条消息带一个值更新
const connectFromServiceWorker = (ext: ReturnType<typeof createServer>) => {
  const listeners: Array<(msg: TMessage) => void> = [];
  const con = {
    onMessage: (fn: (msg: TMessage) => void) => listeners.push(fn),
    sendMessage: vi.fn(),
    disconnect: vi.fn(),
    onDisconnect: vi.fn(),
  } as MessageConnect;
  ext.handlers.get("runtime/valueUpdates")!(undefined, { getConnect: () => con } as unknown as IGetSender);
  return (data: unknown, action = "runtime/valueUpdate") => {
    for (const fn of listeners) fn({ action, data });
  };
};

const createPageSender = () => {
  const sendMessage = vi.fn().mockResolvedValue({ code: 0, data: undefined });
  return { sender: { sendMessage } as unknown as CustomEventMessage, sendMessage };
};

const valueUpdate = (storageName: string): ValueUpdateDataEncoded => ({
  id: "id-1",
  entries: [["k", "v", undefined] as any],
  uuid: "uuid-1",
  storageName,
  sender: { runFlag: "", tabId: 1 },
  valueUpdated: true,
});

const actionsOf = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(([msg]) => msg.action);

const setup = (pageLoadData?: unknown) => {
  const ext = createServer();
  const page = createServer();
  const toContent = createPageSender();
  const toInject = createPageSender();
  const toExt = vi.fn().mockResolvedValue({ code: 0, data: pageLoadData ?? { ok: false } });
  const senderToExt = { sendMessage: toExt } as unknown as MessageSend;
  const runtime = new ScriptingRuntime(ext.server, page.server, senderToExt, toContent.sender, toInject.sender);
  runtime.init();
  return { runtime, ext, toContent, toInject, toExt };
};

const loadedPage = {
  ok: true,
  injectScriptList: [{ uuid: "a", metadata: { storagename: ["page-store"] } }],
  contentScriptList: [{ uuid: "b", metadata: { storagename: ["content-store"] } }],
  envInfo: {},
};

describe("ScriptingRuntime 值更新投递", () => {
  let storageListeners: Array<(changes: Record<string, chrome.storage.StorageChange>) => void>;
  let originalOnChanged: unknown;

  beforeEach(() => {
    storageListeners = [];
    originalOnChanged = (chrome.storage.local as any).onChanged;
    (chrome.storage.local as any).onChanged = {
      addListener: (fn: (typeof storageListeners)[number]) => storageListeners.push(fn),
    };
  });

  afterEach(() => {
    (chrome.storage.local as any).onChanged = originalOnChanged;
  });

  // 每个页面的每个 frame 都有 scripting.js；若它监听 storage.local，任何一次 local 写入
  // （包括整包 value:*）的新旧值都会被序列化投递到所有 frame，见 #1834。
  it("chrome.storage.local 的变化不会被转发给页面", async () => {
    const { toContent, toInject } = setup();

    for (const fn of storageListeners) {
      fn({
        valueUpdateDelivery: { newValue: { rId: "1", sendData: valueUpdate("s1") } },
        "value:s1": { newValue: { data: { k: "v" } }, oldValue: { data: {} } },
      });
    }
    await Promise.resolve();

    expect(storageListeners).toHaveLength(0);
    expect(toContent.sendMessage).not.toHaveBeenCalled();
    expect(toInject.sendMessage).not.toHaveBeenCalled();
  });

  it("pageLoad 之后，SW 经 Port 送来的更新按 storageName 只转发给运行它的一侧", async () => {
    const { runtime, ext, toContent, toInject } = setup(loadedPage);
    runtime.pageLoad();
    await vi.waitFor(() => expect(actionsOf(toInject.sendMessage)).toContain("inject/pageLoad"));
    toContent.sendMessage.mockClear();
    toInject.sendMessage.mockClear();

    const send = connectFromServiceWorker(ext);
    send(valueUpdate("page-store"));
    send(valueUpdate("other-store"));
    send(valueUpdate("content-store"));

    expect(toInject.sendMessage.mock.calls.map(([msg]) => [msg.action, msg.data.storageName])).toEqual([
      ["inject/runtime/valueUpdate", "page-store"],
    ]);
    expect(toContent.sendMessage.mock.calls.map(([msg]) => [msg.action, msg.data.storageName])).toEqual([
      ["content/runtime/valueUpdate", "content-store"],
    ]);
  });

  it("pageLoad 尚未返回时，更新同时转发给 page 与 content", () => {
    const { ext, toContent, toInject } = setup();

    connectFromServiceWorker(ext)(valueUpdate("any-store"));

    expect(actionsOf(toContent.sendMessage)).toEqual(["content/runtime/valueUpdate"]);
    expect(actionsOf(toInject.sendMessage)).toEqual(["inject/runtime/valueUpdate"]);
  });
});

describe("ScriptingRuntime 值快照", () => {
  it("值快照只转发给运行该脚本的一侧", async () => {
    const { runtime, ext, toContent, toInject } = setup(loadedPage);
    runtime.pageLoad();
    await vi.waitFor(() => expect(actionsOf(toInject.sendMessage)).toContain("inject/pageLoad"));
    toContent.sendMessage.mockClear();
    toInject.sendMessage.mockClear();
    const snapshot = { uuid: "a", storageName: "page-store", value: { k: 1 } };

    connectFromServiceWorker(ext)(snapshot, "runtime/valueSnapshot");

    expect(toInject.sendMessage.mock.calls.map(([msg]) => msg)).toEqual([
      { action: "inject/runtime/valueSnapshot", data: snapshot },
    ]);
    expect(toContent.sendMessage).not.toHaveBeenCalled();
  });
});

describe("ScriptingRuntime bfcache 还原上报", () => {
  const pageShowCalls = (toExt: ReturnType<typeof vi.fn>) =>
    toExt.mock.calls.filter(([msg]) => msg.action.endsWith("/pageShow")).map(([msg]) => msg.data);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 离开页面时，新页面的 pageLoad 已清掉本页的值更新投递登记；还原后要带上仍在运行的 storageName 重新登记
  it.each([
    ["顶层 frame", true],
    ["子 frame", false],
  ])("%s 运行着脚本时，pageShow 带上它运行的 storageName 与脚本", async (_label, isTop) => {
    if (!isTop) vi.spyOn(window, "top", "get").mockReturnValue({} as Window);
    const { runtime, toExt, toInject } = setup(loadedPage);
    runtime.pageLoad();
    await vi.waitFor(() => expect(actionsOf(toInject.sendMessage)).toContain("inject/pageLoad"));

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    expect(pageShowCalls(toExt)).toEqual([{ storageNames: ["page-store", "content-store"], uuids: ["a", "b"] }]);
  });

  it("子 frame 没有运行脚本时不上报；顶层 frame 仍要上报（Popup 据此判断本页扩展触及得到）", async () => {
    vi.spyOn(window, "top", "get").mockReturnValue({} as Window);
    const sub = setup({ ok: false });
    sub.runtime.pageLoad();
    vi.restoreAllMocks();
    const top = setup({ ok: false });
    top.runtime.pageLoad();
    await vi.waitFor(() => expect(top.toExt).toHaveBeenCalled());

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    expect(pageShowCalls(sub.toExt)).toEqual([]);
    expect(pageShowCalls(top.toExt)).toEqual([{ storageNames: [], uuids: [] }]);
  });

  it("普通的 pageshow（非 bfcache 还原）不上报", async () => {
    const { runtime, toExt, toInject } = setup(loadedPage);
    runtime.pageLoad();
    await vi.waitFor(() => expect(actionsOf(toInject.sendMessage)).toContain("inject/pageLoad"));

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));

    expect(pageShowCalls(toExt)).toEqual([]);
  });
});
