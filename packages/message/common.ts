import { pageRealm } from "@App/app/service/content/page_realm";

// 避免页面载入后改动全域物件导致消息传递失败
const MouseEventClone = MouseEvent;
const CustomEventClone = CustomEvent;

// 事件的 type 就是通道名。页面可改写事件原型的访问器、方法或类型的 Symbol.hasInstance 取得事件对象，
// 因此收到的事件一律用启动时保存的原生实现读取
const { apply } = Reflect;

// 原生访问器只接受对应类型的对象。不用 instanceof：页面环境里保存到的是 iframe 里的同名类型（见 createRealm），
// 与事件不同源
export const nativeInstanceOf = <T extends object>(
  type: { new (...args: any[]): T; prototype: T },
  key: keyof T
): ((value: object) => value is T) => {
  if (process.env.VI_TESTING === "true") {
    // 测试环境的访问器不检查对象的类型
    const hasInstance = type[Symbol.hasInstance];
    return (value: object): value is T => apply(hasInstance, type, [value]);
  }
  const get = Object.getOwnPropertyDescriptor(type.prototype, key)!.get!;
  return (value: object): value is T => {
    try {
      apply(get, value, []);
      return true;
    } catch {
      return false;
    }
  };
};

export const nativeGetter = <T extends object, K extends keyof T>(prototype: T, key: K): ((event: T) => T[K]) => {
  const get = Object.getOwnPropertyDescriptor(prototype, key)?.get;
  // 测试环境的 MouseEvent 以自有属性保存字段，URL 继承自 Node，原型上都没有访问器
  return get ? (event) => apply(get, event, []) : (event) => event[key];
};

const { preventDefault } = Event.prototype;
const { addEventListener, dispatchEvent } = EventTarget.prototype;
const { createElement } = Document.prototype;

export const isMouseEvent = nativeInstanceOf(MouseEvent, "movementX");
export const isCustomEvent = nativeInstanceOf<CustomEvent>(CustomEvent, "detail");
export const eventMovementX = nativeGetter(MouseEvent.prototype, "movementX");
export const eventRelatedTarget = nativeGetter(MouseEvent.prototype, "relatedTarget");
export const eventDetail = nativeGetter(CustomEvent.prototype, "detail");
export const eventPreventDefault = (event: Event): void => apply(preventDefault, event, []);

/** 派发没有内容的公开事件，网页也能收到 */
export const dispatchNotice = (type: string): boolean => pageDispatchEvent(new pageRealm.Event(type));

// 构造函数会读取选项对象上的每个可选字段，缺少的字段会落到页面可设访问器的 Object.prototype，
// 访问器的 this 就是选项对象，页面能借此读取并改写其中的消息，因此选项对象不能有原型
export const eventInit = <T extends object>(init: T): T => Object.assign(Object.create(null), init);

/**
 * 在一个空白事件的处理过程中同步执行 run。
 *
 * 浏览器把正在处理的事件公开在 window.event，各环境共用。脚本会同步触发页面代码（页面改写的方法、自定义元素等），
 * 若仍处于消息事件中，页面就能读到作为密钥的事件名与消息内容
 */
export const runInBlankEvent = (run: () => void): void => {
  // 用本页文档创建的元素派发。页面环境里保存到的构造函数来自启动时的 iframe，iframe 移除后，以它创建的对象不再触发监听
  const target = apply(createElement, document, ["i"]);
  // once：页面能经 window.event.target 再次派发，不能因此重复执行
  apply(addEventListener, target, ["blank", () => run(), eventInit({ once: true })]);
  apply(dispatchEvent, target, [new pageRealm.Event("blank")]);
};

const performanceClone = (
  process.env.VI_TESTING === "true" ? Reflect.construct(EventTarget, []) : performance
) as Performance;

// 避免页面载入后改动 EventTarget.prototype 的方法导致消息传递失败。
// 不读 performance 实例上的成员：同源窗口能在运行时启动前往实例上加同名属性或换掉它的原型，而这里传入的事件名就是密钥
export const pageDispatchEvent = (ev: Event): boolean => apply(dispatchEvent, performanceClone, [ev]);
export const pageAddEventListener = (
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions
): void => apply(addEventListener, performanceClone, [type, listener, options]);
const detailClone = typeof cloneInto === "function" ? cloneInto : null;
export const pageDispatchCustomEvent = <T = any>(eventType: string, detail: T) => {
  if (detailClone && detail) detail = <T>detailClone(detail, performanceClone);
  const ev = new CustomEventClone(eventType, eventInit({ detail, cancelable: true }));
  return pageDispatchEvent(ev);
};

export const createMouseEvent = (type: string, init: MouseEventInit): MouseEvent => {
  const ev = new MouseEventClone(type, eventInit(init));
  if (process.env.VI_TESTING === "true") {
    // 测试环境的 MouseEvent 缺少部分字段
    const fields = ev as unknown as Record<string, unknown>;
    const names = Object.keys(init) as (keyof MouseEventInit)[];
    for (let i = 0; i < names.length; i++) fields[names[i]] ??= init[names[i]];
  }
  return ev;
};
