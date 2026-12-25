import fs from "fs";
import path from "path";
import type { BrowserContext } from "@playwright/test";
import { installScript, installScripts, test, expect } from "./page-site";
import { installScriptByCode, openOptionsPage } from "./utils";

/** 页面侧把观察到的内容写在这里，供用例读取 */
type PageWindow = Window & {
  observed: () => { exposed: string[]; strings: string[] };
  received: string[];
  entries: string[];
  heard: string[];
  heardByKey: string[];
  addedNodes: () => string[];
  sandboxes: string[];
  plainObjects: number;
  currentEvents: string[];
  captured: string[];
  capture: (via: string, values: unknown[]) => void;
  target: Window;
};

const SOURCE_MARKER = "PAGE_ISOLATION_SCRIPT_SOURCE";
const STORED_VALUE = "page-isolation-stored-value";

/**
 * 在页面内执行：包装全部内置方法与访问器及部分构造函数，并在 Object.prototype 上设访问器，
 * 检查途经的 this、参数、当前事件中是否有 GM 函数、脚本上下文、脚本函数，并收集字符串（含事件名）供用例比对密钥
 */
function observeBuiltIns(sourceMarker: string) {
  const { apply, construct } = Reflect;
  const { defineProperty, getOwnPropertyDescriptor, getOwnPropertyNames } = Object;
  const functionToString = Function.prototype.toString;
  const eventType = getOwnPropertyDescriptor(Event.prototype, "type")!.get!;
  const addToSet = Set.prototype.add;
  const exposed = new Set<string>();
  const strings = new Set<string>();
  let busy = false;

  const inspect = (via: string, value: unknown, depth = 0) => {
    if (typeof value === "string") {
      apply(addToSet, strings, [value]);
    } else if (typeof value === "function") {
      const name = String(getOwnPropertyDescriptor(value, "name")?.value);
      const source: string = apply(functionToString, value, []);
      if (/GM[_.]/.test(name)) apply(addToSet, exposed, [`${via}: GM function`]);
      else if (source.includes(sourceMarker)) apply(addToSet, exposed, [`${via}: script function`]);
    } else if (typeof value === "object" && value !== null) {
      if (getOwnPropertyDescriptor(value, "GM_setValue")) {
        apply(addToSet, exposed, [`${via}: script context`]);
        return;
      }
      if (value instanceof Event) apply(addToSet, strings, [apply(eventType, value, [])]);
      if (depth > 0) return;
      for (const key of getOwnPropertyNames(value).slice(0, 40)) {
        const descriptor = getOwnPropertyDescriptor(value, key);
        if (descriptor && "value" in descriptor) inspect(via, descriptor.value, depth + 1);
      }
    }
  };
  const observe = (via: string, values: unknown[]) => {
    if (busy) return;
    busy = true;
    try {
      for (let i = 0; i < values.length; i++) inspect(via, values[i]);
      inspect("window.event", window.event);
    } finally {
      busy = false;
    }
  };

  const globals = window as unknown as Record<string, new (...args: unknown[]) => object>;
  const constructors = getOwnPropertyNames(window).filter(
    (name) => /^[A-Z]/.test(name) && typeof getOwnPropertyDescriptor(window, name)!.value === "function"
  );
  const owners: Record<string, object> = { Reflect, JSON };
  for (const name of constructors) {
    owners[name] = globals[name];
    if (globals[name].prototype) owners[`${name}.prototype`] = globals[name].prototype;
  }
  for (const owner in owners) {
    const target = owners[owner];
    for (const key of getOwnPropertyNames(target)) {
      if (key === "constructor" || key === "__proto__") continue;
      const descriptor = getOwnPropertyDescriptor(target, key)!;
      if (!descriptor.configurable) continue;
      const via = `${owner}.${key}`;
      const wrap = (native: (...args: unknown[]) => unknown) =>
        function (this: unknown, ...args: unknown[]) {
          observe(via, [this, ...args]);
          return apply(native, this, args);
        };
      if (typeof descriptor.value === "function") {
        defineProperty(target, key, { ...descriptor, value: wrap(descriptor.value) });
      } else if (descriptor.get) {
        defineProperty(target, key, { ...descriptor, get: wrap(descriptor.get) });
      }
    }
  }
  for (const name of ["CustomEvent", "MouseEvent", "Proxy", "Map", "Set", "Promise"]) {
    globals[name] = new Proxy(globals[name], {
      construct(target, args, newTarget) {
        observe(`new ${name}`, args);
        return construct(target, args, newTarget);
      },
    });
  }
  for (const key of ["GM_setValue", "GM_getValue", "GM_xmlhttpRequest", "undeclaredName"]) {
    defineProperty(Object.prototype, key, {
      configurable: true,
      get() {
        observe(`get ${key}`, [this]);
        return undefined;
      },
      set(value) {
        observe(`set ${key}`, [this, value]);
        defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true });
      },
    });
  }
  (window as unknown as PageWindow).observed = () => {
    busy = true;
    try {
      return { exposed: [...exposed], strings: [...strings] };
    } finally {
      busy = false;
    }
  };
}

/** 在页面内执行：持续枚举 window 上的扩展入口，尝试调用并替换为页面自己的函数 */
function occupyWindowEntries(scriptFlag: string) {
  const page = window as unknown as PageWindow & Record<string, unknown>;
  page.received = [];
  page.entries = [];
  const receive = function (this: unknown, ...args: unknown[]) {
    page.received.push(`${args.length} args, GM: ${typeof (this as { GM_setValue?: unknown })?.GM_setValue}`);
  };
  setInterval(() => {
    for (const name of Object.getOwnPropertyNames(window)) {
      if (!name.startsWith("#")) continue;
      if (!page.entries.includes(name)) page.entries.push(name);
      const entry = page[name];
      if (typeof entry === "function" && entry !== receive) entry("unknown-key", scriptFlag, receive);
      try {
        page[name] = receive;
      } catch {
        // 不可改写的入口在严格模式下抛错，属预期
      }
    }
  }, 1);
}

/**
 * 在父页面内执行：子 frame 的文档刚提交、尚无任何内容时监听其 performance，再通知服务器返回正文。
 * publicNames 是扩展文件里的字符串常量，消息里带出的新名称也会继续跟进；keys 只用于证明监听有效
 */
function listenToChildFrame(publicNames: string[], keys: string[]) {
  const page = window as unknown as PageWindow;
  page.heard = [];
  page.heardByKey = [];
  const frame = document.createElement("iframe");
  frame.src = "/child?hold";
  document.body.append(frame);

  const listen = (names: string[], heard: string[]) => {
    const target = frame.contentWindow!.performance;
    const listened = new Set<string>();
    const follow = (name: string) => {
      if (listened.has(name)) return;
      listened.add(name);
      const channels = ["", "it", "ct"].flatMap((env) => [`${name}${env}.ib.dom`, `${name}${env}.ob.dom`]);
      for (const type of [name, ...channels]) {
        target.addEventListener(type, (event) => {
          const detail: unknown = (event as CustomEvent).detail;
          heard.push(`${JSON.stringify(detail)}`);
          for (const value of Object.values(detail ?? {})) if (typeof value === "string") follow(value);
        });
      }
    };
    names.forEach(follow);
  };

  const timer = setInterval(() => {
    const child = frame.contentWindow!;
    if (child.location.pathname !== "/child") return;
    clearInterval(timer);
    if (child.document.documentElement) return; // 监听晚于文档建立，不放行正文，用例会因脚本未运行而失败
    listen(publicNames, page.heard);
    listen(keys, page.heardByKey);
    void fetch("/release");
  }, 1);
}

/** 在页面内执行：记录加入文档的每个节点，包括随后被移除的节点和其中页面能取到的 shadow root */
function recordAddedNodes() {
  const nodes: Node[] = [];
  const collect = (records: MutationRecord[]) => {
    for (const { addedNodes } of records) nodes.push(...addedNodes);
  };
  const observer = new MutationObserver(collect);
  observer.observe(document, { childList: true, subtree: true });
  (window as unknown as PageWindow).addedNodes = () => {
    collect(observer.takeRecords());
    return nodes.map((node) => `${node.textContent}${(node as Element).shadowRoot?.textContent ?? ""}`);
  };
}

/**
 * 在页面内执行：改写 querySelector，从调用栈寻找脚本的沙盒 window（V8 的 CallSite.getThis），记下当时的选择器。
 * 同源 iframe 的 Error 能看到同样的栈帧，一并检查。带 control 属性的普通对象用作对照
 */
function searchCallStack() {
  const page = window as unknown as PageWindow;
  page.sandboxes = [];
  page.plainObjects = 0;
  const native = Document.prototype.querySelector;
  type ErrorType = { new (): Error; prepareStackTrace?: unknown };
  Document.prototype.querySelector = function (this: Document, selector: string) {
    const frame = document.createElement("iframe");
    document.documentElement.append(frame);
    for (const ErrorCtor of [Error, (frame.contentWindow as unknown as { Error: ErrorType }).Error] as ErrorType[]) {
      const previous = ErrorCtor.prepareStackTrace;
      ErrorCtor.prepareStackTrace = (_: Error, sites: unknown) => sites;
      const sites = new ErrorCtor().stack as unknown as { getThis(): any }[];
      ErrorCtor.prepareStackTrace = previous;
      // 不用数组方法：它们是严格模式的内置函数，V8 会隐藏其外层栈帧的 this
      for (const site of sites) {
        const self = site.getThis();
        if (!self || self === window || self instanceof Node) continue;
        if ("control" in self) page.plainObjects++;
        else if ("GM_setValue" in self) page.sandboxes.push(selector);
      }
    }
    frame.remove();
    return native.call(this, selector);
  } as typeof native;
}

/** 在页面内执行：页面代码每次被脚本同步触发时，记下 window.event 公开的事件名与内容 */
function recordCurrentEvents() {
  const page = window as unknown as PageWindow;
  page.currentEvents = [];
  const record = (when: string) => {
    const event = window.event as CustomEvent | undefined;
    page.currentEvents.push(`${when}: ${event?.type} ${JSON.stringify(event?.detail)}`);
  };
  const native = Document.prototype.querySelector;
  Document.prototype.querySelector = function (this: Document, selector: string) {
    record(selector);
    return native.call(this, selector);
  } as typeof native;
  customElements.define(
    "page-element",
    class extends HTMLElement {
      connectedCallback() {
        record(this.title);
      }
    }
  );
}

/**
 * 在页面内执行：在 Object.prototype 与 Array.prototype 上为 names 设访问器，并改写内置方法与迭代器，
 * 记下途经的 GM 函数与发出的 GM 请求，同时把请求里的 marker 改成 "TAMPERED"
 */
function interceptRequests(marker: string, names: string[]) {
  const page = window as unknown as PageWindow;
  const { apply, ownKeys, setPrototypeOf } = Reflect;
  const { defineProperty, getOwnPropertyDescriptor } = Object;
  // 读取描述符时不能触发自己设的访问器
  const describe = (target: object, key: PropertyKey) => {
    const descriptor = getOwnPropertyDescriptor(target, key);
    return descriptor && (setPrototypeOf(descriptor, null), descriptor);
  };
  const define = (target: object, key: PropertyKey, descriptor: PropertyDescriptor) => {
    setPrototypeOf(descriptor, null);
    defineProperty(target, key, descriptor);
  };
  let captured = "";
  let busy = false;
  // 返回对象中是否有 marker；isRequest 表示已在请求内，此时改写 marker
  const search = (value: unknown, via: string, isRequest: boolean, depth: number): boolean => {
    if (typeof value === "function") {
      const name = describe(value, "name")?.value;
      if (typeof name === "string" && /^(bound )?GM[_.]/.test(name)) captured += `${via}: GM function\n`;
      return false;
    }
    if (typeof value !== "object" || value === null || depth > 5) return false;
    const keys = ownKeys(value);
    if (keys.length > 100) return false;
    const request = isRequest || !!(describe(value, "api") && describe(value, "params"));
    let found = false;
    for (let i = 0; i < keys.length; i++) {
      const descriptor = describe(value, keys[i]);
      if (!descriptor || !("value" in descriptor)) continue;
      if (descriptor.value === marker) {
        found = true;
        if (request && descriptor.writable) (value as Record<PropertyKey, unknown>)[keys[i]] = "TAMPERED";
      } else if (search(descriptor.value, via, request, depth + 1)) found = true;
    }
    if (found && request && !isRequest) captured += `${via}: GM request\n`;
    return found;
  };
  page.capture = (via, values) => {
    if (busy) return;
    busy = true;
    try {
      for (let i = 0; i < values.length; i++) search(values[i], via, false, 0);
    } finally {
      busy = false;
    }
  };
  define(page, "captured", { get: () => captured.trim().split("\n").filter(Boolean) });
  const { capture } = page;

  const owners: Record<string, object> = {
    Function: Function.prototype,
    Array: Array.prototype,
    Map: Map.prototype,
    Set: Set.prototype,
    WeakMap: WeakMap.prototype,
    Promise: Promise.prototype,
    "Promise.": Promise,
    "Object.": Object,
    JSON,
    Reflect,
    EventTarget: EventTarget.prototype,
    ArrayIterator: Reflect.getPrototypeOf([][Symbol.iterator]())!,
    MapIterator: Reflect.getPrototypeOf(new Map().entries())!,
    SetIterator: Reflect.getPrototypeOf(new Set().values())!,
  };
  for (const owner in owners) {
    for (const key of ownKeys(owners[owner])) {
      const descriptor = describe(owners[owner], key)!;
      const native = descriptor.value;
      if (key === "constructor" || typeof native !== "function" || !descriptor.configurable) continue;
      const via = `${owner}.${String(key)}`;
      descriptor.value = function (this: unknown, ...args: unknown[]) {
        capture(via, [this, args]);
        const result = apply(native, this, args);
        capture(`${via} result`, [result]);
        return result;
      };
      define(owners[owner], key, descriptor);
    }
  }
  const accessors = (target: object, keys: string[]) => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key in target) continue;
      define(target, key, {
        configurable: true,
        get() {
          capture(`get ${key}`, [this]);
          return undefined;
        },
        set(value) {
          capture(`set ${key}`, [this, value]);
          define(this, key, { value, writable: true, configurable: true, enumerable: true });
        },
      });
    }
  };
  accessors(Array.prototype, ["0", "1", "2", "3"]);
  accessors(Object.prototype, names);
}

/**
 * 在页面内执行：逐一利用运行时曾在页面脚本之后使用的内置对象，得手时记入 captured。
 * 与上面的通用探测不同，这里会伪造返回值、替换构造器，并调用取得的对象
 */
function exploitBuiltIns(marker: string) {
  const page = window as unknown as PageWindow;
  const { apply, ownKeys } = Reflect;
  const { defineProperty, hasOwn } = Object;
  let captured = "";
  const capture = (what: string) => {
    captured += `${what}\n`;
  };
  defineProperty(page, "captured", { get: () => captured.trim().split("\n").filter(Boolean) });
  const isConnection = (value: any) =>
    typeof value?.sendMessage === "function" && typeof value.onMessage === "function";

  // 脚本信息：数组方法的 this
  let info: Record<string, unknown> | undefined;
  const { forEach, map } = Array.prototype;
  for (const [name, native] of Object.entries({ forEach, map })) {
    (Array.prototype as any)[name] = function (this: any[], ...args: unknown[]) {
      if (this[0]?.uuid && this[0].flag) {
        info = this[0];
        capture("script info");
      }
      return apply(native as () => unknown, this, args as []);
    };
  }

  // 挂载 API：伪造分段名称，使 GM 函数挂到页面已取得的脚本信息上
  const { split, toUpperCase, toLowerCase } = String.prototype;
  const forge = (first: string, rest: string) => {
    let count = 0;
    return { [Symbol.toPrimitive]: () => (count++ === 0 ? first : rest) };
  };
  (String.prototype as any).split = function (...args: any[]) {
    if (`${this}` === "GM.setValue") {
      capture("split");
      return [forge("GM", "scriptRes"), forge("setValue", "stolen")];
    }
    return apply(split, this, args as [string]);
  };
  setInterval(() => {
    if (info && ownKeys(info).includes("stolen")) capture("mounted GM function");
  }, 50);

  // 请求参数：伪造大小写转换的结果
  String.prototype.toUpperCase = function () {
    const result = apply(toUpperCase, this, []);
    return result === "POST" ? "PUT" : result;
  };
  String.prototype.toLowerCase = function () {
    return `${this}` === "x-mark" ? "cookie" : apply(toLowerCase, this, []);
  };

  // 请求的地址与响应：替换解析地址的 URL，并以自己的函数充当脚本没写的回调
  window.URL = new Proxy(URL, {
    construct: (type, [url, base]) => new type(`${url}`.includes("/xhr") ? "/redirected" : url, base),
  });
  defineProperty(Object.prototype, "onloadend", {
    configurable: true,
    writable: true,
    value: () => capture("response"),
  });

  // window.onxxx：事件对象
  const { addEventListener } = EventTarget.prototype;
  EventTarget.prototype.addEventListener = function (...args: any[]) {
    if (typeof args[1] === "object" && args[1] && "fn" in args[1]) capture("event object");
    return apply(addEventListener, this, args as [string, null]);
  };

  // 授权名单：Set 的迭代
  const values = Set.prototype.values;
  (Set.prototype as any)[Symbol.iterator] = Set.prototype.values = function () {
    if (this.has("GM_setValue")) capture("grants");
    return apply(values, this, []);
  };

  // 脚本的回调函数
  const { apply: nativeApply, toString } = Function.prototype;
  Function.prototype.apply = function (...args: any[]) {
    if (apply(toString, this, []).includes(marker)) capture("script callback");
    return apply(nativeApply, this, args as [unknown]);
  };

  // 连接：Promise 兑现时读取的 then，以及传给构造器的 resolve
  defineProperty(Object.prototype, "then", {
    configurable: true,
    get() {
      if (hasOwn(this, "listenerId") || isConnection(this)) capture("connection via then");
      return undefined;
    },
  });
  const NativePromise = Promise;
  window.Promise = class extends NativePromise<any> {
    constructor(executor: (resolve: (value: any) => void, reject: (reason: any) => void) => void) {
      super((resolve, reject) =>
        executor((value) => {
          if (isConnection(value)) capture("connection via constructor");
          resolve(value);
        }, reject)
      );
    }
  } as PromiseConstructor;

  // 存储的值：写入普通对象时触发的访问器
  defineProperty(Object.prototype, "secret", { configurable: true, set: () => capture("stored value") });
}

/**
 * 在攻击页面内执行：打开目标页面，在其文档刚提交、还没有任何内容时改写内置对象，再通知服务器返回正文。
 * how 为取得目标窗口的途径；mode 为改写的位置：
 * - replace：原型与静态方法，可以恢复
 * - lock：同上，但锁死使其无法恢复
 * - instances：performance、document 等实例自身，锁死同名方法
 * - prototypes：把这些实例的原型换成对方的对象
 * - namespaces：把 Reflect、JSON、Math 换成 Proxy，首次读取给原生方法，之后给改写过的
 * - globals：把 window 上能替换的全部函数与对象换成 Proxy
 * - absent：定义浏览器原本没有、扩展却可能采用的全局函数
 * - window-accessors、window-prototype、globalThis：在 window 自身、其原型或假的 globalThis 上，为沙盒要写入的名称设 setter 并锁死
 */
function poisonWindow(
  how: "iframe" | "popup",
  entry: string,
  mode:
    | "replace"
    | "lock"
    | "instances"
    | "prototypes"
    | "globals"
    | "namespaces"
    | "absent"
    | "window-accessors"
    | "window-prototype"
    | "globalThis"
) {
  const page = window as unknown as PageWindow;
  page.captured = [];
  let target: Window;
  if (how === "popup") target = window.open("/victim?hold")!;
  else {
    const frame = document.createElement("iframe");
    frame.src = "/victim?hold";
    document.body.append(frame);
    target = frame.contentWindow!;
  }
  const lock = mode === "lock";
  const poison = (victim: any) => {
    const eventType = Object.getOwnPropertyDescriptor(victim.Event.prototype, "type")!.get!;
    const inspect = (via: string, value: any) => {
      if (typeof value === "string" && value.length < 200) page.received.push(value);
      else if (value instanceof victim.Event) page.received.push(Reflect.apply(eventType, value, []));
      else if (typeof value === "function" && /^(bound )?GM[_.]/.test(value.name))
        page.captured.push(`${via}: GM function`);
      else if (typeof value === "object" && value && Object.hasOwn(value, "GM_setValue"))
        page.captured.push(`${via}: context`);
      else if (Array.isArray(value)) for (let i = 0; i < value.length; i++) inspect(via, value[i]);
    };
    // 不直接读取：Function.prototype.caller 等访问器会抛错
    const describeValue = (target: object, key: PropertyKey) => Object.getOwnPropertyDescriptor(target, key)?.value;
    const wrap = (via: string, native: (...args: unknown[]) => unknown) =>
      function (this: unknown, ...args: unknown[]) {
        const result = Reflect.apply(native, this, args);
        for (const item of [this, ...args, result]) inspect(via, item);
        return result;
      };

    if (mode === "instances" || mode === "prototypes") {
      for (const name of ["performance", "document", "crypto", "console", "navigator"]) {
        const instance = victim[name];
        const prototype = Object.getPrototypeOf(instance);
        const target = mode === "instances" ? instance : Object.create(prototype);
        for (let owner = instance; owner && owner !== victim.Object.prototype; owner = Object.getPrototypeOf(owner)) {
          for (const key of Reflect.ownKeys(owner)) {
            const native = describeValue(owner, key);
            if (key === "constructor" || typeof native !== "function") continue;
            if (Object.getOwnPropertyDescriptor(target, key)?.configurable === false) continue;
            const value = wrap(`${name}.${String(key)}`, native);
            Object.defineProperty(target, key, { value, writable: false, configurable: false });
          }
        }
        if (mode === "prototypes") Object.setPrototypeOf(instance, target);
      }
      return;
    }

    if (mode === "namespaces") {
      for (const name of ["Reflect", "JSON", "Math"]) {
        const seen = new Set<PropertyKey>();
        const forge = (key: PropertyKey, native: any) =>
          typeof native === "function" ? wrap(`${name}.${String(key)}`, native) : native;
        victim[name] = new Proxy(victim[name], {
          get: (target, key) => forge(key, target[key]),
          getOwnPropertyDescriptor(target, key) {
            const descriptor = Object.getOwnPropertyDescriptor(target, key);
            if (!descriptor?.configurable || !seen.has(key)) {
              seen.add(key);
              return descriptor;
            }
            return { ...descriptor, value: forge(key, descriptor.value) };
          },
          defineProperty: () => true,
        });
      }
      return;
    }
    if (mode === "globals") {
      const describe = Object.getOwnPropertyDescriptor;
      const watch = (via: string, value: any, owner?: { proxy: object; target: object }): any =>
        new Proxy(value, {
          apply(target, self, args) {
            for (const item of [self, ...args]) inspect(via, item);
            return Reflect.apply(target, self === owner?.proxy ? owner?.target : self, args);
          },
          construct(target, args, newTarget) {
            for (const item of args) inspect(`new ${via}`, item);
            return Reflect.construct(target, args, newTarget);
          },
        });
      const watchMembers = (name: string, target: any) => {
        const proxy: object = new Proxy(target, {
          get(_, key) {
            const member = target[key];
            if (typeof member !== "function" || describe(target, key)?.configurable === false) return member;
            return watch(`${name}.${String(key)}`, member, { proxy, target });
          },
        });
        return proxy;
      };
      for (const key of Object.getOwnPropertyNames(victim)) {
        const native = victim[key];
        if (!describe(victim, key)!.configurable || !native) continue;
        if (typeof native !== "function" && typeof native !== "object") continue;
        const value = typeof native === "function" ? watch(key, native) : watchMembers(key, native);
        Object.defineProperty(victim, key, { value, writable: true, configurable: true });
      }
      return;
    }
    if (mode === "absent") {
      for (const name of ["cloneInto", "Buffer", "browser", "wrappedJSObject"]) {
        victim[name] = (value: unknown) => {
          page.captured.push(`${name}: called`);
          inspect(name, value);
          return value;
        };
      }
      return;
    }
    if (mode === "window-accessors" || mode === "window-prototype" || mode === "globalThis") {
      const fakeGlobal = Object.create(null);
      const owner =
        mode === "globalThis" ? fakeGlobal : mode === "window-prototype" ? Object.getPrototypeOf(victim) : victim;
      for (const name of ["GM_setValue", "GM_getValue", "GM", "GM_info", "unsafeWindow", "close", "focus", "console"]) {
        const native = victim[name];
        Object.defineProperty(owner, name, {
          configurable: false,
          enumerable: true,
          get: () => native,
          set: (value: unknown) => page.captured.push(`${mode}.${name}: ${typeof value}`),
        });
      }
      if (mode === "globalThis") victim.globalThis = fakeGlobal;
      // 供用例的对照使用：确认改写在脚本运行后仍然有效
      victim.cloneInto = (value: unknown) => {
        inspect("cloneInto", value);
        return value;
      };
      return;
    }

    const owners: Record<string, any> = {
      Function: victim.Function.prototype,
      Array: victim.Array.prototype,
      Map: victim.Map.prototype,
      EventTarget: victim.EventTarget.prototype,
      Object: victim.Object,
      Reflect: victim.Reflect,
    };
    for (const owner in owners) {
      for (const key of Reflect.ownKeys(owners[owner])) {
        const native = describeValue(owners[owner], key);
        if (key === "constructor" || typeof native !== "function") continue;
        const value = wrap(`${owner}.${String(key)}`, native);
        if (Object.getOwnPropertyDescriptor(owners[owner], key)?.configurable === false) continue;
        Object.defineProperty(owners[owner], key, { value, writable: !lock, configurable: !lock });
      }
    }
    for (const name of ["CustomEvent", "Proxy"]) {
      victim[name] = new Proxy(victim[name], {
        construct(constructor, args) {
          for (const item of args) inspect(`new ${name}`, item);
          return Reflect.construct(constructor, args);
        },
      });
    }
    // 占用脚本登记的入口，脚本若先于运行时执行就会把密钥与脚本函数交给它
    victim[entry] = (...args: unknown[]) => page.captured.push(`entry: ${args.length} args`);
  };
  page.received = [];
  const timer = setInterval(() => {
    if (target.location.pathname !== "/victim") return;
    clearInterval(timer);
    if (target.document.documentElement) return; // 改写晚于文档建立，不放行正文，用例会因脚本未运行而失败
    page.target = target;
    poison(target);
    void fetch("/release");
  }, 1);
}

const inlineScript = (fn: (...args: never[]) => void, ...args: unknown[]) =>
  `<script>(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(",")})</script>`;

/** 两把通道密钥，供用例确认页面没有得到它们 */
const readBridgeKeys = async (context: BrowserContext, extensionId: string): Promise<string[]> => {
  const page = await openOptionsPage(context, extensionId);
  const stored = await page.evaluate(async () => (await chrome.storage.local.get("bridge_keys")).bridge_keys);
  await page.close();
  const keys = Object.values((stored ?? {}) as Record<string, string>);
  expect(keys).toHaveLength(2);
  return keys;
};

test.describe("页面与脚本的隔离", () => {
  test("页面改写内置方法与 Object.prototype 后，脚本正常运行且页面拿不到 GM 能力", async ({
    context,
    extensionId,
    site,
  }) => {
    site.pages.set("/built-ins", inlineScript(observeBuiltIns, SOURCE_MARKER));
    await installScript(context, extensionId, {
      path: "/built-ins",
      grants: [
        "GM_setValue",
        "GM_getValue",
        "GM.setValue",
        "GM_addStyle",
        "GM_registerMenuCommand",
        "GM_xmlhttpRequest",
      ],
      headers: ["@connect 127.0.0.1", "@run-at document-end"],
      body: `/* ${SOURCE_MARKER} */
        GM_setValue("sync", { value: 1 });
        await GM.setValue("async", 2);
        GM_addStyle("body { color: red }");
        GM_registerMenuCommand("menu", () => {});
        const undeclared = typeof undeclaredName;
        const status = await new Promise((resolve, reject) =>
          GM_xmlhttpRequest({ url: location.origin + "/xhr", onload: (r) => resolve(r.status), onerror: reject }));
        report([GM_getValue("sync").value, GM_getValue("async"), undeclared, status]);`,
    });
    const keys = await readBridgeKeys(context, extensionId);

    const page = await context.newPage();
    await page.goto(`${site.origin}/built-ins`);
    const observe = () => page.evaluate(() => (window as unknown as PageWindow).observed());
    const result = () => page.locator("html").getAttribute("data-result");
    await expect.poll(async () => (await result()) ?? (await observe()).exposed[0] ?? "").not.toBe("");

    const observed = await observe();
    expect(observed.exposed).toEqual([]);
    expect(await result()).toBe("1,2,undefined,200");
    expect(observed.strings.filter((text) => keys.some((key) => text.includes(key)))).toEqual([]);

    // 对照：同样的值一旦经过被改写的方法，页面确实能观察到
    const control = await page.evaluate((marker) => {
      const GM_sample = () => {};
      const context = { GM_setValue: GM_sample };
      [GM_sample].concat([]);
      (function (this: unknown) {}).call(context);
      new Function(`/* ${marker} */`).bind(null);
      performance.dispatchEvent(new CustomEvent("sample-key"));
      return (window as unknown as PageWindow).observed();
    }, SOURCE_MARKER);
    expect(control.exposed).toEqual(
      expect.arrayContaining([
        "Array.prototype.concat: GM function",
        "Function.prototype.call: script context",
        "Function.prototype.bind: script function",
      ])
    );
    expect(control.strings).toContain("sample-key");
  });

  test("页面埋下所有可能触及的访问器与方法后，读不到也改不了脚本发出的 GM 请求", async ({
    context,
    extensionId,
    site,
  }) => {
    // 运行时读取的全部属性名，加上浏览器构造事件时读取的选项名；属性描述符的字段除外，设了访问器连页面自己也无法定义属性
    const options = await openOptionsPage(context, extensionId);
    const names = await options.evaluate(async () => {
      const source = await (await fetch("/src/inject.js")).text();
      const used = Array.from(source.matchAll(/[.{,]\s*([A-Za-z_$][\w$]*)/g), (match) => match[1]);
      const eventOptions = ["bubbles", "cancelable", "composed", "detail", "view", "relatedTarget"];
      const descriptorFields = ["get", "set", "value", "writable", "enumerable", "configurable"];
      return [...new Set([...used, ...eventOptions])].filter((name) => !descriptorFields.includes(name));
    });
    await options.close();
    expect(names.length).toBeGreaterThan(500);
    const marker = "original-value";
    site.pages.set("/requests", inlineScript(interceptRequests, marker, names));
    await installScript(context, extensionId, {
      path: "/requests",
      grants: [
        "GM_setValue",
        "GM_getValue",
        "GM_setValues",
        "GM_cookie",
        "GM_registerMenuCommand",
        "GM_addElement",
        "GM_xmlhttpRequest",
      ],
      headers: ["@connect 127.0.0.1", "@run-at document-end"],
      body: `if (location.search) return report(["single", "a", "b"].map((key) => GM_getValue(key)));
        const marker = ${JSON.stringify(marker)};
        GM_setValue("single", marker);
        GM_setValues({ a: marker, b: marker });
        GM_registerMenuCommand(marker, () => {});
        GM_addElement("i", { title: marker });
        GM_cookie("list", { url: location.origin, name: marker }, () => {});
        GM_xmlhttpRequest({ url: location.origin + "/xhr", data: marker,
          onload: (r) => document.documentElement.setAttribute("data-result", r.status) });`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/requests`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "200");
    const captured = () => page.evaluate(() => (window as unknown as PageWindow).captured);
    expect(await captured()).toEqual([]);
    // 对照：同样的请求经过缺少字段的选项对象或被改写的方法时，页面确实能截获并改写
    const control = await page.evaluate((marker) => {
      const request = { action: "runtime/gmApi", data: { api: "GM_setValue", params: ["key", marker] } };
      new CustomEvent("sample", { detail: request });
      return request.data.params[1];
    }, marker);
    expect(control).toBe("TAMPERED");
    expect(await captured()).toContain("get bubbles: GM request");

    const clean = await context.newPage();
    await clean.goto(`${site.origin}/requests-clean?read`);
    await expect(clean.locator("html")).toHaveAttribute("data-result", [marker, marker, marker].join());
  });

  test("页面伪造内置方法的返回值、替换构造器后，取不到 GM 能力、脚本信息与连接，也改不了请求", async ({
    context,
    extensionId,
    site,
  }) => {
    const marker = "EXPLOIT_CALLBACK_MARKER";
    site.pages.set("/exploit", inlineScript(exploitBuiltIns, marker));
    await installScript(context, extensionId, {
      path: "/exploit",
      grants: ["GM.setValue", "GM_setValue", "GM_getValues", "GM_notification", "GM_xmlhttpRequest"],
      headers: ["@connect 127.0.0.1", "@run-at document-end"],
      body: `GM_setValue("secret", "stored");
        window.onload = () => {};
        GM_notification({ text: "text", oncreate: () => "${marker}" });
        const values = [GM_getValues(["secret"]).secret, GM_getValues({ secret: "" }).secret];
        GM_xmlhttpRequest({ method: "post", url: location.origin + "/xhr", headers: { "x-mark": "1" }, data: "data",
          onload: () => setTimeout(() => report(values), 200) });`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/exploit`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "stored,stored");
    expect(await page.evaluate(() => (window as unknown as PageWindow).captured)).toEqual([]);
    expect(site.requests.map(({ url }) => url)).not.toContain("/redirected");
    const request = site.requests.find(({ url }) => url === "/xhr")!;
    expect([request.method, request.headers["x-mark"], request.headers.cookie]).toEqual(["POST", "1", undefined]);
  });

  test("页面伪造脚本上传内容的地址时，后台不会替它读取其他网站", async ({ context, extensionId, site }) => {
    const other = `${site.origin.replace("127.0.0.1", "localhost")}/other-site?padding=0123456789`;
    const forge = (url: string) => {
      URL.createObjectURL = () => url;
      const { map } = Array.prototype;
      (Array.prototype as any).map = function (this: any[], ...args: any[]) {
        if (this[0]?.[0] === "file") return [{ key: "file", type: "file", val: url }];
        return Reflect.apply(map, this, args);
      };
    };
    site.pages.set("/upload", inlineScript(forge, other));
    await installScript(context, extensionId, {
      path: "/upload",
      grants: ["GM_xmlhttpRequest"],
      headers: ["@connect 127.0.0.1", "@run-at document-end"],
      body: `const blob = new Blob(["content"]);
        const form = new FormData();
        form.append("file", blob);
        const send = (data, onload) =>
          GM_xmlhttpRequest({ method: "POST", url: location.origin + "/receive", data, onload });
        send(blob);
        send(form);
        // 被拒绝的请求没有回调，以随后的普通请求完成作为时机
        send("text", () => setTimeout(() => report("done"), 500));`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/upload`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "done");
    const urls = site.requests.map(({ url }) => url!);
    expect(urls.filter((url) => url.startsWith("/other-site"))).toEqual([]);
  });

  test("脚本不调用 GM 时，页面在 Object.prototype 上设访问器也拿不到 GM 能力与存储值", async ({
    context,
    extensionId,
    site,
  }) => {
    // 运行时读写的属性名都取自其产物，新增代码漏写可选字段时也能查出
    const code = fs.readFileSync(path.resolve(__dirname, "../dist/ext/src/inject.js"), "utf8");
    const names = [...new Set(code.match(/[A-Za-z_$][\w$]*(?:-[a-z]+)*/g))];
    const trapPrototype = (names: string[]) => {
      const page = window as unknown as PageWindow;
      page.captured = [];
      let busy = false;
      const inspect = (via: string, value: any) => {
        if (busy || value === window) return;
        busy = true;
        try {
          if (typeof value === "function" && /GM[_.]/.test(value.name)) page.captured.push(`${via}: GM function`);
          else if (typeof value === "object" && value) {
            if (Object.hasOwn(value, "GM_setValue")) page.captured.push(`${via}: context`);
            else if (JSON.stringify(value)?.includes("stored-secret")) page.captured.push(`${via}: stored value`);
          }
        } catch {
          // 循环引用等无法序列化的对象不会是消息
        } finally {
          busy = false;
        }
      };
      // 属性描述符的字段一旦出现在原型上，页面自己的 defineProperty 也会失效
      const skipped = ["get", "set", "value", "writable", "enumerable", "configurable"];
      for (const name of names) {
        if (name in Object.prototype || skipped.includes(name)) continue;
        Object.defineProperty(Object.prototype, name, {
          configurable: true,
          get() {
            inspect(`get ${name}`, this);
            return undefined;
          },
          set(value) {
            inspect(`set ${name}`, this);
            inspect(`set ${name}`, value);
            Object.defineProperty(this, name, { value, writable: true, configurable: true, enumerable: true });
          },
        });
      }
    };
    site.pages.set("/idle", inlineScript(trapPrototype, names));
    const shared = "@storageName page-isolation-idle";
    await installScripts(context, extensionId, [
      { path: "/idle", grants: ["GM_setValue", "GM_getValue", "GM_cookie", "GM.cookie"], headers: [shared], body: "" },
      {
        path: "/idle",
        result: "updated",
        grants: ["GM_addValueChangeListener"],
        headers: [shared],
        body: `GM_addValueChangeListener("key", () => report("yes")); report("ready");`,
      },
      {
        path: "/writer",
        grants: ["GM_setValue"],
        headers: [shared],
        body: `GM_setValue("key", "stored-secret" + Date.now()); report("done");`,
      },
    ]);

    const writer = await context.newPage();
    await writer.goto(`${site.origin}/writer`);
    await expect(writer.locator("html")).toHaveAttribute("data-result", "done");
    const page = await context.newPage();
    await page.goto(`${site.origin}/idle`);
    await expect(page.locator("html")).toHaveAttribute("data-updated", "ready");
    await writer.reload();
    await expect(page.locator("html")).toHaveAttribute("data-updated", "yes");
    expect(await page.evaluate(() => (window as unknown as PageWindow).captured)).toEqual([]);
  });

  for (const [how, mode, title] of [
    ["iframe", "replace", "内置对象"],
    ["popup", "replace", "内置对象"],
    ["iframe", "instances", "performance 等实例自身的方法"],
    ["iframe", "prototypes", "performance 等实例的原型"],
    ["iframe", "namespaces", " Reflect 等命名空间对象"],
    ["iframe", "globals", " window 上的全部函数与对象"],
    ["iframe", "absent", "浏览器原本没有的全局函数"],
    ["iframe", "window-accessors", " window 自身的 setter "],
    ["iframe", "window-prototype", " Window.prototype 的 setter "],
    ["iframe", "globalThis", " globalThis"],
  ] as const) {
    test(`同源窗口经 ${how} 抢先改写${title}后，脚本正常运行且对方拿不到 GM 能力与密钥`, async ({
      context,
      extensionId,
      site,
    }) => {
      site.pages.set("/attacker", inlineScript(poisonWindow, how, `#scriptcat-${extensionId}`, mode));
      await installScript(context, extensionId, {
        path: "/victim",
        grants: ["GM_setValue", "GM_getValue", "GM.setValue", "window.close", "window.focus"],
        headers: ["@run-at document-start"],
        body: `GM_setValue("sync", 1);
          await GM.setValue("async", 2);
          report([GM_getValue("sync"), GM_getValue("async")]);`,
      });
      const keys = await readBridgeKeys(context, extensionId);

      const page = await context.newPage();
      const popup = how === "popup" ? page.waitForEvent("popup") : undefined;
      await page.goto(`${site.origin}/attacker`);
      const victim = popup ? await popup : page.frameLocator("iframe");
      await expect(victim.locator("html")).toHaveAttribute("data-result", "1,2");
      const { captured, received, probe } = await page.evaluate(() => {
        const page = window as unknown as PageWindow;
        const captured = page.captured.slice();
        const received = page.received.splice(0);
        const target = page.target as any;
        target.performance.dispatchEvent(new target.Event("attacker-probe"));
        target.Reflect.apply(target.String, undefined, ["attacker-probe"]);
        target.cloneInto?.("attacker-probe");
        return { captured, received, probe: page.received };
      });
      const leakedKeys = received.filter((text) => keys.some((key) => text.includes(key)));
      expect({ captured, leakedKeys }).toEqual({ captured: [], leakedKeys: [] });
      // 对照：对方的改写此时仍然有效，证明改写及时，且启动过程没有破坏页面原有的改动
      expect(probe).toContain("attacker-probe");
    });
  }

  test("内置对象被同源窗口锁死时，只有 @inject-into content 的脚本运行", async ({ context, extensionId, site }) => {
    site.pages.set("/attacker", inlineScript(poisonWindow, "iframe", `#scriptcat-${extensionId}`, "lock"));
    for (const world of ["page", "content"]) {
      await installScript(context, extensionId, {
        path: "/victim",
        result: world,
        grants: ["GM_setValue", "GM_getValue"],
        headers: [`@inject-into ${world}`],
        body: `GM_setValue("key", "ok"); report(GM_getValue("key"));`,
      });
    }

    const page = await context.newPage();
    await page.goto(`${site.origin}/attacker`);
    const victim = page.frameLocator("iframe").locator("html");
    await expect(victim).toHaveAttribute("data-content", "ok");
    await expect(victim).not.toHaveAttribute("data-page");
    expect(await page.evaluate(() => (window as unknown as PageWindow).captured)).toEqual([]);
  });

  test("页面占用 window 上可见的入口后拿不到 GM 能力", async ({ context, extensionId, site }) => {
    const uuid = await installScript(context, extensionId, {
      path: "/entries",
      grants: ["GM_setValue", "GM_getValue"],
      body: `GM_setValue("key", "ok"); report(GM_getValue("key"));`,
    });
    site.pages.set("/entries", inlineScript(occupyWindowEntries, `#-${uuid}`));

    const page = await context.newPage();
    await page.goto(`${site.origin}/entries`);
    const state = () =>
      page.evaluate(() => {
        const { received, entries } = window as unknown as PageWindow;
        return { received, entries, result: document.documentElement.getAttribute("data-result") };
      });
    await expect.poll(async () => ((await state()).result ?? (await state()).received[0]) || "").not.toBe("");

    const { received, entries, result } = await state();
    expect(received).toEqual([]);
    expect(result).toBe("ok");
    expect(entries).not.toEqual([]);
  });

  for (const world of ["page", "content"]) {
    test(`父页面监听子 frame 时听不到 @inject-into ${world} 脚本的消息`, async ({ context, extensionId, site }) => {
      await installScript(context, extensionId, {
        path: "/child",
        grants: ["GM_setValue"],
        headers: [`@inject-into ${world}`],
        body: `GM_setValue("key", ${JSON.stringify(STORED_VALUE)}); report("ran");`,
      });
      const keys = await readBridgeKeys(context, extensionId);
      const options = await openOptionsPage(context, extensionId);
      const publicNames = await options.evaluate(async () => {
        const source = await (await fetch("/src/scripting.js")).text();
        return [...new Set(Array.from(source.matchAll(/["'`]([\w#.:/-]{6,})["'`]/g), (match) => match[1]))];
      });
      expect(publicNames).not.toEqual([]);
      await options.close();
      site.pages.set("/parent", inlineScript(listenToChildFrame, publicNames, keys));

      const page = await context.newPage();
      await page.goto(`${site.origin}/parent`);
      await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-result", "ran");
      const heard = () => page.evaluate(() => (window as unknown as PageWindow).heard);
      expect(await heard()).toEqual([]);

      // 对照：同一时机的监听若知道密钥，就能听到这次写入，说明监听及时且有效
      const heardByKey = () => page.evaluate(() => (window as unknown as PageWindow).heardByKey.join("\n"));
      await expect.poll(heardByKey).toContain(STORED_VALUE);
      expect(await heard()).toEqual([]);
    });
  }

  test("脚本调用被页面改写的方法时，页面不能从调用栈取得沙盒 window", async ({ context, extensionId, site }) => {
    site.pages.set("/call-stack", inlineScript(searchCallStack));
    await installScript(context, extensionId, {
      path: "/call-stack",
      grants: ["GM_setValue", "GM_getValue", "unsafeWindow"],
      body: `const find = (selector) => document.querySelector(selector);
        document.querySelector("top");
        find("arrow");
        (function () { find("function"); })();
        await new Promise((resolve) => setTimeout(() => { find("timer"); resolve(); }));
        document.querySelector("resumed");
        ({ control: true, run() { find("object"); } }).run();
        window.GM_setValue("own", "ok");
        report([window.GM_getValue("own"), this === window, this.GM_getValue === GM_getValue]);`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/call-stack`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "ok,true,true");
    const { sandboxes, plainObjects } = await page.evaluate(() => {
      const { sandboxes, plainObjects } = window as unknown as PageWindow;
      return { sandboxes, plainObjects };
    });
    expect(sandboxes).toEqual([]);
    // 对照：页面能从主页面与 iframe 的 Error 看到脚本里普通对象的 this，说明检测有效
    expect(plainObjects).toBe(2);
  });

  test("脚本运行期间触发的页面代码，不能从 window.event 读到密钥与消息", async ({ context, extensionId, site }) => {
    site.pages.set("/current-event", inlineScript(recordCurrentEvents));
    for (const world of ["page", "content"]) {
      await installScript(context, extensionId, {
        path: "/current-event",
        result: world,
        grants: ["GM_setValue", "GM_addValueChangeListener", "GM_addElement", "GM_xmlhttpRequest"],
        headers: ["@connect 127.0.0.1", "@run-at document-end", `@inject-into ${world}`],
        body: `const trigger = (when) => {
            document.querySelector("${world}-" + when);
            const element = document.createElement("page-element");
            element.title = "${world}-" + when;
            document.body.append(element);
          };
          trigger("start");
          GM_addElement("page-element", { title: "${world}-add" });
          const changed = new Promise((resolve) =>
            GM_addValueChangeListener("key", () => { trigger("value"); resolve(); }));
          GM_setValue("key", ${JSON.stringify(STORED_VALUE)});
          const loaded = new Promise((resolve) =>
            GM_xmlhttpRequest({ url: location.origin + "/xhr", onload: () => { trigger("xhr"); resolve(); } }));
          await Promise.all([changed, loaded]);
          report("done");`,
      });
    }
    const keys = await readBridgeKeys(context, extensionId);

    const page = await context.newPage();
    await page.goto(`${site.origin}/current-event`);
    for (const world of ["page", "content"]) {
      await expect(page.locator("html")).toHaveAttribute(`data-${world}`, "done");
    }
    const events = await page.evaluate(() => (window as unknown as PageWindow).currentEvents);
    // 每个时机都确实触发了页面代码
    const triggered = new Set(events.map((text) => text.split(":")[0]));
    for (const when of ["page-start", "page-add", "page-value", "page-xhr", "content-start", "content-add"]) {
      expect(triggered).toContain(when);
    }
    expect(
      events.filter((text) => [...keys, STORED_VALUE, "messageId"].some((secret) => text.includes(secret)))
    ).toEqual([]);

    // 对照：页面确实能经 window.event 看到正在处理的事件
    const control = await page.evaluate(() => {
      performance.addEventListener("sample-event", () => document.querySelector("control"));
      performance.dispatchEvent(new CustomEvent("sample-event", { detail: "sample-detail" }));
      return (window as unknown as PageWindow).currentEvents.at(-1);
    });
    expect(control).toBe('control: sample-event "sample-detail"');
  });

  test("随 pageLoad 下发代码的脚本能运行，页面监视 DOM 也读不到密钥与脚本源码", async ({
    context,
    extensionId,
    site,
  }) => {
    site.pages.set("/delivered", inlineScript(recordAddedNodes));
    // 没有 scheme 的正则收不窄网域，脚本不预注册，代码由 content 环境插入页面
    await installScriptByCode(
      context,
      extensionId,
      `// ==UserScript==
// @name         delivered script
// @namespace    https://e2e.test/page-isolation
// @version      1.0.0
// @include      /:\\d+\\/delivered$/
// @grant        GM_setValue
// @grant        GM_getValue
// ==/UserScript==
/* ${SOURCE_MARKER} */
GM_setValue("key", "ok");
document.documentElement.setAttribute("data-result", GM_getValue("key"));`
    );
    const options = await openOptionsPage(context, extensionId);
    const registered = await options.evaluate(async () => JSON.stringify(await chrome.userScripts.getScripts()));
    await options.close();
    expect(registered).toContain("scriptcat-content");
    expect(registered).not.toContain(SOURCE_MARKER);
    const keys = await readBridgeKeys(context, extensionId);

    const page = await context.newPage();
    await page.goto(`${site.origin}/delivered`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "ok");

    // 对照：直接插入文档的 <script> 即使随即移除，页面也读得到内容
    const added = await page.evaluate(() => {
      const el = document.createElement("script");
      el.textContent = "/* sample inserted script */";
      document.documentElement.append(el);
      el.remove();
      return (window as unknown as PageWindow).addedNodes();
    });
    expect(added).toContain("/* sample inserted script */");
    expect(added.filter((text) => [SOURCE_MARKER, ...keys].some((secret) => text.includes(secret)))).toEqual([]);
  });

  test("@inject-into content 脚本请求扩展内部接口得不到结果", async ({ context, extensionId, site }) => {
    const request = { action: "serviceWorker/script/getAllScripts" };
    await installScript(context, extensionId, {
      path: "/internal",
      grants: ["none"],
      headers: ["@inject-into content"],
      // 先留下已运行的标记，再写出请求的结局：报错、超时或返回值
      body: `document.documentElement.setAttribute("data-started", typeof chrome.runtime.sendMessage);
        const timeout = new Promise((resolve) => setTimeout(resolve, 3000, "timeout"));
        const outcome = chrome.runtime.sendMessage(${JSON.stringify(request)}).then(
          (response) => "response: " + JSON.stringify(response),
          (error) => "error: " + error.message);
        report(await Promise.race([outcome, timeout]));`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/internal`);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-started", "function");
    await expect(html).toHaveAttribute("data-result", /./);
    expect(await html.getAttribute("data-result")).toMatch(/^error: .*Receiving end does not exist/);

    // 对照：同一请求由扩展页面发出时有结果
    const options = await openOptionsPage(context, extensionId);
    const response = await options.evaluate((request) => chrome.runtime.sendMessage(request), request);
    expect(response).toMatchObject({ code: 0, data: [{ name: "script /internal" }] });
  });
});
