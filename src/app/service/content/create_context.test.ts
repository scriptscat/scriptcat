import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ScriptLoadInfo, TScriptInfo } from "@App/app/repo/scripts";
import { encodeRValue } from "@App/pkg/utils/message_value";
import { createContext } from "./create_context";
import { captureGlobals, createProxyContext, type RealmRoots } from "./page/sandbox_window";
import { trimScriptInfo } from "./utils";

type AnyRecord = Record<PropertyKey, any>;

const REALM_INTRINSIC_KEYS = [
  "Object",
  "Function",
  "Array",
  "String",
  "Number",
  "Boolean",
  "RegExp",
  "Date",
  "Error",
  "Promise",
  "Map",
  "Set",
  "Symbol",
  "BigInt",
  "JSON",
  "Math",
  "Reflect",
] as const;

/**
 * 這個 event target 只實作 createProxyContext 真正依賴的 contract。
 * 它不依賴 happy-dom 的 Window、WindowProxy 或原生事件實作，讓事件測試只驗證
 * createEventProp 的註冊/移除/handleEvent 狀態機。
 */
class DeterministicEventTarget {
  private readonly listeners = new Map<string, Set<EventListener | EventListenerObject>>();

  addEventListener(type: string, listener: EventListener | EventListenerObject | null) {
    if (!listener) return;
    let entries = this.listeners.get(type);
    if (!entries) this.listeners.set(type, (entries = new Set()));
    entries.add(listener);
  }

  removeEventListener(type: string, listener: EventListener | EventListenerObject | null) {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event) {
    for (const listener of [...(this.listeners.get(event.type) || [])]) {
      if (typeof listener === "function") listener.call(undefined, event);
      else listener.handleEvent(event);
    }
    return true;
  }

  listenerCount(type: string) {
    return this.listeners.get(type)?.size || 0;
  }
}

const createSplitRealmRoots = () => {
  const eventTarget = new DeterministicEventTarget();
  const realmGlobal = Object.create(null) as AnyRecord;
  const hostWindowPrototype = Object.create(null) as AnyRecord;
  const hostWindow = Object.create(hostWindowPrototype) as AnyRecord;

  // PseudoWindow 的 identity/brand 證據。
  hostWindow[Symbol.toStringTag] = "Window";
  hostWindow.constructor = class HostWindow {};
  Object.defineProperty(hostWindow, "__proto__", {
    configurable: true,
    enumerable: false,
    value: hostWindowPrototype,
    writable: false,
  });

  // 用 object literal method 產生「無 prototype、但不是 native」的 host method。
  // createGlobalSnapshot 會把它放入 protoBaseDescs，materializeDescriptor 再綁定 hostWindow。
  const hostMethods = {
    addEventListener(type: string, listener: any) {
      return eventTarget.addEventListener(type, listener);
    },
    removeEventListener(type: string, listener: any) {
      return eventTarget.removeEventListener(type, listener);
    },
    dispatchEvent(event: Event) {
      return eventTarget.dispatchEvent(event);
    },
    dynamicPrototypeMethod(this: unknown) {
      return this;
    },
  };
  hostWindowPrototype.addEventListener = hostMethods.addEventListener;
  hostWindowPrototype.removeEventListener = hostMethods.removeEventListener;
  hostWindowPrototype.dispatchEvent = hostMethods.dispatchEvent;
  hostWindowPrototype.dynamicPrototypeMethod = hostMethods.dynamicPrototypeMethod;
  Object.defineProperty(hostWindowPrototype, "dynamicPrototypeValue", {
    configurable: true,
    enumerable: true,
    value: { source: "prototype" },
    writable: false,
  });

  // 兩個 root 都有，但刻意讓 realmGlobal own descriptor 勝出。
  const runtimeGlobal = globalThis as AnyRecord;
  for (const key of REALM_INTRINSIC_KEYS) {
    realmGlobal[key] = runtimeGlobal[key];
  }
  realmGlobal.realmOnly = "realm-value";
  Object.defineProperty(realmGlobal, "realmAccessor", {
    configurable: true,
    enumerable: true,
    get() {
      return this === realmGlobal ? "realm-receiver" : "wrong-receiver";
    },
  });

  const TestEvent = class TestEvent {
    type: string;

    constructor(type: string) {
      this.type = type;
    }
  };
  hostWindow.Event = TestEvent;
  hostWindow.EventTarget = class HostEventTarget {};

  // 只有必要的 document 保留為 host own；普通動態頁面屬性放在 prototype，
  // 避免和 hostOnlySecret 的隔離負向 regression 混成同一種 fixture。
  hostWindow.document = { owner: hostWindow };
  hostWindowPrototype.dynamicHostValue = { source: "host" };
  hostWindowPrototype.dynamicHostMethod = {
    dynamicHostMethod(this: unknown) {
      return this;
    },
  }.dynamicHostMethod;

  let dynamicHostAccessorValue = "host-value";
  Object.defineProperty(hostWindowPrototype, "dynamicHostAccessor", {
    configurable: true,
    enumerable: true,
    get() {
      return this === hostWindow ? dynamicHostAccessorValue : "wrong-receiver";
    },
    set(value) {
      dynamicHostAccessorValue = this === hostWindow ? value : "wrong-receiver";
    },
  });
  hostWindowPrototype.hostNativeCallable = Object.prototype.valueOf;

  Object.defineProperty(hostWindowPrototype, "location", {
    configurable: true,
    enumerable: true,
    get() {
      return this === hostWindow ? { href: "https://example.test/" } : undefined;
    },
    set() {
      // setter 只用來驗證 receiver；不改變 location object。
    },
  });

  const NodeLike = function NodeLike() {};
  (NodeLike as AnyRecord).ELEMENT_NODE = 1;
  hostWindow.NodeLike = NodeLike;

  const FilterLike = () => undefined;
  (FilterLike as AnyRecord).SHOW_TEXT = 4;
  hostWindow.FilterLike = FilterLike;

  const XMLHttpRequestLike = class XMLHttpRequestLike {};
  (XMLHttpRequestLike as AnyRecord).DONE = 4;
  hostWindow.XMLHttpRequestLike = XMLHttpRequestLike;

  Object.defineProperty(hostWindow, "onload", {
    configurable: true,
    enumerable: true,
    get: () => null,
    set: () => undefined,
  });
  Object.defineProperty(hostWindow, "oncustomcompat", {
    configurable: true,
    enumerable: true,
    get: () => null,
    set: () => undefined,
  });
  Object.defineProperty(hostWindowPrototype, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => null,
    set: () => undefined,
  });

  hostWindow.window = hostWindow;
  hostWindow.self = hostWindow;
  hostWindow.globalThis = hostWindow;
  hostWindow.top = hostWindow;
  hostWindow.parent = hostWindow;
  hostWindow.frames = hostWindow;

  const roots: RealmRoots = { realmGlobal, hostWindow };
  return { roots, eventTarget, hostWindow, hostWindowPrototype, realmGlobal, TestEvent };
};

const createSharedRealmRoots = () => {
  const fixture = createSplitRealmRoots();
  const runtimeGlobal = globalThis as AnyRecord;
  for (const key of REALM_INTRINSIC_KEYS) {
    fixture.hostWindow[key] = runtimeGlobal[key];
  }

  return {
    ...fixture,
    roots: {
      realmGlobal: fixture.hostWindow,
      hostWindow: fixture.hostWindow,
    } as RealmRoots,
  };
};

const createDefaultRootWindow = () => createSplitRealmRoots();

const createNavigableWindowFixture = () => {
  const fixture = createDefaultRootWindow();
  const navigation = new DeterministicEventTarget();
  let href = "https://example.test/";
  const location = Object.create(null) as AnyRecord;
  Object.defineProperty(location, "href", {
    configurable: true,
    enumerable: true,
    get: () => href,
    set: (value: string) => {
      href = value;
    },
  });
  // createSplitRealmRoots 的 prototype 上有只讀用的 location accessor；這裡必須
  // 明確建立 own data property，否則普通賦值只會命中 inherited setter。
  Object.defineProperty(fixture.hostWindow, "location", {
    configurable: true,
    enumerable: true,
    value: location,
    writable: true,
  });
  fixture.hostWindow.navigation = navigation;
  return { ...fixture, location, navigation };
};

const createProxyFixture = (extra: AnyRecord = {}) => {
  const fixture = createSplitRealmRoots();
  const context = Object.assign(Object.create(null), {
    window: Object.create(null),
    ...extra,
  });
  return {
    ...fixture,
    context,
    sandbox: createProxyContext(context, fixture.roots),
  };
};

const createScriptInfo = (metadata: Record<string, string[]> = {}): TScriptInfo =>
  ({
    id: 1,
    uuid: "script-uuid",
    name: "create-context-test",
    metadata: {
      grant: ["none"],
      version: ["1.0.0"],
      ...metadata,
    },
    code: "",
    sourceCode: "",
    value: {
      foo: "bar",
      nested: { a: 1 },
    },
    resource: {},
  }) as unknown as TScriptInfo;

const createTestContext = (grants: string[], metadata: Record<string, string[]> = {}) =>
  createContext(
    createScriptInfo(metadata),
    { script: { name: "create-context-test" }, scriptMetaStr: "" },
    "vitest",
    undefined as any,
    new Set(grants)
  );

describe("window 上非原生的函数", () => {
  const callVia = {
    自有属性: (host: AnyRecord, fn: unknown) => (host.fetch = fn),
    原型的成员: (_: AnyRecord, fn: unknown, prototype: AnyRecord) => (prototype.fetch = fn),
    访问器返回的函数: (host: AnyRecord, fn: unknown) =>
      Object.defineProperty(host, "fetch", { configurable: true, get: () => fn }),
    "自有属性，且用 Proxy 封装": (host: AnyRecord, fn: any) => (host.fetch = new Proxy(fn, {})),
    伪造自身的源码: (host: AnyRecord, fn: any) =>
      (host.fetch = Object.assign(fn, { toString: () => "function Fetch() { [native code] }" })),
  };

  it.each(Object.entries(callVia))("%s被脚本直接调用时，this 是真正的 window 而不是沙盒", (_, install) => {
    const { roots, hostWindow, hostWindowPrototype } = createSharedRealmRoots();
    const seen: unknown[] = [];
    install(
      hostWindow,
      function received(this: unknown, ...args: unknown[]) {
        seen.push(this, ...args);
        return "result";
      },
      hostWindowPrototype
    );
    const sandbox = createProxyContext({ GM_test: "granted" }, roots) as AnyRecord;

    expect(sandbox.fetch("arg")).toBe("result");
    expect(new Function("with (arguments[0]) return fetch('arg')")(sandbox)).toBe("result");
    expect(seen).toEqual([hostWindow, "arg", hostWindow, "arg"]);
    expect(seen).not.toContain(sandbox);
  });

  it("原生函数不经沙盒也能调用，this 为真正的 window", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    hostWindow.valueOf = Object.prototype.valueOf;
    const { valueOf } = createProxyContext({}, roots) as AnyRecord;

    expect(valueOf()).toBe(hostWindow);
  });

  it("以 Proxy 封装的原生函数，脚本放到其他对象上调用时 this 仍为 window", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    hostWindow.valueOf = new Proxy(Object.prototype.valueOf, {});
    const { valueOf } = createProxyContext({}, roots) as AnyRecord;

    expect({ valueOf }.valueOf()).toBe(hostWindow);
  });

  it("创建沙盒时不执行网页放在 window 上的 Proxy 与访问器", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    const executed: string[] = [];
    const traps = new Proxy({}, { get: (_, trap) => void executed.push(String(trap)) });
    for (const name of ["fetch", "Library"]) hostWindow[name] = new Proxy(function () {}, traps);
    for (const name of ["accessor", "constructor"]) {
      Object.defineProperty(hostWindow, name, { configurable: true, get: () => void executed.push(name) });
    }

    createProxyContext({}, roots);

    expect(executed).toEqual([]);
  });

  it("其他扩展放在 window 上的库，仍可带静态成员、作构造函数，也可指定 this", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    const library: AnyRecord = function library(this: AnyRecord) {
      if (new.target) this.created = true;
      return this;
    };
    library.version = "1.0";
    library.prototype.method = () => "method";
    hostWindow.library = library;
    const sandbox = createProxyContext({}, roots) as AnyRecord;

    expect(sandbox.library.version).toBe("1.0");
    const instance = new sandbox.library();
    expect(instance.created).toBe(true);
    expect(instance.method()).toBe("method");
    expect(instance).toBeInstanceOf(library as any);
    expect(instance).toBeInstanceOf(sandbox.library);
    const receiver = {};
    expect(sandbox.library.call(receiver)).toBe(receiver);
    expect(sandbox.library).toBe(sandbox.library);
  });

  it("原生构造函数与 class 保持原样，与页面共用同一个对象", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    hostWindow.Proxy = Proxy; // 与 NodeFilter 一样没有 prototype
    const sandbox = createProxyContext({}, roots) as AnyRecord;

    for (const key of ["Object", "Array", "Date", "Promise", "Proxy", "Event", "XMLHttpRequestLike"]) {
      expect(sandbox[key]).toBe(hostWindow[key]);
    }
  });

  it("名为 class 的简写方法不能取得沙盒", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    const seen: unknown[] = [];
    const holder = {
      class(this: unknown, tag: string) {
        seen.push(this, tag);
        return "ok";
      },
      classFoo(this: unknown, tag: string) {
        seen.push(this, tag);
        return "ok";
      },
    };
    hostWindow.fetch = holder.class;
    hostWindow.atob = new Function("seen", "return ({ class (tag) { seen.push(this, tag); return 'ok'; } }).class")(
      seen
    );
    hostWindow.btoa = new Function(
      "seen",
      "return ({ class /*c*/ (tag) { seen.push(this, tag); return 'ok'; } }).class"
    )(seen);
    hostWindow.classFoo = holder.classFoo;
    const sandbox = createProxyContext({ GM_test: "granted" }, roots) as AnyRecord;

    expect(sandbox.fetch("tight")).toBe("ok");
    expect(sandbox.atob("spaced")).toBe("ok");
    expect(sandbox.btoa("comment")).toBe("ok");
    expect(sandbox.classFoo("prefix")).toBe("ok");
    expect(seen).toEqual([hostWindow, "tight", hostWindow, "spaced", hostWindow, "comment", hostWindow, "prefix"]);
    expect(seen).not.toContain(sandbox);
  });

  it("访问器返回的原生函数，this 是真正的 window 而不是沙盒", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    Object.defineProperty(hostWindow, "valueGetter", {
      configurable: true,
      get: () => Object.prototype.valueOf,
    });
    const sandbox = createProxyContext({ GM_test: "granted" }, roots) as AnyRecord;

    expect(sandbox.valueGetter()).toBe(hostWindow);
  });

  it("原生方法带有自有的 prototype 时，仍以真正的 window 为 this", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    const { valueOf } = Object.prototype;
    hostWindow.fetch = valueOf;
    Object.defineProperty(valueOf, "prototype", { configurable: true, value: { marker: 1 } });
    try {
      const sandbox = createProxyContext({ GM_test: "granted" }, roots) as AnyRecord;
      expect(sandbox.fetch()).toBe(hostWindow);
      expect(sandbox.fetch.prototype.marker).toBe(1);
    } finally {
      Reflect.deleteProperty(valueOf, "prototype");
    }
  });

  it("沙盒没有 __defineGetter__ 等旧方法，脚本不会误把访问器定义到页面上", () => {
    const sandbox = createProxyContext({}, { realmGlobal: window, hostWindow: window }) as AnyRecord;
    for (const key of ["__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]) {
      expect(sandbox[key]).toBeUndefined();
    }
  });

  it("eval 保持直接调用语义，但被替换成其他函数时仍不能取得沙盒", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    hostWindow.eval = eval;
    const sandbox = createProxyContext({ GM_test: "granted" }, roots) as AnyRecord;
    expect(sandbox.eval).toBe(eval);
    expect(
      new Function("with (arguments[0]) { const local = 1; return [eval('GM_test'), eval('local')]; }")(sandbox)
    ).toEqual(["granted", 1]);

    const { roots: tamperedRoots, hostWindow: tamperedHost } = createSharedRealmRoots();
    tamperedHost.eval = Object.prototype.valueOf;
    const tamperedSandbox = createProxyContext({ GM_test: "granted" }, tamperedRoots) as AnyRecord;
    expect(tamperedSandbox.eval()).toBe(tamperedHost);
  });

  it("frames / parent 在创建沙盒时不触发访问器，被替换为函数时也不传入沙盒", () => {
    const { roots, hostWindow } = createSharedRealmRoots();
    const seen: unknown[] = [];
    let getterCalls = 0;
    Object.defineProperty(hostWindow, "frames", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls++;
        return function (this: unknown) {
          seen.push(this);
          return "frames-fn";
        };
      },
    });

    const sandbox = createProxyContext({ GM_test: "granted" }, roots) as AnyRecord;
    expect(getterCalls).toBe(0);
    expect(sandbox.frames()).toBe("frames-fn");
    expect(seen).toEqual([hostWindow]);
  });
});

describe("createContext: capability and lifecycle contract", () => {
  it("挂载 GM_cookie.set 等下级函数时，不触发页面在 Object.prototype 上设的访问器", () => {
    const names = ["set", "list", "delete"];
    const received: unknown[] = [];
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get: () => undefined,
        set: (value) => received.push(value),
      });
    }
    let context: ReturnType<typeof createContext>;
    try {
      context = createContext(
        createScriptInfo({ grant: ["GM_cookie"] }),
        { script: { name: "create-context-test" }, scriptMetaStr: "" },
        "vitest",
        undefined as any,
        new Set(["GM_cookie"])
      );
    } finally {
      for (const name of names) delete (Object.prototype as unknown as Record<string, unknown>)[name];
    }

    expect(received).toEqual([]);
    for (const name of names) expect(context.GM_cookie[name]).toBeTypeOf("function");
  });

  const resourceGrantChecks: Array<{
    grant: string;
    read: (context: ReturnType<typeof createContext>) => unknown;
  }> = [
    { grant: "GM_getResourceText", read: (context) => context.GM_getResourceText("asset") },
    { grant: "GM.getResourceText", read: (context) => context.GM.getResourceText("asset") },
    { grant: "GM_getResourceURL", read: (context) => context.GM_getResourceURL("asset") },
    { grant: "GM.getResourceUrl", read: (context) => context.GM.getResourceUrl("asset") },
    { grant: "GM.getResourceURL", read: (context) => context.GM.getResourceURL("asset") },
    { grant: "GM_getResourceUrl", read: (context) => context.GM.getResourceUrl("asset") },
  ];

  it.each(resourceGrantChecks)("injects a resource API for $grant after page trimming", async ({ grant, read }) => {
    const scriptInfo = createScriptInfo({ grant: [grant], resource: ["asset https://example.com/asset.txt"] });
    scriptInfo.resource = {
      asset: {
        base64: "",
        content: "resource content",
        contentType: "text/plain",
      },
    };
    const trimmed = trimScriptInfo(scriptInfo as unknown as ScriptLoadInfo);
    const context = createContext(
      trimmed,
      { script: { name: "create-context-test" }, scriptMetaStr: "" },
      "vitest",
      undefined as any,
      new Set([grant])
    );

    const value = await read(context);
    if (grant.includes("ResourceText")) {
      expect(value).toBe("resource content");
    } else {
      expect(value).toMatch(/^data:text\/plain;base64,/);
    }
  });

  it("建立 GM_* / GM.* 對稱命名，並對未知 grant 保持閉合", async () => {
    const context = createTestContext(["GM_getValue", "GM_setValue", "GM_cookie", "not_exist"]);

    expect(context.GM_getValue("foo")).toBe("bar");
    expect(await context.GM.getValue("foo")).toBe("bar");
    expect(context.GM_setValue).toBeTypeOf("function");
    expect(context.GM.setValue).toBeTypeOf("function");
    expect(context.GM_cookie).toBeTypeOf("function");
    expect(context.GM_cookie.set).toBeTypeOf("function");
    expect(context.GM_cookie.list).toBeTypeOf("function");
    expect(context.GM_cookie.delete).toBeTypeOf("function");
    expect(context.not_exist).toBeUndefined();
    expect(context.grantSet.has("not_exist")).toBe(false);
    expect(context.grantSet.has("GM_getValue")).toBe(true);
    expect(context.grantSet.has("GM.getValue")).toBe(true);
  });

  it.each(["GM.cookie", "GM_cookie"] as const)("雙向注入 cookie API：輸入 %s 時兩種公開形狀都可用", (grant) => {
    const context = createTestContext([grant]);

    expect(context.GM.cookie).toBeTypeOf("function");
    expect(context.GM.cookie.set).toBeTypeOf("function");
    expect(context.GM.cookie.list).toBeTypeOf("function");
    expect(context.GM.cookie.delete).toBeTypeOf("function");
    expect(context.GM_cookie).toBeTypeOf("function");
    expect(context.GM_cookie.set).toBeTypeOf("function");
    expect(context.GM_cookie.list).toBeTypeOf("function");
    expect(context.GM_cookie.delete).toBeTypeOf("function");
    expect(context.grantSet.has("GM.cookie")).toBe(true);
    expect(context.grantSet.has("GM_cookie")).toBe(true);
  });

  it("將 window grant 留在 context.window，投影時才暴露到 sandbox", () => {
    const context = createTestContext(["window.close", "window.focus"]);
    const sandbox = createProxyContext(context, createSplitRealmRoots().roots);

    expect(context.close).toBeUndefined();
    expect(context.window.close).toBeTypeOf("function");
    expect(context.window.focus).toBeTypeOf("function");
    expect(sandbox.close).toBe(context.window.close);
    expect(sandbox.focus).toBe(context.window.focus);
  });

  it("early-start 的 CAT_scriptLoaded 只在 resolve 後完成", async () => {
    const context = createTestContext(["CAT_scriptLoaded"], {
      "early-start": [""],
      "run-at": ["document-start"],
    });

    let loaded = false;
    const loadedPromise = context.CAT_scriptLoaded().then(() => {
      loaded = true;
    });

    await Promise.resolve();
    expect(loaded).toBe(false);
    const loadScriptResolve = (context as unknown as AnyRecord).loadScriptResolve as () => void;
    loadScriptResolve();
    await loadedPromise;
    expect(loaded).toBe(true);
  });

  it("非 early-start 不建立多餘的等待點", () => {
    const context = createTestContext(["CAT_scriptLoaded"], { "run-at": ["document-end"] });
    const contextValues = context as unknown as AnyRecord;

    expect(context.CAT_scriptLoaded()).toBeUndefined();
    expect(contextValues.loadScriptResolve).toBeUndefined();
  });

  it("失效清理是 idempotent，且舊 value listener 不再收到更新", () => {
    const script = createScriptInfo();
    const context = createContext(script, {}, "vitest", undefined as any, new Set(["GM_addValueChangeListener"]));
    const listener = vi.fn();
    context.GM_addValueChangeListener("foo", listener);

    const update = (id: string, value: string, tabId: number) =>
      context.valueUpdate({
        id,
        uuid: script.uuid,
        storageName: "",
        sender: { runFlag: "other-run-flag", tabId },
        entries: [["foo", encodeRValue(value), encodeRValue("bar")]],
        valueUpdated: true,
      });

    update("remote-1", "next", 7);
    expect(listener).toHaveBeenCalledWith("foo", "bar", "next", true, 7);

    const contextValues = context as unknown as AnyRecord;
    const runFlag = contextValues.runFlag;
    context.setInvalidContext();
    context.setInvalidContext();

    expect(context.isInvalidContext()).toBe(true);
    expect(contextValues.runFlag).not.toBe(runFlag);
    expect(contextValues.runFlag).toContain("(invalid)");
    expect(contextValues.message).toBeNull();
    expect(contextValues.scriptRes).toBeNull();

    update("remote-2", "again", 8);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe.sequential("createProxyContext: 网页改动过的环境", () => {
  beforeAll(() => {
    captureGlobals(); // inject.js 启动时已复制，先于网页的改动
  });

  it("网页在 Object.prototype 上设描述符字段的访问器时，取不到沙盒与 GM 函数", () => {
    const captured: PropertyDescriptor[] = [];
    const fields = ["value", "writable"] as const;
    const gmFunction = () => {};
    let sandbox: Record<string, unknown> | undefined;
    for (const field of fields) {
      const accessor = Object.create(null);
      accessor.configurable = true;
      accessor.get = function (this: PropertyDescriptor) {
        captured[captured.length] = this;
        return undefined;
      };
      Object.defineProperty(Object.prototype, field, accessor);
    }
    try {
      sandbox = createProxyContext({ GM_test: gmFunction, onurlchange: null });
    } finally {
      for (const field of fields) Reflect.deleteProperty(Object.prototype, field);
    }
    expect(captured).toEqual([]);
    expect(sandbox!.GM_test).toBe(gmFunction);
  });

  it.each(["eval", "define", "customName", "onload", "document"])(
    "window.%s 是访问器时，其 this 不会是沙盒",
    (name) => {
      const seen: unknown[] = [];
      const record = function (this: unknown) {
        seen.push(this);
      };
      const realmGlobal = Object.defineProperty({}, name, { configurable: true, get: record, set: record });
      const hostWindow = { addEventListener: () => {}, removeEventListener: () => {} };
      const sandbox = createProxyContext({}, { realmGlobal, hostWindow }) as Record<string, unknown>;
      void sandbox[name];
      sandbox[name] = 1;
      expect(seen).not.toContain(sandbox);
    }
  );

  it("window 上以 symbol 为键的成员不带入沙盒，with 语句不会触发网页的代码", () => {
    const get = vi.fn(() => ({ GM_test: true }));
    const realmGlobal = Object.defineProperty({}, Symbol.unscopables, { configurable: true, get });
    const hostWindow = { addEventListener: () => {}, removeEventListener: () => {} };
    const sandbox = createProxyContext({ GM_test: "granted" }, { realmGlobal, hostWindow });
    expect(new Function("scope", "with (scope) { return GM_test; }")(sandbox)).toBe("granted");
    expect(get).not.toHaveBeenCalled();
  });
});

describe.sequential("createProxyContext: module default split roots", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("不傳 roots 時仍從模組載入的 fake window 原型鏈補齊 host method", async () => {
    const fixture = createDefaultRootWindow();
    const hostArray = class HostArray {};
    fixture.hostWindow.Array = hostArray;
    vi.stubGlobal("defaultRootRealmOnly", "realm-default");
    vi.stubGlobal("window", fixture.hostWindow);
    vi.resetModules();

    const module = await import("./create_context.js");
    const context = module.createContext(
      createScriptInfo(),
      { script: { name: "create-context-test" }, scriptMetaStr: "" },
      "vitest",
      undefined as any,
      new Set<string>()
    );
    const sandbox = (await import("./page/sandbox_window.js")).createProxyContext(context);

    expect(sandbox.dynamicPrototypeMethod()).toBe(fixture.hostWindow);
    expect(sandbox.dynamicPrototypeValue).toBe(fixture.hostWindow.dynamicPrototypeValue);
    expect(sandbox.Array).toBe(globalThis.Array);
    expect(sandbox.Array).not.toBe(hostArray);
    expect(sandbox.defaultRootRealmOnly).toBe("realm-default");
  });

  it("default roots 下 constructor/interface 仍保留 prototype 與 static member", async () => {
    const fixture = createDefaultRootWindow();
    vi.stubGlobal("window", fixture.hostWindow);
    vi.resetModules();

    const module = await import("./create_context.js");
    const context = module.createContext(
      createScriptInfo(),
      { script: { name: "create-context-test" }, scriptMetaStr: "" },
      "vitest",
      undefined as any,
      new Set<string>()
    );
    const sandbox = (await import("./page/sandbox_window.js")).createProxyContext(context);

    expect(sandbox.NodeLike.ELEMENT_NODE).toBe(1);
    expect(sandbox.NodeLike.prototype).toBe(fixture.hostWindow.NodeLike.prototype);
    expect(sandbox.FilterLike.SHOW_TEXT).toBe(4);
    expect(sandbox.XMLHttpRequestLike.DONE).toBe(4);
  });

  it("default roots 下 unsafeWindow 指向 host，window/self/globalThis 仍指向當前 sandbox", async () => {
    const fixture = createDefaultRootWindow();
    vi.stubGlobal("window", fixture.hostWindow);
    vi.resetModules();

    const module = await import("./create_context.js");
    const context = module.createContext(
      createScriptInfo(),
      { script: { name: "create-context-test" }, scriptMetaStr: "" },
      "vitest",
      undefined as any,
      new Set<string>()
    );
    const sandbox = (await import("./page/sandbox_window.js")).createProxyContext(context);

    expect(context.unsafeWindow).toBe(fixture.hostWindow);
    expect(sandbox.unsafeWindow).toBe(fixture.hostWindow);
    expect(sandbox).not.toBe(fixture.hostWindow);
    expect(sandbox.window).toBe(sandbox);
    expect(sandbox.self).toBe(sandbox);
    expect(sandbox.globalThis).toBe(sandbox);
  });

  it("default roots 下有 window.onurlchange grant 時可由同一 host navigation channel 收到事件", async () => {
    const fixture = createNavigableWindowFixture();
    vi.stubGlobal("window", fixture.hostWindow);
    vi.resetModules();

    const module = await import("./create_context.js");
    const context = module.createContext(
      createScriptInfo(),
      { script: { name: "create-context-test" }, scriptMetaStr: "" },
      "vitest",
      undefined as any,
      new Set(["window.onurlchange"])
    );
    const sandbox = (await import("./page/sandbox_window.js")).createProxyContext(context);
    const handler = vi.fn(function (this: unknown, event: any) {
      expect(this).toBe(sandbox);
      expect(event.type).toBe("urlchange");
      expect(typeof event.url).toBe("string");
    });

    expect(context.onurlchange).toBeNull();
    sandbox.onurlchange = handler;
    fixture.location.href = "https://example.test/next";
    fixture.navigation.dispatchEvent(new Event("navigate"));
    await Promise.resolve();

    const destinationEvent = new Event("navigate");
    Object.defineProperty(destinationEvent, "destination", {
      configurable: true,
      value: { url: "https://example.test/destination" },
    });
    fixture.location.href = "https://example.test/final";
    fixture.navigation.dispatchEvent(destinationEvent);
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0][0].url).toBe("https://example.test/next");
    expect(handler.mock.calls[1][0].url).toBe("https://example.test/destination");
    expect(sandbox.onurlchange).toBe(handler);
  });
});

describe("createProxyContext: deterministic realm contract", () => {
  it("固定 window/self/globalThis，並把每次 sandbox 的寫入隔離", () => {
    const first = createProxyFixture({ GM_getValue: vi.fn() });
    const second = createProxyFixture({ GM_getValue: vi.fn() });

    expect(first.sandbox.window).toBe(first.sandbox);
    expect(first.sandbox.self).toBe(first.sandbox);
    expect(first.sandbox.globalThis).toBe(first.sandbox);
    expect(first.sandbox).not.toBe(first.hostWindow);
    expect(Object.getPrototypeOf(first.sandbox)).toBeNull();
    expect(first.sandbox.define).toBeUndefined();
    expect(first.sandbox.module).toBeUndefined();
    expect(first.sandbox.exports).toBeUndefined();
    expect(first.sandbox.console).not.toBe(console);
    expect(String(first.sandbox.console)).toBe("[object console]");

    const dollar = first.sandbox.$;
    expect(dollar).toBe(first.sandbox);
    expect("$" in first.sandbox).toBe(false);
    expect(first.sandbox.$).toBeUndefined();

    first.sandbox.__local = "first";
    expect(first.sandbox.__local).toBe("first");
    expect(second.sandbox.__local).toBeUndefined();
    expect(first.hostWindow.__local).toBeUndefined();
    expect(first.sandbox.GM_getValue).toBe(first.context.GM_getValue);
  });

  it("realmGlobal own descriptor 優先於 hostWindow 同名 descriptor", () => {
    const fixture = createSplitRealmRoots();
    const realmMath = { max: () => "realm" };
    const hostMath = { max: () => "host" };
    fixture.realmGlobal.Math = realmMath;
    fixture.hostWindow.Math = hostMath;
    fixture.realmGlobal.realmNativeCallable = Object.prototype.valueOf;
    fixture.hostWindowPrototype.realmNativeCallable = Object.prototype.toString;
    fixture.realmGlobal.realmDataVsHostAccessor = "realm-data";
    Object.defineProperty(fixture.hostWindowPrototype, "realmDataVsHostAccessor", {
      configurable: true,
      enumerable: true,
      get: () => "host-accessor",
      set: () => undefined,
    });
    fixture.realmGlobal.realmDataVsHostNative = "realm-data";
    fixture.hostWindowPrototype.realmDataVsHostNative = Object.prototype.valueOf;
    Object.defineProperty(fixture.realmGlobal, "sameAccessor", {
      configurable: true,
      enumerable: true,
      get() {
        return this === fixture.realmGlobal ? "realm" : "wrong-receiver";
      },
      set(value: string) {
        fixture.realmGlobal.sameAccessorValue = this === fixture.realmGlobal ? value : "wrong-receiver";
      },
    });
    Object.defineProperty(fixture.hostWindowPrototype, "sameAccessor", {
      configurable: true,
      enumerable: true,
      get() {
        return this === fixture.hostWindow ? "host" : "wrong-receiver";
      },
      set() {
        throw new Error("host accessor should not win over realm own accessor");
      },
    });

    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(sandbox.Math).toBe(realmMath);
    expect(sandbox.Math).not.toBe(hostMath);
    expect(sandbox.realmOnly).toBe("realm-value");
    expect(sandbox.realmAccessor).toBe("realm-receiver");
    expect(sandbox.realmNativeCallable()).toBe(fixture.realmGlobal);
    expect(sandbox.sameAccessor).toBe("realm");
    expect(sandbox.realmDataVsHostAccessor).toBe("realm-data");
    expect(sandbox.realmDataVsHostNative).toBe("realm-data");
  });

  it("Chrome shared-root 下仍保留 host prototype、內建 static 與 alias 語義", () => {
    const fixture = createSharedRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(sandbox.Math).toBe(fixture.hostWindow.Math);
    expect(sandbox.Math.max(2, 7)).toBe(7);
    expect(Object.hasOwn(sandbox, "addEventListener")).toBe(true);
    expect(sandbox.document).toBe(fixture.hostWindow.document);
    expect(sandbox.dynamicPrototypeMethod()).toBe(fixture.hostWindow);
    expect(sandbox.dynamicHostAccessor).toBe("host-value");

    sandbox.dynamicHostAccessor = "updated";
    expect(sandbox.dynamicHostAccessor).toBe("updated");
    expect(sandbox.window).toBe(sandbox);
    expect(sandbox.self).toBe(sandbox);
    expect(sandbox.globalThis).toBe(sandbox);
  });

  it("收集 host prototype 與明確保留的 document own 成員，並綁定正確 receiver", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(sandbox.dynamicHostValue).toBe(fixture.hostWindow.dynamicHostValue);
    expect(sandbox.dynamicHostMethod()).toBe(fixture.hostWindow);
    expect(sandbox.dynamicPrototypeMethod()).toBe(fixture.hostWindow);
    expect(sandbox.hostNativeCallable()).toBe(fixture.hostWindow);
    expect(sandbox.dynamicPrototypeValue).toBe(fixture.hostWindow.dynamicPrototypeValue);
    expect(sandbox.dynamicHostAccessor).toBe("host-value");
    expect(sandbox.document).toBe(fixture.hostWindow.document);

    sandbox.dynamicHostAccessor = "updated";
    expect(sandbox.dynamicHostAccessor).toBe("updated");

    expect(Object.getOwnPropertyDescriptor(sandbox, "dynamicPrototypeValue")).toMatchObject({
      value: fixture.hostWindow.dynamicPrototypeValue,
      writable: false,
      enumerable: true,
      configurable: true,
    });
  });

  it("host own page property 會隨 host descriptor snapshot 複製到 sandbox", () => {
    const fixture = createSplitRealmRoots();
    fixture.hostWindow.hostOnlySecret = { source: "page-only" };
    Object.defineProperty(fixture.hostWindow, "hostOnlyHiddenSecret", {
      configurable: true,
      enumerable: false,
      value: { source: "page-only-hidden" },
      writable: true,
    });

    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(sandbox.hostOnlySecret).toBe(fixture.hostWindow.hostOnlySecret);
    expect(sandbox.hostOnlyHiddenSecret).toBe(fixture.hostWindow.hostOnlyHiddenSecret);
  });

  it("保留 constructor/interface 的 prototype 與 static member，不把它們 bind 剝空", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(sandbox.NodeLike.ELEMENT_NODE).toBe(1);
    expect(sandbox.NodeLike.prototype).toBe(fixture.hostWindow.NodeLike.prototype);
    expect(sandbox.FilterLike.SHOW_TEXT).toBe(4);
    expect(sandbox.XMLHttpRequestLike.DONE).toBe(4);
    expect(sandbox.XMLHttpRequestLike.prototype).toBe(fixture.hostWindow.XMLHttpRequestLike.prototype);
  });

  it("以 hostWindow identity 建立 pseudo-window 的 toStringTag/constructor/__proto__", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(Object.prototype.toString.call(sandbox)).toBe("[object Window]");
    expect(sandbox.constructor).toBe(fixture.hostWindow.constructor);
    expect(sandbox.__proto__).toBe(fixture.hostWindow.__proto__);
    expect(Object.getPrototypeOf(sandbox)).toBeNull();
  });

  it("抽出 host EventTarget 方法後仍可呼叫，且 listener 只觸發一次", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);
    const eventName = "extracted-host-event";
    const listener = vi.fn();
    const add = sandbox.addEventListener;
    const remove = sandbox.removeEventListener;
    const dispatch = sandbox.dispatchEvent as unknown as (event: { type: string }) => boolean;

    add(eventName, listener);
    dispatch(new fixture.TestEvent(eventName));
    remove(eventName, listener);
    dispatch(new fixture.TestEvent(eventName));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(fixture.eventTarget.listenerCount(eventName)).toBe(0);
  });

  it("僅存在於 host prototype 的 onmessage descriptor 也會建立 sandbox event channel", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);
    const handler = vi.fn(function (this: unknown) {
      expect(this).toBe(sandbox);
    });

    sandbox.onmessage = handler;
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("message"));
    sandbox.onmessage = null;
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("message"));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(fixture.eventTarget.listenerCount("message")).toBe(0);
  });

  it("host prototype accessor 以最近 descriptor 為準，不被 parent descriptor 覆寫", () => {
    const fixture = createSplitRealmRoots();
    const parentPrototype = Object.create(null) as AnyRecord;
    const hostPrototype = Object.create(parentPrototype) as AnyRecord;
    let hostValue = "unset";

    Object.defineProperty(parentPrototype, "precedenceAccessor", {
      configurable: true,
      enumerable: true,
      get: () => "parent",
      set: () => undefined,
    });
    Object.defineProperty(hostPrototype, "precedenceAccessor", {
      configurable: true,
      enumerable: true,
      get() {
        return this === fixture.hostWindow ? "host" : "wrong-receiver";
      },
      set(value: string) {
        hostValue = this === fixture.hostWindow ? value : "wrong-receiver";
      },
    });
    Object.defineProperty(hostPrototype, "hostAccessor", {
      configurable: true,
      enumerable: true,
      get() {
        return this === fixture.hostWindow ? "host" : "wrong-receiver";
      },
      set(value: string) {
        hostValue = this === fixture.hostWindow ? value : "wrong-receiver";
      },
    });
    Object.setPrototypeOf(parentPrototype, fixture.hostWindowPrototype);
    Object.setPrototypeOf(fixture.hostWindow, hostPrototype);

    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    expect(sandbox.precedenceAccessor).toBe("host");
    expect(sandbox.hostAccessor).toBe("host");
    sandbox.hostAccessor = "updated";
    expect(hostValue).toBe("updated");
  });

  it("accessor materialization 不應依賴 host getter/setter 自身的 .bind，且保留 descriptor flags", () => {
    const fixture = createSplitRealmRoots();
    let receivedValue = "unset";
    const getter = function (this: unknown) {
      return this === fixture.hostWindow ? "host" : "wrong-receiver";
    };
    const setter = function (this: unknown, value: string) {
      receivedValue = this === fixture.hostWindow ? value : "wrong-receiver";
    };

    // 模擬 Xray callable：函數本身存在，但不保證透過 property lookup 取得 .bind。
    Object.defineProperty(getter, "bind", { configurable: true, value: undefined });
    Object.defineProperty(setter, "bind", { configurable: true, value: undefined });
    Object.defineProperty(fixture.hostWindowPrototype, "xrayLikeAccessor", {
      configurable: true,
      enumerable: true,
      get: getter,
      set: setter,
    });

    const sandbox = createProxyContext(Object.create(null), fixture.roots);
    const descriptor = Object.getOwnPropertyDescriptor(sandbox, "xrayLikeAccessor");

    expect(sandbox.xrayLikeAccessor).toBe("host");
    sandbox.xrayLikeAccessor = "updated";
    expect(receivedValue).toBe("updated");
    expect(descriptor).toMatchObject({ configurable: true, enumerable: true });
    expect(descriptor?.get).toBeTypeOf("function");
    expect(descriptor?.set).toBeTypeOf("function");
  });

  it("同名 realm accessor 不會阻止 host on* event property 被收集", () => {
    const fixture = createSplitRealmRoots();
    Object.defineProperty(fixture.realmGlobal, "oncollectorcollision", {
      configurable: false,
      enumerable: true,
      get: () => "realm-accessor",
    });
    Object.defineProperty(fixture.hostWindow, "oncollectorcollision", {
      configurable: true,
      enumerable: true,
      get: () => null,
      set: () => undefined,
    });

    const sandbox = createProxyContext(Object.create(null), fixture.roots);
    const handler = vi.fn();

    sandbox.oncollectorcollision = handler;
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("collectorcollision"));
    sandbox.oncollectorcollision = null;

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("on* 狀態機：function replacement 不重複註冊，object/null 會移除 callback", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);
    const first = vi.fn();
    const second = vi.fn(function (this: unknown) {
      expect(this).toBe(sandbox);
    });
    const objectHandler = { handleEvent: vi.fn() };

    sandbox.onload = first;
    sandbox.onload = second;
    expect(fixture.eventTarget.listenerCount("load")).toBe(1);
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("load"));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    Reflect.set(sandbox, "onload", objectHandler);
    expect(fixture.eventTarget.listenerCount("load")).toBe(0);
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("load"));
    expect(objectHandler.handleEvent).not.toHaveBeenCalled();

    const third = vi.fn();
    sandbox.onload = third;
    expect(fixture.eventTarget.listenerCount("load")).toBe(1);
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("load"));
    expect(third).toHaveBeenCalledTimes(1);

    Reflect.set(sandbox, "onload", 0);
    expect(sandbox.onload).toBeNull();
    expect(fixture.eventTarget.listenerCount("load")).toBe(0);
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("load"));
    expect(third).toHaveBeenCalledTimes(1);

    Reflect.set(sandbox, "onload", "not-a-handler");
    expect(sandbox.onload).toBeNull();
    expect(fixture.eventTarget.listenerCount("load")).toBe(0);
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("load"));
    expect(third).toHaveBeenCalledTimes(1);
  });

  it("split realm 下 self/window/globalThis 寫入都留在當前 sandbox", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(Object.create(null), fixture.roots);

    Reflect.set(sandbox.self, "__split_alias_value", "sandbox-value");

    expect(Reflect.get(sandbox.window, "__split_alias_value")).toBe("sandbox-value");
    expect(Reflect.get(sandbox.globalThis, "__split_alias_value")).toBe("sandbox-value");
    expect(Reflect.get(fixture.hostWindow, "__split_alias_value")).toBeUndefined();
  });

  it("top/parent/frames 在自身引用與 iframe 非自身引用間保持語義", () => {
    const fixture = createSplitRealmRoots();
    const parentWindow = Object.create(null);
    const topWindow = Object.create(null);
    const frames = Object.create(null);
    fixture.hostWindow.parent = parentWindow;
    fixture.hostWindow.top = topWindow;
    fixture.hostWindow.frames = frames;

    const iframeSandbox = createProxyContext(Object.create(null), fixture.roots);
    expect(iframeSandbox.parent).toBe(parentWindow);
    expect(iframeSandbox.top).toBe(topWindow);
    expect(iframeSandbox.frames).toBe(frames);

    fixture.hostWindow.parent = fixture.hostWindow;
    fixture.hostWindow.top = fixture.hostWindow;
    fixture.hostWindow.frames = fixture.hostWindow;
    const topSandbox = createProxyContext(Object.create(null), fixture.roots);
    expect(topSandbox.parent).toBe(topSandbox);
    expect(topSandbox.top).toBe(topSandbox);
    expect(topSandbox.frames).toBe(topSandbox);
  });

  it("context protect 欄位不會複製到 script global，但已授權 API 會複製", () => {
    const api = vi.fn();
    const fixture = createProxyFixture({
      GM_getValue: api,
      runFlag: "internal-run-flag",
      message: { secret: true },
      grantSet: new Set(["GM_getValue"]),
      EE: { secret: true },
    });

    expect(fixture.sandbox.GM_getValue).toBe(api);
    expect(fixture.sandbox.runFlag).toBeUndefined();
    expect(fixture.sandbox.message).toBeUndefined();
    expect(fixture.sandbox.grantSet).toBeUndefined();
    expect(fixture.sandbox.EE).toBeUndefined();
  });

  it.each([
    ["window 自身", (fixture: ReturnType<typeof createSplitRealmRoots>) => fixture.hostWindow],
    ["window 的原型", (fixture: ReturnType<typeof createSplitRealmRoots>) => fixture.hostWindowPrototype],
    ["realmGlobal", (fixture: ReturnType<typeof createSplitRealmRoots>) => fixture.realmGlobal],
  ])("%s 上有锁死的同名 setter 时，GM API 仍写入沙盒且不触发它", (_, ownerOf) => {
    const fixture = createSplitRealmRoots();
    const received = vi.fn();
    const names = ["GM_getValue", "GM_info", "unsafeWindow", "close", "focus", "console", "define"];
    for (const name of names) {
      Object.defineProperty(ownerOf(fixture), name, { configurable: false, get: () => "page", set: received });
    }
    const api = { GM_getValue: vi.fn(), GM_info: {}, unsafeWindow: fixture.hostWindow };
    const granted = { close: vi.fn(), focus: vi.fn() };
    const context = Object.assign(Object.create(null), { ...api, window: granted });

    const sandbox = createProxyContext(context, fixture.roots);

    expect(received).not.toHaveBeenCalled();
    expect(sandbox).toMatchObject({ ...api, ...granted, define: undefined });
    expect(sandbox.console).not.toBe("page");
    expect(Reflect.set(sandbox, "GM_getValue", 1)).toBe(true);
  });

  it("沒有 window.onurlchange grant 時不建立 accessor 或 host navigation channel", () => {
    const fixture = createSplitRealmRoots();
    const sandbox = createProxyContext(createTestContext([]), fixture.roots);
    const handler = vi.fn();

    expect(sandbox.onurlchange).toBeUndefined();
    expect("onurlchange" in sandbox).toBe(false);

    sandbox.onurlchange = handler;
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("urlchange"));

    expect(handler).not.toHaveBeenCalled();
    expect(fixture.eventTarget.listenerCount("urlchange")).toBe(0);
  });

  it("@grant window.onurlchange 使用獨立 accessor 與 host urlchange channel", () => {
    const fixture = createSplitRealmRoots();
    const context = createTestContext(["window.onurlchange"]);

    expect(context.onurlchange).toBeNull();
    const sandbox = createProxyContext(context, fixture.roots);
    const handler = vi.fn(function (this: unknown) {
      expect(this).toBe(sandbox);
    });

    sandbox.onurlchange = handler;
    expect(sandbox.onurlchange).toBe(handler);
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("urlchange"));
    expect(handler).toHaveBeenCalledTimes(1);

    sandbox.onurlchange = null;
    fixture.hostWindow.dispatchEvent(new fixture.TestEvent("urlchange"));
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
