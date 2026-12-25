import LoggerCore from "@App/app/logger/core";
import type Logger from "@App/app/logger/logger";
import { createContext, createProxyContext } from "./create_context";
import type { GMInfoEnv, ScriptFunc } from "./types";
import { compileScript, isContextMenuScript } from "./utils";
import type { Message } from "@Packages/message/types";
import type { ValueUpdateDataEncoded } from "./types";
import { customClone, Native } from "./global";
import { evaluateGMInfo } from "./gm_api/gm_info";
import type { IGM_Base } from "./gm_api/gm_api";
import type { TScriptInfo } from "@App/app/repo/scripts";

// @grant none 的包装代码与脚本都经 with 在 named 上查找变量，不能落到页面可改写的 Object.prototype。
// 改为继承启动时的副本，脚本直接调用 toString()、hasOwnProperty() 等仍可取得结果
const namedPrototype = Object.create(null, Object.getOwnPropertyDescriptors(Object.prototype));

// 执行脚本,控制脚本执行与停止
export default class ExecScript {
  scriptRes: TScriptInfo;

  scriptFunc: ScriptFunc;

  logger: Logger;

  sandboxContext?: IGM_Base & { [key: string]: any };

  named?: { [key: string]: any };

  constructor(
    scriptRes: TScriptInfo,
    options: {
      envPrefix: string;
      message: Message;
      contentMsg: Message;
      code: string | ScriptFunc;
      envInfo: GMInfoEnv;
      globalInjection?: { [key: string]: any }; // 主要是全域API. @grant none 时无效
    }
  ) {
    const { envPrefix, message, contentMsg, code, envInfo, globalInjection } = options;
    this.scriptRes = scriptRes;
    this.logger = LoggerCore.getInstance().logger({
      component: "exec",
      uuid: scriptRes.uuid,
      name: scriptRes.name,
    });
    const GM_info = evaluateGMInfo(envInfo, scriptRes);
    // 构建脚本资源
    if (typeof code === "string") {
      this.scriptFunc = compileScript(code);
    } else {
      this.scriptFunc = code;
    }
    // 不以数组构造 Set：会用到页面可改写的数组迭代器，授权名单会被增减
    const grantSet = new Set<string>();
    const grants = scriptRes.metadata.grant || [];
    for (let i = 0; i < grants.length; i++) grantSet.add(grants[i]);
    if (isContextMenuScript(scriptRes.metadata)) {
      grantSet.add("GM_registerMenuCommand");
      grantSet.delete("none");
    }
    if (grantSet.has("none")) {
      // 不注入任何GM api
      // ScriptCat行为：GM.info 和 GM_info 同时注入
      // 在不改变 Context 的情况下，以 named 传入多个全域变量
      const GM = Object.create(null);
      GM.info = GM_info;
      this.named = Object.assign(Object.create(namedPrototype), { GM, GM_info });
    } else {
      // 构建脚本GM上下文
      this.sandboxContext = createContext(scriptRes, GM_info, envPrefix, message, contentMsg, grantSet);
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
    const sandboxContext = this.sandboxContext;
    this.execContext = sandboxContext ? createProxyContext(sandboxContext) : global; // this.$ 只能执行一次
    const run = Native.apply(this.scriptFunc, this.execContext, [this.named, this.scriptRes.name, Native.apply]);
    return run?.();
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
    GM_info.isIncognito = envInfo.isIncognito;
    GM_info.sandboxMode = envInfo.sandboxMode;
    GM_info.userAgentData = customClone(envInfo.userAgentData);
    GM_info.userLanguage = envInfo.userLanguage;
  }

  stop() {
    this.logger.debug("script stop");
    return true;
  }
}
