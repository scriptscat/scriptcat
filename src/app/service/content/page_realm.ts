/**
 * inject.js 里网页看得到的一切对象所用的类型：交给脚本的、作为公开事件派发的。
 *
 * 不能用全局的同名类型，它们来自干净环境：脚本里的 instanceof 不成立，网页还能经实例的 constructor 进入干净环境，
 * 改写 inject.js 自己依赖的内置对象
 */
export type PageRealm = Pick<
  typeof globalThis,
  "Promise" | "Error" | "Event" | "MouseEvent" | "KeyboardEvent" | "AbortController" | "ReadableStream" | "Response"
> & {
  JSON: Pick<JSON, "parse">;
  /** 干净环境的 console 随 iframe 移除而失效 */
  console: Pick<Console, "log" | "error">;
  Object: { prototype: object };
  /** 操作脚本正在读取的流，只能用页面的方法：取自已移除的 iframe 的，不会通知等待中的读取 */
  ReadableStreamDefaultController: {
    prototype: Pick<ReadableStreamDefaultController, "enqueue" | "close" | "error">;
  };
  /** inject.js 创建的沙盒登记在此，见 guardCallStack；其他环境没有 */
  sandboxes?: WeakMap<object, true>;
};

declare const PageRealm: PageRealm | undefined;

/** 只可用来构造或调用这里列出的方法：原型与网页共用，要调用其他方法，须取自全局的同名类型。其他环境里就是自己的全局对象 */
export const pageRealm: PageRealm = typeof PageRealm === "undefined" ? globalThis : PageRealm;
