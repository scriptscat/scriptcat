const { apply } = Reflect;
export const capturedApply = apply;

// 启动时保存的原型方法，首个参数为 this。
// 页面改写原型上的方法后，能以伪造的返回值左右运行时的行为
const uncurryThis =
  <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R =>
    apply(fn, self, args);

export const { isArray } = Array;

const { bind: functionBind, toString: functionToString } = Function.prototype;
export const bind = <T extends (...args: any[]) => any>(fn: T, thisArg: unknown): T =>
  apply(functionBind, fn, [thisArg]);
/** 函数的源码，不经函数自身可伪造的 toString */
export const sourceOf = uncurryThis(functionToString);

/** value 的原型链上是否有 prototype。不用 instanceof：它会执行页面可改写的 Symbol.hasInstance */
export const isPrototypeOf = uncurryThis(Object.prototype.isPrototypeOf);

export const split: (self: string, separator: string) => string[] = uncurryThis(String.prototype.split as any);
export const slice = uncurryThis(String.prototype.slice);
export const charCodeAt = uncurryThis(String.prototype.charCodeAt);
export const indexOf = uncurryThis(String.prototype.indexOf);
export const startsWith = uncurryThis(String.prototype.startsWith);
