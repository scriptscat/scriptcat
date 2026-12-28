import { isArray } from "./native_methods";
import { pageRealm } from "./page_realm";

/** GM 上下文的内部成员，不出现在脚本的 window 上。由 GMContext.protected 登记 */
export const protect: { [key: string]: any } = Object.create(null);

export const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** 不经赋值写入属性，否则会触发页面在原型上设的访问器 */
export const defineValue = (target: object, name: PropertyKey, value: unknown, enumerable = true): void => {
  const descriptor = Object.create(null);
  descriptor.value = value;
  descriptor.enumerable = enumerable;
  descriptor.writable = descriptor.configurable = true;
  Object.defineProperty(target, name, descriptor);
};

export const defineAccessor = (
  target: object,
  name: PropertyKey,
  get: () => unknown,
  set: ((value: any) => unknown) | undefined,
  enumerable: boolean
): void => {
  const descriptor = Object.create(null);
  descriptor.get = get;
  descriptor.set = set;
  descriptor.enumerable = enumerable;
  descriptor.configurable = true;
  Object.defineProperty(target, name, descriptor);
};

/** 以对象兑现 Promise 时会读取它的 then，读取会落到页面可设访问器的 Object.prototype，因此兑现期间写明 then。
 * 不可扩展的对象（如脚本冻结的默认值）写不进去，只能照常兑现 */
export const resolveSafely = (resolve: (value: unknown) => void, value: unknown): void => {
  const hasMembers = isObject(value) || typeof value === "function";
  const guarded = hasMembers && Object.isExtensible(value) && !Object.hasOwn(value, "then");
  if (guarded) defineValue(value, "then", undefined, false);
  resolve(value);
  if (guarded) delete (value as { then?: unknown }).then;
};

const { then: nativeThen } = Promise.prototype;

/** 相当于 promise.then(onFulfilled, onRejected)。原生的 then 会读取 promise 的 constructor 与 Symbol.species，
 * 两者都可被网页改写，因此调用期间写明 constructor；不可扩展的 promise 写不进去，只能照常调用 */
export const promiseThen = <T>(
  promise: Promise<T>,
  onFulfilled: (value: T) => void,
  onRejected: (reason: unknown) => void
): void => {
  const guarded = Object.isExtensible(promise) && !Object.hasOwn(promise, "constructor");
  if (guarded) defineValue(promise, "constructor", undefined, false);
  Reflect.apply(nativeThen, promise, [onFulfilled, onRejected]);
  if (guarded) delete (promise as { constructor?: unknown }).constructor;
};

/** 以 run 的结果兑现的 Promise；run 抛出的错误成为拒绝的原因 */
export const resolvedPromise = <T>(run: () => T): Promise<T> =>
  new pageRealm.Promise((resolve) => resolveSafely(resolve as (value: unknown) => void, run()));

// 由字面量取得脚本的对象真正的原型，全局的 Object 与 Array 可能来自别的环境
const objectPrototype = Object.getPrototypeOf({});
const arrayPrototype = Object.getPrototypeOf([]);
const functionPrototype = Object.getPrototypeOf(() => {});
/** 各种字面量，原型互不相同。脚本以字面量写出的对象与函数不经过网页的代码，也不能在序列化时交给它 */
const literals = [{}, [], () => {}, async () => {}, function* () {}, async function* () {}];

/** value 自己或它的类定义的 toJSON，不含网页加在 Object 与 Array 原型上的 */
const ownToJSON = (value: object): unknown => {
  let owner: object | null = value;
  while (owner && owner !== objectPrototype && owner !== arrayPrototype) {
    if (Object.hasOwn(owner, "toJSON")) return Reflect.get(owner, "toJSON", value);
    owner = Object.getPrototypeOf(owner);
  }
  return undefined;
};

/** 字面量的原型链上可能有网页定义的 toJSON。链可以更换，插入的又可能是会隐瞒的 Proxy，因此只认原生的上一级 */
const hasPageToJSON = (): boolean => {
  for (let i = 0; i < literals.length; i++) {
    const prototype = Object.getPrototypeOf(literals[i]);
    const parent = Object.getPrototypeOf(prototype);
    if (Object.hasOwn(prototype, "toJSON")) return true;
    if (parent && parent !== objectPrototype && parent !== functionPrototype) return true;
  }
  return false;
};

/** 逐层复制成没有原型的对象，JSON.stringify 便读不到网页加在原型上的 toJSON */
const withoutPrototypes = (value: unknown, key: string): unknown => {
  if (isObject(value)) {
    const toJSON = ownToJSON(value);
    if (typeof toJSON === "function") value = Reflect.apply(toJSON, value, [key]);
  }
  if (typeof value === "function") return undefined; // JSON 不含函数，但仍会读取函数的 toJSON
  if (!isObject(value)) return value;
  const source = value as Record<string, unknown>;
  const copy: Record<string, unknown> = isArray(source) ? Object.setPrototypeOf([], null) : Object.create(null);
  if (isArray(source)) copy.length = source.length;
  const names = Object.keys(source);
  for (let i = 0; i < names.length; i++) copy[names[i]] = withoutPrototypes(source[names[i]], names[i]);
  return copy;
};

/** 以 JSON 能表示的内容为准，与存储后读出的结果一致；也能处理被 Proxy 包装的对象（如 Vue 等框架的 reactive 对象）。
 * window、循环引用等不能序列化的对象返回 undefined */
export const toJSONText = (o: object): string | undefined => {
  try {
    // 旧版 Prototype.js 等会在原型上定义 toJSON，使数组被序列化成字符串。原生都没有，因此平时不必复制
    const json = JSON.stringify(hasPageToJSON() ? withoutPrototypes(o, "") : o);
    if (json !== undefined) return json;
  } catch {
    // 序列化失败，按不能克隆处理
  }
  pageRealm.console.error("customClone failed");
  return undefined;
};

export const customClone = (o: any) => {
  // 非对象类型直接返回（包含 Symbol、undefined、基本类型等）
  if (typeof o !== "object") return o;
  const json = toJSONText(o);
  return json === undefined ? undefined : pageRealm.JSON.parse(json);
};
