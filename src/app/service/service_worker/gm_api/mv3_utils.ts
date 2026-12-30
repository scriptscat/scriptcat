import { isFirefox } from "@App/pkg/utils/utils";
import { scXhrRequests } from "./gm_xhr";
import { INTERNAL_DNR_PRIORITY } from "../dnr_rule_ids";

const bFirefox = isFirefox();

/**
 * Firefox 把 markerID 附在请求 URL 的 fragment 里：fragment 不会发送到服务器，也不影响缓存与 responseURL，
 * 但 webRequest 的 details.url 与 DNR 的 urlFilter 都能看到它，因此每个后台请求都能直接辨认。
 */
const FRAGMENT_MARKER = "~sc-request-marker~";

const markRequestUrl = (url: string, markerID: string) => {
  const u = new URL(url);
  // data: / blob: 不经过 webRequest 与 DNR，不需要标记
  if (u.protocol !== "http:" && u.protocol !== "https:") return url;
  u.hash = `${u.hash}${FRAGMENT_MARKER}${markerID}`;
  return u.href;
};

export const getMarkerID = (url: string) => {
  const i = url.lastIndexOf(FRAGMENT_MARKER);
  return i < 0 ? undefined : url.slice(i + FRAGMENT_MARKER.length);
};

/**
 * 还原脚本可见的 URL。重定向目标没有自己的 fragment 时会继承标记，所以重定向后的 URL 也要还原。
 * 只移除本请求附加的结尾：网址自身也可能含有同样的文字
 */
export const stripRequestMarker = (url: string, markerID: string) => {
  const suffix = `${FRAGMENT_MARKER}${markerID}`;
  if (!url.endsWith(suffix)) return url;
  const original = url.slice(0, -suffix.length);
  // 结尾的 # 只有在它是 fragment 的起始符时才是附加标记带来的，#frag# 的结尾属于网址本身
  return original.indexOf("#") === original.length - 1 ? original.slice(0, -1) : original;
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

export interface GmXhrRequestLinker {
  setup(params: SetupParams): void;
  prepareRequest(details: GMSend.XHRDetails, headers: { [key: string]: string }, markerID: string): void;
  /** 实际发出的 URL；DNR 规则的 urlFilter 必须用同一个 URL */
  requestUrl(url: string, markerID: string): string;
  /** 只匹配该请求及其重定向的 DNR urlFilter；浏览器无法按请求辨认时返回 undefined */
  requestUrlFilter(markerID: string): string | undefined;
}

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
          const markerID = getMarkerID(details.url);
          // 事件可能晚于请求结束才送达：标记已被收尾清理的不再关联，否则留下无人清理的记录
          if (markerID && scXhrRequests.has(markerID)) {
            scXhrRequests.set(details.requestId, markerID);
            scXhrRequests.set(markerID, details.requestId); // 用于清理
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

  prepareRequest(_details: GMSend.XHRDetails, _headers: { [key: string]: string }, markerID: string) {
    scXhrRequests.set(markerID, ""); // 登记为进行中，requestId 由 onBeforeRequest 填入
  }

  requestUrl(url: string, markerID: string) {
    return markerID ? markRequestUrl(url, markerID) : url;
  }

  requestUrlFilter(markerID: string) {
    return `${FRAGMENT_MARKER}${markerID}|`;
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

  requestUrl(url: string, _markerID: string) {
    return url;
  }

  requestUrlFilter(_markerID: string) {
    return undefined;
  }
}

export const gmXhrRequestLinker: GmXhrRequestLinker = bFirefox
  ? new FirefoxWebRequestLinker()
  : new ChromiumHeaderMarkerLinker();
