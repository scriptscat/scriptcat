import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import { initTestEnv } from "@Tests/utils";
import { ScriptService } from "./script";
import type { SystemConfig } from "@App/pkg/config/config";
import type { Group } from "@Packages/message/server";
import type { IMessageQueue } from "@Packages/message/message_queue";
import type { ValueService } from "./value";
import type { ResourceService } from "./resource";
import type { ScriptDAO } from "@App/app/repo/scripts";
import type * as Utils from "@App/pkg/utils/utils";

const h = vi.hoisted(() => ({ openInCurrentTab: vi.fn() }));

vi.mock("@App/pkg/utils/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof Utils>()),
  openInCurrentTab: h.openInCurrentTab,
}));

initTestEnv();

type NavUrlFilter = { schemes?: string[]; hostEquals?: string; pathPrefix?: string; pathSuffix?: string };
type Listener = { callback: (details: any) => void; filter: any };

// 按 Chrome 的过滤语义派发事件：监听器只会收到与注册时过滤条件匹配的事件，
// 这样「同一次导航被两个入口各接一次」之类的回归才能在单测里暴露出来。
const matchNavFilter = (url: string, filters: NavUrlFilter[] | undefined) => {
  if (!filters) return true;
  const u = new URL(url);
  return filters.some(
    (f) =>
      (!f.schemes || f.schemes.includes(u.protocol.slice(0, -1))) &&
      (!f.hostEquals || u.hostname === f.hostEquals) &&
      (!f.pathPrefix || u.pathname.startsWith(f.pathPrefix)) &&
      (!f.pathSuffix || u.pathname.endsWith(f.pathSuffix))
  );
};

const matchRequestFilter = (url: string, type: string, filter: chrome.webRequest.RequestFilter) => {
  if (filter.types && !filter.types.includes(type as chrome.webRequest.ResourceType)) return false;
  return filter.urls.some((pattern) => {
    if (pattern === "<all_urls>") return true;
    const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return re.test(url);
  });
};

const installFakeBrowserEvents = () => {
  const nav: Record<string, Listener[]> = { onBeforeNavigate: [], onCommitted: [] };
  const req: Record<string, Listener[]> = { onBeforeRequest: [], onBeforeRedirect: [] };
  const event = (bucket: Listener[]) => ({
    addListener: (callback: (details: any) => void, filter?: any) => bucket.push({ callback, filter }),
  });
  const originals = {
    webNavigation: Object.getOwnPropertyDescriptor(chrome, "webNavigation"),
    webRequest: Object.getOwnPropertyDescriptor(chrome, "webRequest"),
  };
  Object.defineProperty(chrome, "webNavigation", {
    configurable: true,
    value: { onBeforeNavigate: event(nav.onBeforeNavigate), onCommitted: event(nav.onCommitted) },
  });
  Object.defineProperty(chrome, "webRequest", {
    configurable: true,
    value: { onBeforeRequest: event(req.onBeforeRequest), onBeforeRedirect: event(req.onBeforeRedirect) },
  });

  const fireNav = (name: string, details: { tabId: number; url: string; frameId?: number }) => {
    for (const l of nav[name]) {
      if (matchNavFilter(details.url, l.filter?.url)) l.callback({ frameId: 0, ...details });
    }
  };
  const fireReq = (name: string, details: { tabId: number; url: string; redirectUrl?: string }) => {
    for (const l of req[name]) {
      if (matchRequestFilter(details.url, "main_frame", l.filter)) {
        l.callback({ method: "GET", type: "main_frame", frameId: 0, ...details });
      }
    }
  };

  return {
    /** 用户在标签页里直接打开某个地址（点链接 / 地址栏）。 */
    navigate(tabId: number, url: string) {
      fireNav("onBeforeNavigate", { tabId, url });
      fireReq("onBeforeRequest", { tabId, url });
    },
    /**
     * 打开 from 时被某个扩展的 DNR 规则重定向到 to。
     * 真实 Chrome 中重定向不会再派发 onBeforeNavigate，只有 webRequest 能看到重定向后的请求。
     */
    navigateWithDnrRedirect(tabId: number, from: string, to: string) {
      fireNav("onBeforeNavigate", { tabId, url: from });
      fireReq("onBeforeRequest", { tabId, url: from });
      fireReq("onBeforeRedirect", { tabId, url: from, redirectUrl: to });
      fireReq("onBeforeRequest", { tabId, url: to });
    },
    commit(tabId: number, url: string, frameId = 0) {
      fireNav("onCommitted", { tabId, url, frameId });
    },
    restore() {
      for (const [key, descriptor] of Object.entries(originals)) {
        if (descriptor) Object.defineProperty(chrome, key, descriptor);
        else Reflect.deleteProperty(chrome, key);
      }
    },
  };
};

const SCRIPT_URL = "https://example.com/demo.user.js";
const TM_MIDDLE_PAGE = `https://www.tampermonkey.net/script_installation.php#url=${SCRIPT_URL}`;
const DOCS_MIDDLE_PAGE = `https://docs.scriptcat.org/docs/script_installation/#url=${SCRIPT_URL}`;
const OWN_INSTALL_PAGE = `${chrome.runtime.getURL("src/install.html")}?url=${SCRIPT_URL}`;
const OTHER_MANAGER_PAGE = "chrome-extension://othermanagerid/confirm/index.html#abc";

describe("ScriptService.listenerScriptInstall —— 与其他脚本管理器共存时仍能打开安装页", () => {
  let browser: ReturnType<typeof installFakeBrowserEvents>;
  let service: ScriptService;
  let openInstallPage: MockInstance<ScriptService["openInstallPageByUrl"]>;

  beforeEach(() => {
    h.openInCurrentTab.mockReset();
    browser = installFakeBrowserEvents();
    service = new ScriptService(
      {} as SystemConfig,
      {} as Group,
      {} as IMessageQueue,
      {} as ValueService,
      {} as ResourceService,
      {} as ScriptDAO
    );
    openInstallPage = vi.spyOn(service, "openInstallPageByUrl").mockResolvedValue({ success: true, msg: "" });
    service.listenerScriptInstall();
  });

  afterEach(() => {
    browser.restore();
    vi.useRealTimers();
  });

  describe("Tampermonkey 的 DNR 重定向抢先时（#1738）", () => {
    it("标签页被重定向到 Tampermonkey 中间页后，应以中间页携带的脚本地址打开脚本猫安装页", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, TM_MIDDLE_PAGE);

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith(SCRIPT_URL, { source: "user", byWebRequest: true });
    });
  });

  describe("直接打开安装中间页", () => {
    it.each([
      ["Tampermonkey 中间页", TM_MIDDLE_PAGE],
      ["文档站中间页", DOCS_MIDDLE_PAGE],
    ])("直接打开%s只应打开一次脚本猫安装页", (_name, url) => {
      browser.navigate(1, url);

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith(SCRIPT_URL, { source: "user", byWebRequest: true });
    });

    it("打开本地 .user.js 文件只应打开一次脚本猫安装页", () => {
      browser.navigate(1, "file:///home/user/demo.user.js");

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith("file:///home/user/demo.user.js", {
        source: "user",
        byWebRequest: true,
      });
    });
  });

  describe("安装页被其他扩展的页面替换时（#1841）", () => {
    it("重定向到脚本猫安装页的标签随后被其他扩展页面替换，应在新标签页重新打开脚本猫安装页", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      browser.commit(1, OTHER_MANAGER_PAGE);

      expect(h.openInCurrentTab).toHaveBeenCalledTimes(1);
      expect(h.openInCurrentTab).toHaveBeenCalledWith(OWN_INSTALL_PAGE, 1);
    });

    it("安装页正常加载后不应补开", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      browser.commit(1, OWN_INSTALL_PAGE);

      expect(h.openInCurrentTab).not.toHaveBeenCalled();
    });

    it("安装页加载后用户自己打开普通网页，不应补开", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      browser.commit(1, OWN_INSTALL_PAGE);
      browser.commit(1, "https://example.com/");

      expect(h.openInCurrentTab).not.toHaveBeenCalled();
    });

    it("子框架加载其他扩展页面不算替换，不应补开", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      browser.commit(1, OTHER_MANAGER_PAGE, 3);

      expect(h.openInCurrentTab).not.toHaveBeenCalled();
    });

    it("其他标签页加载其他扩展页面不应补开", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      browser.commit(2, OTHER_MANAGER_PAGE);

      expect(h.openInCurrentTab).not.toHaveBeenCalled();
    });

    it("同一次安装只补开一次", () => {
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      browser.commit(1, OTHER_MANAGER_PAGE);
      browser.commit(1, OTHER_MANAGER_PAGE);

      expect(h.openInCurrentTab).toHaveBeenCalledTimes(1);
    });

    it("重定向 15 秒内被替换才补开，超过 15 秒视为用户后续操作", () => {
      vi.useFakeTimers({ now: 0 });
      browser.navigateWithDnrRedirect(1, SCRIPT_URL, OWN_INSTALL_PAGE);
      vi.setSystemTime(15_000);
      browser.commit(1, OTHER_MANAGER_PAGE);
      expect(h.openInCurrentTab).toHaveBeenCalledTimes(1);

      browser.navigateWithDnrRedirect(2, SCRIPT_URL, OWN_INSTALL_PAGE);
      vi.setSystemTime(30_001);
      browser.commit(2, OTHER_MANAGER_PAGE);
      expect(h.openInCurrentTab).toHaveBeenCalledTimes(1);
    });
  });
});
