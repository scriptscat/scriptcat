import type { PageRealm } from "../page_realm";
import cleanGlobals from "./clean_globals.json";

const pageClassNames: Exclude<
  keyof PageRealm,
  "JSON" | "console" | "Object" | "ReadableStreamDefaultController" | "sandboxes"
>[] = ["Promise", "Error", "Event", "MouseEvent", "KeyboardEvent", "AbortController", "ReadableStream", "Response"];

const controllerMethods = ["enqueue", "close", "error"];

/** 浏览器原本没有、打包的代码却会在存在时采用的全局变量，在 inject.js 里一律为 undefined，否则会用到同源窗口定义的函数 */
const absentGlobals = ["cloneInto"];

/**
 * 沙盒文档里使用：使网页不能从调用栈取得 sandboxes 里的对象。须先于网页的脚本执行。
 *
 * 这种文档的 iframe 是跨源的，沙盒只能由网页自己的内置对象创建，V8 因此不隐藏以它为 this 的栈帧（见 PageLauncher）。
 * CallSite 的 getThis 不可改写，但网页只能经 Error.prepareStackTrace 得到 CallSite，它也够不到其他环境的 Error。
 * 因此把该属性换成锁死的访问器，替换掉相关的栈帧后再调用网页设的函数。
 *
 * 网页能往 CallSite.prototype 上添加方法，替换的栈帧若以真正的 CallSite 调用它们，就会把它交出去。因此只转发事先取得的
 * 方法，且只返回基本类型。CallSite 的方法由访问器装好后的 new Error().stack 触发 current 取得；没有 CallSite 的浏览器
 * （Firefox）不会调用它。Error 若已被其他扩展包装，锁住包装没有用，因此直接报错
 */
export const guardCallStack = `(clean, sandboxes) => {
  "use strict";
  const { Error, Object, Reflect, WeakMap } = clean;
  const { create, defineProperty, getOwnPropertyDescriptor, getOwnPropertyNames, getPrototypeOf } = Object;
  const { apply } = Reflect;
  if (!apply(clean.Function.prototype.toString, Error, []).includes("[native code]")) throw new Error("Error is replaced");
  const define = (owner, name, value) => {
    const descriptor = create(null);
    descriptor.value = value;
    descriptor.writable = descriptor.enumerable = descriptor.configurable = true;
    defineProperty(owner, name, descriptor);
  };
  let native;
  let methods;
  const cover = (site) => {
    const covered = create(native);
    for (const name in methods) {
      define(covered, name, (...args) => {
        const value = apply(methods[name], site, args);
        return typeof value === "function" || typeof value === "object" ? void 0 : value;
      });
    }
    return covered;
  };
  const wrappers = new WeakMap();
  const wrap = (format) => {
    if (typeof format !== "function") return format;
    let wrapper = wrappers.get(format);
    if (!wrapper) {
      wrapper = function (error, sites) {
        for (let i = 0; i < sites.length; i++) {
          if (sandboxes.has(sites[i].getThis())) define(sites, i, cover(sites[i]));
        }
        return apply(format, this, [error, sites]);
      };
      wrappers.set(format, wrapper);
      wrappers.set(wrapper, wrapper);
    }
    return wrapper;
  };
  const previous = wrap(getOwnPropertyDescriptor(Error, "prepareStackTrace")?.value);
  let current = (_, sites) => {
    native = getPrototypeOf(sites[0]);
    methods = create(null);
    const names = getOwnPropertyNames(native);
    for (let i = 0; i < names.length; i++) {
      if (names[i] !== "constructor") methods[names[i]] = native[names[i]];
    }
  };
  const accessor = create(null);
  accessor.get = () => current;
  accessor.set = (value) => { current = wrap(value); };
  accessor.enumerable = accessor.configurable = false;
  defineProperty(Error, "prepareStackTrace", accessor);
  new Error().stack;
  current = previous;
}`;

/**
 * 求值得到 createRealm(clean)：由干净环境的 window 备好 inject.js 用到的全部内置对象。
 *
 * 前提是网页的一切对象都已被改写：inject.js 自己只用干净环境的内置对象，不读取、不核对网页的。干净环境是启动时新建、
 * 随即移除的 iframe，纯粹的 JavaScript 对象与 DOM 的原型方法在移除之后照常可用。
 *
 * - clean：以副本或原对象遮蔽 inject.js 里的同名全局变量。会产生实例的 Map 等为冻结的副本，网页即使取得实例，
 *   也不能借其原型改写它们。干净环境的对象不应流到网页手里；万一流出（如网页耗尽调用栈，使原生函数抛出那边的错误），
 *   冻结的原型也使它无法影响 inject.js。沙盒文档的 clean 就是网页自己的 window，不能冻结
 * - page：见 PageRealm。只采用源码与干净环境相同的，即真正的原生函数：其行为无法改写，Proxy 与伪造的函数则源码不同。
 *   已被换掉的从实例或原型链找回，找不到便没有，用到它的功能随之失败；绝不以干净环境的代替，
 *   否则除 PageRealm 所说的之外，iframe 移除后流也不再工作
 * - performance：用干净的访问器取得网页真正的 performance，不读取可被替换的全局变量
 *
 * 其中：
 * - parse、isArray 启动之后还要用到，须在启动时取得：网页可能从那边抛出的错误进入干净环境，再改写它们
 * - instances 是以语法或浏览器创建的实例，网页改不了它们的类。Error 的 new.target 没有可用的 prototype，
 *   规范规定此时采用它所在环境的 Error.prototype
 * - rebuild 以本函数里的字面量重建，结果因此属于页面
 *
 * 以源码文本维护：写成函数再转成源码，会被压缩器改写或引用打包产物里的辅助函数。
 * 文本里只能有 Latin-1 字符，说明都写在这里：它随 content.js 常驻每个 frame，只要有一个汉字，V8 就把整份脚本按 UTF-16 保存
 */
export const createRealm = `(clean) => {
  "use strict";
  const { Object: NativeObject, Reflect: NativeReflect } = clean;
  const { defineProperties, getOwnPropertyDescriptor, getOwnPropertyDescriptors, getPrototypeOf, setPrototypeOf } = NativeObject;
  const { freeze, create, defineProperty, getOwnPropertyNames, keys } = NativeObject;
  const { apply, construct } = NativeReflect;
  const { parse } = clean.JSON;
  const { isArray } = clean.Array;
  const toSource = clean.Function.prototype.toString;
  const CleanObject = function (value) { return NativeObject(value); };
  setPrototypeOf(CleanObject, getPrototypeOf(NativeObject));
  defineProperties(CleanObject, getOwnPropertyDescriptors(NativeObject));
  const cloneClass = (Native) => {
    const Clean = class extends Native {};
    const { prototype, ...statics } = getOwnPropertyDescriptors(Native);
    const { constructor, ...methods } = getOwnPropertyDescriptors(Native.prototype);
    defineProperties(Clean, statics);
    defineProperties(Clean.prototype, methods);
    freeze(Clean.prototype);
    return freeze(Clean);
  };
  const cloneNamespace = (Native) => freeze(create(null, getOwnPropertyDescriptors(Native)));
  const pageValue = (owner, name) => {
    try {
      return getOwnPropertyDescriptor(owner, name).value;
    } catch {}
  };
  const isNative = (value, native) =>
    typeof value === "function" && apply(toSource, value, []) === apply(toSource, native, []);
  const genuine = (owner, cleanOwner, name) => {
    const value = pageValue(owner, name);
    return isNative(value, cleanOwner[name]) ? value : void 0;
  };
  const createEvent = (type) => apply(clean.Document.prototype.createEvent, window.document, [type]);
  const instances = {
    __proto__: null,
    Promise: () => (async () => {})(),
    Error: () => {
      const target = function () {};
      target.prototype = null;
      return construct(clean.Error, [], target);
    },
    Event: createEvent,
    MouseEvent: createEvent,
    KeyboardEvent: createEvent,
  };
  const genuineClass = (name) => {
    const found = genuine(window, clean, name);
    if (found) return found;
    try {
      const create = instances[name];
      let prototype = create ? getPrototypeOf(create(name)) : pageValue(window, name).prototype;
      for (; prototype; prototype = getPrototypeOf(prototype)) {
        const value = pageValue(prototype, "constructor");
        if (isNative(value, clean[name])) return value;
      }
    } catch {}
  };
  const rebuild = (value) => {
    if (typeof value !== "object" || value === null) return value;
    const result = isArray(value) ? [] : {};
    const names = keys(value);
    for (let i = 0; i < names.length; i++) {
      const descriptor = create(null);
      descriptor.value = rebuild(value[names[i]]);
      descriptor.writable = descriptor.enumerable = descriptor.configurable = true;
      defineProperty(result, names[i], descriptor);
    }
    return result;
  };

  const realm = create(null);
  realm.clean = create(null);
  ${cleanGlobals.map((name) => `realm.clean.${name} = clean.${name};`).join("\n  ")}
  realm.clean.Object = freeze(CleanObject);
  realm.clean.Map = cloneClass(clean.Map);
  realm.clean.Set = cloneClass(clean.Set);
  realm.clean.WeakMap = cloneClass(clean.WeakMap);
  realm.clean.Reflect = cloneNamespace(NativeReflect);
  realm.clean.JSON = cloneNamespace(clean.JSON);
  if (clean !== window) {
    freeze(NativeObject.prototype);
    freeze(clean.Function.prototype);
    freeze(clean.Array.prototype);
  }
  realm.page = create(null);
  realm.page.sandboxes = new realm.clean.WeakMap();
  if (clean === window) (${guardCallStack})(realm.clean, realm.page.sandboxes);
  realm.page.JSON = create(null);
  realm.page.JSON.parse = genuine(pageValue(window, "JSON"), clean.JSON, "parse") ?? ((text) => rebuild(parse(text)));
  ${pageClassNames.map((name) => `realm.page.${name} = genuineClass("${name}");`).join("\n  ")}
  const pageConsole = pageValue(window, "console");
  realm.page.console = create(null);
  realm.page.console.log = genuine(pageConsole, clean.console, "log") ?? (() => {});
  realm.page.console.error = genuine(pageConsole, clean.console, "error") ?? (() => {});
  const members = create(null);
  const memberNames = getOwnPropertyNames(NativeObject.prototype);
  for (let i = 0; i < memberNames.length; i++) {
    const name = memberNames[i];
    if (name !== "__proto__") members[name] = genuine(getPrototypeOf({}), NativeObject.prototype, name);
  }
  realm.page.Object = create(null);
  realm.page.Object.prototype = members;
  const controller = genuineClass("ReadableStreamDefaultController")?.prototype;
  const cleanController = clean.ReadableStreamDefaultController.prototype;
  const methods = create(null);
  ${controllerMethods.map((name) => `methods.${name} = genuine(controller, cleanController, "${name}");`).join("\n  ")}
  realm.page.ReadableStreamDefaultController = create(null);
  realm.page.ReadableStreamDefaultController.prototype = methods;
  realm.performance = apply(getOwnPropertyDescriptor(clean, "performance").get, window, []);
  return realm;
}`;

/** inject.js 的参数：名称 → 求值的代码。inject.js 用到的全局变量必须都在其中，由构建检查 */
const runtimeArgs: Record<string, string> = {
  MainBridgeKey: "bridgeKey",
  PageRealm: "realm.page",
  performance: "realm.performance",
  window: "window",
  document: "window.document",
  globalThis: "window",
  undefined: "void 0",
};
for (const name of cleanGlobals) runtimeArgs[name] = `realm.clean.${name}`;
for (const name of absentGlobals) runtimeArgs[name] = "void 0";

export const runtimeGlobals = Object.keys(runtimeArgs);

/**
 * inject.js 的启动函数的源码：以干净环境的 window、页面的 window、MAIN 环境的密钥调用。
 *
 * - 不含密钥，也没有自由变量，函数的行为因此完全由源码决定：Firefox 里 content.js 核对源码后才交出密钥，见 PageReceiver
 * - 各层都是严格模式：启动途中若执行到网页的代码，非严格函数及其参数会经调用栈暴露给它，其中有密钥
 */
export const compilePageRuntime = (injectJs: string) =>
  `function (clean, window, bridgeKey) {"use strict"; const realm = (${createRealm})(clean); (function (${Object.keys(runtimeArgs).join(", ")}) {"use strict";
${injectJs}
})(${Object.values(runtimeArgs).join(", ")});}`;
