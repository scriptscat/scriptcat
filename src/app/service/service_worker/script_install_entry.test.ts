import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import { initTestEnv } from "@Tests/utils";
import { ScriptService } from "./script";
import type { SystemConfig } from "@App/pkg/config/config";
import type { Group } from "@Packages/message/server";
import type { IMessageQueue } from "@Packages/message/message_queue";
import type { ValueService } from "./value";
import type { ResourceService } from "./resource";
import type { ScriptDAO } from "@App/app/repo/scripts";
import { EnableAgent } from "@App/app/const";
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

const matchRequestFilter = (url: string, filter: chrome.webRequest.RequestFilter) =>
  filter.urls.some((pattern) => {
    if (pattern === "<all_urls>") return true;
    const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return re.test(url);
  });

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

  const fireNav = (name: string, details: { tabId: number; url: string }) => {
    for (const l of nav[name]) {
      if (matchNavFilter(details.url, l.filter?.url)) l.callback({ frameId: 0, ...details });
    }
  };
  const fireReq = (name: string, details: { tabId: number; url: string; redirectUrl?: string }) => {
    for (const l of req[name]) {
      if (matchRequestFilter(details.url, l.filter))
        l.callback({ method: "GET", type: "main_frame", frameId: 0, ...details });
    }
  };

  return {
    /** 用户在标签页里直接打开某个地址（点链接 / 地址栏）。 */
    navigate(tabId: number, url: string) {
      fireNav("onBeforeNavigate", { tabId, url });
      fireReq("onBeforeRequest", { tabId, url });
    },
    /** 打开 from 时被另一个扩展的 DNR 规则重定向到 to（不会再派发 onBeforeNavigate）。 */
    navigateWithExtensionRedirect(tabId: number, from: string, to: string) {
      fireNav("onBeforeNavigate", { tabId, url: from });
      fireReq("onBeforeRequest", { tabId, url: from });
      fireReq("onBeforeRedirect", { tabId, url: from, redirectUrl: to });
      fireReq("onBeforeRequest", { tabId, url: to });
    },
    /** 打开 from 时被脚本猫自己的规则就地重定向到安装页，安装页随即提交 */
    navigateInPlace(tabId: number, from: string) {
      const installPage = `${chrome.runtime.getURL("/src/install.html")}?url=${from}`;
      fireNav("onBeforeNavigate", { tabId, url: from });
      fireReq("onBeforeRequest", { tabId, url: from });
      fireReq("onBeforeRedirect", { tabId, url: from, redirectUrl: installPage });
      fireNav("onCommitted", { tabId, url: installPage });
    },
    commit(tabId: number, url: string) {
      fireNav("onCommitted", { tabId, url });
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

describe("ScriptService.listenerScriptInstall —— 安装入口只负责打开安装页", () => {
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
  });

  afterEach(() => {
    browser.restore();
  });

  describe("网页上的脚本链接", () => {
    it("原标签页被就地重定向到安装页时，不再另开安装页", () => {
      service.listenerScriptInstall();
      browser.navigateInPlace(1, SCRIPT_URL);

      expect(openInstallPage).not.toHaveBeenCalled();
      expect(h.openInCurrentTab).not.toHaveBeenCalled();
    });

    it("就地显示的安装页被 Violentmonkey 换成它的确认页时，以该标签页为来源在新标签页打开安装页（#1841）", () => {
      service.listenerScriptInstall();
      browser.navigateInPlace(1, SCRIPT_URL);
      browser.commit(1, "chrome-extension://violentmonkey/confirm/index.html#abc");

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith(SCRIPT_URL, { source: "user", byWebRequest: true }, 1);
    });

    it("被 Tampermonkey 抢先重定向到它的中间页时，只打开一次安装页（#1738）", () => {
      service.listenerScriptInstall();
      browser.navigateWithExtensionRedirect(1, SCRIPT_URL, TM_MIDDLE_PAGE);

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith(SCRIPT_URL, { source: "user", byWebRequest: true }, 1);
    });

    it.runIf(EnableAgent)("原标签页被其他扩展拿走时，Skill 包交给安装页按地址处理，同样在新标签页打开", () => {
      service.listenerScriptInstall();
      browser.navigateWithExtensionRedirect(1, "https://example.com/demo.cat.md", "chrome-extension://other/page.html");

      expect(openInstallPage).not.toHaveBeenCalled();
      expect(h.openInCurrentTab).toHaveBeenCalledWith(
        `${chrome.runtime.getURL("src/install.html")}?url=https://example.com/demo.cat.md`,
        1
      );
    });
  });

  describe("直接打开安装中间页", () => {
    it.each([
      ["Tampermonkey 中间页", TM_MIDDLE_PAGE],
      ["文档站中间页", DOCS_MIDDLE_PAGE],
    ])("直接打开%s只应打开一次脚本猫安装页", (_name, url) => {
      service.listenerScriptInstall();
      browser.navigate(1, url);

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith(SCRIPT_URL, { source: "user", byWebRequest: true });
    });

    it("打开本地 .user.js 文件只应打开一次脚本猫安装页", () => {
      service.listenerScriptInstall();
      browser.navigate(1, "file:///home/user/demo.user.js");

      expect(openInstallPage).toHaveBeenCalledTimes(1);
      expect(openInstallPage).toHaveBeenCalledWith("file:///home/user/demo.user.js", {
        source: "user",
        byWebRequest: true,
      });
    });
  });

  it("只注册把脚本链接就地重定向到安装页的会话规则（及其请求阶段守卫），不动动态规则", async () => {
    const dynamic = vi.spyOn(chrome.declarativeNetRequest, "updateDynamicRules");
    const session = vi.spyOn(chrome.declarativeNetRequest, "updateSessionRules");

    service.listenerScriptInstall();

    expect(dynamic).not.toHaveBeenCalled();
    expect(session).toHaveBeenCalledTimes(1);
    const { addRules = [] } = session.mock.calls[0][0];
    const redirects = addRules.filter((rule) => rule.action.type === "redirect");
    const guards = addRules.filter((rule) => rule.action.type === "allow");
    expect(redirects.length).toBeGreaterThan(0);
    expect(guards).toHaveLength(redirects.length);
    expect(redirects.length + guards.length).toBe(addRules.length);
    for (const rule of redirects) {
      expect(rule.action.redirect?.regexSubstitution).toBe(`${chrome.runtime.getURL("/src/install.html")}?url=\\1`);
    }
  });
});
