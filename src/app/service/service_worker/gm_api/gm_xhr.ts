import { type TMessageCommAction } from "@Packages/message/types";
import { isFirefox } from "@App/pkg/utils/utils";
import { DNRHeaderModifierGate } from "./dnr_header_modifier_gate";

export const scXhrRequests = new Map<string, string>(); // 关联SC后台发出的 xhr/fetch 的 requestId
export const redirectedUrls = new Map<string, string>(); // 关联SC后台发出的 xhr/fetch 的 redirectUrl
export const nwErrorResults = new Map<string, string>(); // 关联SC后台发出的 xhr/fetch 的 network error
// 浏览器已报告结束（onCompleted / onErrorOccurred）的请求
export const finishedRequests = new Set<string>();
// 正在等待 webRequest 事件的请求。收到它的事件后调用；脚本已断开时传入 true 放弃等待
export const reportWaiters = new Map<string, (abandoned?: boolean) => void>();
// net::ERR_NAME_NOT_RESOLVED, net::ERR_CONNECTION_REFUSED, net::ERR_ABORTED, net::ERR_FAILED

// 接收 xhr/fetch 的 responseHeaders
export const headersReceivedMap = new Map<
  string,
  { url: string; responseHeaders: chrome.webRequest.HttpHeader[] | undefined | null; statusCode: number | null }
>();
// 浏览器不报告受限网站等的请求，也不报告未能发出的请求，只能靠时限判断
const UNREPORTED_WAIT_LIMIT_MS = 1000;
// 等到时限仍没有报告的网站，不让它的每个请求都等；收到它的事件后移除
export const unreportedOrigins = new Set<string>();

/**
 * webRequest 事件与响应各走各的通道，先后不定，事件晚多久也取决于机器负载，不能用时限判断它会不会来。
 * 但浏览器报告过的请求必然会报告到结束，所以只对还没有报告过的请求计时。
 * @returns 到时限仍没有报告时为 false
 */
const waitForReport = (markerID: string, isReported: () => boolean, isSettled: () => boolean) => {
  if (isSettled()) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (reported: boolean) => {
      clearTimeout(timer);
      reportWaiters.delete(markerID);
      resolve(reported);
    };
    const timer = setTimeout(() => finish(false), UNREPORTED_WAIT_LIMIT_MS);
    const check = (abandoned = false) => {
      if (abandoned || finishedRequests.has(markerID) || isSettled()) finish(true);
      else if (isReported()) clearTimeout(timer);
    };
    reportWaiters.set(markerID, check);
    check();
  });
};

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

// 收到这些状态码后，浏览器可能对同一网址再发一次请求（如 POST 后 303 回到原网址、带账号密码重试）
const RESENT_STATUS = new Set([301, 302, 303, 307, 308, 401, 407]);

export class SWRequestResultParams {
  resultParamFinalUrl: string = "";
  resultParamStatusCode: number = 0;
  resultParamResponseHeader: string = "";

  private headersWaited = false;

  constructor(public markerID: string) {}

  /**
   * Firefox 的 onHeadersReceived 常晚于响应送达，而 Set-Cookie 与 redirect: "manual" 时的 Location 只有它能提供，
   * 所以在第一次回传响应前等它
   * @param status 响应自身的状态码；redirect: "manual" 时响应不提供，传入 undefined
   */
  async waitForHeaders(responseURL: string | undefined, status: number | undefined) {
    if (this.headersWaited || !responseURL || !/^https?:/.test(responseURL)) return;
    this.headersWaited = true;
    const { markerID } = this;
    // 网址相同不代表是最终响应的，还要排除重定向或重试之前的
    const isPrevious = () => {
      const recorded = headersReceivedMap.get(markerID)?.statusCode;
      return !!status && !!recorded && recorded !== status && RESENT_STATUS.has(recorded);
    };
    const { origin } = new URL(responseURL);
    if (isFirefox() && !unreportedOrigins.has(origin)) {
      const reported = await waitForReport(
        markerID,
        // 前一跳报告过，不代表最终网址也会报告。最终网址的请求发出时会清除前一跳的 headers，
        // 仍有记录就说明还只是从重定向得知了网址
        () => redirectedUrls.get(markerID)?.replace(/#.*$/s, "") === responseURL && !headersReceivedMap.has(markerID),
        () => headersReceivedMap.get(markerID)?.url === responseURL && !isPrevious()
      );
      if (!reported) unreportedOrigins.add(origin);
    }
    if (isPrevious()) headersReceivedMap.delete(markerID);
  }

  stopWaiting() {
    reportWaiters.get(this.markerID)?.(true);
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

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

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
      const { markerID } = this.resultParam;
      // Firefox 把被拒绝的重定向当作正常完成，不触发 onErrorOccurred
      const isFailureReported = () =>
        nwErrorResults.has(markerID) || REDIRECT_STATUS.has(headersReceivedMap.get(markerID)?.statusCode ?? 0);
      await waitForReport(markerID, () => !!scXhrRequests.get(markerID), isFailureReported);
      if (isFailureReported()) {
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
