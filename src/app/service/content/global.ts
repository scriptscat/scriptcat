import { nativeGetter } from "@Packages/message/common";

// 避免在全局页面环境中，内置处理函数被篡改或重写
const { apply } = Reflect;

const functionBind = Function.prototype.bind;

export const Native = {
  apply,
  bind: <T extends (...args: any[]) => any>(fn: T, thisArg: unknown): T => apply(functionBind, fn, [thisArg]),
  /**
   * run-at 调度依赖这两个 API 等 DOM 就绪 / 让出宏任务，页面替换掉就能操纵脚本的执行时机；
   * 本模块随 content.js/inject.js 在 document_start 求值，早于任何页面代码，此刻捕获到的是干净的原生实现
   */
  addEventListener: EventTarget.prototype.addEventListener,
  setTimeout: globalThis.setTimeout,
  jsonStringify: JSON.stringify.bind(JSON),
  jsonParse: JSON.parse.bind(JSON),
  createElement: Document.prototype.createElement,
  ownFragment: new DocumentFragment(),
  objectCreate: Object.create.bind(Object),
  objectGetOwnPropertyDescriptors: Object.getOwnPropertyDescriptors.bind(Object),
  objectGetOwnPropertyDescriptor: Object.getOwnPropertyDescriptor.bind(Object),
  objectGetPrototypeOf: Object.getPrototypeOf.bind(Object),
} as const;

const NativeURL = URL;
const urlHref = nativeGetter(URL.prototype, "href");

/** 解析成绝对地址；页面可替换 URL 或其访问器，使请求发往别处，因此用启动时保存的原生实现 */
export const resolveURL = (url: string, base: string): string => urlHref(new NativeURL(url, base));

/**
 * 脚本所传选项的只读视图，未写明的选项一律为 undefined。
 *
 * 直接读取会落到页面可设访问器的 Object.prototype，页面能借此添加请求参数，或以自己的函数充当回调取得响应
 */
export const optionsView = <T extends object>(options: T): T => {
  const handler: ProxyHandler<T> = Object.create(null);
  handler.get = (target, key) => {
    let owner: object = target;
    while (!Object.hasOwn(owner, key)) {
      owner = Object.getPrototypeOf(owner);
      // 原型链末端是 Object.prototype（可能来自其他 frame），其上的属性不是脚本所写
      if (!owner || !Object.getPrototypeOf(owner)) return undefined;
    }
    return target[key as keyof T];
  };
  return new Proxy(options, handler);
};

const objectPrototype = Object.prototype as { toJSON?: unknown };
const arrayPrototype = Array.prototype as { toJSON?: unknown };

// 页面可能在数组或对象原型上定义 toJSON（如旧版 Prototype.js），使数组被序列化成字符串。两者原生都没有 toJSON，
// 因此序列化期间先移除再还原；Date 与脚本自己的类定义的 toJSON 照常生效
const withoutToJSON = <T>(prototype: { toJSON?: unknown }, run: () => T): T => {
  const descriptor = Native.objectGetOwnPropertyDescriptor(prototype, "toJSON");
  if (!descriptor?.configurable) return run();
  delete prototype.toJSON;
  try {
    return run();
  } finally {
    Object.defineProperty(prototype, "toJSON", descriptor);
  }
};

export const customClone = (o: any) => {
  // 非对象类型直接返回（包含 Symbol、undefined、基本类型等）
  // 接受参数：阵列、物件、null
  if (typeof o !== "object") return o;

  try {
    // 以 JSON 能表示的内容为准，与存储后读出的结果一致；也能处理被 Proxy 包装的对象（如 Vue 等框架的 reactive 对象）
    const json = withoutToJSON(objectPrototype, () => withoutToJSON(arrayPrototype, () => Native.jsonStringify(o)));
    return Native.jsonParse(json);
  } catch {
    // 序列化失败，忽略错误
  }

  // 其他无法克隆的非法对象，例如 window、document 等
  console.error("customClone failed");
  return undefined;
};

const isSameParsed = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!Object.hasOwn(b, key) || !isSameParsed(a[key], b[key])) return false;
  }
  return true;
};

/** 按 JSON 能表示的内容比较。chrome.storage 会重新排列对象的键，因此键序不同仍视为相同 */
export const isSameJSON = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  const jsonA = Native.jsonStringify(a);
  const jsonB = Native.jsonStringify(b);
  if (jsonA === jsonB) return true;
  // 仅键序不同时长度必然相等，其余情况不必解析
  if (!jsonA || !jsonB || jsonA.length !== jsonB.length) return false;
  return isSameParsed(Native.jsonParse(jsonA), Native.jsonParse(jsonB));
};

/** is Firefox browser? */
//@ts-ignore
const bFirefox = typeof mozInnerScreenX === "number";
/** is Firefox browser and running in isolated environment? */
const bFirefoxIsolatedScript =
  //@ts-ignore
  bFirefox && typeof wrappedJSObject !== "undefined" && Object.hasOwn(window, "wrappedJSObject");
/** is Firefox browser and running in isolated userscript API environment? */
const isFFContent =
  //@ts-ignore
  bFirefoxIsolatedScript && typeof browser === "object" && typeof browser?.runtime?.sendMessage === "function";

/** Required for Firefox */
export const localizeObject = isFFContent
  ? <T = object>(script: T): T => customClone(script)
  : <T = object>(script: T): T => script;
