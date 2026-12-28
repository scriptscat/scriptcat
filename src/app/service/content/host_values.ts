import type { Converted, ValueConverter } from "@Packages/message/remote_peer";
import { serializeMenuEvent } from "@App/pkg/utils/menu_event";

/** Firefox 里 window 创建的错误（如 DOMException）不属于本环境，instanceof 不成立 */
const isError = (value: object): value is Error =>
  value instanceof Error || /^\[object (Error|DOMException)\]$/.test(Object.prototype.toString.call(value));

/** 实例只公开原型上的方法与访问器，字段是内部状态 */
const publicMembers = (instance: object): object => {
  const members = Object.create(null);
  // 最后一级是 Object.prototype，可能来自其他环境
  let level = Object.getPrototypeOf(instance);
  for (let next; (next = Object.getPrototypeOf(level)); level = next) {
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(level))) {
      if (name in members || name === "constructor") continue;
      const { get, set, value } = descriptor;
      Object.defineProperty(members, name, {
        enumerable: true,
        ...(get || set ? { get: get?.bind(instance), set: set?.bind(instance) } : { value: value.bind(instance) }),
      });
    }
  }
  return members;
};

const subscribeAbort = (signal: AbortSignal) => (onAbort: (reason: unknown) => void) => {
  if (signal.aborted) onAbort(signal.reason);
  else signal.addEventListener("abort", () => onAbort(signal.reason), { once: true });
};

const errorFields = (error: Error) => [error.name, error.message, error.stack, { ...error }];

const reviveError = ([name, message, stack, members]: [string, string, string, object]) =>
  Object.defineProperties(Object.assign(new Error(message), members), {
    name: { value: name, configurable: true, writable: true },
    stack: { value: stack, configurable: true, writable: true },
  });

const reviveForm = (entries: (string | Blob)[]) => {
  const form = new FormData();
  for (let i = 0; i < entries.length; i += 2) form.append(entries[i] as string, entries[i + 1]);
  return form;
};

/** content.js 一侧的类型转换。网页碰不到本环境，按普通写法编写 */
export const hostValueConverter: ValueConverter = {
  liveAccessors: true,

  convert(value): Converted {
    if (value instanceof Node) return ["node", value];
    if (isError(value)) return ["error", errorFields(value)];
    if (value instanceof AbortSignal) return ["signal", subscribeAbort(value)];
    if (value instanceof KeyboardEvent) return ["keyboard-event", serializeMenuEvent(value)];
    if (value instanceof MouseEvent) return ["mouse-event", serializeMenuEvent(value)];
    if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof Date) {
      return ["raw", value];
    }
    return ["members", publicMembers(value)];
  },

  revive(kind, payload) {
    switch (kind) {
      case "error":
        return reviveError(payload);
      case "url":
        return new URL(payload);
      case "form":
        return reviveForm(payload);
      case "params":
        return new URLSearchParams(payload);
      case "pending":
        return payload[0];
    }
    return payload;
  },

  // Firefox 里收到的是页面环境的对象，instanceof 不成立
  reviveRaw: (value) => (value instanceof Object ? value : structuredClone(value)),

  // 回调多以 options.onload(…) 的形式调用，此时 this 由页面一侧还原成脚本所传的对象；
  // 只有以 call/apply 另行指定的 this 才需要传过去
  explicitThis: (self, fn) =>
    typeof self === "object" && self !== null && !Object.values(self).includes(fn) ? self : undefined,
};
