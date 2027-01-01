import { type TMessageCommAction } from "@Packages/message/types";
import { isFirefox } from "@App/pkg/utils/utils";
import { DNRHeaderModifierGate } from "./dnr_header_modifier_gate";

export const scXhrRequests = new Map<string, string>(); // 关联SC后台发出的 xhr/fetch 的 requestId
export const redirectedUrls = new Map<string, string>(); // 关联SC后台发出的 xhr/fetch 的 redirectUrl
export const nwErrorResults = new Map<string, string>(); // 关联SC后台发出的 xhr/fetch 的 network error
export const nwErrorResultPromises = new Map<string, any>();
// net::ERR_NAME_NOT_RESOLVED, net::ERR_CONNECTION_REFUSED, net::ERR_ABORTED, net::ERR_FAILED

// 接收 xhr/fetch 的 responseHeaders
export const headersReceivedMap = new Map<
  string,
  { url: string; responseHeaders: chrome.webRequest.HttpHeader[] | undefined | null; statusCode: number | null }
>();
// 正在等待 onHeadersReceived 的请求，更新 headersReceivedMap 后调用
export const headersReceivedWaiters = new Map<string, () => void>();
// 实测通常晚几毫秒到几十毫秒，机器繁忙时可达数百毫秒；只有不触发事件的网址会等满
const HEADERS_WAIT_LIMIT_MS = 500;
// 特殊方式处理：以 DNR Rule per request 方式处理 header 修改 (e.g. cookie, unsafeHeader)
export const headerModifierMap = new Map<
  string,
  {
    rule: chrome.declarativeNetRequest.Rule;
    redirectNotManual: boolean;
    /** 释放 dnrHeaderModifierGate 的占位，必须在规则从浏览器移除后调用；可重复调用 */
    release: () => void;
    /** 重定向时替换规则的进行中操作；移除规则前要等它完成，否则替换会把规则重新加回来 */
    ruleUpdate: Promise<void>;
  }
>();
export const dnrHeaderModifierGate = new DNRHeaderModifierGate();

export class SWRequestResultParams {
  resultParamFinalUrl: string = "";
  resultParamStatusCode: number = 0;
  resultParamResponseHeader: string = "";

  private headersWaited = false;

  constructor(public markerID: string) {}

  /**
   * Firefox 的 onHeadersReceived 常晚于响应送达，而 Set-Cookie 与 redirect: "manual" 时的 Location 只有它能提供，
   * 所以在第一次回传响应前等它。受限网站等不会触发事件，等待须有上限
   */
  async waitForHeaders(responseURL: string | undefined) {
    if (this.headersWaited || !isFirefox() || !responseURL || !/^https?:/.test(responseURL)) return;
    this.headersWaited = true;
    const isReceived = () => headersReceivedMap.get(this.markerID)?.url === responseURL;
    if (isReceived()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, HEADERS_WAIT_LIMIT_MS);
      headersReceivedWaiters.set(this.markerID, () => {
        if (!isReceived()) return;
        clearTimeout(timer);
        resolve();
      });
    });
    headersReceivedWaiters.delete(this.markerID);
  }

  get statusCode() {
    const responsed = headersReceivedMap.get(this.markerID);
    if (responsed && typeof responsed.statusCode === "number") {
      this.resultParamStatusCode = responsed.statusCode;
      responsed.statusCode = null; // 设为 null 避免重复处理
    }
    return this.resultParamStatusCode;
  }

  get responseHeaders() {
    const responsed = headersReceivedMap.get(this.markerID);
    const responseHeaders = responsed?.responseHeaders;
    if (responseHeaders) {
      let out = "";
      let separator = "";
      for (const h of responseHeaders) {
        // TM兼容: 使用 \r\n 及不包含空白
        out += `${separator}${h.name}:${h.value}`;
        separator = "\r\n";
      }
      this.resultParamResponseHeader = out;
      responsed.responseHeaders = null; // 设为 null 避免重复处理
    }
    return this.resultParamResponseHeader;
  }

  get finalUrl() {
    const markerID = this.markerID;
    if (!markerID) {
      console.error("[gm_xhr.ts] SWRequestResultParams::finalUrl", "no markerID");
    }
    this.resultParamFinalUrl = redirectedUrls.get(markerID) || "";
    return this.resultParamFinalUrl;
  }
}

export interface GMXhrStrategy {
  fixMsg(
    msg: TMessageCommAction<{
      finalUrl: any;
      responseHeaders: any;
      readyState: 0 | 1 | 2 | 3 | 4;
      status: number;
      statusText: string;
      useFetch: boolean;
      eventType: string;
      ok: boolean;
      contentType: string;
      error: string | undefined;
    }>
  ): Promise<void>;
}

// fetch策略
export class GMXhrFetchStrategy implements GMXhrStrategy {
  protected requestUrl: string = "";

  public isRedirectError: boolean;

  constructor(
    protected details: GMSend.XHRDetails,
    protected resultParam: SWRequestResultParams
  ) {
    this.requestUrl = details.url;
    this.isRedirectError = details.redirect === "error";
  }

  async fixMsg(msg: TMessageCommAction) {
    // 修正 statusCode 在 接收responseHeader 后会变化的问题 (例如 401 -> 200)
    if (msg.data?.status && this.resultParam.statusCode > 0 && this.resultParam.statusCode !== msg.data?.status) {
      this.resultParam.resultParamStatusCode = msg.data.status;
    }
    if (msg.data?.status === 301) {
      // 兼容TM - redirect: manual 显示原网址
      redirectedUrls.delete(this.resultParam.markerID);
      this.resultParam.resultParamFinalUrl = this.requestUrl;
      msg.data.finalUrl = this.requestUrl;
    } else if (msg.action === "onerror" && this.isRedirectError && msg.data) {
      let nwErr = nwErrorResults.get(this.resultParam.markerID);
      if (!nwErr) {
        // 等 Network Error 捕捉
        await Promise.race([
          new Promise((resolve) => {
            nwErrorResultPromises.set(this.resultParam.markerID, resolve);
          }),
          new Promise((r) => setTimeout(r, 800)),
        ]);
        nwErrorResultPromises.delete(this.resultParam.markerID);
        nwErr = nwErrorResults.get(this.resultParam.markerID);
      }
      if (nwErr) {
        msg.data.status = 408;
        msg.data.statusText = "";
        msg.data.responseHeaders = "";
      }
    }
  }
}

export class GMXhrXhrStrategy implements GMXhrStrategy {
  constructor(protected resultParam: SWRequestResultParams) {}

  async fixMsg(msg: TMessageCommAction) {
    // 修正 statusCode 在 接收responseHeader 后会变化的问题 (例如 401 -> 200)
    if (msg.data?.status && this.resultParam.statusCode > 0 && this.resultParam.statusCode !== msg.data?.status) {
      this.resultParam.resultParamStatusCode = this.resultParam.statusCode;
    }
  }
}
