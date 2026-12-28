import { defineValue } from "../global";
import { isPrototypeOf } from "../native_methods";
import { pageRealm } from "../page_realm";
import { Opaque, type Converted, type ValueConverter } from "@Packages/message/remote_peer";
import type { PageMethods } from "./page_contract";
import { eventInit, nativeGetter, nativeInstanceOf } from "@Packages/message/common";

const isNode = nativeInstanceOf(Node, "nodeType");
const isBlob = nativeInstanceOf(Blob, "size");
const isBuffer = nativeInstanceOf(ArrayBuffer, "byteLength");
const isStream = nativeInstanceOf(ReadableStream, "locked");
const isURL = nativeInstanceOf(URL, "href");
const isView = ArrayBuffer.isView;

const { getTime } = Date.prototype;
const isDate = (value: object): value is Date => {
  try {
    Reflect.apply(getTime, value, []);
    return true;
  } catch {
    return false;
  }
};

const { forEach: formDataForEach } = FormData.prototype;
const { toString: paramsToString } = URLSearchParams.prototype;
const { blob: responseBlob } = Response.prototype;
const urlHref = nativeGetter(URL.prototype, "href");

const errorPrototype = Object.getPrototypeOf(new pageRealm.Error());

/** 不是 FormData 时返回 undefined。FormData 不能跨环境复制，拆成 [名称, 值, …] */
const formDataEntries = (value: object): unknown[] | undefined => {
  const entries: unknown[] = Object.setPrototypeOf([], null);
  const add = (item: FormDataEntryValue, name: string) => {
    entries[entries.length] = name;
    entries[entries.length] = item;
  };
  try {
    Reflect.apply(formDataForEach as (callback: typeof add) => void, value, [add]);
    return entries;
  } catch {
    return undefined;
  }
};

/** 不是 URLSearchParams 时返回 undefined */
const searchParams = (value: object): string | undefined => {
  try {
    return Reflect.apply(paramsToString, value, []);
  } catch {
    return undefined;
  }
};

/** 脚本自己的类的实例：连同各级原型上的成员一起传递，否则会丢掉以类方法写的回调 */
const instanceMembers = (value: any): object => {
  const members = Object.create(null);
  for (let level = value; level && Object.getPrototypeOf(level); level = Object.getPrototypeOf(level)) {
    const names = Object.getOwnPropertyNames(level);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (name in members || (level !== value && name === "constructor")) continue;
      const enumerable = level === value && Object.getOwnPropertyDescriptor(level, name)!.enumerable;
      defineValue(members, name, value[name], enumerable);
    }
  }
  return members;
};

const abortSignal = nativeGetter(AbortController.prototype, "signal");
const { abort: abortController } = AbortController.prototype;

const reviveSignal = (subscribe: (onAbort: (reason: unknown) => void) => void): AbortSignal => {
  const controller = new pageRealm.AbortController();
  subscribe((reason) => Reflect.apply(abortController, controller, [reason]));
  return abortSignal(controller);
};

const streamActions = pageRealm.ReadableStreamDefaultController.prototype;

/** 见 PageMethods.createStream */
export const createPageStream: PageMethods["createStream"] = () => {
  let controller: ReadableStreamDefaultController | undefined;
  // 选项对象不能有原型，构造函数会读取其上的每个可选字段
  const source: UnderlyingDefaultSource = Object.create(null);
  source.start = (created) => {
    controller = created;
  };
  source.cancel = () => {
    controller = undefined;
  };
  return {
    stream: new Opaque(new pageRealm.ReadableStream(source, Object.create(null))),
    send: (action, value) => {
      if (controller) Reflect.apply(streamActions[action], controller, [value]);
    },
  };
};

type ErrorFields = [name: string, message: string, stack: string | undefined, members: Record<string, unknown>];

const reviveError = (fields: ErrorFields): Error => {
  const error = new pageRealm.Error(fields[1]);
  defineValue(error, "name", fields[0], false);
  defineValue(error, "stack", fields[2], false);
  const members = fields[3];
  const names = Object.keys(members);
  for (let i = 0; i < names.length; i++) defineValue(error, names[i], members[names[i]]);
  return error;
};

const errorFields = (error: Error): ErrorFields => {
  const members = Object.create(null);
  const names = Object.keys(error);
  for (let i = 0; i < names.length; i++) members[names[i]] = error[names[i] as keyof Error];
  return [error.name, error.message, error.stack, members];
};

/** 页面环境的类型转换：只用启动时保存的原生实现 */
export const pageValueConverter: ValueConverter = {
  liveAccessors: false,

  convert(value): Converted {
    if (isNode(value)) return ["node", value];
    if (isBlob(value) || isBuffer(value) || isView(value) || isDate(value)) return ["raw", value];
    if (isPrototypeOf(errorPrototype, value)) return ["error", errorFields(value as Error)];
    if (isURL(value)) return ["url", urlHref(value)];
    if (isStream(value)) {
      const content: Promise<Blob> = Reflect.apply(responseBlob, new pageRealm.Response(value), []);
      return ["pending", [content]];
    }
    const form = formDataEntries(value);
    if (form) return ["form", form];
    const params = searchParams(value);
    if (params !== undefined) return ["params", params];
    return ["members", instanceMembers(value)];
  },

  revive(kind, payload) {
    switch (kind) {
      case "error":
        return reviveError(payload);
      case "signal":
        return reviveSignal(payload);
      case "mouse-event":
        return new pageRealm.MouseEvent(payload.type, eventInit(payload));
      case "keyboard-event":
        return new pageRealm.KeyboardEvent(payload.type, eventInit(payload));
    }
    return payload;
  },

  reviveRaw: (value) => value,

  // 页面侧的外壳对应 GM 函数，不依赖 this
  explicitThis: () => undefined,
};
