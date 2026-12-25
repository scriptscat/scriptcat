import type { TScriptInfo } from "@App/app/repo/scripts";
import { uuidv4 } from "@App/pkg/utils/uuid";
import type { Message } from "@Packages/message/types";
import EventEmitter from "@Packages/message/event_emitter";
import { GMContextApiGet, protect } from "./gm_api/gm_context";
import { getGrantCandidates } from "./gm_api/grant";
import { isEarlyStartScript } from "./utils";
import { Native } from "./global";
import { slice, split } from "./native_methods";
import { ListenerManager } from "./listener_manager";
import { createGMBase } from "./gm_api/gm_api";
import { attachNavigateHandler, type UrlChangeEvent } from "./gm_api/navigation_handle";

// 不要使用 {}, 改使用 Object.create(null) - 避免在页面生成沙盒时，受到 Object.prototype 被注入的影响

// 构建沙盒上下文
export const createContext = (
  scriptRes: TScriptInfo,
  GMInfo: any,
  envPrefix: string,
  message: Message,
  contentMsg: Message,
  scriptGrants: Set<string>
) => {
  // 按照GMApi构建
  const valueChangeListener = new ListenerManager<GMTypes.ValueChangeListener>();
  const EE = new EventEmitter();
  // 如果是preDocumentStart脚本，装载loadScriptPromise
  let loadScriptPromise: Promise<void> | undefined;
  let loadScriptResolve: (() => void) | undefined;
  if (isEarlyStartScript(scriptRes.metadata)) {
    loadScriptPromise = new Promise((resolve) => {
      loadScriptResolve = resolve;
    });
  }
  let invalid = false;
  const GM = Object.create(null);
  GM.info = GMInfo;
  const context = createGMBase({
    prefix: envPrefix,
    message,
    contentMsg,
    scriptRes,
    valueChangeListener,
    EE,
    runFlag: uuidv4(),
    eventId: 10000,
    GM: GM,
    GM_info: GMInfo,
    window: Object.create(null),
    grantSet: new Set(),
    loadScriptPromise,
    loadScriptResolve,
    setInvalidContext() {
      if (invalid) return;
      invalid = true;
      this.valueChangeListener.clear();
      this.EE.removeAllListeners();
      this.runFlag = `${uuidv4()}(invalid)`; // 更改 uuid 防止 runFlag 相关操作
      // 释放记忆
      this.message = null;
      this.scriptRes = null;
      this.valueChangeListener = null;
      this.EE = null;
    },
    isInvalidContext() {
      return invalid;
    },
  });
  const grantedAPIs: { [key: string]: any } = Object.create(null);
  const __methodInject__ = (grant: string): boolean => {
    const grantSet: Set<string> = context.grantSet;
    const s = GMContextApiGet(grant);
    if (!s) return false; // @grant 的定义未实现，略过 (返回 false 表示 @grant 不存在)
    if (grantSet.has(grant)) return true; // 重复的@grant，略过 (返回 true 表示 @grant 存在)
    grantSet.add(grant);
    // 不用 for...of 与数组方法：页面可改写它们，以伪造的名称把 GM 函数挂到自己能访问的对象上
    for (let i = 0; i < s.length; i++) {
      const { fnKey, api, param } = s[i];
      grantedAPIs[fnKey] = Native.bind(api, context);
      const depend = param && Object.hasOwn(param, "depend") ? param.depend! : [];
      for (let j = 0; j < depend.length; j++) __methodInject__(depend[j]);
    }
    return true;
  };
  scriptGrants.forEach((grant) => {
    const candidates = getGrantCandidates(grant);
    for (let i = 0; i < candidates.length; i++) __methodInject__(candidates[i]);
  });
  // 兼容GM.Cookie.*
  const fnKeys = Object.keys(grantedAPIs);
  for (let n = 0; n < fnKeys.length; n++) {
    const fnKeyArray = split(fnKeys[n], ".");
    const m = fnKeyArray.length;
    let g = context;
    let s = "";
    for (let i = 0; i < m; i++) {
      const part = fnKeyArray[i];
      s += `${i ? "." : ""}${part}`;
      if (!Object.hasOwn(g, part)) {
        // 上一级可能是 GM 函数（如 GM_cookie.set），直接赋值会触发页面在 Object.prototype 上设的访问器
        const descriptor = Object.create(null);
        descriptor.value = grantedAPIs[s] || Object.create(null);
        descriptor.writable = descriptor.enumerable = descriptor.configurable = true;
        Object.defineProperty(g, part, descriptor);
      }
      g = g[part];
    }
  }
  context.unsafeWindow = window;
  if (scriptGrants.has("window.onurlchange") && context.onurlchange === undefined) {
    context.onurlchange = null;
    attachNavigateHandler(window as any);
  }
  return context;
};

const noEval = false;

// 取得原生函数代码表示
const getNativeCodeSegs = () => {
  const k = "propertyIsEnumerable"; // 选用 Object.propertyIsEnumerable 取得原生函数代码表示
  const codeSeg = `${Object[k]}`;
  const idx1 = codeSeg.indexOf(k);
  const idx2 = codeSeg.indexOf("()");
  const idx3 = codeSeg.lastIndexOf("(");
  if (idx1 > 0 && idx2 > 0 && idx3 === idx2) {
    return [codeSeg.substring(0, idx1), codeSeg.substring(idx1 + k.length)];
  }
  return null;
};

const ncs = getNativeCodeSegs();

// 判断是否应该将函数绑定到global （原生函数）
export const shouldFnBind = (f: any) => {
  if (typeof f !== "function") return false;
  // 函数有 prototype 即为 Class
  if ("prototype" in f) return false; // 避免getter, 使用 in operator (注意, nodeJS的测试环境有异)
  // 要求函数名字小写字头 能筛选掉 NodeFilter 之类 Interface （ 大写开头不用于直接呼叫 ）
  // 要求函数名字不包含空白 能筛选掉 已经this绑定函数
  const { name } = f as typeof Function.prototype;
  if (!name) return false;
  const e = name.charCodeAt(0);
  if (e >= 97 && e <= 122 && !name.includes(" ")) {
    // 为避免浏览器插件封装了 原生函数，需要进行 toString 测试 （Proxy封装例外）
    if (ncs?.[1]) {
      const s = `${f}`;
      // 广告拦截扩展进行Proxy封装后丢失名字 （Chrome：所有经Proxy封装都会变成无名原生函数）
      if (s === `${ncs[0]}${name}${ncs[1]}` || s === `${ncs[0]}${ncs[1]}`) {
        return true;
      }
    } else {
      // 代码错误，全部 bind
      return true;
    }
  }
  return false;
};

// 取物件本身及所有父类(不包含Object)的PropertyDescriptor
type DescriptorOwner = Record<PropertyKey, any>;

type DescriptorMap = Record<string, PropertyDescriptor>;

const getAllPropertyDescriptors = (
  obj: DescriptorOwner,
  callback: (key: string | symbol, descriptor: PropertyDescriptor) => void
) => {
  while (obj && obj !== Object) {
    const descs = Object.getOwnPropertyDescriptors(obj);
    for (const key of Reflect.ownKeys(descs)) {
      callback(key, descs[key as keyof typeof descs]);
    }
    obj = Object.getPrototypeOf(obj);
  }
};

// constructor/interface 不可绑定，否则 bind 会丢失 prototype 和静态成员。
const isConstructorOrInterface = (value: unknown) => {
  if (typeof value !== "function") return false;
  if ("prototype" in value) return true;
  const firstChar = (value as { name: string }).name.charCodeAt(0);
  return firstChar >= 65 && firstChar <= 90;
};

const materializeDescriptor = (descriptor: PropertyDescriptor, receiver: DescriptorOwner): PropertyDescriptor => {
  if ("value" in descriptor) {
    if (typeof descriptor.value !== "function" || isConstructorOrInterface(descriptor.value)) return descriptor;
    return {
      ...descriptor,
      value: Native.bind(descriptor.value, receiver),
    };
  }
  if (!descriptor.get && !descriptor.set) return descriptor;
  return {
    ...descriptor,
    get: descriptor.get ? Native.bind(descriptor.get, receiver) : undefined,
    set: descriptor.set ? Native.bind(descriptor.set, receiver) : undefined,
  };
};

type GlobalSnapshot = {
  sharedInitCopy: typeof globalThis & Record<PropertyKey, any>;
  eventKeys: Set<string>;
};

export type RealmRoots = {
  realmGlobal: DescriptorOwner;
  hostWindow: DescriptorOwner;
};

const createGlobalSnapshot = ({ realmGlobal, hostWindow }: RealmRoots): GlobalSnapshot => {
  // 在 CacheSet 加入的 propKeys 将会在 mySandbox 实装阶段时设置。
  // 先处理的 descriptor 覆盖后续父类。
  const descsCache: Set<string | symbol> = new Set(["eval", "window", "self", "globalThis", "top", "parent"]);

  // realmGlobal own descriptor 优先，hostWindow descriptor 只补足 host 成员。
  const initOwnDescs = Object.getOwnPropertyDescriptors(realmGlobal);

  // overriddenDescs 将以物件 OwnPropertyDescriptor 方式进行物件属性修改。
  // 覆盖原有的 OwnPropertyDescriptor 定义或父类的 PropertyDescriptor 定义。
  const overriddenDescs: DescriptorMap = Object.create(null);

  // 记录原生 onxxxxx 的 property key。
  const eventKeys = new Set<string>();

  // 在 USE_PSEUDO_WINDOW 情况下，由于没有类的 prototype，父类的成员要手动传下去。
  const protoBaseDescs: DescriptorMap = Object.create(null);

  const collectRealmDescriptors = () => {
    // 只读取 realmGlobal own descriptors，避免混合 Firefox 的两个 realm。
    const descriptors = Object.getOwnPropertyDescriptors(realmGlobal);
    for (const key of Object.keys(descriptors)) {
      const desc = descriptors[key];
      if (descsCache.has(key)) continue;
      descsCache.add(key); // realm own descriptors take precedence over host descriptors

      if ("value" in desc) {
        // 替换 function 的 this 为实际的 realm global。
        if (desc.writable && shouldFnBind(desc.value)) {
          overriddenDescs[key] = materializeDescriptor(desc, realmGlobal);
        }
        continue;
      }

      if (desc.configurable && desc.get && desc.set && desc.enumerable && key.startsWith("on")) {
        // 替换 onxxxxx 事件赋值操作。
        // 例：(window.)onload, (window.)onerror。
        eventKeys.add(key);
        continue;
      }
      if (desc.get || desc.set) {
        // 替换 getter setter 的 this 为实际的 realm global。
        // 例：(window.)location, (window.)document。
        overriddenDescs[key] = materializeDescriptor(desc, realmGlobal);
      }
    }
  };

  const collectHostWindowDescriptors = () => {
    // 取物件本身及所有父类(不包含Object)的PropertyDescriptor。
    // 主要是找出哪些 function 值、setter/getter 需要替换 host window。
    getAllPropertyDescriptors(hostWindow, (key, desc) => {
      if (!desc || typeof key !== "string") return;

      if (desc.configurable && desc.get && desc.set && key.startsWith("on")) {
        // 替换 onxxxxx 事件赋值操作。
        // 例：(window.)onload, (window.)onerror。
        eventKeys.add(key);
        return;
      }
      if (descsCache.has(key)) return;

      if ("value" in desc) {
        // 替换 function 的 this 为实际的 host window。
        if (shouldFnBind(desc.value)) {
          overriddenDescs[key] = materializeDescriptor(desc, hostWindow);
          descsCache.add(key);
        } else if (!(key in initOwnDescs) && !Object.hasOwn(realmGlobal, key) && !protoBaseDescs[key]) {
          protoBaseDescs[key] = materializeDescriptor(desc, hostWindow);
        }
        return;
      }
      if (desc.get || desc.set) {
        // 替换 getter setter 的 this 为实际的 host window。
        // 例：(window.)location, (window.)document。
        overriddenDescs[key] = materializeDescriptor(desc, hostWindow);
        descsCache.add(key);
      }
    });
  };

  // 第一趟 realmGlobal：保留 JavaScript 内置对象。
  collectRealmDescriptors();
  // 第二趟 hostWindow：补齐 Firefox split-realm 的 host 成员。
  collectHostWindowDescriptors();
  descsCache.clear(); // 内存释放

  // sharedInitCopy: 完全继承Window.prototype 及 自定义 OwnPropertyDescriptor
  // OwnPropertyDescriptor定义 为 原OwnPropertyDescriptor定义 (DragEvent, MouseEvent, RegExp, EventTarget, JSON等)
  //  + 覆盖定义 (document, location, setTimeout, setInterval, addEventListener 等)
  // sharedInitCopy: ScriptCat脚本共通使用

  // PseudoWindow 没有真实 Window.prototype，因此祖先成员必须先手动复制到 sandbox own descriptors。
  const USE_PSEUDO_WINDOW = true; // 日后或能设置使 ScriptCat的沙盒 window 能以 name / id 存取页面元素

  class PseudoWindow {}
  const PseudoWindowPrototype = PseudoWindow.prototype;
  Object.defineProperty(PseudoWindowPrototype, Symbol.toStringTag, {
    //@ts-ignore
    value: hostWindow[Symbol.toStringTag],
    writable: false,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(PseudoWindowPrototype, "constructor", {
    value: hostWindow.constructor,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(PseudoWindowPrototype, "__proto__", {
    //@ts-ignore
    value: hostWindow.__proto__,
    writable: false,
    enumerable: false,
    configurable: true,
  });

  const sharedInitCopy = USE_PSEUDO_WINDOW
    ? Object.create(null, {
        ...protoBaseDescs, // 较快的 @unwrap 注入时有机会改变 EventTarget.prototype
        ...Object.getOwnPropertyDescriptors(PseudoWindowPrototype),
        ...initOwnDescs,
        ...overriddenDescs,
      })
    : Object.create(Object.getPrototypeOf(realmGlobal), {
        ...initOwnDescs,
        ...overriddenDescs,
      });

  return { sharedInitCopy, eventKeys };
};

const defaultGlobalSnapshot = createGlobalSnapshot({ realmGlobal: global, hostWindow: window });

// 启动时保存：onxxx 的事件对象带有以沙盒 window 调用处理函数的能力，不能交给页面随后改写的方法
const nativeEventMethods = {
  addEventListener: window.addEventListener,
  removeEventListener: window.removeEventListener,
};

// 把沙盒的 console 和网页的 console 隔离
const initConsoleDescs = Object.getOwnPropertyDescriptors(console);
const ConsolePrototype = Object.getPrototypeOf(console);

type GMWorldContext = typeof globalThis & Record<PropertyKey, any>;

const isPrimitive = (x: any) => x !== Object(x);

// 拦截上下文
export const createProxyContext = <const Context extends GMWorldContext>(
  context: any,
  roots: RealmRoots = { realmGlobal: global, hostWindow: window }
): Context => {
  // 为避免做成混乱。 ScriptCat脚本中 self, globalThis, parent 为固定值不能修改

  const isDefaultRealm = roots.realmGlobal === global && roots.hostWindow === window;
  const { sharedInitCopy, eventKeys } = isDefaultRealm ? defaultGlobalSnapshot : createGlobalSnapshot(roots);
  // 切断继承，否则写入 $ 等新键时会触发页面在 Object.prototype 上设的 setter
  const ownDescs = Object.setPrototypeOf(Object.getOwnPropertyDescriptors(sharedInitCopy), null) as ReturnType<
    typeof Object.getOwnPropertyDescriptors<typeof sharedInitCopy>
  >;

  // mySandbox: ScriptCat各脚本独自使用
  let mySandbox: typeof sharedInitCopy | undefined = undefined;
  const { addEventListener, removeEventListener } = isDefaultRealm ? nativeEventMethods : roots.hostWindow;
  const hostAddEventListener = Native.bind(addEventListener, roots.hostWindow);
  const hostRemoveEventListener = Native.bind(removeEventListener, roots.hostWindow);

  // 用 eventHandling 机制模拟 onxxxxxxx 事件设置
  // 监听事件实际上的方法是eventObject.handleEvent
  const createEventProp = (key: string) => {
    const eventName = slice(key, 2);
    // 赋值变量
    const eventObject: EventListenerObject & { fn: any } = {
      fn: null,
      handleEvent(event) {
        const fn = mySandbox![key];
        if (!fn || fn !== this.fn) {
          hostRemoveEventListener(eventName, eventObject);
          this.fn = null;
        } else {
          Native.apply(fn, mySandbox, [event]);
        }
      },
    };
    return {
      get() {
        return eventObject.fn;
      },
      set(newVal: EventListener | any) {
        const { fn } = eventObject;
        if (newVal !== fn) {
          if (isPrimitive(newVal)) {
            // 按照实际操作，primitive types (number, string, boolean, ...) 会被转换成 null
            newVal = null;
          }
          if (typeof fn !== typeof newVal) {
            // function <-> function 时无需重新监听
            if (typeof fn === "function") {
              // 停止当前事件监听
              hostRemoveEventListener(eventName, eventObject);
            } else if (typeof newVal === "function") {
              // 非primitive types 的话，只考虑 function type
              // Symbol, Object (包括 EventListenerObject ) 等只会保存而不进行事件监听
              hostAddEventListener(eventName, eventObject);
            }
          }
          eventObject.fn = newVal;
        }
      },
    };
  };

  eventKeys.forEach((key) => {
    const eventSetterGetter = createEventProp(key);
    ownDescs[key] = {
      ...ownDescs[key],
      ...eventSetterGetter,
    };
  });

  // split realm 下 hostWindow 可能经由 realmGlobal.window 暴露；这些别名必须始终留在当前 sandbox 内。
  const selfKeys = ["window", "self", "globalThis"];
  for (let i = 0; i < selfKeys.length; i++) {
    ownDescs[selfKeys[i]] = {
      configurable: true,
      enumerable: true,
      get() {
        return mySandbox;
      },
    };
  }
  const frameKeys = ["top", "parent", "frames"];
  for (let i = 0; i < frameKeys.length; i++) {
    const key = frameKeys[i];
    const descriptor = ownDescs[key];
    const hostValue = Reflect.get(roots.hostWindow, key, roots.hostWindow);
    if (hostValue === undefined && !descriptor) continue;

    ownDescs[key] = {
      ...descriptor,
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get() {
        const value = Reflect.get(roots.hostWindow, key, roots.hostWindow);
        return value === roots.hostWindow || value === roots.realmGlobal ? mySandbox : value;
      },
      set: undefined,
    };
    delete ownDescs[key].value;
    delete ownDescs[key].writable;
  }
  if (noEval) {
    if (ownDescs?.eval?.value) {
      ownDescs.eval.value = undefined;
    }
  }

  // 管理器提供的内容一律在创建沙盒前写成数据描述符，不能创建后再赋值：沙盒的描述符抄自 window，
  // 其他窗口或扩展在同名属性上留下的 setter 也在其中，赋值会把 GM 函数交给它
  const define = (key: string, value: unknown) => {
    const descriptor = Object.create(null);
    descriptor.value = value;
    descriptor.enumerable = ownDescs[key]?.enumerable ?? true;
    descriptor.writable = descriptor.configurable = true;
    ownDescs[key] = descriptor;
  };

  // 处理特殊关键字，不能穿越出沙盒，也不能被外部修改
  define("define", undefined);
  define("module", undefined);
  define("exports", undefined);

  // 把 GM Api (或其他全域API) 复制到 脚本window
  // 不用 for...of：页面可改写数组迭代器，以伪造的名称决定 GM 函数写到哪里
  const contextKeys = Object.keys(context);
  for (let i = 0; i < contextKeys.length; i++) {
    const key = contextKeys[i];
    if (key in protect || key === "window") continue; // window 的内容见下
    define(key, context[key]);
  }

  // @grant window.close、@grant window.focus
  const cWindow = context.window as (Window & Record<string, any>) | undefined;
  if (cWindow?.close) define("close", cWindow.close);
  if (cWindow?.focus) define("focus", cWindow.focus);

  // 从网页 console 隔离出来的沙盒 console
  define("console", Object.create(ConsolePrototype, initConsoleDescs));

  // 一次性 get, 用于 with(this.$) 设计
  ownDescs.$ = {
    enumerable: false,
    configurable: true,
    get() {
      delete (<any>this).$; // 一次性
      return mySandbox; // 非拦截（TM相容）
    },
  };

  // @grant window.onurlchange
  if (context?.onurlchange === null) {
    let currentValue: ((this: GlobalEventHandlers, ev: UrlChangeEvent) => any) | null = null;
    ownDescs.onurlchange = {
      enumerable: true,
      configurable: true,
      get() {
        return currentValue;
      },
      set(nv) {
        if (typeof nv !== "function") nv = null;
        currentValue = nv;
        return true;
      },
    };
  }

  // 把初始Copy加上特殊变量后，生成一份新Copy
  mySandbox = Object.create(Object.getPrototypeOf(sharedInitCopy), ownDescs) as typeof globalThis &
    Record<PropertyKey, any>;

  // @grant window.onurlchange
  if (context?.onurlchange === null) {
    const handle = function (this: Window & Record<string, any>, e: UrlChangeEvent) {
      this.onurlchange?.(e);
    } as EventListener;
    hostAddEventListener("urlchange", Native.bind(handle, mySandbox), false);
  }

  return mySandbox;
};
