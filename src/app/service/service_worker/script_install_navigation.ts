import { matchScriptInstallUrl, scriptInstallUrlRules } from "@App/pkg/utils/script_install_url";
import {
  INSTALL_ALLOW_RULE_ID_MAX,
  INSTALL_ALLOW_RULE_ID_MIN,
  INSTALL_REDIRECT_RULE_ID_MIN,
  INTERNAL_DNR_PRIORITY,
} from "./dnr_rule_ids";

// 超过这个时间还没提交的记录视为这次导航已经结束
const PENDING_TTL_MS = 60_000;

const LANDING_PATH = "/src/install_landing.html";

// 只有浏览器会当成文本显示或下载的响应才改到落地页；其余类型（图片、JSON 等）说明这个地址并不是脚本
const SCRIPT_CONTENT_TYPES = [
  "text/javascript*",
  "application/javascript*",
  "application/x-javascript*",
  "text/html*",
  "text/plain*",
  "application/octet-stream*",
  "application/force-download*",
  "text/markdown*",
];

type PendingInstall = {
  scriptUrl: string;
  /** 标签页当前正在加载的地址；被改到落地页或被其他扩展重定向走后置空 */
  loadingUrl?: string;
  /** 被其他扩展重定向去的地址（例如 Tampermonkey 的中间页） */
  redirectedTo?: string;
  time: number;
  opened: Promise<boolean>;
};

const withoutHash = (url: string) => url.split("#")[0];

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const logSessionRulesError = () => {
  if (chrome.runtime.lastError) {
    console.error(
      "chrome.runtime.lastError in chrome.declarativeNetRequest.updateSessionRules:",
      chrome.runtime.lastError
    );
  }
};

/**
 * 网页上的脚本链接：在新标签页打开脚本猫的安装页，原标签页不露出脚本源码。
 *
 * - DNR 把原标签页就地改到一个空白落地页，落地页一提交就退回原网页，浏览器不会显示或下载脚本。
 *   规则带响应头条件，在所有扩展的请求阶段规则之后才裁决：Tampermonkey 在请求阶段重定向到它的中间页时由它接手，
 *   Violentmonkey 随后把落地页换成它的确认页也无妨——安装页始终由观察到的这次导航在新标签页打开，不和谁抢原标签页。
 * - 规则没拦下、浏览器自己显示了脚本时（例如服务器重定向到看不出是脚本的地址），等安装页打开后再退回。
 *
 * @param handlers.open 打开安装页，返回是否成功（地址不是有效脚本时为 false）
 * @param handlers.openInvalid 原标签页已改到落地页而地址不是有效脚本时，打开显示错误的安装页
 * @param options.responseStage 浏览器是否支持 DNR 响应头条件（Chrome 128+）；不支持时退回请求阶段规则
 */
export function listenScriptInstallNavigation(
  handlers: {
    open: (scriptUrl: string, openerTabId: number) => Promise<boolean>;
    openInvalid: (scriptUrl: string, openerTabId: number) => Promise<unknown>;
  },
  options: { skill: boolean; responseStage: boolean }
) {
  const landingUrl = chrome.runtime.getURL(LANDING_PATH);
  const isLanding = (url: string) => withoutHash(url).startsWith(landingUrl);
  const pending = new Map<number, PendingInstall>();

  const rules = scriptInstallUrlRules(options).map(
    (rule, idx): chrome.declarativeNetRequest.Rule => ({
      id: INSTALL_REDIRECT_RULE_ID_MIN + idx,
      priority: INTERNAL_DNR_PRIORITY,
      action: {
        type: "redirect" as chrome.declarativeNetRequest.RuleActionType,
        redirect: { extensionPath: LANDING_PATH },
      },
      condition: {
        regexFilter: rule.pattern,
        isUrlFilterCaseSensitive: false,
        requestDomains: rule.domains,
        excludedRequestDomains: rule.excludedDomains,
        resourceTypes: ["main_frame" as chrome.declarativeNetRequest.ResourceType],
        requestMethods: ["get" as chrome.declarativeNetRequest.RequestMethod],
        excludedTabIds: [chrome.tabs.TAB_ID_NONE],
        ...(options.responseStage
          ? { responseHeaders: [{ header: "Content-Type", values: SCRIPT_CONTENT_TYPES }] }
          : {}),
      },
    })
  );
  chrome.declarativeNetRequest.updateSessionRules(
    { removeRuleIds: rules.map((rule) => rule.id), addRules: rules },
    logSessionRulesError
  );

  // 确认不是脚本的地址 → 放行规则 ID。本次会话不再把它改到落地页：其他脚本管理器发现无效后会把标签页导回原地址显示原文，
  // 用户再次打开时也该看到原文，而不是又被退回、再弹一次错误
  const allowedUrls = new Map<string, number>();
  const stopRedirecting = (url: string) => {
    if (allowedUrls.has(url)) return false;
    let id = INSTALL_ALLOW_RULE_ID_MIN + allowedUrls.size;
    if (id > INSTALL_ALLOW_RULE_ID_MAX) {
      // 满了就复用最早那条
      const [oldestUrl, oldestId] = allowedUrls.entries().next().value!;
      allowedUrls.delete(oldestUrl);
      id = oldestId;
    }
    allowedUrls.set(url, id);
    chrome.declarativeNetRequest.updateSessionRules(
      {
        removeRuleIds: [id],
        addRules: [
          {
            id,
            // 高于改到落地页的规则；请求阶段的放行同样使响应阶段的重定向失效
            priority: INTERNAL_DNR_PRIORITY + 1,
            action: { type: "allow" as chrome.declarativeNetRequest.RuleActionType },
            condition: {
              regexFilter: `^${escapeRegExp(url)}$`,
              resourceTypes: ["main_frame" as chrome.declarativeNetRequest.ResourceType],
            },
          },
        ],
      },
      logSessionRulesError
    );
    return true;
  };

  const prune = (now: number) => {
    for (const [tabId, entry] of pending) {
      if (now - entry.time > PENDING_TTL_MS) pending.delete(tabId);
    }
  };

  // 离开前再确认一次：标签页仍停在这个页面才退，期间被别的扩展或用户带走就不动
  const leave = async (tabId: number, url: string) => {
    // 标签页已被关闭时 get 会失败，同样不需要再处理
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab?.url || withoutHash(tab.url) !== withoutHash(url)) return;
    try {
      await chrome.tabs.goBack(tabId);
    } catch {
      // 没有可退的网页：这个标签页是专为打开脚本链接而新开的
      await chrome.tabs.remove(tabId);
    }
  };

  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.webRequest.onBeforeRequest:", lastError);
        return undefined;
      }
      if (details.method !== "GET" || details.tabId < 0) return undefined;
      const entry = pending.get(details.tabId);
      // 同一次导航的重定向续请求
      if (entry && entry.loadingUrl === details.url) return undefined;
      const scriptUrl = matchScriptInstallUrl(details.url, options);
      if (!scriptUrl) return undefined;
      const now = Date.now();
      prune(now);
      pending.set(details.tabId, {
        scriptUrl,
        loadingUrl: details.url,
        time: now,
        opened: handlers.open(scriptUrl, details.tabId),
      });
      return undefined;
    },
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] }
  );

  chrome.webRequest.onBeforeRedirect.addListener(
    (details) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.webRequest.onBeforeRedirect:", lastError);
        return;
      }
      const entry = pending.get(details.tabId);
      if (!entry || entry.loadingUrl !== details.url) return;
      if (isLanding(details.redirectUrl)) {
        entry.loadingUrl = undefined;
        // 原标签页什么也不会显示，地址无效时得另外告诉用户
        const { scriptUrl } = entry;
        const requestUrl = details.url;
        entry.opened
          .then((ok) =>
            ok || !stopRedirecting(requestUrl) ? undefined : handlers.openInvalid(scriptUrl, details.tabId)
          )
          .catch((e) => console.error("open invalid install page failed", e));
        return;
      }
      // 服务器的重定向（带 ip）或 HSTS 之类仍指向脚本的内部重定向：标签页还在加载这个脚本，继续跟随；
      // 其余的内部重定向来自其他扩展（Tampermonkey 的 DNR 重定向到它的中间页），原标签页交给对方
      const followed = !!details.ip || !!matchScriptInstallUrl(details.redirectUrl, options);
      entry.loadingUrl = followed ? details.redirectUrl : undefined;
      if (!followed) entry.redirectedTo = details.redirectUrl;
    },
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] }
  );

  chrome.webNavigation.onCommitted.addListener((details) => {
    const lastError = chrome.runtime.lastError;
    if (lastError) {
      console.error("chrome.runtime.lastError in chrome.webNavigation.onCommitted:", lastError);
      return;
    }
    if (details.frameId !== 0) return;
    const { tabId, url } = details;
    // 落地页没有内容，任何时候提交（包括前进回来）都立即离开，不等安装页
    if (isLanding(url)) {
      pending.delete(tabId);
      leave(tabId, url).catch((e) => console.error("leave install landing page failed", e));
      return;
    }
    const entry = pending.get(tabId);
    if (!entry) return;
    pending.delete(tabId);
    if (!entry.loadingUrl || withoutHash(url) !== withoutHash(entry.loadingUrl)) return;
    entry.opened
      .then((ok) => (ok ? leave(tabId, url) : undefined))
      .catch((e) => console.error("leave script page failed", e));
  });

  return {
    /** 这个地址是否就是本标签页的脚本导航被其他扩展重定向去的页面：是则安装页已经打开过 */
    isRedirectedFromScript(tabId: number, url: string) {
      return pending.get(tabId)?.redirectedTo === url;
    },
  };
}
