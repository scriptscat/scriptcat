import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EventEmitter from "@Packages/message/event_emitter";
import { connect, sendMessage } from "@Packages/message/client";
import { ScriptEnvTag } from "@Packages/message/consts";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import type { BridgeKeys } from "@Packages/message/bridge_key";
import { MockMessage, MockMessageConnect } from "@Packages/message/mock_message";
import { Server } from "@Packages/message/server";
import type { MessageSend, TMessage } from "@Packages/message/types";
import type { TClientPageLoadInfo, TScriptInfo } from "@App/app/repo/scripts";
import ScriptingRuntime from "./scripting";

const GM_API = "scripting/runtime/gmApi";
const NOT_RUNNING = "script is not running in this context";

const makeScript = (uuid: string) =>
  ({ uuid, name: uuid, namespace: "test", metadata: {}, value: {}, flag: `#-${uuid}` }) as TScriptInfo;

const pageLoadInfo = (inject: string[], content: string[]): TClientPageLoadInfo => ({
  ok: true,
  injectScriptList: inject.map(makeScript),
  contentScriptList: content.map(makeScript),
  envInfo: { sandboxMode: "raw", isIncognito: false, userAgentData: {}, userLanguage: "" },
});

const gmRequest = (uuid: string, param = "") => ({ uuid, api: "GM_test", params: [param], runFlag: "" });

let counter = 0;

async function setup({ waitForKeys = false } = {}) {
  const mainKey = `scripting-test-main-${++counter}`;
  const userKey = `scripting-test-user-${counter}`;
  let respondPageLoad!: (data: TClientPageLoadInfo) => void;
  let failPageLoad!: (error: Error) => void;
  const pageLoad = new Promise<TClientPageLoadInfo>((resolve, reject) => {
    respondPageLoad = resolve;
    failPageLoad = reject;
  });
  let respondKeys!: (keys: BridgeKeys | undefined) => void;
  const keys = new Promise<BridgeKeys | undefined>((resolve) => (respondKeys = resolve));
  let pageLoadRequested = false;
  const pageShown: unknown[] = [];
  // SW 实际收到的 gmApi 请求参数，按到达顺序
  const received: string[] = [];
  const swConnect = new MockMessageConnect(new EventEmitter());
  const sw: MessageSend = {
    async sendMessage<T>({ action, data }: TMessage): Promise<T> {
      if (action === "serviceWorker/runtime/pageLoad") {
        pageLoadRequested = true;
        return { code: 0, data: await pageLoad } as T;
      }
      if (action === "serviceWorker/runtime/pageShow") {
        pageShown.push(data);
        return { code: 0 } as T;
      }
      received.push(data.params[0]);
      return { code: 0, data: `done:${data.params[0]}` } as T;
    },
    async connect({ data }: TMessage) {
      received.push(data.params[0]);
      return swConnect;
    },
  };
  // SW 发给本文档的消息
  const fromSW = new MockMessage(new EventEmitter());
  const runtime = new ScriptingRuntime(new Server("scripting", fromSW), sw);
  runtime.init();
  // SW 有值更新时向本文档打开的 Port
  const portOpened = new Promise((resolve) => fromSW.onConnect(resolve));
  const valuePort = await connect(fromSW, "scripting/runtime/valueUpdates");
  await portOpened;
  const started = runtime.pageLoad(keys);
  if (!waitForKeys) respondKeys({ main: mainKey, user: userKey });
  const content = new CustomEventMessage(userKey, false, ScriptEnvTag.content);
  const inject = new CustomEventMessage(mainKey, false, ScriptEnvTag.inject);
  const contentPage = new Server("content", content);
  const injectPage = new Server("inject", inject);
  // 页面两个环境各自收到的事件与值更新
  const notified: string[] = [];
  // 各环境收到名单时已收到的通知数：在此之前页面还不认识脚本，收到的值更新会被丢弃
  const notifiedBeforeListed: number[] = [];
  const listen = (server: Server) =>
    new Promise<void>((resolve) =>
      server.on("pageLoad", () => {
        notifiedBeforeListed.push(notified.length);
        resolve();
      })
    );
  const listed = Promise.all([listen(contentPage), listen(injectPage)]);
  for (const [env, server] of [
    ["content", contentPage],
    ["inject", injectPage],
  ] as const) {
    server.on("runtime/emitEvent", (data) => void notified.push(`${env}:event:${data.uuid}`));
    server.on("runtime/valueUpdate", (data) => void notified.push(`${env}:value:${data.storageName}`));
    server.on("runtime/valueSnapshot", (data) => void notified.push(`${env}:snapshot:${data.storageName}`));
  }
  const deliveredCodes: unknown[] = [];
  contentPage.on("loadScriptCode", (data) => void deliveredCodes.push(data));
  return {
    page: { content, inject },
    fromSW,
    notified,
    notifiedBeforeListed,
    pageShown,
    deliveredCodes,
    updateValue: (storageName: string) =>
      valuePort.sendMessage({ action: "runtime/valueUpdate", data: { storageName } }),
    sendSnapshot: (storageName: string) =>
      valuePort.sendMessage({ action: "runtime/valueSnapshot", data: { storageName } }),
    received,
    swConnect,
    respondPageLoad,
    failPageLoad,
    started,
    isPageLoadRequested: () => pageLoadRequested,
    respondKeys: () => respondKeys({ main: mainKey, user: userKey }),
    respondNoKeys: () => respondKeys(undefined),
    // 下发名单并等到两个环境都收到
    async deliver(info = pageLoadInfo(["in-page"], ["in-content"])) {
      respondPageLoad(info);
      await listed;
    },
  };
}

describe("scripting 中继 GM 请求", () => {
  beforeEach(() => {
    // 被拒绝的请求会由消息层打印错误
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["inject", "in-page"],
    ["content", "in-content"],
  ] as const)("转发 %s 环境中由本文档下发的脚本的请求", async (env, uuid) => {
    const { page, received, deliver } = await setup();
    await deliver();

    await expect(sendMessage(page[env], GM_API, gmRequest(uuid, "a"))).resolves.toBe("done:a");
    expect(received).toEqual(["a"]);
  });

  it.each([
    ["inject", "未下发的脚本", "not-delivered"],
    ["content", "未下发的脚本", "not-delivered"],
    ["inject", "只下发给 content 的脚本", "in-content"],
    ["content", "只下发给 inject 的脚本", "in-page"],
  ] as const)("拒绝 %s 环境以%s的身份发出的请求", async (env, _, uuid) => {
    const { page, received, deliver } = await setup();
    await deliver();

    await expect(sendMessage(page[env], GM_API, gmRequest(uuid))).rejects.toBe(NOT_RUNNING);
    const con = await connect(page[env], GM_API, gmRequest(uuid));
    const reply = await new Promise((resolve) => con.onMessage(resolve));

    expect(reply).toEqual({ code: -1, message: NOT_RUNNING });
    expect(received).toEqual([]);
  });

  it("名单到达前的请求排队，到达后按发出顺序转发，且先于脚本收到名单后发出的请求", async () => {
    const { page, received, respondPageLoad } = await setup();
    const requests = [
      sendMessage(page.inject, GM_API, gmRequest("early", "1")),
      connect(page.inject, GM_API, gmRequest("early", "2")),
      sendMessage(page.inject, GM_API, gmRequest("not-delivered", "x")).catch((e) => e),
      sendMessage(page.inject, GM_API, gmRequest("early", "3")),
    ];
    const onPageLoad = new Promise<void>((resolve) => {
      page.inject.onMessage(({ action }) => {
        if (action !== "inject/pageLoad") return;
        resolve(sendMessage(page.inject, GM_API, gmRequest("late", "4")));
      });
    });
    // 让出一次事件循环，确认请求停在队列里
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    expect(received).toEqual([]);

    respondPageLoad(pageLoadInfo(["early", "late"], []));

    const [first, , rejected, third] = await Promise.all(requests);
    await onPageLoad;
    expect([first, rejected, third]).toEqual(["done:1", NOT_RUNNING, "done:3"]);
    expect(received).toEqual(["1", "2", "3", "4"]);
  });

  it.each([
    ["返回 ok:false", (ctx: Awaited<ReturnType<typeof setup>>) => ctx.respondPageLoad({ ok: false })],
    ["失败", (ctx: Awaited<ReturnType<typeof setup>>) => ctx.failPageLoad(new Error("page load failed"))],
  ])("pageLoad %s时，排队和后续的请求都以错误结束", async (_, settle) => {
    const ctx = await setup();
    const queued = sendMessage(ctx.page.inject, GM_API, gmRequest("early"));
    const queuedConnect = await connect(ctx.page.inject, GM_API, gmRequest("early"));
    const reply = new Promise((resolve) => queuedConnect.onMessage(resolve));

    settle(ctx);

    await expect(queued).rejects.toBe(NOT_RUNNING);
    await expect(reply).resolves.toEqual({ code: -1, message: NOT_RUNNING });
    await expect(sendMessage(ctx.page.inject, GM_API, gmRequest("early"))).rejects.toBe(NOT_RUNNING);
    expect(ctx.received).toEqual([]);
  });

  it("长连接在两端之间转发消息", async () => {
    const { page, received, swConnect, deliver } = await setup();
    await deliver();

    const con = await connect(page.inject, GM_API, gmRequest("in-page", "stream"));
    const reply = new Promise((resolve) => con.onMessage(resolve));
    await vi.waitFor(() => expect(received).toEqual(["stream"]));
    swConnect.sendMessage({ action: "onload" });

    await expect(reply).resolves.toEqual({ action: "onload" });
  });

  it("排队期间已断开的长连接不再转发", async () => {
    const { page, received, deliver } = await setup();
    const con = await connect(page.inject, GM_API, gmRequest("in-page", "aborted"));
    con.disconnect();
    const after = sendMessage(page.inject, GM_API, gmRequest("in-page", "after"));

    await deliver();
    await after;

    expect(received).toEqual(["after"]);
  });

  it("名单到达后，本地处理的 API 仍同步返回结果", async () => {
    const { page, deliver } = await setup();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    await deliver();

    const response = page.inject.syncSendMessage({
      action: GM_API,
      data: { uuid: "in-page", api: "CAT_createBlobUrl", params: [new Blob(["x"])] },
    });

    expect(response).toEqual({ code: 0, data: "blob:test" });
  });
});

describe("scripting 启动", () => {
  it("读取密钥期间已请求名单，其间的值更新在密钥到达后投递", async () => {
    const { isPageLoadRequested, respondKeys, updateValue, notified, deliver } = await setup({ waitForKeys: true });
    expect(isPageLoadRequested()).toBe(true);
    updateValue("in-page");

    respondKeys();
    await deliver();

    expect(notified).toEqual(["inject:value:in-page"]);
  });

  it("没有密钥时启动失败，不影响处理 service worker 的事件", async () => {
    const { started, respondNoKeys, respondPageLoad, fromSW, notified } = await setup({ waitForKeys: true });
    respondPageLoad(pageLoadInfo(["in-page"], []));

    respondNoKeys();

    await expect(started).rejects.toThrow("bridge keys not found");
    await expect(sendMessage(fromSW, "scripting/runtime/emitEvent", { uuid: "in-page" })).resolves.toBeUndefined();
    expect(notified).toEqual([]);
  });
});

describe("scripting 投递 service worker 的通知", () => {
  // 每个 frame 都有 scripting.js；监听 storage.local 会让任何一次写入的新旧值都投递到所有 frame，见 #1834
  it("不监听 chrome.storage.local 的变化", async () => {
    const addListener = vi.spyOn(chrome.storage.local.onChanged, "addListener");
    const { deliver } = await setup();
    await deliver();

    expect(addListener).not.toHaveBeenCalled();
    addListener.mockRestore();
  });

  it("事件、值更新与快照只投递到脚本所在的环境", async () => {
    const { fromSW, notified, updateValue, sendSnapshot, deliver } = await setup();
    await deliver();

    await sendMessage(fromSW, "scripting/runtime/emitEvent", { uuid: "in-content" });
    await sendMessage(fromSW, "scripting/runtime/emitEvent", { uuid: "in-page" });
    updateValue("in-content");
    updateValue("in-page");
    updateValue("not-delivered");
    sendSnapshot("in-content");
    sendSnapshot("in-page");

    expect(notified).toEqual([
      "content:event:in-content",
      "inject:event:in-page",
      "content:value:in-content",
      "inject:value:in-page",
      "content:snapshot:in-content",
      "inject:snapshot:in-page",
    ]);
  });

  it("名单到达前的值更新在脚本名单交给页面之后才投递，不会因页面还不认识脚本而丢失", async () => {
    const { notified, notifiedBeforeListed, updateValue, deliver } = await setup();
    updateValue("in-content");
    updateValue("not-delivered");
    updateValue("in-page");
    expect(notified).toEqual([]);

    await deliver();

    expect(notified).toEqual(["content:value:in-content", "inject:value:in-page"]);
    expect(notifiedBeforeListed).toEqual([0, 0]);
  });
});

describe("scripting 转交未预注册脚本的代码", () => {
  it("代码只交给 content 环境注入，脚本名单里不再带代码", async () => {
    const { page, deliveredCodes, deliver } = await setup();
    const lists: Record<string, TScriptInfo[]> = {};
    for (const env of ["content", "inject"] as const) {
      page[env].onMessage(({ action, data }) => {
        if (action === `${env}/pageLoad`) lists[env] = data.scripts;
      });
    }
    const info = pageLoadInfo(["in-page", "registered"], ["in-content"]) as Extract<TClientPageLoadInfo, { ok: true }>;
    info.injectScriptList[0].code = "page code";
    info.contentScriptList[0].code = "content code";

    await deliver(info);

    expect(deliveredCodes).toEqual([{ pageCodes: ["page code"], contentCodes: ["content code"] }]);
    expect(lists.inject.map(({ uuid, code }) => [uuid, code])).toEqual([
      ["in-page", ""],
      ["registered", ""],
    ]);
    expect(lists.content.map(({ uuid, code }) => [uuid, code])).toEqual([["in-content", ""]]);
  });
});

describe("scripting bfcache 还原上报", () => {
  const showPage = (persisted: boolean) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 离开页面时，新页面的 pageLoad 已清掉本页的值更新投递登记；还原后要带上仍在运行的 storageName 重新登记
  it.each([
    ["顶层 frame", true],
    ["子 frame", false],
  ])("%s 运行着脚本时，带上它运行的 storageName 与脚本", async (_, isTop) => {
    if (!isTop) vi.spyOn(window, "top", "get").mockReturnValue({} as Window);
    const { pageShown, deliver } = await setup();
    await deliver();

    showPage(true);

    expect(pageShown).toHaveLength(1);
    const [{ storageNames, uuids }] = pageShown as [{ storageNames: string[]; uuids: string[] }];
    expect(storageNames.sort()).toEqual(["in-content", "in-page"]);
    expect(uuids.sort()).toEqual(["in-content", "in-page"]);
  });

  it("子 frame 没有运行脚本时不上报；顶层 frame 仍要上报（Popup 据此判断本页扩展触及得到）", async () => {
    vi.spyOn(window, "top", "get").mockReturnValue({} as Window);
    const sub = await setup();
    vi.restoreAllMocks();
    const top = await setup();
    for (const ctx of [sub, top]) {
      ctx.respondPageLoad({ ok: false });
      await ctx.started;
    }

    showPage(true);

    expect(sub.pageShown).toEqual([]);
    expect(top.pageShown).toEqual([{ storageNames: [], uuids: [] }]);
  });

  it("普通的 pageshow（非 bfcache 还原）不上报", async () => {
    const { pageShown, deliver } = await setup();
    await deliver();

    showPage(false);

    expect(pageShown).toEqual([]);
  });
});
