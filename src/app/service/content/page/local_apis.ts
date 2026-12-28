import { JsonText } from "@Packages/message/remote_peer";
import { defineValue, isObject, resolvedPromise, toJSONText } from "../global";
import { isArray } from "../native_methods";
import { pageRealm } from "../page_realm";
import type { StoredValue, ValueEntry } from "./page_contract";

const read = (stored: StoredValue): unknown => {
  if (!stored) return undefined;
  return stored[0] ? pageRealm.JSON.parse(stored[1] as string) : stored[1];
};

/**
 * 脚本存储值在页面里的副本，供同步读取的 GM 函数使用，不必每次读取都跨环境。
 *
 * 只由 content.js 写入：脚本写值时先交给 content.js，再由它更新这里，两侧因此不会不一致。
 * 读取规则须与 GMApi 的同名函数一致
 */
export class ValueReplica {
  // 与 GMApi 一样以对象保存，使 listValues 的次序相同
  private values: Record<string, StoredValue> | null = Object.create(null);

  constructor(entries: ValueEntry[]) {
    this.write(entries);
  }

  write(entries: ValueEntry[]): void {
    const values = this.values;
    if (!values) return;
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i][0];
      const value = entries[i][1];
      if (value) values[key] = value;
      else delete values[key];
    }
  }

  drop(): void {
    this.values = null;
  }

  get dropped(): boolean {
    return !this.values;
  }

  get(key: string, defaultValue?: unknown): unknown {
    if (!this.values) return undefined;
    const value = read(this.values[key]);
    return value === undefined ? defaultValue : value;
  }

  keys(): string[] {
    // 结果交给脚本，要用字面量建立，Object.keys 返回的数组不属于网页
    const result: string[] = [];
    const keys = this.values ? Object.keys(this.values) : [];
    for (let i = 0; i < keys.length; i++) defineValue(result, i, keys[i]);
    return result;
  }

  getMany(keysOrDefaults: Record<string, unknown> | string[] | null | undefined): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const values = this.values;
    if (!values) return result;
    const asked = keysOrDefaults || Object.keys(values);
    const hasDefaults = !isArray(asked);
    const keys = hasDefaults ? Object.keys(asked) : (asked as string[]);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (hasDefaults) defineValue(result, key, this.get(key, asked[key]));
      else if (key in values) defineValue(result, key, read(values[key]));
    }
    return result;
  }
}

type AnyFunction = (...args: any[]) => any;

/** 调用 content.js 里的 GM 函数 */
type CallHostApi = (name: string, args: unknown[]) => any;

// 对象以 JSON 文本传递：存储只接受 JSON 能表示的内容，且比逐项传递快
const toStorable = (value: unknown): unknown => {
  if (!isObject(value)) return value;
  const text = toJSONText(value);
  return text === undefined ? undefined : new JsonText(text);
};

const toStorables = (values: unknown): unknown => {
  if (!isObject(values)) return values;
  const storables = Object.create(null);
  const keys = Object.keys(values);
  for (let i = 0; i < keys.length; i++) storables[keys[i]] = toStorable(values[keys[i] as keyof typeof values]);
  return storables;
};

/**
 * 属性值不是字符串或数字的（如事件处理函数），由脚本所在环境写到元素上；处理函数收到的事件对象不能跨环境传递。
 * 参数检查由 content.js 里的 GM_addElement 负责，不合规的参数原样交给它
 */
const addElement = (callHost: CallHostApi, args: unknown[]): Element | undefined => {
  Object.setPrototypeOf(args, null); // 省略的参数不能从网页的 Array.prototype 上读到
  // GM_addElement(tagName, attributes) 或 GM_addElement(parentNode, tagName, attributes)
  const at = typeof args[0] === "string" ? 1 : 2;
  const given = args[at] as Record<string, unknown> | null | undefined;
  if (!isObject(given)) return callHost("GM_addElement", args);

  const attributes = Object.create(null);
  const properties = Object.create(null);
  const names = Object.keys(given);
  for (let i = 0; i < names.length; i++) {
    const value = given[names[i]];
    const isAttribute = typeof value === "string" || typeof value === "number";
    (isAttribute ? attributes : properties)[names[i]] = value;
  }
  const element = callHost("GM_addElement", at === 1 ? [args[0], attributes] : [args[0], args[1], attributes]);
  if (!element) return undefined;
  const propertyNames = Object.keys(properties);
  for (let i = 0; i < propertyNames.length; i++) element[propertyNames[i]] = properties[propertyNames[i]];
  return element;
};

const never = <T>() => new pageRealm.Promise<T>(() => {});

/** 必须在页面里处理的 GM 函数，其余一律由外壳转给 content.js */
export const createLocalApis = (values: ValueReplica, callHost: CallHostApi): Record<string, AnyFunction> => {
  const apis: Record<string, AnyFunction> = {
    GM_getValue: (key, defaultValue) => values.get(key, defaultValue),
    "GM.getValue": (key, defaultValue) => resolvedPromise(() => values.get(key, defaultValue)),
    GM_getValues: (keysOrDefaults) => values.getMany(keysOrDefaults),
    "GM.getValues": (keysOrDefaults) =>
      values.dropped ? never() : resolvedPromise(() => values.getMany(keysOrDefaults)),
    GM_listValues: () => values.keys(),
    "GM.listValues": () => resolvedPromise(() => values.keys()),
    GM_setValue: (key, value) => callHost("GM_setValue", [key, toStorable(value)]),
    "GM.setValue": (key, value) => callHost("GM.setValue", [key, toStorable(value)]),
    GM_setValues: (entries) => callHost("GM_setValues", [toStorables(entries)]),
    "GM.setValues": (entries) => callHost("GM.setValues", [toStorables(entries)]),
    GM_addElement: (...args: unknown[]) => addElement(callHost, args),
    "GM.addElement": (...args: unknown[]) => resolvedPromise(() => addElement(callHost, args)),
  };
  return Object.setPrototypeOf(apis, null);
};
