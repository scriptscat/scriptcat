import { bind, slice, startsWith, charCodeAt, indexOf, sourceOf } from "../native_methods";
import { protect } from "../global";
import { pageRealm } from "../page_realm";
import type { UrlChangeEvent } from "./page_contract";

// 不要使用 {}, 改使用 Object.create(null) - 避免在页面生成沙盒时，受到 Object.prototype 被注入的影响。
// 交给 Object.create 的描述符尤其如此：引擎会读取其中没写明的字段，网页设的访问器便能取得描述符，进而取得沙盒

const noEval = false;

const isUpper = (c: number): boolean => c >= 65 && c <= 90;
const isLower = (c: number): boolean => c >= 97 && c <= 122;

const { propertyIsEnumerable } = Object;
const nativeSource = sourceOf(propertyIsEnumerable);
const nameAt = indexOf(nativeSource, "propertyIsEnumerable");
const nativeHead = slice(nativeSource, 0, nameAt);
const nativeTail = slice(nativeSource, nameAt + "propertyIsEnumerable".length);

/**
 * 原生函数的名称，不是原生函数时为空。
 *
 * 只看源码，不读函数的任何属性：window 上的函数可能是网页或其他窗口的 Proxy，读取会执行它们的代码。
 * Proxy 与绑定过的函数，源码与原生函数相同但没有名称
 */
const nativeNameOf = (fn: (...args: any[]) => any): string => {
  const source = sourceOf(fn);
  const end = source.length - nativeTail.length;
  return startsWith(source, nativeHead) && end > nativeHead.length && slice(source, end) === nativeTail
    ? slice(source, nativeHead.length, end)
    : "";
};

// 取物件本身及所有父类的PropertyDescriptor
type DescriptorOwner = Record<PropertyKey, any>;

type DescriptorMap = Record<string, PropertyDescriptor>;

const getAllPropertyDescriptors = (
  obj: DescriptorOwner,
  callback: (key: string | symbol, descriptor: PropertyDescriptor) => void
) => {
  while (obj) {
    const descs = Object.getOwnPropertyDescriptors(obj);
    const keys = Reflect.ownKeys(descs);
    for (let i = 0; i < keys.length; i++) callback(keys[i], descs[keys[i] as keyof typeof descs]);
    obj = Object.getPrototypeOf(obj);
  }
};

/** 沿原型链查找属性描述符，不执行网页定义的访问器 */
const findDescriptor = (instance: object, key: PropertyKey): PropertyDescriptor | undefined => {
  for (let owner: object | null = instance; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) return descriptor;
  }
  return undefined;
};

/** 改写描述符的部分字段，得到没有原型的新描述符 */
const describe = (descriptor: PropertyDescriptor | undefined, changes?: PropertyDescriptor): PropertyDescriptor =>
  Object.assign(Object.create(null), descriptor, changes);

const describeAll = (source: DescriptorMap): DescriptorMap => {
  const result = Object.create(null);
  const keys = Reflect.ownKeys(source) as string[]; // console 的 Symbol.toStringTag 也要保留
  for (let i = 0; i < keys.length; i++) result[keys[i]] = describe(source[keys[i]]);
  return result;
};

/** 创建过的沙盒 */
const sandboxes = pageRealm.sandboxes ?? new WeakMap<object, true>();

/** 不使用 this、须与页面共用同一个对象的原生函数：大写开头的构造函数与接口；eval 换成别的函数就不再是直接调用 */
const keepsIdentity = (name: string): boolean => name === "eval" || isUpper(charCodeAt(name, 0));

/**
 * 须绑定到 window 的原生函数，包括名称形如 [Symbol.split] 的。有 prototype 的（如 webkitSpeechRecognition）绑定后会丢失静态成员。
 * __defineGetter__ 等不绑定，否则脚本会把访问器定义到页面上
 */
const needsWindow = (fn: (...args: any[]) => any): boolean => {
  const name = nativeNameOf(fn);
  const first = charCodeAt(name, 0);
  return (isLower(first) || first === 91) && !keepsIdentity(name) && !Object.hasOwn(fn, "prototype");
};

/**
 * class 只能以 new 调用，不会收到沙盒。名为 class 的简写方法（class() {}）不是。
 * 只认 class{、class { 与 class 加一个空格再接名称；其他写法当作普通函数包装，不影响使用
 */
const isClass = (source: string): boolean => {
  const next = charCodeAt(source, 5);
  const first = next === 32 ? charCodeAt(source, 6) : next;
  return (
    startsWith(source, "class") &&
    (first === 123 || (next === 32 && (isUpper(first) || isLower(first) || first === 95 || first === 36)))
  );
};

/**
 * 脚本直接调用沙盒里的函数时，this 是沙盒，其上有 GM 函数。同源窗口或其他扩展放在 window 上的函数因此能取得它们，
 * 改为收到真正的 window。不用 bind：函数可能是带有静态成员的库，也可能作为构造函数使用
 * @param key 函数在 window 上的名称
 */
const wrapValue = (value: unknown, receiver: DescriptorOwner, key = ""): unknown => {
  if (typeof value !== "function") return value;
  const fn = value as (...args: any[]) => any;
  if (needsWindow(fn)) return bind(fn, receiver);
  if (keepsIdentity(nativeNameOf(fn))) return value;
  const source = sourceOf(fn);
  if (isClass(source)) return value;
  // 其他扩展（如广告拦截）常以 Proxy 封装 fetch 等，它们与原生函数一样须以 window 为 this，不论脚本如何调用
  const isWrappedNative = isLower(charCodeAt(key, 0)) && source === nativeHead + nativeTail;
  const handler: ProxyHandler<any> = Object.create(null);
  handler.apply = (target, self, args) =>
    Reflect.apply(target, isWrappedNative || sandboxes.has(self) ? receiver : self, args);
  return new Proxy(value, handler);
};

const bindGetter = (get: () => unknown, receiver: DescriptorOwner, key: string): (() => unknown) => {
  let last: unknown;
  let result: unknown;
  return () => {
    const value = Reflect.apply(get, receiver, []);
    // 非函数不需要包装，直接返回，避免缓存滞留 window.event / window.opener 等对象
    if (typeof value !== "function") return value;
    if (value !== last) {
      last = value;
      result = wrapValue(value, receiver, key);
    }
    return result;
  };
};

// 函数与访问器都以真正的 window 为 this，否则定义者（可能是网页或同源窗口）能经 this 取得沙盒
const materializeDescriptor = (
  descriptor: PropertyDescriptor,
  receiver: DescriptorOwner,
  key: string
): PropertyDescriptor => {
  const result = describe(descriptor);
  const { get, set } = result;
  if (get) result.get = bindGetter(get, receiver, key);
  if (set) result.set = bind(set, receiver);
  if ("value" in result) result.value = wrapValue(result.value, receiver, key);
  return result;
};

/** window 各成员的描述符，各脚本的沙盒由此创建 */
type GlobalSnapshot = {
  descriptors: Record<PropertyKey, PropertyDescriptor>;
  /** 原生 onxxxxx 的 property key */
  eventKeys: Set<string>;
  consoleDescs: DescriptorMap;
  consolePrototype: object | null;
};

export type RealmRoots = {
  realmGlobal: DescriptorOwner;
  hostWindow: DescriptorOwner;
};

const createGlobalSnapshot = ({ realmGlobal, hostWindow }: RealmRoots): GlobalSnapshot => {
  // 在 CacheSet 加入的 propKeys 将会在 mySandbox 实装阶段时设置。
  // 先处理的 descriptor 覆盖后续父类。
  const descsCache = new Set<string>();
  const reservedKeys = ["eval", "window", "self", "globalThis", "top", "parent"];
  for (let i = 0; i < reservedKeys.length; i++) descsCache.add(reservedKeys[i]);

  // realmGlobal own descriptor 优先，hostWindow descriptor 只补足 host 成员。
  const initOwnDescs = Object.getOwnPropertyDescriptors(realmGlobal);

  // overriddenDescs 将以物件 OwnPropertyDescriptor 方式进行物件属性修改。
  // 覆盖原有的 OwnPropertyDescriptor 定义或父类的 PropertyDescriptor 定义。
  const overriddenDescs: DescriptorMap = Object.create(null);

  // 记录原生 onxxxxx 的 property key。
  const eventKeys = new Set<string>();

  const protoBaseDescs: DescriptorMap = Object.create(null);

  const collectRealmDescriptors = () => {
    // 只读取 realmGlobal own descriptors，避免混合 Firefox 的两个 realm。
    const keys = Object.keys(initOwnDescs);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const desc = initOwnDescs[key];
      if (descsCache.has(key)) continue;
      descsCache.add(key); // realm own descriptors take precedence over host descriptors

      if (desc.configurable && desc.get && desc.set && desc.enumerable && startsWith(key, "on")) {
        // 替换 onxxxxx 事件赋值操作。
        // 例：(window.)onload, (window.)onerror。
        eventKeys.add(key);
        continue;
      }
      // 替换 function、getter、setter 的 this 为实际的 realm global。
      // 例：(window.)fetch, (window.)location, (window.)document。
      overriddenDescs[key] = materializeDescriptor(desc, realmGlobal, key);
    }
  };

  const collectHostWindowDescriptors = () => {
    // 取物件本身及所有父类的PropertyDescriptor。
    // 主要是找出哪些 function 值、setter/getter 需要替换 host window。
    getAllPropertyDescriptors(hostWindow, (key, desc) => {
      if (!desc || typeof key !== "string") return;

      if (desc.configurable && desc.get && desc.set && startsWith(key, "on")) {
        // 替换 onxxxxx 事件赋值操作。
        // 例：(window.)onload, (window.)onerror。
        eventKeys.add(key);
        return;
      }
      if (descsCache.has(key)) return;

      if ("value" in desc) {
        // 替换 function 的 this 为实际的 host window。
        if (typeof desc.value === "function" && needsWindow(desc.value)) {
          overriddenDescs[key] = materializeDescriptor(desc, hostWindow, key);
          descsCache.add(key);
        } else if (!(key in initOwnDescs) && !Object.hasOwn(realmGlobal, key) && !protoBaseDescs[key]) {
          protoBaseDescs[key] = materializeDescriptor(desc, hostWindow, key);
        }
        return;
      }
      if (desc.get || desc.set) {
        // 替换 getter setter 的 this 为实际的 host window。
        // 例：(window.)location, (window.)document。
        overriddenDescs[key] = materializeDescriptor(desc, hostWindow, key);
        descsCache.add(key);
      }
    });
  };

  // 第一趟 realmGlobal：保留 JavaScript 内置对象。
  collectRealmDescriptors();
  // 第二趟 hostWindow：补齐 Firefox split-realm 的 host 成员。
  collectHostWindowDescriptors();
  descsCache.clear(); // 内存释放

  // 沙盒没有真实的 Window.prototype，祖先成员必须手动复制成沙盒自己的成员
  const descriptors: Record<PropertyKey, PropertyDescriptor> = Object.create(null);
  Object.assign(descriptors, describeAll(protoBaseDescs)); // 较快的 @unwrap 注入时有机会改变 EventTarget.prototype
  const inherited: [PropertyKey, unknown][] = [
    [Symbol.toStringTag, findDescriptor(hostWindow, Symbol.toStringTag)?.value],
    ["constructor", findDescriptor(hostWindow, "constructor")?.value],
    ["__proto__", Object.getPrototypeOf(hostWindow)],
  ];
  for (let i = 0; i < inherited.length; i++) {
    const value = wrapValue(inherited[i][1], hostWindow);
    descriptors[inherited[i][0]] = describe({ value, writable: false, enumerable: false, configurable: true });
  }
  // window 上以 symbol 为键的成员不带入沙盒：with 会读取 Symbol.unscopables，网页可借此遮蔽脚本用到的变量
  const ownKeys = Object.keys(initOwnDescs);
  for (let i = 0; i < ownKeys.length; i++) {
    if (overriddenDescs[ownKeys[i]]) continue;
    descriptors[ownKeys[i]] = materializeDescriptor(initOwnDescs[ownKeys[i]], realmGlobal, ownKeys[i]);
  }
  Object.assign(descriptors, overriddenDescs);
  // 把沙盒的 console 和网页的 console 隔离
  const pageConsole = initOwnDescs.console?.value ?? pageRealm.console;
  const consoleDescs = describeAll(Object.getOwnPropertyDescriptors(pageConsole));
  const consolePrototype = Object.getPrototypeOf(pageConsole);

  return { descriptors, eventKeys, consoleDescs, consolePrototype };
};

let defaultGlobalSnapshot: GlobalSnapshot | undefined;

/**
 * 复制 window 各成员的描述符，只在首次调用时进行。
 *
 * 每个框架要花数毫秒，因此有脚本要执行时才做；但须先于任何脚本，否则沙盒会带上其他脚本写到 window 上的变量
 */
export const captureGlobals = (): GlobalSnapshot =>
  (defaultGlobalSnapshot ??= createGlobalSnapshot({ realmGlobal: globalThis, hostWindow: window }));

// 取自 EventTarget.prototype，不读 window 实例属性（同源窗口可抢先加自有属性或访问器）
const { addEventListener, removeEventListener } = process.env.VI_TESTING === "true" ? window : EventTarget.prototype;
const nativeEventMethods = { addEventListener, removeEventListener };

type GMWorldContext = typeof globalThis & Record<PropertyKey, any>;

const isPrimitive = (x: any) => x !== Object(x);

// 拦截上下文
export const createProxyContext = <const Context extends GMWorldContext>(
  context: any,
  roots: RealmRoots = { realmGlobal: globalThis, hostWindow: window }
): Context => {
  // 为避免做成混乱。 ScriptCat脚本中 self, globalThis, parent 为固定值不能修改

  const isDefaultRealm = roots.realmGlobal === globalThis && roots.hostWindow === window;
  const { descriptors, eventKeys, consoleDescs, consolePrototype } = isDefaultRealm
    ? captureGlobals()
    : createGlobalSnapshot(roots);
  // 描述符为各脚本共用，要改写时以 describe 另建
  const ownDescs: typeof descriptors = Object.assign(Object.create(null), descriptors);

  // mySandbox: ScriptCat各脚本独自使用
  let mySandbox: Context | undefined = undefined;
  const { addEventListener, removeEventListener } = isDefaultRealm ? nativeEventMethods : roots.hostWindow;
  const hostAddEventListener = bind(addEventListener, roots.hostWindow);
  const hostRemoveEventListener = bind(removeEventListener, roots.hostWindow);

  // 模拟 onxxxxxxx 事件设置
  const createEventProp = (key: string): Pick<PropertyDescriptor, "get" | "set"> => {
    const eventName = slice(key, 2);
    // 赋值变量
    let handler: any = null;
    const listener = (event: Event) => {
      const fn = (mySandbox as any)[key];
      if (!fn || fn !== handler) {
        hostRemoveEventListener(eventName, listener);
        handler = null;
      } else {
        Reflect.apply(fn, mySandbox, [event]);
      }
    };
    return {
      get: () => handler,
      set(newVal: EventListener | any) {
        if (newVal === handler) return;
        // 按照实际操作，primitive types (number, string, boolean, ...) 会被转换成 null
        if (isPrimitive(newVal)) newVal = null;
        // function <-> function 时无需重新监听
        if (typeof handler !== typeof newVal) {
          if (typeof handler === "function") {
            // 停止当前事件监听
            hostRemoveEventListener(eventName, listener);
          } else if (typeof newVal === "function") {
            // 非primitive types 的话，只考虑 function type
            // Symbol, Object (包括 EventListenerObject ) 等只会保存而不进行事件监听
            hostAddEventListener(eventName, listener);
          }
        }
        handler = newVal;
      },
    };
  };

  eventKeys.forEach((key) => {
    ownDescs[key] = describe(ownDescs[key], createEventProp(key));
  });

  /** 沙盒自行提供的访问器 */
  const defineGetter = (key: string, enumerable: boolean, get: () => unknown, set?: (value: any) => void) => {
    ownDescs[key] = describe({ get, set, enumerable, configurable: true });
  };

  // split realm 下 hostWindow 可能经由 realmGlobal.window 暴露；这些别名必须始终留在当前 sandbox 内。
  const selfKeys = ["window", "self", "globalThis"];
  for (let i = 0; i < selfKeys.length; i++) defineGetter(selfKeys[i], true, () => mySandbox);
  const frameKeys = ["top", "parent", "frames"];
  for (let i = 0; i < frameKeys.length; i++) {
    const key = frameKeys[i];
    const descriptor = ownDescs[key] ?? findDescriptor(roots.hostWindow, key);
    if (!descriptor) continue;

    defineGetter(key, descriptor.enumerable ?? true, () => {
      const value = Reflect.get(roots.hostWindow, key, roots.hostWindow);
      return value === roots.hostWindow || value === roots.realmGlobal
        ? mySandbox
        : wrapValue(value, roots.hostWindow, key);
    });
  }
  if (noEval) {
    if (ownDescs.eval?.value) ownDescs.eval = describe(ownDescs.eval, { value: undefined });
  }

  // 管理器提供的内容一律在创建沙盒前写成数据描述符，不能创建后再赋值：沙盒的描述符抄自 window，
  // 其他窗口或扩展在同名属性上留下的 setter 也在其中，赋值会把 GM 函数交给它
  const define = (key: string, value: unknown) => {
    const enumerable = ownDescs[key]?.enumerable ?? true;
    ownDescs[key] = describe({ value, writable: true, enumerable, configurable: true });
  };

  // 处理特殊关键字，不能穿越出沙盒，也不能被外部修改
  define("define", undefined);
  define("module", undefined);
  define("exports", undefined);

  // 把 GM Api (或其他全域API) 复制到 脚本window
  const contextKeys = Object.keys(context);
  for (let i = 0; i < contextKeys.length; i++) {
    const key = contextKeys[i];
    if (key in protect || key === "window") continue; // window 的内容见下
    define(key, context[key]);
  }

  // @grant window.close、@grant window.focus
  const cWindow: { close?: unknown; focus?: unknown } | undefined = context.window;
  if (cWindow?.close) define("close", cWindow.close);
  if (cWindow?.focus) define("focus", cWindow.focus);

  // 从网页 console 隔离出来的沙盒 console
  define("console", Object.create(consolePrototype, consoleDescs));

  // 一次性 get, 用于 with(this.$) 设计
  defineGetter("$", false, () => {
    delete (mySandbox as any).$; // 一次性
    return mySandbox; // 非拦截（TM相容）
  });

  // @grant window.onurlchange
  if (context?.onurlchange === null) {
    let handler: ((this: unknown, ev: UrlChangeEvent) => any) | null = null;
    const setHandler = (value: unknown) => {
      handler = typeof value === "function" ? (value as typeof handler) : null;
    };
    defineGetter("onurlchange", true, () => handler, setHandler);
    const listener = (event: Event) => {
      if (handler) Reflect.apply(handler, mySandbox, [event as UrlChangeEvent]);
    };
    hostAddEventListener("urlchange", listener, false);
  }

  mySandbox = Object.create(null, ownDescs) as Context;
  sandboxes.set(mySandbox, true);
  return mySandbox;
};
