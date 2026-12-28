import type { TScriptInfo } from "@App/app/repo/scripts";
import { uuidv4 } from "@App/pkg/utils/uuid";
import type { Message } from "@Packages/message/types";
import EventEmitter from "eventemitter3";
import { GMContextApiGet } from "./gm_api/gm_context";
import { getGrantCandidates } from "./gm_api/grant";
import { isEarlyStartScript } from "./utils";
import { ListenerManager } from "./listener_manager";
import type { ResponseStream } from "./gm_api/response_stream";
import { createGMBase, type ValueObserver } from "./gm_api/gm_api";
import { attachNavigateHandler } from "./gm_api/navigation_handle";
import { mountApis } from "./page/script_scope";

/** 脚本运行在另一个环境时，把上下文的变化告知对方 */
type ContextHooks = {
  valueObserver: ValueObserver;
  watchUrlChange: () => void;
  openStream: () => ResponseStream;
  /** 扩展重载等使上下文失效 */
  onInvalidated: () => void;
};

// 构建沙盒上下文
export const createContext = (
  scriptRes: TScriptInfo,
  GMInfo: any,
  envPrefix: string,
  message: Message,
  scriptGrants: Set<string>,
  hooks?: ContextHooks
) => {
  // 按照GMApi构建
  const valueChangeListener = new ListenerManager<GMTypes.ValueChangeListener>();
  const EE = new EventEmitter<string, any>();
  // 如果是preDocumentStart脚本，装载loadScriptPromise
  let loadScriptPromise: Promise<void> | undefined;
  let loadScriptResolve: (() => void) | undefined;
  if (isEarlyStartScript(scriptRes.metadata)) {
    loadScriptPromise = new Promise((resolve) => {
      loadScriptResolve = resolve;
    });
  }
  let invalid = false;
  const GM = Object.create(null);
  GM.info = GMInfo;
  const context = createGMBase({
    prefix: envPrefix,
    message,
    scriptRes,
    valueChangeListener,
    EE,
    runFlag: uuidv4(),
    eventId: 10000,
    GM: GM,
    GM_info: GMInfo,
    window: Object.create(null),
    grantSet: new Set(),
    loadScriptPromise,
    loadScriptResolve,
    valueObserver: hooks?.valueObserver,
    openStream: hooks?.openStream,
    setInvalidContext() {
      if (invalid) return;
      invalid = true;
      hooks?.onInvalidated();
      this.valueChangeListener.clear();
      this.EE.removeAllListeners();
      this.runFlag = `${uuidv4()}(invalid)`; // 更改 uuid 防止 runFlag 相关操作
      // 释放记忆
      this.message = null;
      this.scriptRes = null;
      this.valueChangeListener = null;
      this.EE = null;
    },
    isInvalidContext() {
      return invalid;
    },
  });
  const grantedAPIs: { [key: string]: any } = Object.create(null);
  const __methodInject__ = (grant: string): boolean => {
    const grantSet: Set<string> = context.grantSet;
    const s = GMContextApiGet(grant);
    if (!s) return false; // @grant 的定义未实现，略过 (返回 false 表示 @grant 不存在)
    if (grantSet.has(grant)) return true; // 重复的@grant，略过 (返回 true 表示 @grant 存在)
    grantSet.add(grant);
    for (const { fnKey, api, param } of s) {
      grantedAPIs[fnKey] = api.bind(context);
      param.depend?.forEach(__methodInject__);
    }
    return true;
  };
  scriptGrants.forEach((grant) => getGrantCandidates(grant).forEach(__methodInject__));
  context.grantedAPIs = grantedAPIs;
  mountApis(context, Object.keys(grantedAPIs), (name) => grantedAPIs[name]);
  context.unsafeWindow = window;
  if (scriptGrants.has("window.onurlchange") && context.onurlchange === undefined) {
    context.onurlchange = null;
    if (hooks) hooks.watchUrlChange();
    else attachNavigateHandler(window as any);
  }
  return context;
};
