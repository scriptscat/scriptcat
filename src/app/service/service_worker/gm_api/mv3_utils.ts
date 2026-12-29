import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import { isFirefox } from "@App/pkg/utils/utils";
import { type FetchXHR } from "@App/pkg/utils/xhr/fetch_xhr";
import { scXhrRequests } from "./gm_xhr";
import { INTERNAL_DNR_PRIORITY } from "../dnr_rule_ids";

const bFirefox = isFirefox();
type TbgMarkerMapEntry = {
  markerID: string;
  reqId?: string;
  r?: any;
  url: string;
  sentAt: number;
  resolvePromise: (r: any) => void;
};
const bgMarkerMap = new Map<string, TbgMarkerMapEntry>();

/**
 * Firefox 投递 onBeforeRequest 与请求结束没有先后保证：事件常在 loadend 之后才到（实测最晚约 250ms）。
 * 未关联就结束的请求释放队列后，它迟到的事件可能与同 URL 的下一请求混淆，只能靠事件触发时刻 timeStamp 区分。
 * timeStamp 与扩展侧 Date.now() 之间有 1ms 的取整误差，所以释放前先隔开几毫秒，使两个请求的时刻不重叠。
 */
const UNLINKED_RELEASE_GAP_MS = 5;
const EVENT_TIME_TOLERANCE_MS = 1;
/** 已收到 http(s) 响应的请求，事件通常已在途中，继续等它；只有事件始终不来（如没有站点访问权限）才会等满 */
const LATE_EVENT_WAIT_MS = 1000;
export const normalizeBackgroundRequestUrl = (url: string) => {
  const u = new URL(url);
  // input "https://user:passwd@httpbingo.org/basic-auth/user/passwd?q=1&r=2"
  // output "https://httpbingo.org/basic-auth/user/passwd?q=1&r=2"
  return `${u.origin}${u.pathname}${u.search}`;
};

/**
 * DNR 的 urlFilter 默认按子串匹配，`https://a.test/x` 也会命中 `https://a.test/x?page=2`。
 * 用 `|` 锚定首尾只匹配这一个 URL；URL 中间的 `|` 在 urlFilter 语法里是锚点，改用通配 `*` 匹配。
 * Chrome 的 DNR 按含用户信息与 fragment 的完整 URL 匹配，所以用规范化的 href，而不是 normalizeBackgroundRequestUrl。
 */
export const exactUrlFilter = (url: string) => `|${new URL(url).href.replaceAll("|", "*")}|`;

export type IWebRequestDetails = {
  /** The value 0 indicates that the request happens in the main frame; a positive value indicates the ID of a subframe in which the request happens. If the document of a (sub-)frame is loaded (`type` is `main_frame` or `sub_frame`), `frameId` indicates the ID of this frame, not the ID of the outer frame. Frame IDs are unique within a tab. */
  frameId: number;
  /** Standard HTTP method. */
  method: string;
  /** ID of frame that wraps the frame which sent the request. Set to -1 if no parent frame exists. */
  parentFrameId: number;
  /** The ID of the request. Request IDs are unique within a browser session. As a result, they could be used to relate different events of the same request. */
  requestId: string;
  /** The ID of the tab in which the request takes place. Set to -1 if the request isn't related to a tab. */
  tabId: number;
  /** The time when this signal is triggered, in milliseconds since the epoch. */
  timeStamp: number;
  /** How the requested resource will be used. */
  type: `${chrome.declarativeNetRequest.ResourceType}`;
  url: string;
  /** [Chrome 63+] The origin where the request was initiated. This does not change through redirects. If this is an opaque origin, the string 'null' will be used. */
  initiator?: string; // chrome MV3
  /** [Firefox 54+] URL of the document in which the resource will be loaded. */
  documentUrl?: string; // firefox MV3
  /** [Firefox 48+] URL of the resource which triggered the request. */
  originUrl?: string; // firefox MV3
};

/** Minimum Requirements: Chrome 63+ or Firefox 54+ */
export const isRequestInitiatorOriginMatched = (request: IWebRequestDetails, targetOrigin: string) => {
  let url: string | undefined;
  try {
    if (typeof request.initiator === "string") {
      url = request.initiator;
    } else if (typeof request.documentUrl === "string" && typeof request.originUrl === "string") {
      url = request.originUrl;
    }
    if (url && url.length > 8 && targetOrigin && targetOrigin.length > 8) {
      // avoid "null"; requires something like "abc://def"
      return url.startsWith(targetOrigin);
    }
  } catch (e) {
    console.error(e);
  }
  return false;
};

type SetupParams = {
  cleanupOnAPIError: (requestId: string) => void;
};

type SendContext = {
  markerID: string;
  url: string;
};

export interface GmXhrRequestLinker {
  setup(params: SetupParams): void;
  prepareRequest(details: GMSend.XHRDetails, headers: { [key: string]: string }, markerID: string): void;
  send(
    baseXHR: FetchXHR | XMLHttpRequest,
    data: XMLHttpRequestBodyInit | null | undefined,
    context: SendContext
  ): Promise<any> | any;
}

const removeMarkerEntry = (o: TbgMarkerMapEntry) => {
  bgMarkerMap.delete(o.url);
  bgMarkerMap.delete(o.markerID);
};

const resolver = (o: TbgMarkerMapEntry) => {
  const resolvePromise = o.resolvePromise;
  const result = o.r;
  removeMarkerEntry(o);
  scXhrRequests.set(o.reqId!, o.markerID);
  scXhrRequests.set(o.markerID, o.reqId!);
  o.r = null;
  resolvePromise(result);
};

export class FirefoxWebRequestLinker implements GmXhrRequestLinker {
  private readonly currentOrigin: string = new URL(chrome.runtime.getURL("/")).origin;
  setup({ cleanupOnAPIError }: SetupParams) {
    chrome.webRequest.onBeforeRequest.addListener(
      (details) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onBeforeRequest:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (details.tabId === -1 && isRequestInitiatorOriginMatched(details, this.currentOrigin)) {
          const wURL = normalizeBackgroundRequestUrl(details.url);
          const o = bgMarkerMap.get(wURL);
          if (o && details.timeStamp >= o.sentAt - EVENT_TIME_TOLERANCE_MS) {
            o.reqId = details.requestId;
            resolver(o);
          } else if (scXhrRequests.has(details.requestId)) {
            // redirection to new url
          } else if (o) {
            // 早于本次发送的事件，属于同 URL 的前一个已结束的请求
          } else {
            // 已结束请求的迟到事件，或扩展自身（非 GM xhr）发出的请求
            console.debug(`onBeforeRequest: No marker ID record for ${wURL}`);
          }
        }
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
        tabId: chrome.tabs.TAB_ID_NONE, // 只限于后台 service_worker / offscreen
      }
    );
  }

  prepareRequest(_details: GMSend.XHRDetails, _headers: { [key: string]: string }, _markerID: string) {
    // Firefox links background requests through webRequest requestId capture.
  }

  async send(
    baseXHR: FetchXHR | XMLHttpRequest,
    data: XMLHttpRequestBodyInit | null | undefined,
    { markerID, url }: SendContext
  ) {
    // Send data (if any)
    if (!markerID) return baseXHR.send(data);
    const fn = (resolve: any, reject: any) => {
      const wURL = normalizeBackgroundRequestUrl(url);
      const o: TbgMarkerMapEntry = {
        url: wURL,
        markerID,
        sentAt: Date.now(),
        resolvePromise: resolve,
      };
      bgMarkerMap.set(markerID, o);
      bgMarkerMap.set(wURL, o);
      const isPending = () => bgMarkerMap.get(markerID) === o;
      const fail = (e: unknown) => {
        if (isPending()) removeMarkerEntry(o);
        reject(e);
      };
      // 被封锁的端口、无效的 method 等请求不会触发 onBeforeRequest，以请求结束作为释放队列的信号。
      // 不能用 send() 的完成代替：FetchXHR 在收到响应头时就完成，此时 onBeforeRequest 可能还没送达
      const target: { onloadend: ((evt: any) => void) | null } = baseXHR;
      const onloadend = target.onloadend;
      target.onloadend = (evt) => {
        if (isPending()) {
          const isResponded = baseXHR.status > 0 && /^https?:$/.test(new URL(url).protocol);
          setTimeout(
            () => {
              if (!isPending()) return;
              removeMarkerEntry(o);
              resolve(o.r);
            },
            isResponded ? LATE_EVENT_WAIT_MS : UNLINKED_RELEASE_GAP_MS
          );
        }
        onloadend?.(evt);
      };
      try {
        // Send data (if any)
        const sending = baseXHR.send(data);
        o.r = sending;
        sending?.catch(fail);
      } catch (e) {
        fail(e);
      }
    };
    return await stackAsyncTask("bg_gm_xhr_queue", () => new Promise(fn));
  }
}

export class ChromiumHeaderMarkerLinker implements GmXhrRequestLinker {
  setup(_params: SetupParams) {
    const ruleId = 999;
    const rule = {
      id: ruleId,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          {
            header: "x-sc-request-marker",
            operation: "remove",
          },
        ] satisfies chrome.declarativeNetRequest.ModifyHeaderInfo[],
      },
      priority: INTERNAL_DNR_PRIORITY,
      condition: {
        resourceTypes: ["xmlhttprequest"],
        tabIds: [chrome.tabs.TAB_ID_NONE], // 只限于后台 service_worker / offscreen
      },
    } as chrome.declarativeNetRequest.Rule;
    chrome.declarativeNetRequest.updateSessionRules(
      {
        removeRuleIds: [ruleId],
        addRules: [rule],
      },
      () => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.declarativeNetRequest.updateSessionRules:", lastError);
        }
      }
    );
  }

  prepareRequest(_details: GMSend.XHRDetails, headers: { [key: string]: string }, markerID: string) {
    // HTTP/1.1 and HTTP/2
    // https://www.rfc-editor.org/rfc/rfc7540#section-8.1.2
    // https://datatracker.ietf.org/doc/html/rfc6648
    // All header names in HTTP/2 are lower case, and CF will convert if needed.
    // All headers comparisons in HTTP/1.1 should be case insensitive.
    headers["x-sc-request-marker"] = `${markerID}`;
  }

  send(baseXHR: FetchXHR | XMLHttpRequest, data: XMLHttpRequestBodyInit | null | undefined, _context?: SendContext) {
    return baseXHR.send(data);
  }
}

export const gmXhrRequestLinker: GmXhrRequestLinker = bFirefox
  ? new FirefoxWebRequestLinker()
  : new ChromiumHeaderMarkerLinker();
