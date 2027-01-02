import { defineValue } from "../global";
import { split } from "../native_methods";
import { pageRealm } from "../page_realm";
import type { ScriptFunc } from "../types";
import { createProxyContext } from "./sandbox_window";

// @grant none 的包装代码与脚本都经 with 在 named 上查找变量，不能落到页面可改写的 Object.prototype。
// 改为继承启动时的副本，脚本直接调用 toString()、hasOwnProperty() 等仍可取得结果
const namedPrototype = Object.create(null, Object.getOwnPropertyDescriptors(pageRealm.Object.prototype));

export type ScriptScope = {
  /** 脚本的 this 与全局对象 */
  context: any;
  /** @grant none 时以变量形式提供的内容，此时 context 为页面的 window */
  named: { [key: string]: any } | undefined;
};

/** 把名称形如 GM_cookie、GM.cookie.set、window.close 的函数逐级挂到 context 上 */
export const mountApis = (context: any, names: string[], getApi: (name: string) => unknown) => {
  for (let n = 0; n < names.length; n++) {
    const path = split(names[n], ".");
    let parent = context;
    let name = "";
    for (let i = 0; i < path.length; i++) {
      const part = path[i];
      name += `${i ? "." : ""}${part}`;
      // 上一级可能是 GM 函数（如 GM_cookie.set），直接赋值会触发页面在 Object.prototype 上设的访问器
      if (!Object.hasOwn(parent, part)) defineValue(parent, part, getApi(name) || Object.create(null));
      parent = parent[part];
    }
  }
};

/** 按 GM 上下文创建沙盒；@grant none 的脚本不用沙盒，只提供 GM_info 与 GM.info */
export const createGrantNoneScope = (GMInfo: unknown): ScriptScope => {
  const GM = Object.create(null);
  GM.info = GMInfo;
  const named = Object.create(namedPrototype);
  defineValue(named, "GM", GM);
  defineValue(named, "GM_info", GMInfo);
  return { context: globalThis, named };
};

export const createSandboxScope = (gmContext: unknown): ScriptScope => ({
  context: createProxyContext(gmContext),
  named: undefined,
});

/** 执行 compileScriptCode 得到的脚本函数，各步见该处 */
export const startScript = (scriptFunc: ScriptFunc, { context, named }: ScriptScope): any => {
  const body = Reflect.apply(scriptFunc, context, [named])?.();
  if (typeof body !== "function") return body;
  const run: () => unknown = Reflect.apply(body, context, []);
  return run();
};

const reportFailure = (scriptName: string, e: any) => {
  const message: unknown = e?.message;
  if (message && typeof message === "string" && e.stack) {
    pageRealm.console.error(`ERROR: Execution of script '${scriptName}' failed! ${message}`);
    pageRealm.console.log(e.stack);
  } else {
    pageRealm.console.error(e);
  }
};

export const runInScope = (scope: ScriptScope, scriptFunc: ScriptFunc, scriptName: string): any => {
  try {
    return startScript(scriptFunc, scope);
  } catch (e) {
    reportFailure(scriptName, e);
  }
};
