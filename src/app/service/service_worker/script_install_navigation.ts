import { matchScriptInstallUrl, scriptInstallUrlRules } from "@App/pkg/utils/script_install_url";
import { INSTALL_REDIRECT_RULE_ID_MIN, INTERNAL_DNR_PRIORITY, buildInstallGuardRules } from "./dnr_rule_ids";

// 超过这个时间还没提交的记录视为这次导航已经结束
const PENDING_TTL_MS = 60_000;

// 只有浏览器会当成文本显示或下载的响应才重定向；其余类型（图片、JSON 等）交给浏览器，由观察兜底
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
  /** 标签页当前正在加载的地址；被重定向到安装页或其他扩展的页面后置空 */
  loadingUrl?: string;
  /** 被其他扩展重定向去的地址（例如 Tampermonkey 的中间页） */
  redirectedTo?: string;
  time: number;
};

const withoutHash = (url: string) => url.split("#")[0];

const isExtensionPage = (url: string) => url.startsWith("chrome-extension://") || url.startsWith("moz-extension://");

/** 是否为其他脚本管理器替 scriptUrl 打开的中间页（`…#url=<脚本地址>`） */
const isInstallEntryOf = (url: string, scriptUrl: string) => {
  const idx = url.indexOf("#url=");
  return idx !== -1 && withoutHash(url.slice(idx + 5)) === withoutHash(scriptUrl);
};

/**
 * 网页上的脚本链接：原标签页能拿到就地显示安装页，拿不到时在新标签页打开，不和其他脚本管理器抢。
 *
 * - DNR 把脚本链接就地重定向到 `install.html?url=`，安装页自己取脚本、显示错误。规则带响应头条件，
 *   在所有扩展的请求阶段规则之后才裁决，Tampermonkey 在请求阶段重定向到它的中间页时由它接手。
 * - 原标签页落到别处时在新标签页打开：被其他扩展重定向走；脚本或就地打开的安装页紧接着被其他扩展的页面换走
 *   （Violentmonkey 用 tabs.update 换成它的确认页，安装页这时可能还没提交）；规则没拦下、浏览器自己显示了
 *   脚本（打开后再退回原网页）。
 *
 * @param open 在新标签页打开安装页，返回是否成功（地址不是有效脚本时为 false）
 * @param options.responseStage 浏览器是否支持 DNR 响应头条件（Chrome 128+）；不支持时退回请求阶段规则
 */
export function listenScriptInstallNavigation(
  open: (scriptUrl: string, openerTabId: number) => Promise<boolean>,
  options: { skill: boolean; responseStage: boolean }
) {
  // 网页能导航到的只有动态地址（清单的 use_dynamic_url），重定向须用它；页面打开后，标签页的地址仍是固定的
  const redirectTarget = chrome.runtime.getURL("/src/install.html");
  const ownPrefix = chrome.runtime.getURL("/");
  const installPageUrl = `${ownPrefix}src/install.html`;
  const pending = new Map<number, PendingInstall>();
  // 标签页的下一次提交若是其他扩展的页面，说明脚本被对方接手，要补开安装页。记录的是就地显示着安装页的
  // 标签页，以及脚本没加载出来就回到网页的标签页（后者限时，免得把用户之后的操作当成接手）
  const awaitingTakeover = new Map<number, { scriptUrl: string; expiresAt: number }>();

  const conditions = scriptInstallUrlRules(options).map(
    (rule): chrome.declarativeNetRequest.RuleCondition => ({
      regexFilter: rule.pattern,
      isUrlFilterCaseSensitive: false,
      requestDomains: rule.domains,
      excludedRequestDomains: rule.excludedDomains,
      resourceTypes: ["main_frame" as chrome.declarativeNetRequest.ResourceType],
      requestMethods: ["get" as chrome.declarativeNetRequest.RequestMethod],
      excludedTabIds: [chrome.tabs.TAB_ID_NONE],
    })
  );
  // 守卫要留在请求阶段，才能在用户的 block 短路请求之前放行，所以按不带响应头条件的原条件生成
  const guardRules = buildInstallGuardRules(conditions);
  const redirectRules = conditions.map(
    (condition, idx): chrome.declarativeNetRequest.Rule => ({
      id: INSTALL_REDIRECT_RULE_ID_MIN + idx,
      priority: INTERNAL_DNR_PRIORITY,
      action: {
        type: "redirect" as chrome.declarativeNetRequest.RuleActionType,
        redirect: { regexSubstitution: `${redirectTarget}?url=\\1` },
      },
      condition: options.responseStage
        ? { ...condition, responseHeaders: [{ header: "Content-Type", values: SCRIPT_CONTENT_TYPES }] }
        : condition,
    })
  );
  const rules = [...redirectRules, ...guardRules];
  chrome.declarativeNetRequest.updateSessionRules(
    { removeRuleIds: rules.map((rule) => rule.id), addRules: rules },
    () => {
      if (chrome.runtime.lastError) {
        console.error(
          "chrome.runtime.lastError in chrome.declarativeNetRequest.updateSessionRules:",
          chrome.runtime.lastError
        );
      }
    }
  );

  const prune = (now: number) => {
    for (const [tabId, entry] of pending) {
      if (now - entry.time > PENDING_TTL_MS) pending.delete(tabId);
    }
  };

  const openInNewTab = (scriptUrl: string, tabId: number) =>
    open(scriptUrl, tabId).catch((e) => {
      console.error("open install page failed", e);
      return false;
    });

  // 离开前再确认一次：标签页仍停在脚本本身才退，期间被别的扩展或用户带走就不动
  const leaveScriptPage = async (tabId: number, url: string) => {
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
      pending.set(details.tabId, { scriptUrl, loadingUrl: details.url, time: now });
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
      if (details.redirectUrl.startsWith(redirectTarget)) {
        // 自己的规则拿到了原标签页，安装页就地显示
        entry.loadingUrl = undefined;
        return;
      }
      // 服务器的重定向（带 ip）或 HSTS 之类仍指向脚本的内部重定向：标签页还在加载这个脚本，继续跟随
      if (details.ip || matchScriptInstallUrl(details.redirectUrl, options)) {
        entry.loadingUrl = details.redirectUrl;
        return;
      }
      // 其余的内部重定向来自其他扩展（Tampermonkey 的 DNR 重定向到它的中间页），原标签页交给对方
      entry.loadingUrl = undefined;
      entry.redirectedTo = details.redirectUrl;
      void openInNewTab(entry.scriptUrl, details.tabId);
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
    const isOtherExtensionPage = isExtensionPage(url) && !url.startsWith(ownPrefix);

    const awaiting = awaitingTakeover.get(tabId);
    if (awaiting) {
      awaitingTakeover.delete(tabId);
      if (isOtherExtensionPage && Date.now() < awaiting.expiresAt) void openInNewTab(awaiting.scriptUrl, tabId);
    }

    const entry = pending.get(tabId);
    if (!entry) return;
    pending.delete(tabId);
    if (url.startsWith(installPageUrl)) {
      awaitingTakeover.set(tabId, { scriptUrl: entry.scriptUrl, expiresAt: Infinity });
      return;
    }
    // 被重定向走时已经在新标签页打开过
    if (entry.redirectedTo) return;
    // 只有到提交时才看得出被其他扩展拿走的两种情况：安装页还没提交就被换成对方的页面（Violentmonkey）；
    // 服务器先跳转过一次，Chrome 不再派发之后的扩展重定向，标签页直接停在对方的中间页（Tampermonkey）
    if (isOtherExtensionPage || (entry.loadingUrl && isInstallEntryOf(url, entry.loadingUrl))) {
      void openInNewTab(entry.scriptUrl, tabId);
      return;
    }
    if (!entry.loadingUrl || withoutHash(url) !== withoutHash(entry.loadingUrl)) {
      // Violentmonkey 有时先中断脚本的加载、让标签页回到原网页，再换成它的确认页
      awaitingTakeover.set(tabId, { scriptUrl: entry.scriptUrl, expiresAt: entry.time + PENDING_TTL_MS });
      return;
    }
    // 规则没拦下，浏览器自己显示了脚本：在新标签页打开安装页，成功后再离开这个脚本页
    openInNewTab(entry.scriptUrl, tabId)
      .then((ok) => (ok ? leaveScriptPage(tabId, url) : undefined))
      .catch((e) => console.error("leave script page failed", e));
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    pending.delete(tabId);
    awaitingTakeover.delete(tabId);
  });

  return {
    /** 这个地址是否就是本标签页的脚本导航被其他扩展重定向去的页面：是则安装页已经打开过 */
    isRedirectedFromScript(tabId: number, url: string) {
      return pending.get(tabId)?.redirectedTo === url;
    },
  };
}
