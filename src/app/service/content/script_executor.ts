import type { Message } from "@Packages/message/types";
import { getStorageName } from "@App/pkg/utils/utils";
import type { EmitEventRequest } from "../service_worker/types";
import ExecScript, { type ExecScriptOptions, type RunningScript } from "./exec_script";
import type { GMInfoEnv, PageEnvInfo, ScriptFunc, ValueSnapshot, ValueUpdateDataEncoded } from "./types";
import { addStyleSheet, isScriptletUnwrap, scheduleScriptExec } from "./utils";
import type { TScriptInfo } from "@App/app/repo/scripts";
import { SCRIPT_REGISTRAR } from "../service_worker/runtime.consts";
import { dispatchNotice } from "@Packages/message/common";
import { isUrlExcluded } from "@App/pkg/utils/match";
import { customClone } from "./global";
import { decodeRValue } from "@App/pkg/utils/message_value";

/** is Firefox browser? */
//@ts-ignore
const bFirefox = typeof mozInnerScreenX === "number";
/** is Firefox browser and running in isolated environment? */
const bFirefoxIsolatedScript =
  //@ts-ignore
  bFirefox && typeof wrappedJSObject !== "undefined" && Object.hasOwn(window, "wrappedJSObject");
/** is Firefox browser and running in isolated userscript API environment? */
const isFFContent =
  //@ts-ignore
  bFirefoxIsolatedScript && typeof browser === "object" && typeof browser?.runtime?.sendMessage === "function";

/** Required for Firefox */
const localizeObject = isFFContent
  ? <T = object>(script: T): T => customClone(script)
  : <T = object>(script: T): T => script;

/** 创建可运行的脚本。脚本函数在哪个环境、如何执行，由登记的一方决定 */
export type ScriptFactory = (scriptRes: TScriptInfo, options: Omit<ExecScriptOptions, "code">) => RunningScript;

export const initEnvInfo: PageEnvInfo = {
  /** userAgentData - 从全局变量获取 */
  userAgentData: typeof UserAgentData === "object" ? UserAgentData : {},
  /** isIncognito - 启动时询问 scripting.js（见 queryIncognito），未得到应答时由 updateEarlyScriptGMInfo 更正 */
  /** 使用者可透过 「 await navigator.storage.persisted() 」来判断，但ScriptCat不会主动执行此代码来判断 */
  isIncognito: false,
  /** userLanguage - 页面环境未到达前未知，由 updateEarlyScriptGMInfo 补上 */
  userLanguage: "",
};

// 脚本的数据不继承 Object.prototype：否则 GM_getValue("toString") 等读取没有的键时，会得到原型上的同名成员
const detachStores = ({ value, resource, metadata }: TScriptInfo) => {
  for (const store of [value, resource, metadata]) if (store) Object.setPrototypeOf(store, null);
};

/** 脚本函数就在本环境，直接执行 */
export const runLocally =
  (scriptFunc: ScriptFunc): ScriptFactory =>
  (scriptRes, options) =>
    new ExecScript(scriptRes, { ...options, code: scriptFunc });

const applyRequireCss = ({ metadata, requireCssResource, resource }: TScriptInfo) => {
  const names = metadata?.["require-css"];
  const resources = requireCssResource ?? resource;
  if (!names || !resources) return;
  for (const name of names) {
    const css = resources[name];
    if (css) addStyleSheet(css.content);
  }
};

/** 在本环境的 window 上开放供注册代码调用的入口，并通知先于此处执行的注册代码 */
export function openEntry(name: string, value: unknown, notice: string) {
  // 同名属性可能已存在，未写明的特性会沿用原值，因此全部写明
  Object.defineProperty(window, name, { value, writable: false, configurable: false, enumerable: false });
  dispatchNotice(notice);
}

// 脚本执行器：把登记的脚本与 pageLoad 名单对上，按 @run-at 执行，并转发事件与值更新
export class ScriptExecutor {
  execScriptMap: Map<string, RunningScript> = new Map();
  // 脚本登记与 pageLoad 名单的到达顺序不定，先到的一方在此等待
  private readonly registeredScripts = new Map<string, ScriptFactory>();
  private readonly pendingScripts = new Map<string, { script: TScriptInfo; envInfo: PageEnvInfo }>();

  /** @param sandboxMode 本执行器的脚本所在环境，见 GM_info.sandboxMode */
  constructor(
    private readonly msg: Message,
    private readonly sandboxMode: GMInfoEnv["sandboxMode"]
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
      for (const [key, encoded] of data.entries) {
        const value = decodeRValue(encoded);
        if (value === undefined) delete script.value[key];
        else script.value[key] = value;
      }
    });
  }

  valueSnapshot({ uuid, value }: ValueSnapshot) {
    this.execScriptMap.get(uuid)?.valueSnapshot(value);
  }

  startScripts(scripts: TScriptInfo[], envInfo: PageEnvInfo) {
    // 监听脚本加载
    for (const script of scripts) {
      detachStores(script);
      const flag = script.flag;
      // 名单每个文档只到达一次，此前执行的只有早期脚本
      const earlyExec = this.execScriptMap.get(script.uuid);
      if (earlyExec) {
        earlyExec.updateEarlyScriptGMInfo({ ...envInfo, sandboxMode: this.sandboxMode });
        continue;
      }
      if (isScriptletUnwrap(script.metadata)) {
        // 脚本本体由浏览器直接执行，不经登记入口，此处只应用 @require-css
        applyRequireCss(script);
        continue;
      }
      const createScript = this.registeredScripts.get(flag);
      if (createScript) {
        this.registeredScripts.delete(flag);
        this.execScriptEntry(script, createScript, envInfo);
      } else {
        this.pendingScripts.set(flag, { script, envInfo });
      }
    }
  }

  // 开放脚本登记入口。同环境的其他脚本能看到入口，但没有密钥时调用无效
  listenScripts(bridgeKey: string, envInfo: PageEnvInfo, notice: string) {
    const register = (key: string, flag: string, scriptFunc: ScriptFunc, earlyScriptInfo?: TScriptInfo) => {
      if (key !== bridgeKey) return;
      this.register(flag, runLocally(scriptFunc), envInfo, earlyScriptInfo);
    };
    openEntry(SCRIPT_REGISTRAR, register, notice);
  }

  /** 登记脚本。附带脚本信息的早期脚本立即执行，其余等 pageLoad 名单 */
  register(flag: string, createScript: ScriptFactory, envInfo: PageEnvInfo, earlyScriptInfo?: TScriptInfo) {
    if (earlyScriptInfo) {
      this.execEarlyScript(createScript, earlyScriptInfo, envInfo);
      return;
    }
    const pending = this.pendingScripts.get(flag);
    if (pending) {
      this.pendingScripts.delete(flag);
      this.execScriptEntry(pending.script, createScript, pending.envInfo);
    } else {
      this.registeredScripts.set(flag, createScript);
    }
  }

  private execEarlyScript(createScript: ScriptFactory, scriptInfo: TScriptInfo, envInfo: PageEnvInfo) {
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
    this.execScriptEntry(scriptInfo, createScript, envInfo);
  }

  execScriptEntry(script: TScriptInfo, createScript: ScriptFactory, envInfo: PageEnvInfo) {
    const scriptLoadInfo = localizeObject(script);
    detachStores(scriptLoadInfo); // 复制得到的对象又有了原型

    const execScript = createScript(scriptLoadInfo, {
      envPrefix: "scripting",
      message: this.msg,
      envInfo: localizeObject({ ...envInfo, sandboxMode: this.sandboxMode }),
    });
    this.execScriptMap.set(scriptLoadInfo.uuid, execScript);
    applyRequireCss(scriptLoadInfo);
    scheduleScriptExec(scriptLoadInfo.metadata || {}, execScript.exec);
  }
}
