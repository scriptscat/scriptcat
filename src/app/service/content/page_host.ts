import type { Message } from "@Packages/message/types";
import { RemotePeer } from "@Packages/message/remote_peer";
import { SyncChannel } from "@Packages/message/sync_channel";
import { createExternalApi } from "./external";
import { watchUrlChange } from "./gm_api/navigation_handle";
import { hostValueConverter } from "./host_values";
import type { HostMethods, PageMethods } from "./page/page_contract";
import { PageScript, type ScriptPage } from "./page_script";
import { ScriptExecutor, type ScriptFactory } from "./script_executor";
import type { PageEnvInfo } from "./types";
import type { ScriptRegistrar } from "./page_launcher";

/**
 * content.js 里负责页面环境的部分：为 inject.js 里的脚本提供 GM 的实现，并决定脚本何时运行。
 *
 * inject.js 与网页同环境，它的请求只能登记脚本，以及以本文档正在运行的脚本的身份调用其已声明权限的 GM 函数
 */
export class PageHost implements ScriptPage {
  readonly executor: ScriptExecutor;
  private readonly peer: RemotePeer<PageMethods>;
  private watchingUrl = false;
  private isReady = false;

  /**
   * @param bridgeKey MAIN 环境的密钥
   * @param msg 与 scripting.js 通信，页面脚本与本环境的脚本各用一条
   * @param onReady inject.js 就绪时调用，返回 false 表示它启动时的环境不可信
   */
  constructor(
    bridgeKey: string,
    msg: Message,
    initEnvInfo: PageEnvInfo,
    onReady: (registrar: ScriptRegistrar) => boolean
  ) {
    this.executor = new ScriptExecutor(msg, "raw");
    const methods: HostMethods = {
      ready: () => {
        this.isReady ||= onReady({
          open: (name) => this.invoke("openRegistrar", [name]),
          close: (name) => this.invoke("closeRegistrar", [name]),
        });
        this.assertReady();
        const external = createExternalApi(msg);
        if (external) this.invoke("exposeExternal", [external]);
      },
      register: (flag, earlyScriptInfo) => {
        this.assertReady();
        const createScript: ScriptFactory = (res, options) => new PageScript(res, options, this);
        this.executor.register(flag, createScript, initEnvInfo, earlyScriptInfo);
      },
      callApi: (uuid, name, args) => {
        this.assertReady();
        const script = this.executor.execScriptMap.get(uuid) as PageScript | undefined;
        if (!script) throw new Error("script is not running in this context");
        return script.callApi(name, args);
      },
    };
    this.peer = new RemotePeer<PageMethods>(new SyncChannel(bridgeKey, "host"), methods, hostValueConverter);
  }

  /** 页面环境的运行时没有可靠地启动过时，持有密钥的可能是网页 */
  private assertReady() {
    if (!this.isReady) throw new Error("ScriptCat: the page runtime is not started");
  }

  invoke<Name extends keyof PageMethods>(name: Name, args: Parameters<PageMethods[Name]>) {
    return this.peer.invoke(name, args);
  }

  watchUrlChange() {
    const win = window as unknown as Parameters<typeof watchUrlChange>[0];
    if (this.watchingUrl || !win.navigation) return;
    this.watchingUrl = true;
    watchUrlChange(win, (url) => this.invoke("notifyUrlChange", [url]));
  }
}
