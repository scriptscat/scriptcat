import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { listenScriptInstallNavigation } from "./script_install_navigation";
import { scriptInstallUrlRules } from "@App/pkg/utils/script_install_url";
import {
  INSTALL_GUARD_RULE_ID_MIN,
  INSTALL_REDIRECT_RULE_ID_MAX,
  INSTALL_REDIRECT_RULE_ID_MIN,
  INTERNAL_DNR_GUARD_PRIORITY,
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
      onRemoved: event("tabRemoved"),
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
    closeTab(tabId: number) {
      tabUrls.delete(tabId);
      fire("tabRemoved", tabId);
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
const PAGE = "https://example.com/links";
const INSTALL_PAGE = `chrome-extension://${chrome.runtime.id}/src/install.html`;
const IN_PLACE = `${INSTALL_PAGE}?url=${SCRIPT}`;
const TM_PAGE = `https://www.tampermonkey.net/script_installation.php#url=${SCRIPT}`;
const VM_PAGE = "chrome-extension://violentmonkey/confirm/index.html#abc";
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("listenScriptInstallNavigation —— 抢到原标签页就地显示安装页，原标签页落到别处时才在新标签页打开", () => {
  let browser: ReturnType<typeof installFakeBrowser>;
  let open: ReturnType<typeof vi.fn<(url: string, tabId: number) => Promise<boolean>>>;
  let watcher: ReturnType<typeof listenScriptInstallNavigation>;
  const listen = (responseStage: boolean) => listenScriptInstallNavigation(open, { skill: false, responseStage });

  beforeEach(() => {
    browser = installFakeBrowser();
    open = vi.fn<(url: string, tabId: number) => Promise<boolean>>().mockResolvedValue(true);
    watcher = listen(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    browser.restore();
  });

  describe("DNR 把脚本链接就地重定向到安装页", () => {
    const registered = () =>
      browser.calls.sessionRules.at(-1)!.addRules!.filter((r) => r.id <= INSTALL_REDIRECT_RULE_ID_MAX);
    const guards = () => browser.calls.sessionRules.at(-1)!.addRules!.filter((r) => r.id >= INSTALL_GUARD_RULE_ID_MIN);

    it("为每类脚本链接注册一条重定向到安装页的会话规则，与识别脚本链接的条件同源", () => {
      const rules = registered();
      expect(
        rules.map((r) => [r.condition.regexFilter, r.condition.requestDomains, r.condition.excludedRequestDomains])
      ).toEqual(scriptInstallUrlRules({ skill: false }).map((r) => [r.pattern, r.domains, r.excludedDomains]));
      for (const rule of rules) {
        expect(rule.id).toBeGreaterThanOrEqual(INSTALL_REDIRECT_RULE_ID_MIN);
        expect(rule.id).toBeLessThanOrEqual(INSTALL_REDIRECT_RULE_ID_MAX);
        // 第一个捕获组就是脚本地址，交给安装页
        expect(rule.action).toEqual({ type: "redirect", redirect: { regexSubstitution: `${INSTALL_PAGE}?url=\\1` } });
        expect(rule.condition.resourceTypes).toEqual(["main_frame"]);
        expect(rule.condition.requestMethods).toEqual(["get"]);
        expect(rule.condition.isUrlFilterCaseSensitive).toBe(false);
        expect(rule.condition.regexFilter).not.toMatch(/\(\?<?[=!]/);
      }
      expect(browser.calls.sessionRules.at(-1)!.removeRuleIds).toEqual(
        browser.calls.sessionRules.at(-1)!.addRules!.map((r) => r.id)
      );
    });

    it("每条重定向配一条请求阶段的放行守卫，用户网络规则的 block 拦不下安装（与主干一致）", () => {
      const rules = registered();
      const allow = guards();
      expect(allow.map((r) => r.id)).toEqual(
        rules.map((r) => r.id - INSTALL_REDIRECT_RULE_ID_MIN + INSTALL_GUARD_RULE_ID_MIN)
      );
      for (const [i, guard] of allow.entries()) {
        expect(guard.action).toEqual({ type: "allow" });
        expect(guard.priority).toBe(INTERNAL_DNR_GUARD_PRIORITY);
        // 守卫必须留在请求阶段，条件与重定向相同但不带响应头条件
        const { responseHeaders, ...redirectCondition } = rules[i].condition;
        expect(responseHeaders).toBeDefined();
        expect(guard.condition).toEqual(redirectCondition);
      }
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

    it("原标签页被就地改到安装页时，不再另开安装页，也不动原标签页", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, IN_PLACE, true);
      browser.commit(1, IN_PLACE);
      await flush();
      expect(open).not.toHaveBeenCalled();
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });

    // 清单对安装页启用了 use_dynamic_url：浏览器给出的重定向地址是动态的，标签页提交的地址是固定的
    it("重定向到动态地址时，仍认得就地打开的安装页", async () => {
      const dynamicPage = "chrome-extension://3f1d5c1e-dynamic/src/install.html";
      const { getURL } = chrome.runtime;
      chrome.runtime.getURL = (path) => (path === "/" ? `chrome-extension://${chrome.runtime.id}/` : dynamicPage);
      browser.restore();
      browser = installFakeBrowser();
      watcher = listen(true);
      chrome.runtime.getURL = getURL;
      expect(registered()[0].action.redirect!.regexSubstitution).toBe(`${dynamicPage}?url=\\1`);

      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, `${dynamicPage}?url=${SCRIPT}`, false);
      browser.commit(1, IN_PLACE);
      await flush();
      expect(open).not.toHaveBeenCalled();

      browser.commit(1, VM_PAGE);
      await flush();
      expect(open).toHaveBeenCalledExactlyOnceWith(SCRIPT, 1);
    });

    it("就地打开的安装页随即被其他扩展的页面换走（Violentmonkey）时，在新标签页补开安装页（#1841）", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, IN_PLACE, true);
      browser.commit(1, IN_PLACE);
      browser.commit(1, VM_PAGE);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(SCRIPT, 1);
    });

    it.each([
      ["安装页还没提交", () => browser.redirect(1, SCRIPT, IN_PLACE, true)],
      ["脚本的加载被中断、标签页先回到原网页", () => browser.commit(1, PAGE)],
    ])("%s，就被其他扩展的页面换走（Violentmonkey）时，同样补开", async (_, interrupt) => {
      browser.navigate(1, SCRIPT);
      interrupt();
      browser.commit(1, VM_PAGE);
      await flush();
      expect(open).toHaveBeenCalledExactlyOnceWith(SCRIPT, 1);
    });

    it("脚本的加载被中断后，过了很久才打开其他扩展的页面时，不补开", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      browser.navigate(1, SCRIPT);
      browser.commit(1, PAGE);
      vi.setSystemTime(Date.now() + 61_000);
      browser.commit(1, VM_PAGE);
      await flush();
      expect(open).not.toHaveBeenCalled();
    });

    it("就地打开的安装页之后去了普通网页（安装后退回、转到安装完成页）时，不补开", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, IN_PLACE, true);
      browser.commit(1, IN_PLACE);
      browser.commit(1, "https://example.com/");
      browser.commit(1, VM_PAGE);
      await flush();
      expect(open).not.toHaveBeenCalled();
    });

    it("就地打开的安装页之后又换成脚本猫自己的页面时，不补开", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, IN_PLACE, true);
      browser.commit(1, IN_PLACE);
      browser.commit(1, `chrome-extension://${chrome.runtime.id}/src/options.html`);
      await flush();
      expect(open).not.toHaveBeenCalled();
    });

    it("就地打开安装页的标签页关掉后，该标签页的记录随之清除", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, IN_PLACE, true);
      browser.commit(1, IN_PLACE);
      browser.closeTab(1);
      browser.commit(1, VM_PAGE);
      await flush();
      expect(open).not.toHaveBeenCalled();
    });
  });

  describe("与其他脚本管理器共存：原标签页被对方先拿走", () => {
    it("被其他扩展重定向到它的中间页（Tampermonkey）时，在新标签页打开安装页且不动原标签页", async () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, TM_PAGE, false);
      browser.commit(1, TM_PAGE);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(SCRIPT, 1);
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });

    // 服务器先跳转过一次时，Chrome 不再派发之后被其他扩展重定向的事件，只看得到标签页最终停在中间页
    it("服务器跳转到脚本后才被重定向到中间页（Tampermonkey）时，在新标签页打开安装页且不动原标签页", async () => {
      const jump = "https://example.com/download/1";
      browser.navigate(1, jump);
      browser.redirect(1, jump, SCRIPT, true);
      browser.commit(1, TM_PAGE);
      await flush();
      expect(open).toHaveBeenCalledExactlyOnceWith(SCRIPT, 1);
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });

    it("停在的中间页不是为这个脚本打开的时，不打开安装页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, "https://www.tampermonkey.net/script_installation.php#url=https://example.com/other.user.js");
      await flush();
      expect(open).not.toHaveBeenCalled();
    });

    it("被重定向去的中间页已由这次导航打开过安装页，中间页入口据此跳过，避免同一个脚本开两次", () => {
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, TM_PAGE, false);
      expect(watcher.isRedirectedFromScript(1, TM_PAGE)).toBe(true);
      expect(watcher.isRedirectedFromScript(2, TM_PAGE)).toBe(false);
      expect(watcher.isRedirectedFromScript(1, "https://www.tampermonkey.net/script_installation.php#url=other")).toBe(
        false
      );
    });

    it("HSTS 之类仍指向脚本的内部重定向照常跟随，不当成其他扩展接手", async () => {
      const https = "https://example.com/demo.user.js";
      browser.navigate(1, "http://example.com/demo.user.js");
      browser.redirect(1, "http://example.com/demo.user.js", https, false);
      browser.redirect(1, https, IN_PLACE, true);
      browser.commit(1, IN_PLACE);
      await flush();
      expect(open).not.toHaveBeenCalled();
    });
  });

  describe("规则没拦下（例如响应类型不在列表里），浏览器自己显示了脚本", () => {
    it("在新标签页打开安装页，打开后退回原网页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(SCRIPT, 1);
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("服务器重定向到看不出是脚本的地址后显示出来，同样处理", async () => {
      const finalUrl = "https://cdn.example.com/blob/abc123";
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, finalUrl, true);
      browser.commit(1, finalUrl);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("原标签页没有可退的网页（专为这个链接新开的标签页）时，关掉它", async () => {
      browser.navigate(1, SCRIPT, false);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.remove).toEqual([1]);
    });

    it("地址不是有效脚本（安装页没打开）时，不动原标签页", async () => {
      open.mockResolvedValueOnce(false);
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });
  });

  it("不是脚本链接、后台请求、子框架都不处理", async () => {
    browser.navigate(1, "https://example.com/");
    browser.navigate(-1, SCRIPT);
    browser.navigate(2, SCRIPT);
    browser.commit(2, SCRIPT, 3);
    await flush();
    expect(open).not.toHaveBeenCalled();
  });
});
