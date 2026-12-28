import LoggerCore from "@App/app/logger/core";
import type Logger from "@App/app/logger/logger";
import { captureGlobals } from "./page/sandbox_window";
import { createContext } from "./create_context";
import type { GMInfoEnv, ScriptFunc } from "./types";
import { compileScript, resolveGrants } from "./utils";
import { createGrantNoneScope, createSandboxScope, runInScope, type ScriptScope } from "./page/script_scope";
import type { Message } from "@Packages/message/types";
import type { ValueUpdateDataEncoded } from "./types";
import { customClone } from "./global";
import { evaluateGMInfo } from "./gm_api/gm_info";
import type { IGM_Base } from "./gm_api/gm_api";
import type { TScriptInfo } from "@App/app/repo/scripts";

export type ExecScriptOptions = {
  envPrefix: string;
  message: Message;
  code: string | ScriptFunc;
  envInfo: GMInfoEnv;
  globalInjection?: { [key: string]: any }; // 主要是全域API. @grant none 时无效
};

/** 运行中的脚本，脚本本身可以在另一个环境 */
export interface RunningScript {
  readonly scriptRes: TScriptInfo;
  readonly exec: () => unknown;
  emitEvent(event: string, eventId: string, data: any): void;
  valueUpdate(data: ValueUpdateDataEncoded): void;
  valueSnapshot(value: Record<string, unknown>): void;
  /** 早期启动的脚本先于环境信息到达而运行，在此补上 */
  updateEarlyScriptGMInfo(envInfo: GMInfoEnv): void;
}

/** 环境信息中可在脚本运行后更正的部分 */
export const envGMInfo = (envInfo: GMInfoEnv) => ({
  isIncognito: envInfo.isIncognito,
  sandboxMode: envInfo.sandboxMode,
  userAgentData: customClone(envInfo.userAgentData),
  userLanguage: envInfo.userLanguage,
});

// 执行脚本,控制脚本执行与停止
export default class ExecScript implements RunningScript {
  scriptRes: TScriptInfo;

  scriptFunc: ScriptFunc;

  logger: Logger;

  sandboxContext?: IGM_Base & { [key: string]: any };

  named?: { [key: string]: any };

  private readonly grantNoneScope?: ScriptScope;

  constructor(scriptRes: TScriptInfo, options: ExecScriptOptions) {
    const { envPrefix, message, code, envInfo, globalInjection } = options;
    this.scriptRes = scriptRes;
    this.logger = LoggerCore.getInstance().logger({
      component: "exec",
      uuid: scriptRes.uuid,
      name: scriptRes.name,
    });
    captureGlobals();
    const GM_info = evaluateGMInfo(envInfo, scriptRes);
    // 构建脚本资源
    if (typeof code === "string") {
      this.scriptFunc = compileScript(code);
    } else {
      this.scriptFunc = code;
    }
    const grantSet = resolveGrants(scriptRes.metadata);
    if (!grantSet) {
      // 不注入任何GM api
      // ScriptCat行为：GM.info 和 GM_info 同时注入
      // 在不改变 Context 的情况下，以 named 传入多个全域变量
      this.grantNoneScope = createGrantNoneScope(GM_info);
      this.named = this.grantNoneScope.named;
    } else {
      // 构建脚本GM上下文
      this.sandboxContext = createContext(scriptRes, GM_info, envPrefix, message, grantSet);
      if (globalInjection) {
        Object.assign(this.sandboxContext, globalInjection);
      }
    }
  }

  emitEvent(event: string, eventId: string, data: any) {
    this.logger.debug("emit event", { event, eventId, data });
    this.sandboxContext?.emitEvent(event, eventId, data);
  }

  valueUpdate(data: ValueUpdateDataEncoded) {
    this.sandboxContext?.valueUpdate(data);
  }

  valueSnapshot(value: Record<string, unknown>) {
    this.sandboxContext?.valueSnapshot(value);
  }

  execContext: any;

  /**
   * @see {@link compileScriptCode}
   * @returns
   */
  public readonly exec = () => {
    this.logger.debug("script start");
    // 沙盒里的 this.$ 只能用一次，因此每次执行都新建
    const scope = this.grantNoneScope ?? createSandboxScope(this.sandboxContext);
    this.execContext = scope.context;
    return runInScope(scope, this.scriptFunc, this.scriptRes.name);
  };

  // 早期启动的脚本，处理GM API
  updateEarlyScriptGMInfo(envInfo: GMInfoEnv) {
    let GM_info;
    if (this.sandboxContext) {
      // 触发loadScriptResolve
      this.sandboxContext["loadScriptResolve"]?.();
      GM_info = this.execContext["GM_info"];
    } else {
      GM_info = this.named?.GM_info;
    }
    Object.assign(GM_info, envGMInfo(envInfo));
  }

  stop() {
    this.logger.debug("script stop");
    return true;
  }
}
