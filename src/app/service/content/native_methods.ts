const { apply } = Reflect;

// 启动时保存的原型方法，首个参数为 this。本文件不依赖 DOM，Service Worker 也会用到。
// 页面改写原型上的方法后，能以伪造的返回值左右运行时的行为
const uncurryThis =
  <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R =>
    apply(fn, self, args);

const { prototype: string } = String;
export const split: (self: string, separator: string) => string[] = uncurryThis(string.split as any);
export const slice = uncurryThis(string.slice);
export const startsWith = uncurryThis(string.startsWith);
export const toLowerCase = uncurryThis(string.toLowerCase);
export const toUpperCase = uncurryThis(string.toUpperCase);

/** 相当于 promise.then(onFulfilled, onRejected) */
export const promiseThen: <T, R1 = T, R2 = never>(
  promise: Promise<T>,
  onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
  onRejected?: ((reason: any) => R2 | PromiseLike<R2>) | null
) => Promise<R1 | R2> = uncurryThis(Promise.prototype.then as any);
