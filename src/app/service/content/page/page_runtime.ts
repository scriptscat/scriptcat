import { captureGlobals } from "./sandbox_window";
import { defineValue } from "../global";
import { capturedApply } from "../native_methods";
import { createFunctionWithArity, RemotePeer } from "@Packages/message/remote_peer";
import { SyncChannel } from "@Packages/message/sync_channel";
import type { TScriptInfo } from "@App/app/repo/scripts";
import type { ScriptFunc } from "../types";
import { exposeExternal } from "./expose_external";
import { createLocalApis, ValueReplica } from "./local_apis";
import { createUrlChangeEvent, type HostMethods, type PageMethods, type PageScriptInit } from "./page_contract";
import { createPageStream, pageValueConverter } from "./page_values";
import { createGrantNoneScope, createSandboxScope, mountApis, runInScope, type ScriptScope } from "./script_scope";

type RunningScript = { info: Record<string, any>; values: ValueReplica };

// 这些函数的参数里，context 原样出现在回调结果中，可以是任何内容，因此留在页面里不传递
const contextApis = Object.assign(Object.create(null), {
  GM_xmlhttpRequest: true,
  "GM.xmlHttpRequest": true,
  GM_download: true,
  "GM.download": true,
});

const pageWindow = window;
const { dispatchEvent } = EventTarget.prototype;

/**
 * inject.js 的全部职责：保管脚本函数，按 content.js 的要求创建沙盒并运行脚本，把 GM 函数的调用转给 content.js。
 *
 * 与网页同环境，防护不易周全，因此 GM 的实现一律放在 content.js，这里只增加不得不在页面里做的事
 */
export class PageRuntime {
  /** 密钥用 # 而不是 private，见 SyncChannel */
  readonly #bridgeKey: string;
  private readonly host: RemotePeer<HostMethods>;
  /** 已收到、尚未运行的脚本函数 */
  private readonly functions = new Map<string, ScriptFunc>();
  private readonly running = new Map<string, RunningScript>();

  constructor(bridgeKey: string) {
    this.#bridgeKey = bridgeKey;
    const register = (key: string, flag: string, scriptFunc: ScriptFunc, earlyScriptInfo?: TScriptInfo) => {
      if (key === this.#bridgeKey) this.register(flag, scriptFunc, earlyScriptInfo);
    };
    const methods: PageMethods = {
      openRegistrar: (name) => defineValue(pageWindow, name, register, false),
      closeRegistrar: (name) => void Reflect.deleteProperty(pageWindow, name),
      run: (flag, init) => this.run(flag, init),
      updateInfo: (uuid, changes) => this.updateInfo(uuid, changes),
      writeValues: (uuid, entries) => this.running.get(uuid)?.values.write(entries),
      dropValues: (uuid) => this.running.get(uuid)?.values.drop(),
      notifyUrlChange: (url) => {
        Reflect.apply(dispatchEvent, pageWindow, [createUrlChangeEvent(url)]);
      },
      exposeExternal,
      createStream: createPageStream,
    };
    this.host = new RemotePeer<HostMethods>(new SyncChannel(bridgeKey, "page"), methods, pageValueConverter);
  }

  start() {
    captureGlobals();
    this.host.invoke("ready", []);
  }

  private register(flag: string, scriptFunc: ScriptFunc, earlyScriptInfo: TScriptInfo | undefined) {
    this.functions.set(flag, scriptFunc);
    this.host.invoke("register", [flag, earlyScriptInfo]);
  }

  private run(flag: string, init: PageScriptInit) {
    const scriptFunc = this.functions.get(flag);
    if (!scriptFunc) return;
    this.functions.delete(flag);
    const { uuid, info, apis, apiLengths } = init;
    const values = new ValueReplica(init.values);
    this.running.set(uuid, { info, values });
    const scope: ScriptScope = apis
      ? createSandboxScope(this.createGMContext(uuid, info, apis, apiLengths ?? {}, values, init.urlChange))
      : createGrantNoneScope(info);
    runInScope(scope, scriptFunc, init.name);
  }

  private createGMContext(
    uuid: string,
    info: unknown,
    apis: string[],
    apiLengths: Record<string, number>,
    values: ValueReplica,
    urlChange: boolean
  ) {
    const context = Object.create(null);
    context.GM = Object.create(null);
    context.GM.info = context.GM_info = info;
    context.unsafeWindow = pageWindow;
    if (urlChange) context.onurlchange = null;
    const callHost = (name: string, args: unknown[]) =>
      this.host.invoke("callApi", [uuid, name, args], contextApis[name] ? "context" : undefined);
    const localApis = createLocalApis(values, callHost);
    const granted = Object.create(null);
    for (let i = 0; i < apis.length; i++) granted[apis[i]] = true;
    mountApis(context, apis, (name) => {
      // 名称的中间一级（如 GM.cookie.set 的 GM）不一定是函数
      if (!granted[name]) return undefined;
      const implementation = localApis[name] || ((...args: unknown[]) => callHost(name, args));
      const api = createFunctionWithArity(
        (self, args) => capturedApply(implementation, self, args),
        apiLengths[name]
      );
      defineValue(api, "name", `bound ${name}`, false);
      return api;
    });
    return context;
  }

  private updateInfo(uuid: string, changes: Record<string, unknown>) {
    const info = this.running.get(uuid)?.info;
    if (!info) return;
    const names = Object.keys(changes);
    for (let i = 0; i < names.length; i++) defineValue(info, names[i], changes[names[i]]);
  }
}
