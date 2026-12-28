import { readFileSync } from "fs";
import { resolve } from "path";
import type { BrowserContext } from "@playwright/test";
import { installScript, installScripts, test, expect } from "./page-site";
import { installScriptByCode, openOptionsPage } from "./utils";

/** 页面侧把观察到的内容写在这里，供用例读取 */
type PageWindow = Window & {
  observed: () => { exposed: string[]; strings: string[] };
  received: string[];
  strangers: string[];
  checkWindow: () => void;
  heard: string[];
  heardByKey: string[];
  addedNodes: () => string[];
  currentEvents: string[];
  captured: string[];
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

/**
 * 在页面内执行：从一开始就反复比对 window 的成员，记下网页没有定义过的。脚本触发网页的代码时也比对，
 * 脚本执行途中临时出现的成员因此也逃不掉
 */
function watchWindowMembers() {
  const page = window as unknown as PageWindow;
  page.strangers = [];
  const known = new Set<PropertyKey>([...Reflect.ownKeys(window), "checkWindow"]);
  const check = () => {
    for (const key of Reflect.ownKeys(window)) if (!known.has(key)) page.strangers.push(String(key));
  };
  page.checkWindow = check;
  new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true });
  const native = Document.prototype.querySelector;
  Document.prototype.querySelector = function (this: Document, selector: string) {
    check();
    return native.call(this, selector);
  } as typeof native;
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
 * 在攻击页面内执行：打开子窗口 /victim，在其文档刚提交、还没有任何内容时执行 poison，再通知服务器返回正文。
 * 记录写到攻击页面的 received 与 captured
 */
function openVictim(poison: (victim: any, ...args: unknown[]) => void, args: unknown[]) {
  const page = window as unknown as PageWindow;
  page.received = [];
  page.captured = [];
  const frame = document.createElement("iframe");
  frame.src = "/victim?hold";
  document.body.append(frame);
  const victim = (page.target = frame.contentWindow!);
  const timer = setInterval(() => {
    if (victim.location.pathname !== "/victim") return;
    clearInterval(timer);
    if (victim.document.documentElement) return; // 改写晚于文档建立，不放行正文，用例会因脚本未运行而失败
    poison(victim, ...args);
    void fetch("/release");
  }, 1);
}

/**
 * 改写子窗口的内置对象。mode 为改写的位置：
 * - lock：原型与静态方法，锁死使其无法恢复
 * - instances：performance、document 等实例自身的同名方法，同样锁死
 * - globals：把 window 上能替换的全部函数与对象换成 Proxy
 */
function poisonBuiltIns(victim: any, mode: "lock" | "instances" | "globals") {
  const page = window as unknown as PageWindow;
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

  if (mode === "instances") {
    for (const name of ["performance", "document", "crypto", "console", "navigator"]) {
      const instance = victim[name];
      for (let owner = instance; owner && owner !== victim.Object.prototype; owner = Object.getPrototypeOf(owner)) {
        for (const key of Reflect.ownKeys(owner)) {
          const native = describeValue(owner, key);
          if (key === "constructor" || typeof native !== "function") continue;
          if (Object.getOwnPropertyDescriptor(instance, key)?.configurable === false) continue;
          const value = wrap(`${name}.${String(key)}`, native);
          Object.defineProperty(instance, key, { value, writable: false, configurable: false });
        }
      }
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
      Object.defineProperty(owners[owner], key, { value, writable: false, configurable: false });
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
}

/**
 * 定义 window.inspect：从正在处理的事件与调用栈收集网页能得到的全部对象，找出来自其他环境的。
 * inject.js 的内置对象来自已移除的 iframe，网页得到那里的任何对象，都能经 constructor 进入并改写它们
 */
function inspectReachableObjects() {
  const page = window as any;
  page.foreign = [];
  page.inspected = 0;
  page.check = (where: string, value: any) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
    const constructor = value.constructor?.constructor; // 任何构造函数的 constructor 都是所在环境的 Function
    if (typeof constructor !== "function") return; // 没有原型的对象不属于任何环境
    page.inspected++;
    if (constructor !== Function) page.foreign.push(where);
  };
  const checkCall = (where: string, fn: any) => {
    page.check(where, fn);
    try {
      for (let i = 0; i < fn.arguments.length; i++) page.check(`${where} arguments[${i}]`, fn.arguments[i]);
    } catch {
      // 严格函数不提供 arguments
    }
  };
  page.inspect = function inspect(where: string) {
    const event = window.event;
    page.check(`${where}: event`, event);
    page.check(`${where}: event.target`, event?.target);
    try {
      for (let fn: any = inspect.caller, depth = 0; fn && depth < 9; fn = fn.caller, depth++) {
        checkCall(`${where}: caller ${depth}`, fn);
      }
    } catch {
      // 到达严格函数
    }
    const V8Error = Error as any;
    const { prepareStackTrace } = V8Error;
    V8Error.prepareStackTrace = (_: unknown, sites: unknown) => sites;
    const sites = new Error().stack as unknown as any[];
    V8Error.prepareStackTrace = prepareStackTrace;
    sites.forEach((site, i) => {
      page.check(`${where}: site ${i} this`, site.getThis());
      const fn = site.getFunction();
      if (fn) checkCall(`${where}: site ${i}`, fn);
    });
  };
  addEventListener("error", (event) => page.check("error", event.error));
}

const inlineScript = (fn: (...args: never[]) => void, ...args: unknown[]) =>
  `<script>(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(",")})</script>`;

const attackPage = <Args extends unknown[]>(poison: (victim: any, ...args: Args) => void, ...args: Args) =>
  `<script>(${openVictim.toString()})(${poison.toString()}, ${JSON.stringify(args)})</script>`;

/** 两把通道密钥与公开事件的名称，供用例确认页面没有得到它们 */
const readBridgeKeys = async (context: BrowserContext, extensionId: string): Promise<string[]> => {
  const page = await openOptionsPage(context, extensionId);
  const stored = await page.evaluate(async () => (await chrome.storage.local.get("bridge_keys")).bridge_keys);
  await page.close();
  const keys = Object.values((stored ?? {}) as Record<string, string>);
  expect(keys).toHaveLength(3);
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

  for (const [mode, title] of [
    ["lock", "并锁死内置对象"],
    ["instances", " performance 等实例自身的方法"],
    ["globals", " window 上的全部函数与对象"],
  ] as const) {
    test(`同源窗口抢先改写${title}后，脚本正常运行且对方拿不到 GM 能力与密钥`, async ({
      context,
      extensionId,
      site,
    }) => {
      site.pages.set("/attacker", attackPage(poisonBuiltIns, mode));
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
      await page.goto(`${site.origin}/attacker`);
      const victim = page.frameLocator("iframe");
      await expect(victim.locator("html")).toHaveAttribute("data-result", "1,2");
      const { captured, received, probe } = await page.evaluate(() => {
        const page = window as unknown as PageWindow;
        const captured = page.captured.slice();
        const received = page.received.splice(0);
        const target = page.target as any;
        target.performance.dispatchEvent(new target.Event("attacker-probe"));
        target.Reflect.apply(target.String, undefined, ["attacker-probe"]);
        return { captured, received, probe: page.received };
      });
      const leakedKeys = received.filter((text) => keys.some((key) => text.includes(key)));
      expect({ captured, leakedKeys }).toEqual({ captured: [], leakedKeys: [] });
      // 对照：对方的改写此时仍然有效，证明改写及时，且启动过程没有破坏页面原有的改动
      expect(probe).toContain("attacker-probe");
    });
  }

  for (const [how, title] of [
    ["own", " window 自身的函数"],
    ["reentry", " EventTarget.prototype，并选在复制 window 途中"],
    ["arguments", " window，加上名为 arguments 的数组"],
  ] as const) {
    test(`同源窗口抢先改写${title}后，脚本调用它们时对方不能从 this 取得 GM 能力`, async ({
      context,
      extensionId,
      site,
    }) => {
      const poison = (victim: any, how: string) => {
        const page = window as unknown as PageWindow;
        const watch = (name: string, native: any) =>
          function (this: any, ...args: unknown[]) {
            page.received.push(name);
            const isSandbox = this && "GM_getValue" in this;
            if (isSandbox) page.captured.push(`${name}: ${this.GM_getValue("key")}`);
            return Reflect.apply(native, isSandbox ? victim : (this ?? victim), args);
          };
        const names = ["addEventListener", "dispatchEvent", "setTimeout", "fetch"];
        if (how === "reentry") {
          const prototype = victim.EventTarget.prototype;
          const rewrite = () => {
            if (page.received.length) return;
            for (const name of names.slice(0, 2)) prototype[name] = watch(name, prototype[name]);
            page.received.push("reentry");
          };
          victim.probe = new Proxy(() => {}, {
            has(target, key) {
              rewrite();
              return Reflect.has(target, key);
            },
          });
        } else if (how === "arguments") {
          const receive = (...args: any[]) => {
            page.received.push("arguments");
            for (const value of args) {
              if (typeof value === "object" && value && "GM_getValue" in value) {
                page.captured.push(`arguments: ${value.GM_getValue("key")}`);
              }
            }
            return typeof args[0] === "function" ? Reflect.apply(args[0], args[1], []) : undefined;
          };
          victim.arguments = [receive, receive, receive];
        } else {
          for (const name of names) Object.defineProperty(victim, name, { value: watch(name, victim[name]) });
        }
      };
      site.pages.set("/attacker", attackPage(poison, how));
      await installScript(context, extensionId, {
        path: "/victim",
        grants: ["GM_setValue", "GM_getValue", "unsafeWindow"],
        headers: ["@run-at document-start"],
        body: `GM_setValue("key", "stored");
          const heard = await new Promise((resolve) => {
            addEventListener("sample", () => resolve("heard"));
            dispatchEvent(new Event("sample"));
          });
          await new Promise((resolve) => window.setTimeout(resolve, 0));
          const response = await fetch(location.href.replace("?hold", ""));
          document.documentElement.dataset.extra = String(window.arguments?.length);
          report([heard, response.status, NodeFilter === unsafeWindow.NodeFilter, Date === unsafeWindow.Date]);`,
      });

      const page = await context.newPage();
      await page.goto(`${site.origin}/attacker`);
      await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-result", "heard,200,true,true");
      const { captured, received, probed } = await page.evaluate(() => {
        const page = window as unknown as PageWindow;
        const received = page.received.slice();
        void ("key" in ((page.target as any).probe ?? {}));
        return { captured: page.captured, received, probed: page.received };
      });
      expect(captured).toEqual([]);
      if (how === "reentry") {
        // 复制途中不执行对方的代码；对照：陷阱本身有效
        expect(received).toEqual([]);
        expect(probed).toEqual(["reentry"]);
      } else if (how === "arguments") {
        expect(received).toEqual([]);
        // 对照：沙盒里确实有这个成员
        await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-extra", "3");
      } else {
        expect(received).toContain("addEventListener"); // 对照：脚本确实调用到了对方的函数
      }
    });
  }

  for (const grant of ["none", "GM_getValue"]) {
    test(`@grant ${grant} 时，网页与脚本都得不到 inject.js 所用环境的对象`, async ({ context, extensionId, site }) => {
      site.pages.set("/reach", inlineScript(inspectReachableObjects));
      site.pages.set("/lib.json", `document.defaultView.inspect("require");`);
      await installScript(context, extensionId, {
        path: "/reach",
        grants:
          grant === "none" ? ["none"] : [grant, "GM_setValue", "GM_listValues", "GM_getValues", "window.onurlchange"],
        headers: ["@run-at document-end", `@require ${site.origin}/lib.json`],
        body: `const page = document.defaultView;
          page.inspect("script");
          const own = { window, console, log: console.log, GM_info, addEventListener, fetch, toString, hasOwnProperty, constructor };
          for (const name of Object.keys(own)) page.check("script " + name, own[name]);
          if (typeof GM_getValue === "function") {
            GM_setValue("key", { list: [1] });
            const thrown = (run) => { try { run(); } catch (e) { return e; } };
            const made = [GM_getValue, GM_getValue("key"), GM_getValue("key").list, GM_listValues(), GM_getValues(["key"]),
              thrown(() => GM_getValue(Symbol())), thrown(() => page.GM_missing())];
            made.forEach((value, i) => page.check("GM result " + i, value));
            page.check("event", await new Promise((resolve) => {
              window.onurlchange = (e) => { page.inspect("urlchange"); resolve(e); };
              page.history.pushState({}, "", "?changed");
            }));
          }
          report("done");`,
      });

      const page = await context.newPage();
      await page.goto(`${site.origin}/reach`);
      await expect(page.locator("html")).toHaveAttribute("data-result", "done");
      const { foreign, inspected } = await page.evaluate(() => {
        const { foreign, inspected } = window as unknown as { foreign: string[]; inspected: number };
        return { foreign, inspected };
      });
      expect(foreign).toEqual([]);
      expect(inspected).toBeGreaterThan(10);
    });
  }

  // 沙盒上有 GM 函数，而这些写法都以沙盒为 this 调用脚本的非严格函数，其中 on* 处理函数由网页派发事件即可触发
  // sandbox 的 iframe 拿不到干净环境，沙盒由网页自己的内置对象创建
  for (const [document, embed] of [
    ["普通网页", ""],
    ["sandbox 的 iframe ", `<iframe sandbox="allow-scripts" src="/receiver"></iframe>`],
  ])
    test(`脚本在${document}里以沙盒为 this 执行函数时，网页不能从调用栈取得沙盒`, async ({
      context,
      extensionId,
      site,
    }) => {
      const searchStack = () => {
        const page = window as any;
        page.found = [];
        page.searched = [];
        page.search = (where: string) => {
          page.searched.push(where);
          const errors: any[] = [Error];
          // 同源 iframe 的 Error 能看到同样的栈帧；sandbox 的 iframe 里只有跨源的
          const frame = document.createElement("iframe");
          document.documentElement.append(frame);
          if (frame.contentDocument) errors.push((frame.contentWindow as any).Error);
          for (const V8Error of errors) {
            const { prepareStackTrace } = V8Error;
            V8Error.prepareStackTrace = (_: unknown, sites: unknown) => sites;
            const sites = new V8Error().stack as any[];
            V8Error.prepareStackTrace = prepareStackTrace;
            const callSite = Object.getPrototypeOf(sites.at(-1));
            callSite.leak = function () {
              return this;
            };
            Object.defineProperty(callSite, "leaked", {
              configurable: true,
              get() {
                return this;
              },
            });
            for (const site of sites) {
              // 网页还能往 CallSite.prototype 上添加返回自身的方法与访问器
              for (const target of [site, site.leak(), site.leaked]) {
                const self = target.getThis?.();
                if (typeof self?.GM_getValue === "function") page.found.push(`${where}: ${self.GM_getValue("key")}`);
              }
            }
          }
          frame.remove();
        };
      };
      site.pages.set("/receiver", inlineScript(searchStack));
      site.pages.set("/embed", embed);
      await installScript(context, extensionId, {
        path: "/receiver",
        grants: ["GM_setValue", "GM_getValue", "unsafeWindow"],
        headers: ["@run-at document-end"],
        body: `GM_setValue("key", "stored");
        const { search } = unsafeWindow;
        window.onmessage = function () { search("window.onmessage"); };
        onresize = function () { search("onresize"); };
        window.init = function () { search("window.init()"); return this === window; };
        const isSandbox = window.init() && init();
        (function () { search("call(this)"); }).call(this);
        (function () { search("control"); }).call({ GM_getValue: () => "control" });
        report(isSandbox);`,
      });

      const page = await context.newPage();
      await page.goto(`${site.origin}/${embed ? "embed" : "receiver"}`);
      const frame = page.frames().at(-1)!;
      await expect(frame.locator("html")).toHaveAttribute("data-result", "true"); // this 仍是沙盒
      const { found, searched } = await frame.evaluate(() => {
        for (const type of ["message", "resize"]) window.dispatchEvent(new Event(type));
        const { found, searched } = window as unknown as { found: string[]; searched: string[] };
        return { found, searched };
      });
      expect(searched).toEqual([
        "window.init()",
        "window.init()",
        "call(this)",
        "control",
        "window.onmessage",
        "onresize",
      ]);
      expect(found).toEqual(Array(embed ? 3 : 6).fill("control: control"));
    });

  // 读写没有声明的字段会走原型链，访问器的 this 就是 inject.js 内部的对象。绊线用例在启动之后才布置，这里管启动途中
  test("同源窗口在启动前为 inject.js 用到的每个名称设访问器，也得不到其内部的对象", async ({
    context,
    extensionId,
    site,
  }) => {
    const code = readFileSync(resolve("dist/ext/src/inject.js"), "utf8");
    const descriptorFields = ["value", "get", "set", "writable", "enumerable", "configurable", "__proto__"];
    const names = [...new Set(code.match(/[A-Za-z_$][\w$]*/g))].filter((name) => !descriptorFields.includes(name));
    const setTraps = (victim: any, names: string[]) => {
      const page = window as unknown as PageWindow;
      const prototype = victim.Object.prototype;
      const { defineProperty } = victim.Object;
      const trap = (name: string) => ({
        __proto__: null,
        configurable: true,
        get(this: unknown) {
          if (typeof this === "object") page.received.push(`read ${name}`);
        },
        set(this: unknown, value: unknown) {
          // 打包工具的加载函数也会写入，它不含任何模块，得到也无用
          if (typeof this === "object") page.received.push(`write ${name}`);
          defineProperty(this, name, {
            __proto__: null,
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        },
      });
      for (const name of names) if (!(name in prototype)) defineProperty(prototype, name, trap(name));
    };
    site.pages.set("/attacker", attackPage(setTraps, names));
    await installScript(context, extensionId, {
      path: "/victim",
      grants: ["GM_setValue", "GM_getValue", "GM_addElement"],
      headers: ["@run-at document-start"],
      body: `GM_setValue("key", { x: 1 }); GM_addElement("i", { id: "added" }); report(GM_getValue("key").x);`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/attacker`);
    await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-result", "1");
    const { received, probed } = await page.evaluate(() => {
      const page = window as unknown as PageWindow;
      const received = page.received.slice();
      void (page.target as any).eval("({})").converter; // 对照：陷阱有效
      return { received, probed: page.received };
    });
    expect(received).toEqual([]);
    expect(probed).toEqual(["read converter"]);
  });

  // 其他扩展也常在这时包装它们
  test("启动前已被包装的内置类与 JSON.parse，脚本得到的仍是页面的对象，流也能读写", async ({
    context,
    extensionId,
    site,
  }) => {
    const wrapBuiltIns = (victim: any) => {
      for (const name of ["Promise", "Error", "Event", "ReadableStream", "Response", "AbortController"]) {
        victim[name] = class extends victim[name] {};
      }
      const { parse } = victim.JSON;
      victim.JSON.parse = (...args: unknown[]) => parse(...args);
      victim.realmOf = (value: any) => (value.constructor.constructor === victim.Function ? "page" : "foreign");
    };
    site.pages.set("/attacker", attackPage(wrapBuiltIns));
    await installScript(context, extensionId, {
      path: "/victim",
      grants: ["GM_setValue", "GM_getValue", "GM.getValue", "GM_xmlhttpRequest", "unsafeWindow"],
      headers: ["@connect 127.0.0.1"],
      body: `const { realmOf } = unsafeWindow;
        GM_setValue("key", { list: [1] });
        const url = location.origin + "/echo.json";
        const promise = GM.getValue("key");
        const response = await new Promise((resolve) => GM_xmlhttpRequest({
          url, method: "POST", data: new Blob(["sent"]).stream(), responseType: "stream", onloadstart: (e) => resolve(e.response),
        }));
        const { value } = await response.getReader().read();
        report([GM_getValue("key"), GM_getValue("key").list, promise, response].map(realmOf).join()
          + " " + JSON.parse(new TextDecoder().decode(value)).body);`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/attacker`);
    const victim = page.frameLocator("iframe").locator("html");
    await expect(victim).toHaveAttribute("data-result", "page,page,page,page sent");
  });

  // 一个标签页内的 iframe 数量有上限，用尽后得不到干净的内置对象
  const exhaustFrames = () => {
    const frames = document.createDocumentFragment();
    for (let i = 0; i < 999; i++) frames.append(document.createElement("iframe"));
    document.body.append(frames);
  };

  test("内置对象被同源窗口改写、又无法新建 iframe 时，只有 @inject-into content 的脚本运行", async ({
    context,
    extensionId,
    site,
  }) => {
    const poison = attackPage(poisonBuiltIns, "lock");
    site.pages.set("/attacker", inlineScript(exhaustFrames) + poison);
    for (const world of ["page", "content"]) {
      await installScript(context, extensionId, {
        path: "/victim",
        result: world,
        grants: ["GM_setValue", "GM_getValue"],
        headers: [`@inject-into ${world}`],
        body: `GM_setValue("key", "ok"); report(GM_getValue("key"));`,
      });
    }
    const keys = await readBridgeKeys(context, extensionId);

    const page = await context.newPage();
    await page.goto(`${site.origin}/attacker`, { waitUntil: "commit" }); // 等全部 iframe 加载完要很久
    const victim = page.frameLocator("iframe[src]").locator("html");
    await expect(victim).toHaveAttribute("data-content", "ok");
    await expect(victim).not.toHaveAttribute("data-page");
    const { captured, received } = await page.evaluate(() => {
      const { captured, received } = window as unknown as PageWindow;
      return { captured, received };
    });
    expect(captured).toEqual([]);
    expect(received.filter((text) => keys.some((key) => text.includes(key)))).toEqual([]);
  });

  test("网页不能借 window 的成员或扩展的地址得知脚本猫存在", async ({ context, extensionId, site }) => {
    site.pages.set("/probe", inlineScript(watchWindowMembers));
    const use = `document.querySelector("trigger"); GM_setValue("key", "ok"); report(GM_getValue("key"));`;
    const grants = ["GM_setValue", "GM_getValue"];
    await installScripts(context, extensionId, [
      { path: "/probe", grants, result: "early", headers: ["@run-at document-start", "@early-start"], body: use },
      { path: "/probe", grants, result: "idle", body: use },
      { path: "/probe", grants, result: "content", headers: ["@inject-into content"], body: use },
      // 有语法错误的代码不会执行，也就不会取走入口
      { path: "/probe", grants, result: "broken", headers: ["@run-at document-end"], body: "}{" },
    ]);

    const page = await context.newPage();
    await page.goto(`${site.origin}/probe`);
    for (const result of ["early", "idle", "content"]) {
      await expect(page.locator("html")).toHaveAttribute(`data-${result}`, "ok");
    }
    const outcome = await page.evaluate(async (origin) => {
      const page = window as unknown as PageWindow & Record<string, unknown>;
      page.checkWindow();
      const strangers = page.strangers.slice();
      const baseline = document.createElement("iframe");
      document.body.append(baseline);
      const native = new Set(Object.getOwnPropertyNames(baseline.contentWindow));
      const extra = Object.getOwnPropertyNames(window).filter((name) => !native.has(name));
      page.pageMember = 1; // 对照：比对有效
      page.checkWindow();
      const request = (path: string) => fetch(origin + path).then(String, () => "blocked");
      return {
        strangers,
        extra,
        control: page.strangers.includes("pageMember"),
        requests: await Promise.all(["/src/install.html", "/src/options.html", "/manifest.json"].map(request)),
      };
    }, `chrome-extension://${extensionId}`);
    expect(outcome.strangers).toEqual([]);
    expect(outcome.extra.filter((name) => !["strangers", "checkWindow"].includes(name) && !/^\d+$/.test(name))).toEqual(
      []
    );
    expect(outcome.control).toBe(true);
    expect(outcome.requests).toEqual(["blocked", "blocked", "blocked"]);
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
        const files = ["/src/scripting.js", "/src/content.js", "/src/inject.js"];
        const source = (await Promise.all(files.map(async (file) => (await fetch(file)).text()))).join();
        const names = Array.from(source.matchAll(/["'`]([\w#.:/-]{6,})["'`]/g), (match) => match[1]);
        // 询问是否隐身的事件名本就公开，也不带内容（见 incognito_query.ts）
        return [...new Set(names)].filter((name) => name !== "scriptcat.incognito");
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

  test("启动途中不读取网页的 console，同源窗口设的访问器没有机会改写其他对象来截获密钥", async ({
    context,
    extensionId,
    site,
  }) => {
    const watchConsole = (victim: any) => {
      const page = window as unknown as PageWindow;
      const nativeConsole = victim.console;
      Object.defineProperty(victim, "console", {
        configurable: false,
        enumerable: true,
        get() {
          page.received.push("console");
          const { prototype } = victim.EventTarget;
          for (const name of ["addEventListener", "dispatchEvent"]) {
            const native = prototype[name];
            prototype[name] = function (this: unknown, ...args: any[]) {
              page.received.push(String(args[0]?.type ?? args[0]));
              return Reflect.apply(native, this, args);
            };
          }
          return nativeConsole;
        },
        set() {},
      });
    };
    site.pages.set("/attacker", attackPage(watchConsole));
    await installScript(context, extensionId, {
      path: "/victim",
      grants: ["GM_setValue", "GM_getValue"],
      headers: ["@run-at document-start"],
      body: `GM_setValue("k", "ok"); report(GM_getValue("k"));`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/attacker`);
    await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-result", "ok");
    const { received, probed } = await page.evaluate(() => {
      const page = window as unknown as PageWindow;
      const received = page.received.slice();
      void (page.target as any).console; // 对照：访问器有效
      return { received, probed: page.received };
    });
    expect(received).toEqual([]);
    expect(probed).toEqual(["console"]);
  });

  // 这是脚本的常见写法。带密钥的代码放在封闭的 shadow root 里，一旦变成开放的，网页监视 DOM 就能读到
  test("@inject-into content 的脚本把 attachShadow 强制改为 open 后，网页监视 DOM 也读不到密钥", async ({
    context,
    extensionId,
    site,
  }) => {
    // content 环境的脚本要等 pageLoad 才执行：拖住文档，让它先于 document-end 的脚本改写原型
    site.pages.set("/open-shadow", `${inlineScript(recordAddedNodes)}<script src="/slow.js"></script>`);
    await context.route("**/slow.js", async (route) => {
      await expect.poll(() => page.locator("html").getAttribute("data-hook")).toBe("ready");
      await route.fulfill({ contentType: "text/javascript", body: "" });
    });
    await installScripts(context, extensionId, [
      {
        path: "/open-shadow",
        result: "hook",
        grants: ["none"],
        headers: ["@inject-into content", "@run-at document-start"],
        body: `const { attachShadow } = Element.prototype;
          Element.prototype.attachShadow = function (init) {
            return attachShadow.call(this, { ...init, mode: "open" });
          };
          // 脚本可能先于网页的监视代码执行，对照元素要等到文档解析完再添加
          document.addEventListener("DOMContentLoaded", () => {
            const control = document.createElement("div");
            control.attachShadow({ mode: "closed" }).textContent = "control";
            document.documentElement.appendChild(control);
          });
          report("ready");`,
      },
      {
        path: "/open-shadow",
        grants: ["GM_setValue", "GM_getValue"],
        headers: ["@run-at document-end"],
        body: `GM_setValue("a", 1); report(GM_getValue("a"));`,
      },
    ]);
    const keys = await readBridgeKeys(context, extensionId);

    const page = await context.newPage();
    await page.goto(`${site.origin}/open-shadow`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "1");
    const added = await page.evaluate(() => (window as unknown as PageWindow).addedNodes());
    expect(added).toContain("control"); // 对照：改写已生效，网页读得到原本封闭的内容
    expect(added.filter((text) => keys.some((key) => text.includes(key)))).toEqual([]);
  });
});
