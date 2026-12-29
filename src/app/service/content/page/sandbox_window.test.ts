import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import type { ScriptLoadInfo } from "@App/app/service/service_worker/types";
import type ExecScriptClass from "../exec_script";
import type { ExecScriptOptions } from "../exec_script";
import type * as LoggerModule from "@App/app/logger/core";
import type * as ExecutorModule from "../script_executor";

describe("沙盒所需的 window 描述符", () => {
  let copies: () => number;
  let run: (grant: string, code: string) => unknown;

  // 各用例都要从尚未复制的状态开始，因此重新载入模块
  beforeEach(async () => {
    vi.resetModules();
    const describeAll = vi.spyOn(Object, "getOwnPropertyDescriptors");
    copies = () => describeAll.mock.calls.filter(([target]) => target === globalThis).length;
    const { default: LoggerCore, EmptyWriter } = await vi.importActual<typeof LoggerModule>("@App/app/logger/core");
    new LoggerCore({ writer: new EmptyWriter(), labels: {} });
    const { default: ExecScript } = await vi.importActual<{ default: typeof ExecScriptClass }>("../exec_script");
    const { initEnvInfo } = await vi.importActual<typeof ExecutorModule>("../script_executor");
    run = (grant, code) => {
      const script = { uuid: grant, name: grant, metadata: { grant: [grant] }, value: {}, resource: {} };
      const scriptFunc = new Function(`return () => { ${code} }`) as ExecScriptOptions["code"];
      const envInfo = { ...initEnvInfo, sandboxMode: "raw" };
      const options = { envPrefix: "scripting", message: {} as Message, code: scriptFunc, envInfo };
      return new ExecScript(script as unknown as ScriptLoadInfo, options as ExecScriptOptions).exec();
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, "leftByScript");
  });

  it("没有脚本执行时不复制，多个脚本共用一份", () => {
    expect(copies()).toBe(0);
    run("GM_log", "");
    const copiesForFirst = copies();
    run("GM_getValue", "");
    expect(copiesForFirst).toBeGreaterThan(0);
    expect(copies()).toBe(copiesForFirst);
  });

  it("先执行的 @grant none 脚本写到 window 上的变量，不会带进其他脚本的沙盒", () => {
    run("none", "window.leftByScript = 1;");
    expect(run("GM_log", "return Object.hasOwn(this, 'leftByScript');")).toBe(false);
  });
});
