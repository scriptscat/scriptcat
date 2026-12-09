import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { listenScriptInstallNavigation } from "./script_install_navigation";

type Listener = (details: any) => void;

/** 按 Chrome 的事件形状派发：webRequest / webNavigation / downloads，以及标签页与下载的操作记录 */
const installFakeBrowser = () => {
  const ev: Record<string, Listener[]> = {};
  const event = (name: string) => ({ addListener: (cb: Listener) => (ev[name] ||= []).push(cb) });
  const fire = (name: string, details: any) => (ev[name] || []).forEach((cb) => cb(details));
  const tabUrls = new Map<number, string>();
  const history = new Map<number, number>();
  const calls = {
    goBack: [] as number[],
    goForward: [] as number[],
    remove: [] as number[],
    pause: [] as number[],
    resume: [] as number[],
    cancel: [] as number[],
    erase: [] as number[],
    removeFile: [] as number[],
  };
  const downloadState = new Map<number, string>();
  const originals = Object.fromEntries(
    ["webRequest", "webNavigation", "downloads", "tabs"].map((k) => [k, Object.getOwnPropertyDescriptor(chrome, k)])
  );
  Object.defineProperty(chrome, "webRequest", {
    configurable: true,
    value: { onBeforeRequest: event("req"), onBeforeRedirect: event("redirect"), onHeadersReceived: event("headers") },
  });
  Object.defineProperty(chrome, "webNavigation", { configurable: true, value: { onCommitted: event("commit") } });
  Object.defineProperty(chrome, "downloads", {
    configurable: true,
    value: {
      onCreated: event("download"),
      pause: async (id: number) => void calls.pause.push(id),
      resume: async (id: number) => void calls.resume.push(id),
      cancel: async (id: number) => void calls.cancel.push(id),
      search: async ({ id }: { id: number }) => [{ id, state: downloadState.get(id) }],
      removeFile: async (id: number) => void calls.removeFile.push(id),
      erase: async ({ id }: { id: number }) => void calls.erase.push(id),
    },
  });
  Object.defineProperty(chrome, "tabs", {
    configurable: true,
    value: {
      get: async (id: number) => ({ id, url: tabUrls.get(id) }),
      goBack: async (id: number) => {
        if (!history.get(id)) throw new Error("Cannot find a next page in history.");
        calls.goBack.push(id);
      },
      remove: async (id: number) => void calls.remove.push(id),
      goForward: async (id: number) => void calls.goForward.push(id),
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
    /** 响应头到达（浏览器自己加载这个地址时才有） */
    headers(tabId: number, url: string, contentType: string) {
      fire("headers", {
        tabId,
        url,
        type: "main_frame",
        statusCode: 200,
        responseHeaders: [{ name: "Content-Type", value: contentType }],
      });
    },
    commit(tabId: number, url: string, frameId = 0) {
      tabUrls.set(tabId, url);
      fire("commit", { tabId, url, frameId });
    },
    /** 另一个扩展用 tabs.update 把标签页换走（不经过 webRequest 的 main_frame 事件也能观察到 URL 变化） */
    replaceTab(tabId: number, url: string) {
      tabUrls.set(tabId, url);
    },
    /** completeBeforePause：文件太小，暂停前已经下载完 */
    download(id: number, url: string, finalUrl = url, completeBeforePause = false) {
      downloadState.set(id, completeBeforePause ? "complete" : "in_progress");
      fire("download", { id, url, finalUrl, state: "in_progress" });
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
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("listenScriptInstallNavigation —— 观察脚本链接导航，在新标签页打开安装页并收拾原标签页", () => {
  let browser: ReturnType<typeof installFakeBrowser>;
  let open: ReturnType<typeof vi.fn<(url: string, tabId: number) => Promise<boolean>>>;
  let watcher: ReturnType<typeof listenScriptInstallNavigation>;

  beforeEach(() => {
    browser = installFakeBrowser();
    open = vi.fn<(url: string, tabId: number) => Promise<boolean>>().mockResolvedValue(true);
    watcher = listenScriptInstallNavigation(open, { skill: false });
  });

  afterEach(() => {
    browser.restore();
    vi.useRealTimers();
  });

  it("点开脚本链接即打开安装页，并带上原标签页", () => {
    browser.navigate(1, SCRIPT);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(SCRIPT, 1);
  });

  it("不是脚本链接、后台请求、子框架都不处理", () => {
    browser.navigate(1, "https://example.com/");
    browser.navigate(-1, SCRIPT);
    expect(open).not.toHaveBeenCalled();
  });

  describe("只装脚本猫：浏览器自己加载了脚本", () => {
    it("原标签页显示出脚本源码时，退回原网页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("原标签页没有可退的网页（专为这个链接新开的标签页）时，关掉它", async () => {
      browser.navigate(1, SCRIPT, false);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([1]);
    });

    it("响应已表明是脚本（javascript / 纯文本）时，不等安装页打开就立即退回，缩短源码露出的时间", async () => {
      open.mockReturnValueOnce(new Promise(() => {}));
      browser.navigate(1, SCRIPT);
      browser.headers(1, SCRIPT, "text/javascript; charset=utf-8");
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("提前退回后发现不是有效脚本（安装页没打开）时，前进回去恢复原来的显示", async () => {
      open.mockResolvedValueOnce(false);
      browser.navigate(1, SCRIPT);
      browser.headers(1, SCRIPT, "text/plain");
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
      expect(browser.calls.goForward).toEqual([1]);
    });

    it("前进回去重新加载脚本地址时，不再当成新的安装，避免退回、前进反复循环", async () => {
      let resolve!: (ok: boolean) => void;
      open.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      browser.navigate(1, SCRIPT);
      browser.headers(1, SCRIPT, "text/plain");
      browser.commit(1, SCRIPT);
      await flush();
      browser.commit(1, "https://example.com/");
      resolve(false);
      await flush();
      expect(browser.calls.goForward).toEqual([1]);

      browser.navigate(1, SCRIPT);
      browser.headers(1, SCRIPT, "text/plain");
      browser.commit(1, SCRIPT);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(browser.calls.goBack).toEqual([1]);

      // 之后用户再点同一个链接，仍按新的安装处理
      browser.commit(1, "https://example.com/");
      browser.navigate(1, SCRIPT);
      expect(open).toHaveBeenCalledTimes(2);
    });

    it("响应是网页时，等确认是有效脚本、安装页打开后才退回", async () => {
      let resolve!: (ok: boolean) => void;
      open.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      browser.navigate(1, SCRIPT);
      browser.headers(1, SCRIPT, "text/html");
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
      resolve(true);
      await flush();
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

    it("地址不是有效脚本（安装页没有打开）时，不动原标签页", async () => {
      open.mockResolvedValueOnce(false);
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
      expect(browser.calls.remove).toEqual([]);
    });

    it("退回前原标签页已经被换走（例如暴力猴换成它的确认页），不再退回", async () => {
      let resolve!: (ok: boolean) => void;
      open.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      browser.replaceTab(1, "chrome-extension://othermanager/confirm.html");
      resolve(true);
      await flush();
      expect(browser.calls.goBack).toEqual([]);
    });

    it("服务器重定向到真实脚本地址后，按最终地址收拾，且只打开一次安装页", async () => {
      const finalUrl = "https://cdn.example.com/demo.user.js";
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, finalUrl, true);
      browser.commit(1, finalUrl);
      await flush();
      expect(open).toHaveBeenCalledTimes(1);
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("服务器重定向到看不出是脚本的地址，同样跟随", async () => {
      const finalUrl = "https://cdn.example.com/blob/abc123";
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, finalUrl, true);
      browser.commit(1, finalUrl);
      await flush();
      expect(browser.calls.goBack).toEqual([1]);
    });

    it("同一个标签页之后再次点开同一个脚本链接，会再打开一次安装页", async () => {
      browser.navigate(1, SCRIPT);
      browser.commit(1, SCRIPT);
      await flush();
      browser.commit(1, "https://example.com/");
      browser.navigate(1, SCRIPT);
      expect(open).toHaveBeenCalledTimes(2);
    });

    it("脚本以附件下载时，先暂停下载，安装页打开后取消并清掉下载记录", async () => {
      browser.navigate(1, SCRIPT);
      browser.download(7, SCRIPT);
      await flush();
      expect(browser.calls.pause).toEqual([7]);
      expect(browser.calls.cancel).toEqual([7]);
      expect(browser.calls.erase).toEqual([7]);
      expect(browser.calls.goBack).toEqual([]);
    });

    it("下载在暂停前就已完成时，删除已经落盘的文件并清掉记录", async () => {
      browser.navigate(1, SCRIPT);
      browser.download(11, SCRIPT, SCRIPT, true);
      await flush();
      expect(browser.calls.removeFile).toEqual([11]);
      expect(browser.calls.erase).toEqual([11]);
      expect(browser.calls.cancel).toEqual([]);
    });

    it("经服务器重定向后才下载，也能对上", async () => {
      const finalUrl = "https://objects.githubusercontent.com/a?x=1&response-content-type=application%2Foctet-stream";
      browser.navigate(1, SCRIPT);
      browser.redirect(1, SCRIPT, finalUrl, true);
      browser.download(8, SCRIPT, finalUrl);
      await flush();
      expect(browser.calls.cancel).toEqual([8]);
    });

    it("地址不是有效脚本时，恢复被暂停的下载", async () => {
      open.mockResolvedValueOnce(false);
      browser.navigate(1, SCRIPT);
      browser.download(9, SCRIPT);
      await flush();
      expect(browser.calls.resume).toEqual([9]);
      expect(browser.calls.cancel).toEqual([]);
    });

    it("与脚本链接无关的下载不处理", async () => {
      browser.navigate(1, SCRIPT);
      browser.download(10, "https://example.com/other.zip");
      await flush();
      expect(browser.calls.pause).toEqual([]);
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
