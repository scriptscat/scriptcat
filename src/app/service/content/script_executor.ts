import type { Message } from "@Packages/message/types";
import { getStorageName } from "@App/pkg/utils/utils";
import type { EmitEventRequest } from "../service_worker/types";
import ExecScript from "./exec_script";
import type { GMInfoEnv, ScriptFunc, ValueSnapshot, ValueUpdateDataEncoded } from "./types";
import { addStyleSheet, isScriptletUnwrap, scheduleScriptExec } from "./utils";
import type { ScriptLoadInfo, TScriptInfo } from "@App/app/repo/scripts";
import { DefinedFlags, SCRIPT_REGISTRAR } from "../service_worker/runtime.consts";
import { pageDispatchEvent } from "@Packages/message/common";
import { isUrlExcluded } from "@App/pkg/utils/match";
import { localizeObject } from "./global";
import { decodeRValue } from "@App/pkg/utils/message_value";

export type ExecScriptEntry = {
  scriptLoadInfo: TScriptInfo;
  scriptFlag: string;
  envInfo: GMInfoEnv;
  scriptFunc: any;
};

export const initEnvInfo: GMInfoEnv = {
  /** userAgentData - 从全局变量获取 */
  userAgentData: typeof UserAgentData === "object" ? UserAgentData : {},
  /** sandboxMode - 预留字段，当前固定为 raw */
  sandboxMode: "raw",
  /** isIncognito - 启动时询问 scripting.js（见 queryIncognito），未得到应答时由 updateEarlyScriptGMInfo 更正 */
  /** 使用者可透过 「 await navigator.storage.persisted() 」来判断，但ScriptCat不会主动执行此代码来判断 */
  isIncognito: false,
  /** userLanguage - 页面环境未到达前未知，由 updateEarlyScriptGMInfo 补上 */
  userLanguage: "",
} satisfies GMInfoEnv;

// 脚本的数据不继承 Object.prototype：否则读取没有的键时，会得到页面定义的同名属性
const detachStores = ({ value, resource, metadata }: TScriptInfo) => {
  const stores = [value, resource, metadata];
  for (let i = 0; i < stores.length; i++) if (stores[i]) Object.setPrototypeOf(stores[i], null);
};

// 脚本执行器
export class ScriptExecutor {
  earlyScriptFlag: Set<string> = new Set();
  execScriptMap: Map<string, ExecScript> = new Map();
  // 脚本登记与 pageLoad 名单的到达顺序不定，先到的一方在此等待
  private readonly registeredScripts = new Map<string, ScriptFunc>();
  private readonly pendingScripts = new Map<string, { script: TScriptInfo; run: (scriptFunc: ScriptFunc) => void }>();

  constructor(
    private msg: Message,
    private contentMsg: Message // 用于 content <-> content/inject 通讯
  ) {}

  emitEvent(data: EmitEventRequest) {
    // 转发给脚本
    const exec = this.execScriptMap.get(data.uuid);
    if (exec) {
      exec.emitEvent(data.event, data.eventId, data.data);
    }
  }

  valueUpdate(data: ValueUpdateDataEncoded) {
    // runtime/valueUpdate
    const { uuid, storageName } = data;
    // 不用 for...of：页面可改写 Map 迭代器的 next 取得脚本执行实例
    this.execScriptMap.forEach((val) => {
      if (val.scriptRes.uuid === uuid || getStorageName(val.scriptRes) === storageName) {
        val.valueUpdate(data);
      }
    });
    if (!data.valueUpdated) return;
    // 已收到 pageLoad、代码还没登记的脚本（run-at document-end/idle 要等到对应时机）：
    // 更新直接写进它们的初始值，否则脚本启动时读到的是 pageLoad 时的旧值
    this.pendingScripts.forEach(({ script }) => {
      if (script.uuid !== uuid && getStorageName(script) !== storageName) return;
      for (let i = 0; i < data.entries.length; i++) {
        const key = data.entries[i][0];
        const value = decodeRValue(data.entries[i][1]);
        if (value === undefined) delete script.value[key];
        else script.value[key] = value;
      }
    });
  }

  valueSnapshot({ uuid, value }: ValueSnapshot) {
    this.execScriptMap.get(uuid)?.valueSnapshot(value);
  }

  startScripts(scripts: TScriptInfo[], envInfo: GMInfoEnv) {
    const loadExec = (script: TScriptInfo, scriptFunc: ScriptFunc) => {
      this.execScriptEntry({
        scriptLoadInfo: script,
        scriptFlag: script.flag,
        scriptFunc,
        envInfo: envInfo,
      });
    };
    // 监听脚本加载。不用数组方法：页面可改写它们，取得脚本信息与其保存的全部值
    for (let i = 0; i < scripts.length; i++) {
      const script = scripts[i];
      detachStores(script);
      const flag = script.flag;
      // 如果是EarlyScriptFlag，处理沙盒环境
      const earlyExec = this.earlyScriptFlag.has(flag) && this.execScriptMap.get(script.uuid);
      if (earlyExec) {
        earlyExec.updateEarlyScriptGMInfo(envInfo);
        continue;
      }
      if (isScriptletUnwrap(script.metadata)) {
        // 脚本本体由浏览器直接执行，不经登记入口，此处只应用 @require-css
        loadExec(script, () => {});
        continue;
      }
      const scriptFunc = this.registeredScripts.get(flag);
      if (scriptFunc) {
        this.registeredScripts.delete(flag);
        loadExec(script, scriptFunc);
      } else {
        this.pendingScripts.set(flag, { script, run: (scriptFunc) => loadExec(script, scriptFunc) });
      }
    }
  }

  // 开放脚本登记入口。页面能看到入口，但没有密钥时调用无效
  listenScripts(bridgeKey: string, envInfo: GMInfoEnv) {
    const register = (key: string, flag: string, scriptFunc: ScriptFunc, earlyScriptInfo?: ScriptLoadInfo) => {
      if (key !== bridgeKey) return;
      if (earlyScriptInfo) {
        this.execEarlyScript(flag, scriptFunc, earlyScriptInfo, envInfo);
        return;
      }
      const pending = this.pendingScripts.get(flag);
      if (pending) {
        this.pendingScripts.delete(flag);
        pending.run(scriptFunc);
      } else {
        this.registeredScripts.set(flag, scriptFunc);
      }
    };
    // 同名属性可能已存在，未写明的特性会沿用原值，因此全部写明
    Object.defineProperty(window, SCRIPT_REGISTRAR, {
      value: register,
      writable: false,
      configurable: false,
      enumerable: false,
    });
    // 通知先于此处执行的早期脚本
    pageDispatchEvent(new CustomEvent(`${bridgeKey}${DefinedFlags.envLoadComplete}`));
  }

  private execEarlyScript(flag: string, scriptFunc: ScriptFunc, scriptInfo: ScriptLoadInfo, envInfo: GMInfoEnv) {
    // 检查是否有 urlPattern，有则执行匹配再决定是否略过注入
    if (scriptInfo.scriptUrlPatterns) {
      // 以 REGEX 情况为例
      //   "@include /REGEX/" 的情况下，MV3 UserScripts API 基础匹配范围扩大，会比实际需要的广阔，然后在 earlyScript 把不符合 REGEX 的除去
      //   (All @include = false -> 除去)
      //   注：如果 @include 混合了 regex 跟 一般的，即使 regex 的 @include 不匹对当前网址，但匹对了一般 @include 也视为有效
      //       相反如果 @include 混合了 regex 跟 一般的，regex 的 @include 匹对了即可
      //   "@exclude /REGEX/" 的情况下，MV3 UserScripts API 基础匹配范围不会扩大，然后在 earlyScript 把符合 REGEX 的匹配除去
      //   (Any @exclude = true -> 除去)
      // 注：如果一早已被除排，根本不会被 MV3 UserScripts API 注入。所以只考虑排除「多余的匹配」。（略过注入）
      try {
        if (isUrlExcluded(window.location.href, scriptInfo.scriptUrlPatterns)) {
          // 「多余的匹配」-> 略过注入
          return;
        }
      } catch (e) {
        console.warn("Unexpected match error", e);
      }
    }
    detachStores(scriptInfo);
    this.execScriptEntry({ scriptLoadInfo: scriptInfo, scriptFunc, scriptFlag: flag, envInfo });
    this.earlyScriptFlag.add(flag);
  }

  execScriptEntry(scriptEntry: ExecScriptEntry) {
    const { scriptFunc } = scriptEntry;
    const envInfo = localizeObject(scriptEntry.envInfo);
    const scriptLoadInfo = localizeObject(scriptEntry.scriptLoadInfo);

    const execScript = new ExecScript(scriptLoadInfo, {
      envPrefix: "scripting",
      message: this.msg,
      contentMsg: this.contentMsg,
      code: scriptFunc,
      envInfo,
      globalInjection: undefined, // 写明该键，否则读取时会落到页面可设访问器的 Object.prototype
    });
    this.execScriptMap.set(scriptLoadInfo.uuid, execScript);
    const metadata = scriptLoadInfo.metadata || {};
    const resource = scriptLoadInfo.requireCssResource ?? scriptLoadInfo.resource;
    // 注入css
    if (metadata["require-css"] && resource) {
      const requireCss = metadata["require-css"];
      for (let i = 0; i < requireCss.length; i++) {
        const res = resource[requireCss[i]];
        if (res) {
          addStyleSheet(res.content);
        }
      }
    }
    scheduleScriptExec(metadata, execScript.exec);
  }
}
