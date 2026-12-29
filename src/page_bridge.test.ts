import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ScriptEnvTag } from "@Packages/message/consts";
import { pageAddEventListener } from "@Packages/message/common";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { Server } from "@Packages/message/server";
import type { ScriptLoadInfo } from "@App/app/repo/scripts";
import { answerIncognitoQuery } from "@Packages/message/incognito_query";
import { sendMessage } from "@Packages/message/client";
import { RemotePeer } from "@Packages/message/remote_peer";
import { SyncChannel } from "@Packages/message/sync_channel";
import { encodeRValue } from "@App/pkg/utils/message_value";
import { pageValueConverter } from "./app/service/content/page/page_values";
import { PageLauncher, type ScriptRegistrar } from "./app/service/content/page_launcher";
import { compilePreInjectScript } from "./app/service/content/utils";

const keys = { main: "page-bridge-test-main", user: "page-bridge-test-user" };

const originalWindow = window;
let registrar: ScriptRegistrar;

// MAIN 与 USER_SCRIPT 环境各有自己的 window
const { location, addEventListener, removeEventListener } = window;
const pages = {
  [ScriptEnvTag.inject]: { location, addEventListener, removeEventListener },
  [ScriptEnvTag.content]: { location, addEventListener, removeEventListener },
};

// 按扩展执行早期脚本的方式，把脚本交给已加载的 inject.js / content.js
function runEarlyScript(envTag: ScriptEnvTag, script: ScriptLoadInfo, run: (this: Record<string, any>) => void) {
  vi.stubGlobal("runEarly", run);
  const isInject = envTag === ScriptEnvTag.inject;
  const via = isInject ? "launch" : "entry";
  const key = isInject ? keys.main : keys.user;
  const code = compilePreInjectScript(script, "runEarly.call(this)", { via, key, notice: "ready" });
  const page = pages[envTag] as Record<string, any>;
  if (isInject) {
    registrar.open("entry");
    const { entry } = page;
    registrar.close("entry");
    new Function("register", `(${code})(register)`)(entry);
  } else {
    new Function("window", "performance", code)(page, { addEventListener: pageAddEventListener });
  }
}

const makeScript = (uuid: string, grant: string[], extra: Partial<ScriptLoadInfo> = {}) =>
  ({
    uuid,
    name: uuid,
    namespace: "test",
    flag: `#-${uuid}`,
    metadata: { grant, "early-start": [""], "run-at": ["document-start"] },
    value: {},
    resource: {},
    ...extra,
  }) as unknown as ScriptLoadInfo;

/** 启动脚本，返回脚本的全局对象 */
const startScript = (envTag: ScriptEnvTag, script: ScriptLoadInfo): Record<string, any> => {
  const scopes: Record<string, any>[] = [];
  runEarlyScript(envTag, script, function () {
    scopes.push(this);
  });
  return scopes[0];
};
const startPageScript = (script: ScriptLoadInfo) => startScript(ScriptEnvTag.inject, script);

describe("页面环境的消息桥", () => {
  beforeAll(async () => {
    answerIncognitoQuery(); // 隐身窗口中 scripting.js 先于两个环境执行
    vi.stubGlobal("MainBridgeKey", keys.main);
    vi.stubGlobal("UserBridgeKey", keys.user);
    vi.stubGlobal("NoticeName", "ready");
    vi.stubGlobal("PageRuntimeCode", ""); // 两个环境在此分别加载
    // 用例在 jsdom 中分别 import content 与 inject，未经过 PageLauncher.launch，因此显式放行握手
    const confirmReady = vi.spyOn(PageLauncher.prototype, "confirmReady").mockImplementation((opened) => {
      registrar = opened;
      return true;
    });
    vi.stubGlobal("window", pages[ScriptEnvTag.content]);
    await import("./content.js");
    vi.stubGlobal("window", pages[ScriptEnvTag.inject]);
    await import("./inject.js");
    confirmReady.mockRestore();
    vi.stubGlobal("window", originalWindow);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["inject", ScriptEnvTag.inject],
    ["content", ScriptEnvTag.content],
  ])("%s 的早期脚本在 scripting 就绪前可同步操作 DOM，发出的 GM 请求也不会丢失", async (env, envTag) => {
    const uuid = `early-${env}`;
    const connect = vi.spyOn(CustomEventMessage.prototype, "connect");
    let element: Element | undefined;
    runEarlyScript(envTag, makeScript(uuid, ["GM_addElement", "GM_xmlhttpRequest"]), function () {
      element = this.GM_addElement("div", { id: uuid });
      this.GM_xmlhttpRequest({ url: "https://example.com/" });
    });
    expect(element?.id).toBe(uuid);
    expect(element?.isConnected).toBe(true);
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());

    // 请求发出后 scripting.js 才就绪
    const request = new Promise((resolve) => {
      new Server("scripting", new CustomEventMessage(keys.user, true, envTag)).on("runtime/gmApi", resolve);
    });

    await expect(request).resolves.toMatchObject({ uuid, api: "GM_xmlhttpRequest" });
  });

  it.each([
    ["inject", ScriptEnvTag.inject, "raw"],
    ["content", ScriptEnvTag.content, "dom"],
  ])(
    "%s 的早期脚本在隐身窗口中一启动就读到 isIncognito 为 true、sandboxMode 为所在环境",
    (env, envTag, sandboxMode) => {
      let info: Record<string, unknown> = {};
      runEarlyScript(envTag, makeScript(`incognito-${env}`, ["GM_getValue"]), function () {
        info = { ...this.GM_info };
      });
      expect(info).toMatchObject({ isIncognito: true, sandboxMode });
    }
  );

  it("省略 GM_addElement 的属性时，网页不能借 Array.prototype 补上", () => {
    const { GM_addElement } = startPageScript(makeScript("add-element", ["GM_addElement"]));
    // 测试里各环境共用同一个原型，赋值要照常进行
    for (const index of [1, 2]) {
      Object.defineProperty(Array.prototype, index, {
        configurable: true,
        get: () => ({ "data-injected": "yes" }),
        set(value) {
          Object.defineProperty(this, index, { value, writable: true, enumerable: true, configurable: true });
        },
      });
    }
    let element: Element;
    try {
      element = GM_addElement("div");
    } finally {
      for (const index of [1, 2]) Reflect.deleteProperty(Array.prototype, index);
    }
    expect(element.tagName).toBe("DIV");
    expect(element.getAttributeNames()).toEqual([]);
  });

  describe("页面脚本的存储值", () => {
    const saved = { text: "saved", zero: 0, empty: "", nil: null, object: { a: [1] }, 2: "two", 1: "one" };
    const grants = [
      "GM_getValue",
      "GM.getValue",
      "GM_getValues",
      "GM.getValues",
      "GM_listValues",
      "GM.listValues",
      "GM_setValue",
      "GM_setValues",
      "GM_deleteValue",
      "GM_deleteValues",
      "GM_addValueChangeListener",
    ];
    const start = (env: ScriptEnvTag, uuid: string) =>
      startScript(env, makeScript(uuid, grants, { value: structuredClone(saved) }));

    it.each<[string, (gm: Record<string, any>) => unknown]>([
      ["读取各类值", (gm) => Object.keys(saved).map((key) => gm.GM_getValue(key, "default"))],
      ["没有的值取默认值", (gm) => [gm.GM_getValue("missing"), gm.GM_getValue("missing", { d: 1 })]],
      ["异步读取", (gm) => Promise.all([gm.GM.getValue("object"), gm.GM.getValue("missing", 1), gm.GM.listValues()])],
      ["全部值", (gm) => gm.GM_getValues()],
      ["按名单取多个值", (gm) => gm.GM_getValues(["text", "missing", "nil"])],
      ["按默认值取多个值", (gm) => gm.GM.getValues({ text: "d", missing: "d", other: undefined })],
      ["名称的次序", (gm) => gm.GM_listValues()],
      [
        "写入后立即读到，且与原对象无关",
        (gm) => {
          const value = { list: [1], date: new Date(0), skipped: undefined };
          gm.GM_setValue("object", value);
          value.list.push(2);
          return [gm.GM_getValue("object"), gm.GM_getValue("object") === gm.GM_getValue("object")];
        },
      ],
      [
        "批量写入与删除",
        (gm) => {
          gm.GM_setValues({ added: { b: 1 }, text: undefined, zero: 1 });
          gm.GM_deleteValue("empty");
          gm.GM_deleteValues(["nil", "missing"]);
          return gm.GM_getValues();
        },
      ],
    ])("%s：与 @inject-into content 的脚本结果相同", async (title, run) => {
      const [page, content] = [ScriptEnvTag.inject, ScriptEnvTag.content].map((env) => start(env, `${env}-${title}`));
      const expected = await run(content);
      expect(expected).toBeDefined();
      expect(await run(page)).toEqual(expected);
    });

    it("值变更的监听函数读得到此前写入的值，且逐项按次序触发", async () => {
      const gm = start(ScriptEnvTag.inject, "listener");
      const seen: unknown[] = [];
      for (const key of ["a", "b"]) {
        gm.GM_addValueChangeListener(key, (name: string, oldValue: unknown, value: unknown, remote: boolean) => {
          seen.push([name, oldValue, value, remote, gm.GM_getValue("a"), gm.GM_getValue("b")]);
        });
      }
      const scripting = new CustomEventMessage(keys.user, true, ScriptEnvTag.inject);
      await sendMessage(scripting, "inject/runtime/valueUpdate", {
        uuid: "listener",
        storageName: "listener",
        entries: [
          ["a", encodeRValue({ n: 1 }), encodeRValue(undefined)],
          ["unwatched", encodeRValue(9), encodeRValue(undefined)],
          ["b", encodeRValue(2), encodeRValue(undefined)],
        ],
        sender: { runFlag: "other", tabId: 1 },
        valueUpdated: true,
      });
      expect(seen).toEqual([
        ["a", undefined, { n: 1 }, true, { n: 1 }, undefined],
        ["b", undefined, 2, true, { n: 1 }, 2],
      ]);
      expect(gm.GM_getValue("unwatched")).toBe(9);
    });
  });

  it("页面脚本以 GM_addElement 添加的元素带有事件处理函数，事件对象是页面里的事件", () => {
    const { GM_addElement } = startPageScript(makeScript("add-element", ["GM_addElement"]));
    const onclick = vi.fn();
    const button = GM_addElement(document.body, "button", { id: "added", textContent: "ok", tabIndex: 3, onclick });
    expect(button).toBe(document.getElementById("added"));
    expect(button.textContent).toBe("ok");
    button.onclick(new MouseEvent("click"));
    expect(onclick.mock.calls[0][0]).toBeInstanceOf(MouseEvent);
    expect(() => GM_addElement(document.body, 1)).toThrow("'tagName' of GM_addElement shall be a string");
    expect(() => GM_addElement("div", "text")).toThrow("'attrs' of GM_addElement shall be an object");
  });

  it("默认值是冻结的对象时，异步读取照常得到它", async () => {
    const { GM } = startPageScript(makeScript("frozen-default", ["GM.getValue"]));
    const defaultValue = Object.freeze({ a: 1 });
    await expect(GM.getValue("missing", defaultValue)).resolves.toBe(defaultValue);
  });

  it("页面里有 @unwrap 脚本时，共享存储的其他脚本照常收到值更新", async () => {
    const scripting = new CustomEventMessage(keys.user, true, ScriptEnvTag.inject);
    const unwrapped = makeScript("unwrapped", ["GM_getValue"]);
    Object.assign(unwrapped.metadata, { unwrap: [""], storagename: ["shared"] });
    await sendMessage(scripting, "inject/pageLoad", { scripts: [unwrapped], envInfo: {} });
    const other = makeScript("shares-storage", ["GM_getValue"]);
    other.metadata.storagename = ["shared"];
    const gm = startPageScript(other);
    await sendMessage(scripting, "inject/runtime/valueUpdate", {
      uuid: "unwrapped",
      storageName: "shared",
      entries: [["key", encodeRValue("new"), encodeRValue(undefined)]],
      sender: { runFlag: "other", tabId: 1 },
      valueUpdated: true,
    });
    expect(gm.GM_getValue("key")).toBe("new");
  });

  it("GM.info 与 GM_info 是同一对象，脚本可以改写它而不影响其他脚本", () => {
    const first = startPageScript(makeScript("info-1", ["GM_log"]));
    const second = startPageScript(makeScript("info-2", ["GM_log"]));
    expect(first.GM.info).toBe(first.GM_info);
    first.GM_info.script.name = "changed";
    expect(second.GM_info.script.name).toBe("info-2");
    expect(second.GM_info.scriptHandler).toBe("ScriptCat");
  });

  it("只挂载脚本已声明权限的 GM 函数，名称的层级与 @inject-into content 相同", () => {
    const grants = ["GM_cookie", "GM.xmlHttpRequest", "window.close", "CAT.agent.dom"];
    const shape = (value: unknown, depth = 0): unknown =>
      depth < 4 && value && /object|function/.test(typeof value)
        ? Object.fromEntries(Object.keys(value).map((key) => [key, shape((value as any)[key], depth + 1)]))
        : typeof value;
    const read = (env: ScriptEnvTag) => {
      let result: unknown;
      runEarlyScript(env, makeScript(`shape-${env}`, grants), function () {
        const { info: _, ...GM } = this.GM;
        const names = Object.keys(this).filter((name) => /^(GM_|CAT)/.test(name) && name !== "GM_info");
        result = { names, GM: shape(GM), CAT: shape(this.CAT), cookie: shape(this.GM_cookie), close: this.close.name };
      });
      return result;
    };
    const page = read(ScriptEnvTag.inject) as Record<string, any>;
    expect(page.names).toContain("GM_cookie");
    expect(page.names).not.toContain("GM_setValue");
    expect(page).toEqual(read(ScriptEnvTag.content));
  });

  // 冒充页面的一方会一直应答 content.js，因此放在最后
  it("持有 MAIN 密钥也只能登记脚本，或以运行中的脚本的身份调用它已声明的 GM 函数", () => {
    startPageScript(makeScript("granted", ["GM_getResourceText"]));
    const { sendMessage } = CustomEventMessage.prototype;
    const sent = vi.spyOn(CustomEventMessage.prototype, "sendMessage").mockImplementation(sendMessage);
    const methods = {};
    const page = new RemotePeer<Record<string, (...args: any[]) => any>>(
      new SyncChannel(keys.main, "page"),
      methods,
      pageValueConverter
    );

    expect(() => page.invoke("callApi", ["granted", "GM_cookie", ["list", {}]])).toThrow("GM_cookie is not granted");
    expect(() => page.invoke("callApi", ["granted", "constructor", []])).toThrow("constructor is not granted");
    expect(() => page.invoke("callApi", ["not-running", "GM_log", ["x"]])).toThrow("not running in this context");
    for (const name of ["pageLoad", "loadScriptCode", "runtime/valueUpdate", "constructor", "toString"]) {
      expect(() => page.invoke(name, [])).toThrow("no longer available");
    }
    expect(sent).not.toHaveBeenCalled();
  });
});
