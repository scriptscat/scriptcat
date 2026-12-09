import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { listenScriptInstallNavigation } from "./script_install_navigation";
import { scriptInstallUrlRules } from "@App/pkg/utils/script_install_url";
import {
  INSTALL_ALLOW_RULE_ID_MAX,
  INSTALL_ALLOW_RULE_ID_MIN,
  INSTALL_REDIRECT_RULE_ID_MAX,
  INSTALL_REDIRECT_RULE_ID_MIN,
  INTERNAL_DNR_PRIORITY,
} from "./dnr_rule_ids";

type Listener = (details: any) => void;

/** 按 Chrome 的事件形状派发 webRequest / webNavigation，并记录标签页操作与注册的会话规则 */
const installFakeBrowser = () => {
  const ev: Record<string, Listener[]> = {};
  const event = (name: string) => ({ addListener: (cb: Listener) => (ev[name] ||= []).push(cb) });
  const fire = (name: string, details: any) => (ev[name] || []).forEach((cb) => cb(details));
  const tabUrls = new Map<number, string>();
  const history = new Map<number, number>();
  const calls = {
    goBack: [] as number[],
    remove: [] as number[],
    sessionRules: [] as chrome.declarativeNetRequest.UpdateRuleOptions[],
  };
  const originals = Object.fromEntries(
    ["webRequest", "webNavigation", "tabs", "declarativeNetRequest"].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(chrome, k),
    ])
  );
  Object.defineProperty(chrome, "webRequest", {
    configurable: true,
    value: { onBeforeRequest: event("req"), onBeforeRedirect: event("redirect") },
  });
  Object.defineProperty(chrome, "webNavigation", { configurable: true, value: { onCommitted: event("commit") } });
  Object.defineProperty(chrome, "declarativeNetRequest", {
    configurable: true,
    value: {
      updateSessionRules: (options: chrome.declarativeNetRequest.UpdateRuleOptions, cb: () => void) => {
        calls.sessionRules.push(options);
        cb();
      },
    },
  });
  Object.defineProperty(chrome, "tabs", {
    configurable: true,
    value: {
      TAB_ID_NONE: -1,
      // 真实的 tabs.get 走跨进程调用，读到的是稍后的标签页状态
      get: async (id: number) => {
        await Promise.resolve();
        return { id, url: tabUrls.get(id) };
      },
      goBack: async (id: number) => {
        if (!history.get(id)) throw new Error("Cannot find a next page in history.");
        calls.goBack.push(id);
      },
      remove: async (id: number) => void calls.remove.push(id),
    },
  });
  return {
    calls,
    /** 标签页里点开 url；canGoBack 表示这个标签页之前有网页可退 */
    navigate(tabId: number, url: string, canGoBack = true) {
      history.set(tabId, canGoBack ? 1 : 0);
      fire("req", { tabId, url, method: "GET", type: "main_frame", frameId: 0 });
    },
    redirect(tabId: number, url: string, redirectUrl: string, fromNetwork: boolean) {
      fire("redirect", { tabId, url, redirectUrl, type: "main_frame", ip: fromNetwork ? "127.0.0.1" : undefined });
      if (/^https?:/.test(redirectUrl))
        fire("req", { tabId, url: redirectUrl, method: "GET", type: "main_frame", frameId: 0 });
    },
    commit(tabId: number, url: string, frameId = 0) {
      tabUrls.set(tabId, url);
      fire("commit", { tabId, url, frameId });
    },
    /** 另一个扩展用 tabs.update 把标签页换走 */
    replaceTab(tabId: number, url: string) {
      tabUrls.set(tabId, url);
    },
    restore() {
      for (const [key, d] of Object.entries(originals)) {
        if (d) Object.defineProperty(chrome, key, d);
        else Reflect.deleteProperty(chrome, key);
      }
    },
  };
};

const SCRIPT = "https://example.com/demo.user.js";
const LANDING = `chrome-extension://${chrome.runtime.id}/src/install_landing.html`;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("listenScriptInstallNavigation —— 脚本链接在新标签页打开安装页，原标签页不露出脚本源码", () => {
  let browser: ReturnType<typeof installFakeBrowser>;
  let open: ReturnType<typeof vi.fn<(url: string, tabId: number) => Promise<boolean>>>;
  let openInvalid: ReturnType<typeof vi.fn<(url: string, tabId: number) => Promise<void>>>;
  let watcher: ReturnType<typeof listenScriptInstallNavigation>;
  const listen = (responseStage: boolean) =>
    listenScriptInstallNavigation({ open, openInvalid }, { skill: false, responseStage });

  beforeEach(() => {
    browser = installFakeBrowser();
    open = vi.fn<(url: string, tabId: number) => Promise<boolean>>().mockResolvedValue(true);
    openInvalid = vi.fn<(url: string, tabId: number) => Promise<void>>().mockResolvedValue(undefined);
    watcher = listen(true);
  });

  afterEach(() => {
    browser.restore();
  });

  it("点开脚本链接即打开安装页，并带上原标签页", () => {
    browser.navigate(1, SCRIPT);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(SCRIPT, 1);
  });

  it("不是脚本链接、后台请求都不处理", () => {
    browser.navigate(1, "https://example.com/");
    browser.navigate(-1, SCRIPT);
    expect(open).not.toHaveBeenCalled();
  });

  describe("用 DNR 把原标签页就地改到落地页，避免浏览器自己显示或下载脚本", () => {
    const registered = () => browser.calls.sessionRules.at(-1)!.addRules!;

    it("为每类脚本链接注册一条重定向到落地页的会话规则，与识别脚本链接的条件同源", () => {
      const rules = registered();
      expect(
        rules.map((r) => [r.condition.regexFilter, r.condition.requestDomains, r.condition.excludedRequestDomains])
      ).toEqual(scriptInstallUrlRules({ skill: false }).map((r) => [r.pattern, r.domains, r.excludedDomains]));
      for (const rule of rules) {
        expect(rule.action).toEqual({ type: "redirect", redirect: { extensionPath: "/src/install_landing.html" } });
        expect(rule.condition.resourceTypes).toEqual(["main_frame"]);
        expect(rule.condition.requestMethods).toEqual(["get"]);
        expect(rule.condition.isUrlFilterCaseSensitive).toBe(false);
      }
      for (const { id } of rules) {
        expect(id).toBeGreaterThanOrEqual(INSTALL_REDIRECT_RULE_ID_MIN);
        expect(id).toBeLessThanOrEqual(INSTALL_REDIRECT_RULE_ID_MAX);
      }
      expect(browser.calls.sessionRules.at(-1)!.removeRuleIds).toEqual(rules.map((r) => r.id));
    });

    it("规则带响应头条件，在其他扩展的请求阶段重定向之后才裁决：不和其他脚本管理器抢", () => {
      for (const rule of registered()) {
        expect(rule.condition.responseHeaders?.[0].header).toBe("Content-Type");
      }
    });

    it("浏览器不支持响应头条件时退回请求阶段规则", () => {
      browser.restore();
      browser = installFakeBrowser();
      listen(false);
      for (const rule of registered()) {
        expect(rule.condition.responseHeaders).toBeUndefined();
      }
    });

    it("规则的正则不含 DNR（RE2）不支持的环视", () => {
      for (const rule of registered()) {
        expect(rule.condition.regexFilter).not.toMatch(/\(\?<?[=!]/);
      }
    });

    it("落地页提交后立即退回原网页，不等安装页打开", async () => {
      open.mockReturnValueOnce(new Promise(() => {}));
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, LANDING, false);
      browser.commit(1, LANDING);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("落地页所在标签页没有可退的网页（专为这个链接新开的标签页）时，关掉它", async () => {
      browser.navigate(1, SCRIPT, false);
      browser.redirect(1, SCRIPT, LANDING, false);
      browser.commit(1, LANDING);
      await flush();
      expect(browser.calls.remove).toEqual([1]);
    });

    it("前进等方式再次回到落地页时，同样退回", async () => {
      browser.navigate(1, "https://example.com/");
      browser.commit(1, LANDING);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("落地页已被其他扩展换走（暴力猴的确认页）时，不再退回", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, LANDING, true);
      browser.commit(1, LANDING);
      browser.replaceTab(1, "chrome-extension://othermanager/confirm.html");
      await flush();
      expect(browser.calls.goBack).toEqual([]);
    });

    it("地址不是有效脚本时，打开显示错误的安装页，免得用户点了链接却什么也看不到", async () => {
      open.mockResolvedValueOnce(false);
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, LANDING, true);
      browser.commit(1, LANDING);
      await flush();
      expect(openInvalid).toHaveBeenCalledWith(SCRIPT, 1);
    });

    it("地址确认不是有效脚本后，本次会话不再把它改到落地页，其他管理器或用户再打开时能看到原文，错误也只提示一次", async () => {
      open.mockResolvedValue(false);
      const before = browser.calls.sessionRules.length;
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, LANDING, true);
      await flush();
      expect(openInvalid).toHaveBeenCalledTimes(1);
      const added = browser.calls.sessionRules.slice(before).flatMap((u) => u.addRules ?? []);
      expect(added).toHaveLength(1);
      const [allow] = added;
      expect(allow.action.type).toBe("allow");
      expect(allow.priority).toBeGreaterThan(INTERNAL_DNR_PRIORITY);
      expect(allow.id).toBeGreaterThanOrEqual(INSTALL_ALLOW_RULE_ID_MIN);
      expect(allow.id).toBeLessThanOrEqual(INSTALL_ALLOW_RULE_ID_MAX);
      const re = new RegExp(allow.condition.regexFilter!);
      expect(re.test(SCRIPT)).toBe(true);
      expect(re.test(`${SCRIPT}?v=2`)).toBe(false);
      expect(re.test("https://example.com/demoXuser.js")).toBe(false);

      // 其他管理器几乎同时也把标签页导回这个地址、赶在放行规则生效前又被改到落地页
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, LANDING, true);
      await flush();
      expect(openInvalid).toHaveBeenCalledTimes(1);
      expect(browser.calls.sessionRules.slice(before).flatMap((u) => u.addRules ?? [])).toHaveLength(1);
    });

    it("不是被改到落地页（其他扩展接手）时，地址无效也不额外打开安装页", async () => {
      open.mockResolvedValueOnce(false);
      const tmPage = `https://www.tampermonkey.net/script_installation.php#url=${SCRIPT}`;
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, tmPage, false);
      browser.commit(1, tmPage);
      await flush();
      expect(openInvalid).not.toHaveBeenCalled();
    });
  });

  describe("规则没拦下（例如服务器重定向到看不出是脚本的地址），浏览器自己显示了脚本", () => {
    const finalUrl = "https://cdn.example.com/blob/abc123";

    it("安装页打开后退回原网页，且只打开一次安装页", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, finalUrl, true);
      browser.commit(1, finalUrl);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("安装页晚于原标签页提交才打开时，等打开成功后再退回", async () => {
      let resolve!: (ok: boolean) => void;
      open.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
      resolve(true);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("地址不是有效脚本时，不动原标签页", async () => {
      open.mockResolvedValueOnce(false);
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });

    it("同一个标签页之后再次点开同一个脚本链接，会再打开一次安装页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      browser.commit(1, "https://example.com/");
      browser.navigate(1, SCRIPT);
      expect(open).toHaveBeenCalledTimes(2);
    });
  });

  describe("与其他脚本管理器共存：原标签页交给对方", () => {
    it("被其他扩展重定向到它的中间页（Tampermonkey）时，照样打开安装页且不动原标签页", async () => {
      const tmPage = `https://www.tampermonkey.net/script_installation.php#url=${SCRIPT}`;
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, tmPage, false);
      browser.commit(1, tmPage);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });

    it("被重定向去的中间页已由这次导航打开过安装页，中间页入口据此跳过，避免同一个脚本开两次", () => {
      const tmPage = `https://www.tampermonkey.net/script_installation.php#url=${SCRIPT}`;
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, tmPage, false);
      expect(watcher.isRedirectedFromScript(1, tmPage)).toBe(true);
      expect(watcher.isRedirectedFromScript(2, tmPage)).toBe(false);
      expect(watcher.isRedirectedFromScript(1, "https://www.tampermonkey.net/script_installation.php#url=other")).toBe(
        false
      );
    });

    it("原标签页随后提交的是别的页面（暴力猴的确认页）时，不动原标签页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, "chrome-extension://othermanager/confirm.html");
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(browser.calls.goBack).toEqual([]);
    });

    it("子框架里提交同一个地址不算原标签页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT, 3);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
    });
  });
});
