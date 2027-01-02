import type { TScriptInfo } from "@App/app/repo/scripts";
import { createContext } from "./create_context";
import { envGMInfo, type ExecScriptOptions, type RunningScript } from "./exec_script";
import { evaluateGMInfo } from "./gm_api/gm_info";
import type { ResponseStream } from "./gm_api/response_stream";
import type { PageMethods, PageScriptInit, StoredValue, ValueEntry } from "./page/page_contract";
import type { GMInfoEnv, ValueUpdateDataEncoded } from "./types";
import { resolveGrants } from "./utils";

/** 脚本所在的页面环境 */
export interface ScriptPage {
  invoke<Name extends keyof PageMethods>(name: Name, args: Parameters<PageMethods[Name]>): unknown;
  /** 页面网址变化时通知脚本 */
  watchUrlChange(): void;
}

const toStoredValue = (value: unknown): StoredValue => {
  if (value === undefined) return undefined;
  return typeof value === "object" && value !== null ? [true, JSON.stringify(value)] : [false, value];
};

/**
 * 运行在页面环境的脚本。
 *
 * 页面里只有脚本函数、沙盒和 GM 函数的外壳；GM 的实现、脚本信息与通信都在本环境，网页碰不到
 */
export class PageScript implements RunningScript {
  private readonly info: PageScriptInit["info"];
  /** @grant none 时没有 GM 上下文 */
  private readonly context?: ReturnType<typeof createContext>;
  /** 写入后尚未送到页面的存储值 */
  private unsentValues: ValueEntry[] = [];
  /** 页面里是否有本脚本的存储值副本 */
  private started = false;

  constructor(
    readonly scriptRes: TScriptInfo,
    options: Omit<ExecScriptOptions, "code">,
    private readonly page: ScriptPage
  ) {
    this.info = evaluateGMInfo(options.envInfo, scriptRes);
    const grants = resolveGrants(scriptRes.metadata);
    if (!grants) return;
    const { envPrefix, message } = options;
    this.context = createContext(scriptRes, this.info, envPrefix, message, grants, {
      valueObserver: {
        onWrite: (key, value) => {
          // 启动时会带上当时的全部值
          if (this.started) this.unsentValues.push([key, toStoredValue(value)]);
        },
        flush: () => this.flushValues(),
      },
      watchUrlChange: () => page.watchUrlChange(),
      openStream: () => page.invoke("createStream", []) as ResponseStream,
      onInvalidated: () => {
        if (this.started) page.invoke("dropValues", [scriptRes.uuid]);
      },
    });
  }

  readonly exec = () => {
    const { uuid, name, flag, metadata, value } = this.scriptRes;
    // 运行期间就可能写值，不能等返回后才标记
    this.started = true;
    const init: PageScriptInit = {
      uuid,
      name,
      info: this.info,
      apis: this.context ? Object.keys(this.context.grantedAPIs) : null,
      apiLengths: this.context
        ? Object.fromEntries(Object.entries(this.context.grantedAPIs).map(([name, api]) => [name, api.length]))
        : null,
      values: Object.entries(value).map(([key, item]) => [key, toStoredValue(item)]),
      urlChange: !!metadata.grant?.includes("window.onurlchange"),
    };
    this.page.invoke("run", [flag, init]);
  };

  /** 执行脚本调用的 GM 函数，只限其已声明权限的 */
  callApi(name: string, args: unknown[]): unknown {
    const apis = this.context?.grantedAPIs;
    if (!apis || !Object.hasOwn(apis, name)) throw new Error(`${name} is not granted`);
    try {
      return apis[name](...args);
    } finally {
      this.flushValues();
    }
  }

  emitEvent(event: string, eventId: string, data: any) {
    this.context?.emitEvent(event, eventId, data);
  }

  valueUpdate(data: ValueUpdateDataEncoded) {
    this.context?.valueUpdate(data);
    this.flushValues();
  }

  valueSnapshot(value: Record<string, unknown>) {
    this.context?.valueSnapshot(value);
    this.flushValues();
  }

  updateEarlyScriptGMInfo(envInfo: GMInfoEnv) {
    this.context?.["loadScriptResolve"]?.();
    if (this.started) this.page.invoke("updateInfo", [this.scriptRes.uuid, envGMInfo(envInfo)]);
  }

  private flushValues() {
    if (!this.unsentValues.length) return;
    const entries = this.unsentValues;
    this.unsentValues = [];
    this.page.invoke("writeValues", [this.scriptRes.uuid, entries]);
  }
}
