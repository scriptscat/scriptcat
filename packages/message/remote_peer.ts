import { defineValue, defineAccessor, isObject, promiseThen, resolveSafely } from "@App/app/service/content/global";
import { isArray, isPrototypeOf } from "@App/app/service/content/native_methods";
import { pageRealm } from "@App/app/service/content/page_realm";
import type { SyncChannel } from "./sync_channel";

const enum MessageKind {
  Call,
  Settle,
  Release,
}

const enum Tag {
  /** 本次传递中已出现过的对象，使循环引用与共享引用保持原样 */
  Seen,
  /** 对方先前交来的函数或对象，物归原主 */
  Yours,
  Function,
  Opaque,
  Json,
  Array,
  Object,
  Promise,
  Raw,
  Node,
  Converted,
}

/** 原始值保持原样，其余为 [Tag, ...] */
type Wire = unknown;

type AnyFunction = (...args: any[]) => unknown;

const MAX_REMOTE_FUNCTION_ARITY = 8;
const { getOwnPropertyDescriptor } = Object;

const getFunctionLength = (fn: AnyFunction): number => {
  try {
    const length = getOwnPropertyDescriptor(fn, "length")?.value;
    return typeof length === "number" && length >= 0 && length % 1 === 0 ? length : 0;
  } catch {
    // Callable proxies can throw when their length property is read.
    return 0;
  }
};

const getArgumentCount = (received: IArguments): number => {
  const length = getOwnPropertyDescriptor(received, "length")?.value;
  return typeof length === "number" && length >= 0 && length % 1 === 0 ? length : 0;
};

/** Wrap a callable with a supported number of real formal parameters. */
export const createFunctionWithArity = (
  invoke: (self: unknown, args: unknown[]) => unknown,
  length: unknown
): AnyFunction => {
  const arity =
    typeof length === "number" && length >= 0 && length <= MAX_REMOTE_FUNCTION_ARITY && length % 1 === 0 ? length : 0;
  const call = (self: unknown, received: IArguments, formals: unknown[]) => {
    const args: unknown[] = listOf([]);
    const receivedCount = getArgumentCount(received);
    for (let i = 0; i < receivedCount; i++) args[i] = i < formals.length ? formals[i] : received[i];
    return invoke(self, args);
  };
  switch (arity) {
    case 1:
      return function arity1(this: unknown, a0?: unknown) {
        return call(this, arguments, [a0]);
      };
    case 2:
      return function arity2(this: unknown, a0?: unknown, a1?: unknown) {
        return call(this, arguments, [a0, a1]);
      };
    case 3:
      return function arity3(this: unknown, a0?: unknown, a1?: unknown, a2?: unknown) {
        return call(this, arguments, [a0, a1, a2]);
      };
    case 4:
      return function arity4(this: unknown, a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown) {
        return call(this, arguments, [a0, a1, a2, a3]);
      };
    case 5:
      return function arity5(this: unknown, a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown) {
        return call(this, arguments, [a0, a1, a2, a3, a4]);
      };
    case 6:
      return function arity6(
        this: unknown,
        a0?: unknown,
        a1?: unknown,
        a2?: unknown,
        a3?: unknown,
        a4?: unknown,
        a5?: unknown
      ) {
        return call(this, arguments, [a0, a1, a2, a3, a4, a5]);
      };
    case 7:
      return function arity7(
        this: unknown,
        a0?: unknown,
        a1?: unknown,
        a2?: unknown,
        a3?: unknown,
        a4?: unknown,
        a5?: unknown,
        a6?: unknown
      ) {
        return call(this, arguments, [a0, a1, a2, a3, a4, a5, a6]);
      };
    case 8:
      return function arity8(
        this: unknown,
        a0?: unknown,
        a1?: unknown,
        a2?: unknown,
        a3?: unknown,
        a4?: unknown,
        a5?: unknown,
        a6?: unknown,
        a7?: unknown
      ) {
        return call(this, arguments, [a0, a1, a2, a3, a4, a5, a6, a7]);
      };
    default:
      return function arity0(this: unknown) {
        return call(this, arguments, []);
      };
  }
};

const enum MemberFlag {
  Enumerable = 1,
  /** 第三、四项为读取与写入函数，否则第三项为值 */
  Accessor = 2,
}

/** 每个成员占四项：名称、MemberFlag、值或读取函数、写入函数 */
const MEMBER_SIZE = 4;

type EncodeState = { seen: Map<object, number>; opaqueKey: string | undefined };

/** 以 JSON 文本传递的数据，到达后还原成对象。大块数据比逐项传递快 */
export class JsonText {
  constructor(readonly text: string) {}
}

/** 只由对方保管的值：对方看不到内容，交回时得到原来的值 */
export class Opaque {
  constructor(readonly value: unknown) {}
}

/**
 * 不能直接复制的类型如何传递：
 * - raw：浏览器能跨环境复制
 * - node：DOM 节点
 * - members：按普通对象传递 payload 的成员
 * - 其他名称：传递 payload，由对方的 revive 还原
 */
export type Converted = [kind: string, payload: unknown];

/** 两个环境的内置类型与防护要求不同，类型转换各自实现 */
export interface ValueConverter {
  /** 自有访问器是否保持为访问器，每次读写都转给本环境 */
  readonly liveAccessors: boolean;
  convert(value: object): Converted;
  revive(kind: string, payload: any): unknown;
  reviveRaw(value: unknown): unknown;
  /** 收到的函数被调用时，this 是否需要告诉对方 */
  explicitThis(self: unknown, fn: AnyFunction): unknown;
}

const { setPrototypeOf } = Object;
const listOf = <T extends unknown[]>(items: T): T => setPrototypeOf(items, null);

const arrayPrototype = Object.getPrototypeOf([]);
const promisePrototype = Object.getPrototypeOf((async () => {})());
const { register } = FinalizationRegistry.prototype;

/**
 * 同步通道上的远端调用：把函数、Promise、节点等换成对方可用的形式，两侧共用同一实现。
 *
 * 函数留在原环境，对方得到转发调用的外壳；对方不再引用外壳时，原函数随之释放。
 * 跨环境互相引用时垃圾回收无从判断，一次性的操作结束后须自行放开对回调的引用
 */
export class RemotePeer<Remote extends Record<keyof Remote, AnyFunction>> {
  private readonly channel: SyncChannel;
  private readonly methods: Record<string, AnyFunction>;
  private readonly converter: ValueConverter;
  /** 交给对方引用的函数与对象 */
  private readonly exposed = new Map<number, { value: unknown; owner: unknown }>();
  /** 对方交来的函数与对象在对方的编号 */
  private readonly remoteIds = new WeakMap<object, number>();
  private readonly promises = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
  >();
  private readonly finalizer = new FinalizationRegistry<number>((id) => {
    this.send(MessageKind.Release, id, undefined, undefined);
  });
  private counter = 0;

  /** @param methods 对方可按名称调用的方法 */
  constructor(channel: SyncChannel, methods: { [name: string]: AnyFunction }, converter: ValueConverter) {
    this.channel = channel;
    this.methods = Object.setPrototypeOf(methods, null);
    this.converter = converter;
    channel.listen((message) => this.handle(message as [MessageKind, any, any, any]));
  }

  /**
   * 调用对方的方法，同步得到返回值，对方抛出的错误照样抛出
   * @param opaqueKey 参数对象里以 Opaque 方式传递的成员
   */
  invoke<Name extends keyof Remote & string>(
    name: Name,
    args: Parameters<Remote[Name]>,
    opaqueKey?: string
  ): ReturnType<Remote[Name]> {
    return this.request(name, args, undefined, opaqueKey) as ReturnType<Remote[Name]>;
  }

  private request(target: string | number, args: unknown[], self: unknown, opaqueKey: string | undefined): unknown {
    const reply = this.send(
      MessageKind.Call,
      target,
      this.encodeRoot(args, opaqueKey),
      this.encodeRoot(self, undefined)
    );
    const result = this.decodeRoot(reply[1]);
    if (!reply[0]) throw result;
    return result;
  }

  private send(kind: MessageKind, target: string | number, payload: Wire, extra: Wire): [ok: boolean, result: Wire] {
    return this.channel.request([kind, target, payload, extra]) as [boolean, Wire];
  }

  private handle(message: [kind: MessageKind, target: any, payload: any, extra: any]): [ok: boolean, result: Wire] {
    const target = message[1];
    switch (message[0]) {
      case MessageKind.Release:
        this.exposed.delete(target);
        return [true, undefined];
      case MessageKind.Settle:
        this.settle(target, message[2], this.decodeRoot(message[3]));
        return [true, undefined];
      default:
        try {
          return [true, this.encodeRoot(this.run(target, message[2], message[3]), undefined)];
        } catch (e) {
          return [false, this.encodeRoot(e, undefined)];
        }
    }
  }

  private run(target: string | number, args: Wire, self: Wire): unknown {
    let fn: unknown;
    let owner: unknown;
    if (typeof target === "string") {
      fn = this.methods[target];
    } else {
      const exposed = this.exposed.get(target);
      fn = exposed?.value;
      owner = exposed?.owner;
    }
    if (typeof fn !== "function") throw new pageRealm.Error("ScriptCat: the function is no longer available");
    return Reflect.apply(fn as AnyFunction, this.decodeRoot(self) ?? owner, this.decodeRoot(args) as unknown[]);
  }

  private settle(id: number, ok: boolean, value: unknown) {
    const promise = this.promises.get(id);
    if (!promise) return;
    this.promises.delete(id);
    if (!ok) {
      promise.reject(value);
      return;
    }
    resolveSafely(promise.resolve, value);
  }

  private expose(value: unknown, owner: unknown): number {
    const id = ++this.counter;
    this.exposed.set(id, { value, owner });
    return id;
  }

  // ---- 编码 ----

  private encodeRoot(value: unknown, opaqueKey: string | undefined): Wire {
    return this.encode(value, undefined, { seen: new Map(), opaqueKey });
  }

  /** @param owner 持有 value 的对象，value 为方法时用作 this */
  private encode(value: unknown, owner: unknown, state: EncodeState): Wire {
    if (typeof value === "function") {
      const remoteId = this.remoteIds.get(value);
      if (remoteId !== undefined) return [Tag.Yours, remoteId];
      return [Tag.Function, this.expose(value, owner), getFunctionLength(value as AnyFunction)];
    }
    // symbol 不能跨环境复制
    if (typeof value === "symbol") return undefined;
    if (!isObject(value)) return value;

    const remoteId = this.remoteIds.get(value);
    if (remoteId !== undefined) return [Tag.Yours, remoteId];
    const { seen } = state;
    const index = seen.get(value);
    if (index !== undefined) return [Tag.Seen, index];
    seen.set(value, seen.size);

    if (isArray(value)) return this.encodeArray(value, state);
    const prototype = Object.getPrototypeOf(value);
    if (prototype === JsonText.prototype) return [Tag.Json, (value as JsonText).text];
    if (prototype === Opaque.prototype) return [Tag.Opaque, this.expose((value as Opaque).value, undefined)];
    // 原型为 null 或 Object.prototype（可能来自其他 frame）
    if (!prototype || !Object.getPrototypeOf(prototype)) {
      const wire: unknown[] = listOf([Tag.Object, !prototype]);
      this.encodeMembers(wire, value, value, state);
      return wire;
    }
    if (isPrototypeOf(promisePrototype, value)) return this.encodePromise(value as Promise<unknown>, state);

    const converted = this.converter.convert(value);
    const payload = converted[1];
    switch (converted[0]) {
      case "raw":
        return [Tag.Raw, payload];
      case "node":
        return [Tag.Node, this.channel.sendNode(payload as EventTarget)];
      case "members": {
        const wire: unknown[] = listOf([Tag.Object, false]);
        this.encodeMembers(wire, payload as object, value, state);
        return wire;
      }
      default:
        return [Tag.Converted, converted[0], this.encode(payload, undefined, state)];
    }
  }

  private encodeArray(value: unknown[], state: EncodeState): Wire {
    const wire: unknown[] = listOf([Tag.Array, value.length]);
    for (let i = 0; i < value.length; i++) wire[i + 2] = this.encode(value[i], undefined, state);
    return wire;
  }

  private encodeMembers(wire: unknown[], source: object, owner: object, state: EncodeState) {
    // opaqueKey 只作用于顶层选项对象的同名成员（如 details.context），不波及嵌套对象（如 details.headers.context）
    const childState: EncodeState = state.opaqueKey ? { seen: state.seen, opaqueKey: undefined } : state;
    const names = Object.getOwnPropertyNames(source);
    for (let i = 0; i < names.length; i++)
      this.encodeMember(wire, source, names[i], owner, state.opaqueKey, childState);
    if (Object.hasOwn(source, Symbol.asyncIterator)) {
      this.encodeMember(wire, source, Symbol.asyncIterator, owner, state.opaqueKey, childState);
    }
  }

  private encodeMember(
    wire: unknown[],
    source: any,
    name: string | symbol,
    owner: object,
    opaqueKey: string | undefined,
    state: EncodeState
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(source, name);
    if (!descriptor) return;
    const at = wire.length;
    // 唯一会传递的 symbol 是 asyncIterator，以 null 表示
    wire[at] = typeof name === "symbol" ? null : name;
    const enumerable = descriptor.enumerable ? MemberFlag.Enumerable : 0;
    if (this.converter.liveAccessors && (descriptor.get || descriptor.set)) {
      wire[at + 1] = enumerable | MemberFlag.Accessor;
      const read = changedValueReader(source, name);
      wire[at + 2] = [Tag.Function, this.expose(read, undefined), getFunctionLength(read)];
      const write = (value: unknown) => void (source[name] = value);
      wire[at + 3] = descriptor.set
        ? [Tag.Function, this.expose(write, undefined), getFunctionLength(write)]
        : undefined;
      return;
    }
    wire[at + 1] = enumerable;
    const value = source[name];
    wire[at + 2] = this.encode(name === opaqueKey ? new Opaque(value) : value, owner, state);
    wire[at + 3] = undefined;
  }

  private encodePromise(value: Promise<unknown>, state: EncodeState): Wire {
    const id = ++this.counter;
    promiseThen(
      value,
      (result) => this.send(MessageKind.Settle, id, true, this.encodeRoot(result, undefined)),
      (reason) => this.send(MessageKind.Settle, id, false, this.encodeRoot(reason, undefined))
    );
    const wire: unknown[] = listOf([Tag.Promise, id]);
    this.encodeMembers(wire, value, value, state);
    return wire;
  }

  // ---- 解码 ----

  private decodeRoot(wire: Wire): unknown {
    return this.decode(wire, listOf([]));
  }

  /** @param seen 按编码时的次序记录已还原的对象 */
  private decode(wire: Wire, seen: unknown[]): unknown {
    if (!isObject(wire)) return wire;
    const data = wire as [Tag, any, any];
    const content = data[1];
    switch (data[0]) {
      case Tag.Yours:
        return this.exposed.get(content)?.value;
      case Tag.Seen:
        return seen[content];
      case Tag.Function:
        return this.remember(this.createRemoteFunction(content, data[2]), content);
    }
    const index = seen.length;
    seen[index] = undefined;
    switch (data[0]) {
      case Tag.Json:
        return (seen[index] = pageRealm.JSON.parse(content));
      case Tag.Opaque:
        return (seen[index] = this.remember(Object.create(null), content));
      case Tag.Raw:
        return (seen[index] = this.converter.reviveRaw(content));
      case Tag.Node:
        return (seen[index] = this.channel.takeNode(content));
      case Tag.Converted:
        return (seen[index] = this.converter.revive(content, this.decode(data[2], seen)));
      case Tag.Array: {
        const array: unknown[] = listOf([]);
        seen[index] = array;
        for (let i = 0; i < content; i++) array[i] = this.decode(data[i + 2], seen);
        return Object.setPrototypeOf(array, arrayPrototype);
      }
      case Tag.Promise: {
        const promise = new pageRealm.Promise<unknown>((resolve, reject) => {
          this.promises.set(content, { resolve, reject });
        });
        seen[index] = promise;
        this.decodeMembers(data, promise, seen);
        return promise;
      }
      default: {
        const object = content ? Object.create(null) : {};
        seen[index] = object;
        this.decodeMembers(data, object, seen);
        return object;
      }
    }
  }

  private decodeMembers(data: ArrayLike<any>, target: object, seen: unknown[]) {
    for (let i = 2; i < data.length; i += MEMBER_SIZE) {
      const name = data[i] ?? Symbol.asyncIterator;
      const enumerable = (data[i + 1] & MemberFlag.Enumerable) !== 0;
      const value = this.decode(data[i + 2], seen);
      if (data[i + 1] & MemberFlag.Accessor) {
        const write = this.decode(data[i + 3], seen) as AnyFunction | undefined;
        defineAccessor(target, name, cachedReader(value as AnyFunction), write, enumerable);
      } else {
        defineValue(target, name, value, enumerable);
      }
    }
  }

  private createRemoteFunction(id: number, length: unknown): AnyFunction {
    const { explicitThis } = this.converter;
    const remote = createFunctionWithArity(
      (self, args) => this.request(id, args, explicitThis(self, remote), undefined),
      length
    );
    return remote;
  }

  private remember<T extends object>(value: T, id: number): T {
    this.remoteIds.set(value, id);
    Reflect.apply(register, this.finalizer, [value, id]);
    return value;
  }
}

// 访问器的值可能很大（如响应正文），与上次相同时不再传递；对方以 cachedReader 读取，多次读取得到同一对象
const changedValueReader = (source: any, name: string | symbol) => {
  let last: unknown;
  let sent = false;
  return () => {
    const value = source[name];
    if (sent && Object.is(value, last)) return undefined;
    last = value;
    sent = true;
    return [value];
  };
};

const cachedReader = (read: AnyFunction) => {
  let value: unknown;
  return () => {
    const changed = read() as [unknown] | undefined;
    if (changed) value = changed[0];
    return value;
  };
};
