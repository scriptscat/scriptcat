import { matchScriptInstallUrl } from "@App/pkg/utils/script_install_url";

// 超过这个时间还没提交 / 下载的记录视为这次导航已经结束
const PENDING_TTL_MS = 60_000;

type PendingInstall = {
  /** 这次导航最初请求的地址（下载记录的 url 字段是它） */
  firstUrl: string;
  /** 标签页当前正在加载的地址；被其他扩展重定向走后置空，表示原标签页已交给对方 */
  loadingUrl?: string;
  /** 被其他扩展重定向去的地址（例如 Tampermonkey 的中间页） */
  redirectedTo?: string;
  /** 浏览器自己拿到的响应已表明是脚本文本 */
  scriptResponse?: boolean;
  time: number;
  opened: Promise<boolean>;
};

const withoutHash = (url: string) => url.split("#")[0];

// 浏览器会把这些类型当文本直接显示；网页（text/html）不在其中，要等确认是有效脚本再动
const SCRIPT_CONTENT_TYPE = /^\s*(?:(?:text|application)\/(?:x-)?javascript|text\/plain|text\/markdown)\b/i;

/**
 * 观察主框架里的脚本链接导航：在新标签页打开脚本猫的安装页，不抢原标签页。
 *
 * 原标签页由谁处理就交给谁：被其他脚本管理器重定向或替换（Tampermonkey 的中间页、Violentmonkey 的确认页）时不动它；
 * 没有其他管理器时浏览器会自己加载脚本——当成文本显示就退回原网页，当成附件下载就取消这次下载。
 *
 * @param open 打开安装页，返回是否成功（地址不是有效脚本时为 false，此时原标签页与下载都保持原样）
 */
export function listenScriptInstallNavigation(
  open: (scriptUrl: string, openerTabId: number) => Promise<boolean>,
  options: { skill: boolean }
) {
  const pending = new Map<number, PendingInstall>();
  // 提前退回后发现不是有效脚本、又前进回去恢复显示的标签页 → 脚本地址。前进那次重新加载不能再当成新的安装，
  // 否则会校验失败、退回、前进反复循环。该标签页的下一个请求就消费掉它：前进若赶在退回提交前发出，
  // Chrome 会中止那次退回（发出被中止的请求）而不再加载脚本，同样就此清除
  const restoring = new Map<number, string>();

  const prune = (now: number) => {
    for (const [tabId, entry] of pending) {
      if (now - entry.time > PENDING_TTL_MS) pending.delete(tabId);
    }
  };

  // 退回前再确认一次：标签页仍停在脚本本身才退，期间被别的扩展或用户带走就不动
  const leaveScriptPage = async (tabId: number, scriptPageUrl: string): Promise<"back" | "closed" | undefined> => {
    // 标签页已被关闭时 get 会失败，同样不需要再处理
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab?.url || withoutHash(tab.url) !== withoutHash(scriptPageUrl)) return undefined;
    try {
      await chrome.tabs.goBack(tabId);
      return "back";
    } catch {
      // 没有可退的网页：这个标签页是专为打开脚本链接而新开的
      await chrome.tabs.remove(tabId);
      return "closed";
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
      const restoringUrl = restoring.get(details.tabId);
      if (restoringUrl !== undefined) {
        restoring.delete(details.tabId);
        if (restoringUrl === withoutHash(details.url)) return undefined;
      }
      const entry = pending.get(details.tabId);
      // 同一次导航的重定向续请求
      if (entry && entry.loadingUrl === details.url) return undefined;
      const scriptUrl = matchScriptInstallUrl(details.url, options);
      if (!scriptUrl) return undefined;
      const now = Date.now();
      prune(now);
      pending.set(details.tabId, {
        firstUrl: details.url,
        loadingUrl: details.url,
        time: now,
        opened: open(scriptUrl, details.tabId),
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
      // 服务器的重定向（带 ip）或 HSTS 之类仍指向脚本的内部重定向：标签页还在加载这个脚本，继续跟随；
      // 其余的内部重定向来自其他扩展（Tampermonkey 的 DNR 重定向到它的中间页），原标签页交给对方
      const followed = !!details.ip || !!matchScriptInstallUrl(details.redirectUrl, options);
      entry.loadingUrl = followed ? details.redirectUrl : undefined;
      if (!followed) entry.redirectedTo = details.redirectUrl;
    },
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] }
  );

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.webRequest.onHeadersReceived:", lastError);
        return undefined;
      }
      const entry = pending.get(details.tabId);
      if (!entry || entry.loadingUrl !== details.url) return undefined;
      const contentType = details.responseHeaders?.find((h) => h.name.toLowerCase() === "content-type")?.value;
      entry.scriptResponse = details.statusCode === 200 && !!contentType && SCRIPT_CONTENT_TYPE.test(contentType);
      return undefined;
    },
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
    ["responseHeaders"]
  );

  chrome.webNavigation.onCommitted.addListener((details) => {
    const lastError = chrome.runtime.lastError;
    if (lastError) {
      console.error("chrome.runtime.lastError in chrome.webNavigation.onCommitted:", lastError);
      return;
    }
    if (details.frameId !== 0) return;
    const entry = pending.get(details.tabId);
    if (!entry) return;
    pending.delete(details.tabId);
    if (!entry.loadingUrl || withoutHash(details.url) !== withoutHash(entry.loadingUrl)) return;
    const { tabId, url: scriptPageUrl } = details;
    const handle = entry.scriptResponse
      ? // 已确认是脚本文本：立即退回，缩短源码露出的时间；若最终不是有效脚本（安装页没打开），再前进回去
        leaveScriptPage(tabId, scriptPageUrl).then(async (left) => {
          if (left !== "back" || (await entry.opened)) return;
          restoring.set(tabId, withoutHash(scriptPageUrl));
          await chrome.tabs.goForward(tabId);
        })
      : entry.opened.then((ok) => (ok ? leaveScriptPage(tabId, scriptPageUrl) : undefined));
    handle.catch((e) => console.error("leave script page failed", e));
  });

  chrome.downloads.onCreated.addListener((item) => {
    const lastError = chrome.runtime.lastError;
    if (lastError) {
      console.error("chrome.runtime.lastError in chrome.downloads.onCreated:", lastError);
      return;
    }
    for (const [tabId, entry] of pending) {
      if (item.url !== entry.firstUrl && item.finalUrl !== entry.loadingUrl) continue;
      pending.delete(tabId);
      // 先暂停，确定是有效脚本、安装页已打开后再取消，避免误删用户真正想要的文件
      const handle = async () => {
        // 文件很小时暂停前就已下载完，pause 会失败；不影响后面按实际状态处理
        await chrome.downloads.pause(item.id).catch(() => undefined);
        const ok = await entry.opened;
        const [current] = await chrome.downloads.search({ id: item.id });
        if (!ok) {
          if (current?.state === "in_progress") await chrome.downloads.resume(item.id);
          return;
        }
        if (current?.state === "complete") await chrome.downloads.removeFile(item.id);
        else await chrome.downloads.cancel(item.id);
        await chrome.downloads.erase({ id: item.id });
      };
      handle().catch((e) => console.error("handle script download failed", e));
      return;
    }
  });

  return {
    /** 这个地址是否就是本标签页的脚本导航被其他扩展重定向去的页面：是则安装页已经打开过 */
    isRedirectedFromScript(tabId: number, url: string) {
      return pending.get(tabId)?.redirectedTo === url;
    },
  };
}
