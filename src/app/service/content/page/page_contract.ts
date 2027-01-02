import type { TScriptInfo } from "@App/app/repo/scripts";
import type { evaluateGMInfo } from "../gm_api/gm_info";
import { defineValue } from "../global";
import { pageRealm } from "../page_realm";
import type { Opaque } from "@Packages/message/remote_peer";
import type { ResponseStream } from "../gm_api/response_stream";

/** 存储值在页面里的形式：对象为 JSON 文本，读取时才解析；undefined 表示没有该值 */
export type StoredValue = [isJson: boolean, data: unknown] | undefined;

export type ValueEntry = [key: string, value: StoredValue];

export type PageScriptInit = {
  uuid: string;
  name: string;
  info: ReturnType<typeof evaluateGMInfo>;
  /** 脚本可用的 GM 函数名；@grant none 时为 null */
  apis: string[] | null;
  /** 对应 content.js GM 方法的 Function.length，页面包装器需保持对外可观察的签名 */
  apiLengths: Record<string, number> | null;
  values: ValueEntry[];
  /** 是否声明了 @grant window.onurlchange */
  urlChange: boolean;
};

/** content.js 提供给 inject.js 的方法 */
export type HostMethods = {
  /** inject.js 已就绪 */
  ready(): void;
  /** 页面环境收到了脚本函数；早期启动的脚本随附脚本信息，不等 pageLoad 名单 */
  register(flag: string, earlyScriptInfo: TScriptInfo | undefined): void;
  callApi(uuid: string, name: string, args: unknown[]): unknown;
};

/** inject.js 提供给 content.js 的方法 */
export type PageMethods = {
  /**
   * 在页面的 window 上以 name 开放脚本的登记入口，取用后即收回。常驻的入口能被网页用来探测脚本猫，
   * 名称固定的还能被抢先占用
   */
  openRegistrar(name: string): void;
  closeRegistrar(name: string): void;
  run(flag: string, init: PageScriptInit): void;
  updateInfo(uuid: string, changes: Partial<PageScriptInit["info"]>): void;
  writeValues(uuid: string, entries: ValueEntry[]): void;
  /** 上下文已失效，不再提供存储值 */
  dropValues(uuid: string): void;
  notifyUrlChange(url: string): void;
  exposeExternal(scriptcat: App.ExternalScriptCat): void;
  /**
   * 创建 GM_xmlhttpRequest 的响应流，由 content.js 写入。流须属于页面，且各回调里的 response 须是同一个，
   * 因此由页面创建并保管；Firefox 的 content.js 也无法用自己的选项对象创建流
   */
  createStream(): { stream: Opaque } & Pick<ResponseStream, "send">;
};

export type UrlChangeEvent = Event & { readonly url: string };

/** window.onurlchange 的事件，两侧各自在本环境创建 */
export const createUrlChangeEvent = (url: string): UrlChangeEvent => {
  const event = new pageRealm.Event("urlchange");
  defineValue(event, "url", url);
  return event as UrlChangeEvent;
};
