// 避免在全局页面环境中，内置处理函数被篡改或重写
const unsupportedAPI = () => {
  throw "unsupportedAPI";
};

export const Native = {
  /**
   * run-at 调度依赖这两个 API 等 DOM 就绪 / 让出宏任务，页面替换掉就能操纵脚本的执行时机；
   * 本模块随 content.js/inject.js 在 document_start 求值，早于任何页面代码，此刻捕获到的是干净的原生实现
   */
  addEventListener: EventTarget.prototype.addEventListener,
  setTimeout: globalThis.setTimeout,
  structuredClone: typeof structuredClone === "function" ? structuredClone : unsupportedAPI,
  jsonStringify: JSON.stringify.bind(JSON),
  jsonParse: JSON.parse.bind(JSON),
  createElement: Document.prototype.createElement,
  ownFragment: new DocumentFragment(),
  objectCreate: Object.create.bind(Object),
  objectGetOwnPropertyDescriptors: Object.getOwnPropertyDescriptors.bind(Object),
  objectGetOwnPropertyDescriptor: Object.getOwnPropertyDescriptor.bind(Object),
  objectGetPrototypeOf: Object.getPrototypeOf.bind(Object),
} as const;

export const customClone = (o: any) => {
  // 非对象类型直接返回（包含 Symbol、undefined、基本类型等）
  // 接受参数：阵列、物件、null
  if (typeof o !== "object") return o;

  try {
    // 优先使用 structuredClone，支持大多数可克隆对象
    return Native.structuredClone(o);
  } catch {
    // 例如：被 Proxy 包装的对象（如 Vue 等框架处理过的 reactive 对象）
    // structuredClone 可能会失败，忽略错误继续尝试其他方式
  }

  try {
    // 退而求其次，使用 JSON 序列化方式进行深拷贝
    // 仅适用于可被 JSON 表示的普通对象
    return Native.jsonParse(Native.jsonStringify(o));
  } catch {
    // 序列化失败，忽略错误
  }

  // 其他无法克隆的非法对象，例如 window、document 等
  console.error("customClone failed");
  return undefined;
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
