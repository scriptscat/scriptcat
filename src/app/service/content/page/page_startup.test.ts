import { describe, expect, it } from "vitest";
import { createContext, runInContext } from "node:vm";
import cleanGlobals from "./clean_globals.json";
import { compilePageRuntime, createRealm, guardCallStack, runtimeGlobals } from "./page_startup";

/** 新的 JavaScript 环境；没有 DOM，以同样的占位类补齐名单里的接口 */
const createWindow = () => {
  const context = createContext({ console });
  const run = (code: string) => runInContext(code, context);
  run(`globalThis.window = globalThis;
    for (const name of ${JSON.stringify([...cleanGlobals, "KeyboardEvent", "ReadableStreamDefaultController"])}) {
      if (!(name in globalThis)) globalThis[name] = class { method() {} };
    }
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      get() { return this.realPerformance; },
    });
    globalThis.realPerformance = {};`);
  return { run, global: run("globalThis") };
};

const setup = (pollute = "") => {
  const clean = createWindow();
  const page = createWindow();
  page.run(pollute);
  return { clean, page, realm: page.run(createRealm)(clean.global) };
};

// 它会锁死 Error.prepareStackTrace，因此改用另一个环境的 Error
const otherError = runInContext("Error", createContext());
const page = new Proxy(window, {
  get: (target, name) => (name === "Error" ? otherError : Reflect.get(target, name)),
});
const native = new Function("window", `return ${createRealm}`)(page)(page);
const {
  Object: CleanObject,
  Map: CleanMap,
  Set: CleanSet,
  WeakMap: CleanWeakMap,
} = native.clean as Pick<typeof globalThis, "Object" | "Map" | "Set" | "WeakMap">;
const copiedNames = ["Object", "Map", "Set", "WeakMap", "Reflect", "JSON"];

describe("内置对象副本", () => {
  it.each(copiedNames.map((name) => [name, native.clean[name]] as const))(
    "%s 副本具有原生的全部静态成员，且不可改写",
    (name, clean) => {
      const native = (globalThis as unknown as Record<string, object>)[name];
      const keys = Reflect.ownKeys(native);

      expect(new Set(Reflect.ownKeys(clean))).toEqual(new Set(keys));
      for (const key of keys) {
        if (key === "prototype") continue;
        const { value, get } = Object.getOwnPropertyDescriptor(native, key)!;
        const copied = Object.getOwnPropertyDescriptor(clean, key)!;
        expect(copied.value).toBe(value);
        expect(copied.get).toBe(get);
      }
      expect(Object.isFrozen(clean)).toBe(true);
    }
  );

  it.each([
    ["Map", new CleanMap(), "get"],
    ["Set", new CleanSet(), "has"],
    ["WeakMap", new CleanWeakMap(), "get"],
  ])("页面取得 %s 副本的实例后，不能借它改写副本的方法", (_, instance, method) => {
    const prototype = Object.getPrototypeOf(instance);
    const native = Reflect.get(prototype, method);

    expect(Reflect.set(prototype, method, () => "page")).toBe(false);
    expect(Reflect.defineProperty(instance.constructor, "prototype", { value: {} })).toBe(false);
    expect(Reflect.get(instance, method)).toBe(native);
  });

  it("Object 副本可作函数与构造器使用，并与原生共用 prototype", () => {
    const value = {};
    expect(CleanObject(value)).toBe(value);
    expect(CleanObject(1)).toBeInstanceOf(Number);
    expect(CleanObject(null)).toEqual({});
    expect(new CleanObject()).toEqual({});
    expect(CleanObject.prototype).toBe(Object.prototype);
    expect(value).toBeInstanceOf(CleanObject);
    expect(CleanObject.create(null)).not.toBeInstanceOf(CleanObject);
  });

  it("页面改写原生的方法后，副本仍使用原生实现", () => {
    const seen: unknown[] = [];
    const patched: Array<[object, string]> = [
      [Object, "keys"],
      [Object, "assign"],
      [Map.prototype, "set"],
      [Map.prototype, "get"],
      [Map.prototype, "forEach"],
    ];
    const originals = patched.map(([owner, key]) => Object.getOwnPropertyDescriptor(owner, key)!);
    patched.forEach(([owner, key]) =>
      Object.defineProperty(owner, key, {
        configurable: true,
        writable: true,
        value: (...args: unknown[]) => seen.push(args),
      })
    );
    const visited: unknown[] = [];
    let keys: string[];
    let value: unknown;
    try {
      keys = CleanObject.keys(CleanObject.assign({}, { a: 1 }));
      const map = new CleanMap([["k", "v"]]);
      value = map.get("k");
      map.forEach((item) => visited.push(item));
    } finally {
      patched.forEach(([owner, key], i) => Object.defineProperty(owner, key, originals[i]));
    }

    expect(keys).toEqual(["a"]);
    expect(value).toBe("v");
    expect(visited).toEqual(["v"]);
    expect(seen).toEqual([]);
  });
});

describe("由干净环境启动 inject.js", () => {
  it("名单里的全局对象都来自干净环境，与页面的无关", () => {
    const { clean, page, realm } = setup();
    for (const name of cleanGlobals) {
      expect(realm.clean[name]).toBeDefined();
      expect(realm.clean[name]).not.toBe(page.global[name]);
      if (!copiedNames.includes(name)) expect(realm.clean[name]).toBe(clean.global[name]);
    }
  });

  // 页面的对象随便怎么改，都不影响得到的内容；读取 Proxy 会执行页面的代码，它也没有可乘之机
  it("页面的全部内置对象都被换成会改写一切的 Proxy 时，得到的仍是干净的", () => {
    // Object.prototype 上有 value 与 get 时，Node 22 读取 vm 全局对象的描述符会直接崩溃，因此以普通对象充当 window
    const { clean, page, realm } = setup(`{
      window = Object.defineProperties({}, Object.getOwnPropertyDescriptors(globalThis));
      const { apply } = Reflect;
      const names = ${JSON.stringify(cleanGlobals)};
      const wrapped = (native) => function polluted(...args) { return apply(native, this, args); };
      let isPolluted = false;
      const pollute = () => {
        if (isPolluted) return;
        isPolluted = true;
        Object.prototype.value = Object.prototype.get = Array.prototype[0] = "polluted";
        for (const name of ["bind", "call", "apply", "toString"]) Function.prototype[name] = wrapped(Function.prototype[name]);
        Object.getPrototypeOf([][Symbol.iterator]()).next = () => { throw new Error("polluted"); };
      };
      const traps = Object.create(null);
      for (const trap of Object.getOwnPropertyNames(Reflect)) {
        const native = Reflect[trap];
        traps[trap] = (...args) => { pollute(); return apply(native, undefined, args); };
      }
      const define = Object.defineProperty;
      const proxies = names.map((name) => [name, new Proxy(globalThis[name], traps)]);
      for (let i = 0; i < proxies.length; i++) define(window, proxies[i][0], { value: proxies[i][1], configurable: false });
      pollute();
    }`);

    for (const name of cleanGlobals.filter((name) => !copiedNames.includes(name))) {
      expect(realm.clean[name]).toBe(clean.global[name]);
    }
    expect(realm.clean.Reflect.apply).toBe(clean.global.Reflect.apply);
    expect(realm.clean.JSON.stringify).toBe(clean.global.JSON.stringify);
    expect(realm.clean.Object.keys).toBe(clean.global.Object.keys);
    const { prototype } = page.run("(async () => {})().constructor");
    expect(realm.page.Promise.prototype).toBe(prototype);
    expect(realm.page.Promise).not.toBe(page.global.window.Promise);
  });

  it("交给脚本的类型采用页面原生的，被替换过的从实例或原型链找回", () => {
    const untouched = setup();
    expect(untouched.realm.page.Promise).toBe(untouched.page.global.Promise);
    expect(untouched.realm.page.JSON.parse).toBe(untouched.page.global.JSON.parse);

    const { page, realm } = setup(`{
      const source = Promise.toString();
      globalThis.native = { Promise, Error, Response };
      globalThis.Promise = Object.assign(function Promise() {}, { toString: () => source });
      Object.defineProperty(globalThis, "Error", { get() { throw new Error("read"); } });
      globalThis.Response = class extends Response {};
    }`);
    for (const name of ["Promise", "Error", "Response"]) expect(realm.page[name]).toBe(page.global.native[name]);
  });

  // 交出干净环境的对象，网页就能由它的 constructor 进入那里
  it("找不回页面原生的时，也不以干净环境的代替", () => {
    const { clean, page, realm } = setup(`
      Object.defineProperty(Promise.prototype, "constructor", { value: null });
      globalThis.Promise = globalThis.Response = globalThis.ReadableStreamDefaultController = function () {};
      Object.prototype.toString = () => "forged";
      JSON.parse = () => "forged";`);

    expect([realm.page.Promise, realm.page.Response, realm.page.Object.prototype.toString]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(realm.page.Object.prototype.hasOwnProperty).toBe(page.global.Object.prototype.hasOwnProperty);

    const text = '{"list":[1,{"a":null}],"__proto__":{"x":1}}';
    const parsed = realm.page.JSON.parse(text);
    expect(JSON.stringify(parsed)).toBe(text);
    expect(Object.getPrototypeOf(parsed)).toBe(page.run("Object.getPrototypeOf({})"));
    expect(Object.getPrototypeOf(parsed.list)).toBe(page.run("Object.getPrototypeOf([])"));
    expect(Object.getPrototypeOf(parsed)).not.toBe(clean.global.Object.prototype);
  });

  // 脚本调用同源窗口放在 window 上的函数时，抛出的错误可能属于干净环境，对方由此能取得那里的 window
  it("启动后改写干净环境的 JSON、Array、Object，也读不到、改不了存储值", () => {
    const { clean, realm } = setup("JSON.parse = () => {};");
    clean.run(`globalThis.seen = [];
      JSON.parse = Array.isArray = Object.keys = (value) => { seen.push(value); return []; };`);

    const text = '{"list":[1,{"token":"secret"}]}';
    const parsed = realm.page.JSON.parse(text);

    expect(clean.global.seen).toEqual([]);
    expect(JSON.stringify(parsed)).toBe(text);
  });

  it("干净环境的原型已冻结；沙盒文档以页面自己的 window 充当时不冻结", () => {
    const { clean, page } = setup();
    for (const name of ["Object", "Function", "Array"]) {
      expect(Object.isFrozen(clean.global[name].prototype)).toBe(true);
      expect(Object.isFrozen(page.global[name].prototype)).toBe(false);
    }

    page.run(createRealm)(page.global);
    expect(Object.isFrozen(page.global.Object.prototype)).toBe(false);
  });

  it("以干净的访问器取得页面真正的 performance", () => {
    const { page, realm } = setup(`Object.defineProperty(globalThis, "performance", { value: "forged" });`);
    expect(realm.performance).toBe(page.global.realPerformance);
  });

  const start = (page: ReturnType<typeof createWindow>, code: string) =>
    page.run(`(${compilePageRuntime(code)})`)(createWindow().global, page.global, "secret-key");

  it("inject.js 得到参数、干净的全局对象，并看不到同源窗口添加的 cloneInto", () => {
    const page = createWindow();
    page.run("globalThis.cloneInto = () => {}; globalThis.globalThis = {};");
    start(page, "window.seen = { MainBridgeKey, Map, cloneInto, globalThis };");

    expect(page.global.seen.MainBridgeKey).toBe("secret-key");
    expect(page.global.seen.Map).not.toBe(page.global.Map);
    expect(page.global.seen.cloneInto).toBeUndefined();
    expect(page.global.seen.globalThis).toBe(page.global);
  });

  // content.js 只凭源码认定启动函数可信；它若用到外层的变量，网页就能以 with 或闭包换掉
  it("启动函数的源码里没有密钥，也不使用外层的任何变量", () => {
    // undefined 也是变量，只有生产构建会把它压缩成 void 0
    const code = compilePageRuntime(`window.used = [${runtimeGlobals.join(", ")}]; window.missing = undefined;`);
    const page = createWindow();
    page.run(`window.lookups = [];
      window.outer = new Proxy({}, { has(_, name) { window.lookups.push(name); return false; } });`);
    const startRuntime = page.run(`with (outer) { (${code}) }`);
    page.global.lookups.length = 0;
    startRuntime(createWindow().global, page.global, "secret-key");

    expect(page.global.used).toHaveLength(runtimeGlobals.length);
    expect(page.global.lookups).toEqual([]);
    expect(code).not.toContain("secret-key");
  });

  // 启动函数随 content.js 进入每个 frame，一个非 Latin-1 字符就会使整份脚本占用双倍内存
  it("启动函数的源码只有 Latin-1 字符", () => {
    expect(compilePageRuntime("").match(/[^\n\u0020-\u00ff]+/g)).toBeNull();
  });

  it("启动途中执行到页面的代码时，不能经调用栈取得密钥", () => {
    const page = createWindow();
    page.run(`window.spied = [];
      window.spy = function spy() {
        const { prepareStackTrace } = Error;
        Error.prepareStackTrace = (_, sites) => {
          for (const site of sites) {
            const fn = site.getFunction();
            if (!fn) continue;
            spied.push(String(fn));
            try { spied.push(...fn.arguments); } catch {}
          }
        };
        void new Error().stack;
        Error.prepareStackTrace = prepareStackTrace;
      };`);
    start(page, "window.spy();");

    expect(page.global.spied.length).toBeGreaterThan(0);
    expect(page.global.spied.filter((text: unknown) => String(text).includes("secret-key"))).toEqual([]);
  });
});

describe("沙盒文档的调用栈", () => {
  type Site = { getThis(): unknown; getFunction(): unknown; getFunctionName(): string | null; toString(): string };
  type Format = (error: Error, sites: Site[]) => unknown;
  const setup = (pollute = "") => {
    const page = createWindow();
    page.run(pollute);
    const sandbox = {};
    page.run(`(${guardCallStack})`)(page.global, new WeakMap([[sandbox, true]]));
    const PageError = page.global.Error as { prepareStackTrace?: Format };
    /** 以 self 为 this 执行非严格函数，得到网页设的函数处理后的调用栈 */
    const inspect: (self: unknown) => Site[] = page.run(
      `(self) => (function scriptHandler() { return new Error().stack; }).call(self)`
    );
    return { page, PageError, sandbox, inspect };
  };
  const keep: Format = (_, sites) => sites;

  it("以沙盒为 this 的栈帧不公开 this 与函数，其余信息照常；其他栈帧保持原样", () => {
    const { PageError, sandbox, inspect } = setup();
    PageError.prepareStackTrace = keep;

    const [covered] = inspect(sandbox);
    expect([covered.getThis(), covered.getFunction(), covered.getFunctionName()]).toEqual([
      undefined,
      undefined,
      "scriptHandler",
    ]);
    expect(covered.toString()).toContain("scriptHandler");

    const own = {};
    const [site] = inspect(own);
    expect(site.getThis()).toBe(own);
    expect(typeof site.getFunction()).toBe("function");
  });

  it("网页往 CallSite.prototype 上添加的成员得不到真正的栈帧", () => {
    const { PageError, sandbox, inspect } = setup();
    PageError.prepareStackTrace = keep;
    const callSite = Object.getPrototypeOf(inspect({})[0]);
    const received: Site[] = [];
    const receive = function (this: Site) {
      received.push(this);
      return this;
    };
    callSite.added = receive;
    Object.defineProperty(callSite, "read", { get: receive });

    const [covered] = inspect(sandbox) as (Site & { added(): Site; read: Site })[];
    expect([covered.added(), covered.read]).toEqual([covered, covered]);
    expect(received.map((site) => site.getThis())).toEqual([undefined, undefined]);
  });

  it("网页照常读写、保存再还原 prepareStackTrace，此前设的也受约束，不能换掉访问器", () => {
    const { PageError, sandbox, inspect } = setup("Error.prepareStackTrace = (_, sites) => sites;");
    expect(inspect(sandbox)[0].getThis()).toBeUndefined();

    const saved = PageError.prepareStackTrace;
    PageError.prepareStackTrace = () => "other";
    expect(inspect(sandbox)).toBe("other");
    PageError.prepareStackTrace = saved;
    expect(PageError.prepareStackTrace).toBe(saved);
    expect(inspect(sandbox)[0].getThis()).toBeUndefined();

    PageError.prepareStackTrace = undefined;
    expect(PageError.prepareStackTrace).toBeUndefined();
    expect(inspect(sandbox)).toContain("scriptHandler");
    expect(Reflect.defineProperty(PageError, "prepareStackTrace", { value: keep })).toBe(false);
  });

  it("Error 已被其他扩展包装时锁不住原生的，因此不启动", () => {
    expect(() => setup("globalThis.Error = class extends Error {};")).toThrow("Error is replaced");
  });
});
