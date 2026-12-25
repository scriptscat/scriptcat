import type { BrowserContext } from "@playwright/test";
import { installScript, installScripts, test, expect } from "./page-site";
import { installScriptByCode, openOptionsPage } from "./utils";

type PageWindow = Window & { scriptValue: string };

const WORLDS = ["page", "content"] as const;

/** 强制停止扩展的 Service Worker 并等到新实例出现。重启后 targetId 不变且间隔很短，因此按 contextId 判断 */
async function stopServiceWorker(context: BrowserContext, extensionId: string) {
  const page = await openOptionsPage(context, extensionId);
  const contextId = () =>
    page.evaluate(async () => {
      const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.BACKGROUND] });
      return contexts[0]?.contextId;
    });
  const before = await contextId();
  expect(before).toBeDefined();
  const cdp = await context.newCDPSession(page);
  const { targetInfos } = await cdp.send("Target.getTargets");
  const worker = targetInfos.find((target) => target.type === "service_worker" && target.url.includes(extensionId));
  expect(worker).toBeDefined();
  await cdp.send("Target.closeTarget", { targetId: worker!.targetId });
  await expect.poll(contextId).not.toBe(before);
  await page.close();
}

test.describe("脚本与页面的兼容行为", () => {
  for (const [title, grants, target] of [
    ["@grant none 的脚本", ["none"], "window"],
    ["声明 GM 的脚本", ["GM_getValue", "unsafeWindow"], "unsafeWindow"],
  ] as const) {
    test(`${title}可读写页面的 ${target}`, async ({ context, extensionId, site }) => {
      site.pages.set("/window", `<script>window.pageValue = "from page"</script>`);
      await installScript(context, extensionId, {
        path: "/window",
        grants: [...grants],
        body: `${target}.scriptValue = "from script"; report(${target}.pageValue);`,
      });

      const page = await context.newPage();
      await page.goto(`${site.origin}/window`);
      await expect(page.locator("html")).toHaveAttribute("data-result", "from page");
      expect(await page.evaluate(() => (window as unknown as PageWindow).scriptValue)).toBe("from script");
    });
  }

  test("脚本在动态执行的代码里可经 window 使用 GM", async ({ context, extensionId, site }) => {
    const use = (name: string) => `window.GM_setValue("${name}", "ok"); return window.GM_getValue("${name}");`;
    await installScript(context, extensionId, {
      path: "/dynamic",
      grants: ["GM_setValue", "GM_getValue"],
      body: `const module = URL.createObjectURL(
          new Blob([${JSON.stringify(`export default (window) => { ${use("import")} }`)}], { type: "text/javascript" })
        );
        report([
          eval(${JSON.stringify(`(() => { ${use("eval")} })()`)}),
          new Function("window", ${JSON.stringify(use("Function"))})(window),
          (await import(module)).default(window),
          typeof Reflect.get(globalThis, "GM_setValue"),
        ]);`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/dynamic`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "ok,ok,ok,function");
  });

  test("脚本把 window 交给页面里的模块后，模块可使用其上的 GM", async ({ context, extensionId, site }) => {
    // vite-plugin-monkey 的开发模式即如此：脚本只负责交出 window，业务代码由开发服务器以模块形式加载
    const entry = `const { GM_setValue, GM_getValue, GM_info, GM } = document["__monkeyWindow-e2e"];
      GM_setValue("key", "ok");
      const result = [GM_getValue("key"), GM_info.script.version, typeof GM.setValue];
      document.documentElement.setAttribute("data-result", String(result));`;
    await installScript(context, extensionId, {
      path: "/dev-server",
      grants: ["GM_setValue", "GM_getValue", "GM.setValue"],
      body: `document["__monkeyWindow-e2e"] = window;
        const script = document.createElement("script");
        script.type = "module";
        script.src = URL.createObjectURL(new Blob([${JSON.stringify(entry)}], { type: "text/javascript" }));
        document.head.append(script);`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/dev-server`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "ok,1.0.0,function");
  });

  for (const world of WORLDS) {
    test(`@early-start 的 @inject-into ${world} 脚本先于页面执行并可使用 GM`, async ({
      context,
      extensionId,
      site,
    }) => {
      site.pages.set("/early", `<script>document.documentElement.setAttribute("data-page", "ran")</script>`);
      await installScript(context, extensionId, {
        path: "/early",
        grants: ["GM.setValue", "GM.getValue"],
        headers: [`@inject-into ${world}`, "@run-at document-start", "@early-start"],
        body: `const page = document.documentElement.getAttribute("data-page");
          await GM.setValue("key", "saved");
          report([page, await GM.getValue("key")]);`,
      });

      const page = await context.newPage();
      await page.goto(`${site.origin}/early`);
      await expect(page.locator("html")).toHaveAttribute("data-result", ",saved");
      await expect(page.locator("html")).toHaveAttribute("data-page", "ran");
    });
  }

  test("离开页面时首次 GM_setValue 能保存", async ({ context, extensionId, site }) => {
    await installScript(context, extensionId, {
      path: "/leave",
      grants: ["GM_setValue", "GM_getValue"],
      body: `if (location.search) addEventListener("pagehide", () => GM_setValue("key", "saved"));
        report(GM_getValue("key", "none"));`,
    });

    const page = await context.newPage();
    const html = page.locator("html");
    await page.goto(`${site.origin}/leave?write`);
    await expect(html).toHaveAttribute("data-result", "none");
    await expect(async () => {
      await page.goto(`${site.origin}/leave`);
      await expect(html).toHaveAttribute("data-result", "saved", { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
  });

  test("运行时在脚本之后注册时，各运行时机的脚本都能运行", async ({ context, extensionId, site }) => {
    const timings = {
      start: ["@run-at document-start"],
      body: ["@run-at document-body"],
      end: ["@run-at document-end"],
      idle: ["@run-at document-idle"],
      early: ["@run-at document-start", "@early-start"],
    };
    const scripts = WORLDS.flatMap((world) =>
      Object.entries(timings).map(([timing, headers]) => ({
        path: "/order",
        result: `${world}-${timing}`,
        grants: ["GM_getValue"],
        headers: [`@inject-into ${world}`, ...headers],
        body: `report(GM_getValue("key", "ran"));`,
      }))
    );
    await installScripts(context, extensionId, scripts);
    // 扩展升级等整体重新注册后，运行时排在脚本之后，浏览器会先执行脚本
    const options = await openOptionsPage(context, extensionId);
    const lastIds = await options.evaluate(async () => {
      const runtimes = await chrome.userScripts.getScripts({ ids: ["scriptcat-content"] });
      await chrome.userScripts.unregister({ ids: runtimes.map((script) => script.id) });
      await chrome.userScripts.register(runtimes);
      return (await chrome.userScripts.getScripts()).slice(-1).map((script) => script.id);
    });
    expect(lastIds).toEqual(["scriptcat-content"]);

    const page = await context.newPage();
    await page.goto(`${site.origin}/order`);
    const html = page.locator("html");
    for (const { result } of scripts) await expect.soft(html).toHaveAttribute(`data-${result}`, "ran");
  });

  test("Service Worker 重启后，已打开的页面和新页面里的脚本都能使用 GM", async ({ context, extensionId, site }) => {
    await installScripts(
      context,
      extensionId,
      WORLDS.map((world) => ({
        path: "/restart",
        result: world,
        grants: ["GM.setValue", "GM.getValue"],
        headers: [`@inject-into ${world}`],
        body: `const save = async (value) => { await GM.setValue("key", value); report(await GM.getValue("key")); };
          addEventListener("save-again", () => save("again"));
          await save("first");`,
      }))
    );
    const opened = await context.newPage();
    await opened.goto(`${site.origin}/restart`);
    for (const world of WORLDS) await expect(opened.locator("html")).toHaveAttribute(`data-${world}`, "first");

    await stopServiceWorker(context, extensionId);

    await opened.evaluate(() => dispatchEvent(new Event("save-again")));
    for (const world of WORLDS) await expect(opened.locator("html")).toHaveAttribute(`data-${world}`, "again");
    const fresh = await context.newPage();
    await fresh.goto(`${site.origin}/restart`);
    for (const world of WORLDS) await expect(fresh.locator("html")).toHaveAttribute(`data-${world}`, "first");
  });

  test("已注册代码与存储的通道密钥不一致时，Service Worker 重启后恢复正常", async ({ context, extensionId, site }) => {
    const uuid = await installScript(context, extensionId, {
      path: "/stale",
      grants: ["GM.setValue", "GM.getValue"],
      body: `await GM.setValue("key", "saved"); report(await GM.getValue("key"));`,
    });
    const options = await openOptionsPage(context, extensionId);
    const newKeys = { main: "e2e-replaced-main-key", user: "e2e-replaced-user-key" };
    await options.evaluate((keys) => chrome.storage.local.set({ bridge_keys: keys }), newKeys);

    await stopServiceWorker(context, extensionId);
    await options.evaluate(() => chrome.runtime.sendMessage({ action: "serviceWorker/script/getAllScripts" }));

    // 各注册代码中带有的新密钥。启动页面运行时的注册只需要 user
    const registeredKeys = () =>
      options.evaluate(async (keys) => {
        const scripts = await chrome.userScripts.getScripts();
        const used = (code = "") => Object.entries(keys).flatMap(([name, key]) => (code.includes(key) ? [name] : []));
        return Object.fromEntries(scripts.map(({ id, js }) => [id, used(js?.[0].code)]));
      }, newKeys);
    await expect.poll(registeredKeys, { timeout: 10_000 }).toEqual({
      "scriptcat-content": ["main", "user"],
      [uuid]: ["main", "user"],
      [`scriptcat-start-${uuid}`]: ["user"],
    });
    const page = await context.newPage();
    await page.goto(`${site.origin}/stale`);
    await expect(page.locator("html")).toHaveAttribute("data-result", "saved");
  });

  test("只有将运行页面脚本的文档才启动页面运行时", async ({ context, extensionId, site }) => {
    const frame = (path: string) => `<iframe src="${path}"></iframe>`;
    site.pages.set("/start-top", frame("/start-child") + frame("/other"));
    const script = { grants: ["GM_getValue"], body: `report(GM_getValue("key", "ran"));` };
    await installScripts(context, extensionId, [
      { ...script, path: "/start-", result: "top", headers: ["@noframes"] },
      { ...script, path: "/content-only", result: "content", headers: ["@inject-into content"] },
    ]);
    const page = await context.newPage();
    // 登记入口由页面运行时定义且不可删除，用来判断它是否启动过
    const startedIn = () =>
      Promise.all(
        page
          .frames()
          .map(async (f) => [
            new URL(f.url()).pathname,
            await f.evaluate((id) => `#scriptcat-${id}` in window, extensionId),
          ])
      ).then(Object.fromEntries);

    await page.goto(`${site.origin}/start-top`);
    await expect(page.locator("html")).toHaveAttribute("data-top", "ran");
    expect(await startedIn()).toEqual({ "/start-top": true, "/start-child": false, "/other": false });

    await page.goto(`${site.origin}/content-only`);
    await expect(page.locator("html")).toHaveAttribute("data-content", "ran");
    expect(await startedIn()).toEqual({ "/content-only": false });
  });

  test("页面锁死内置对象后才轮到执行的脚本仍能使用 GM", async ({ context, extensionId, site }) => {
    const lockBuiltIns = `<script>
        for (const [target, key] of [[Object, "keys"], [Array.prototype, "push"], [EventTarget.prototype, "dispatchEvent"]]) {
          const native = target[key];
          const value = function (...args) { return Reflect.apply(native, this, args); };
          Object.defineProperty(target, key, { value, writable: false, configurable: false });
        }
      </script>`;
    site.pages.set("/late", lockBuiltIns);
    site.pages.set("/delivered", lockBuiltIns);
    const timings = ["document-body", "document-end", "document-idle"];
    const body = `GM_setValue("key", "saved"); report(GM_getValue("key"));`;
    const grants = ["GM_setValue", "GM_getValue"];
    await installScripts(
      context,
      extensionId,
      timings.map((timing) => ({ path: "/late", result: timing, grants, headers: [`@run-at ${timing}`], body }))
    );
    // 没有 scheme 的正则收不窄网域，代码随 pageLoad 下发。单独占一页：它偶尔早于页面脚本到达，会替其他脚本启动运行时
    await installScriptByCode(
      context,
      extensionId,
      `// ==UserScript==
// @name         late delivered script
// @namespace    https://e2e.test/script-compat
// @version      1.0.0
// @include      /:\\d+\\/delivered$/
// @grant        GM_setValue
// @grant        GM_getValue
// ==/UserScript==
GM_setValue("key", "saved");
document.documentElement.setAttribute("data-delivered", GM_getValue("key"));`
    );

    const page = await context.newPage();
    await page.goto(`${site.origin}/late`);
    const html = page.locator("html");
    for (const timing of timings) await expect.soft(html).toHaveAttribute(`data-${timing}`, "saved");

    await page.goto(`${site.origin}/delivered`);
    await expect(html).toHaveAttribute("data-delivered", "saved");
  });

  test("官网等白名单网站没有页面脚本时，仍能查询脚本是否已安装", async ({ context, extensionId, site }) => {
    await installScripts(context, extensionId, [{ path: "/elsewhere", grants: ["none"], body: "" }]);
    await context.route("http://scriptcat.org/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body></body></html>" })
    );
    const page = await context.newPage();
    await page.goto("http://scriptcat.org/");
    const installed = await page.evaluate(
      () =>
        new Promise((resolve) =>
          (window.external as unknown as { Scriptcat: App.ExternalScriptCat }).Scriptcat.isInstalled(
            "script /elsewhere",
            "https://e2e.test/page-site",
            resolve
          )
        )
    );
    expect(installed).toMatchObject({ installed: true, version: "1.0.0" });
    expect(site.requests).toEqual([]);
  });

  test("子 frame 里的脚本都能运行并使用 GM", async ({ context, extensionId, site }) => {
    site.pages.set(
      "/frames",
      `<script>
        addEventListener("message", (e) => document.documentElement.setAttribute("data-" + e.data, "saved"));
      </script>
      <iframe src="/frames-child?normal"></iframe>
      <iframe src="/frames-child?sandboxed" sandbox="allow-scripts"></iframe>
      <iframe id="reused"></iframe>
      <script>
        // 导航前访问过初始空文档，导航后的文档会沿用同一个 window
        const frame = document.getElementById("reused");
        frame.contentWindow.touched = true;
        frame.src = "/frames-child?reused";
      </script>`
    );
    await installScripts(
      context,
      extensionId,
      WORLDS.map((world) => ({
        path: "/frames-child",
        result: world,
        grants: ["GM.setValue", "GM.getValue"],
        headers: [`@inject-into ${world}`],
        body: `await GM.setValue(location.search, "saved");
          if (await GM.getValue(location.search) === "saved") top.postMessage(location.search.slice(1) + "-${world}", "*");`,
      }))
    );

    const page = await context.newPage();
    await page.goto(`${site.origin}/frames`);
    for (const frame of ["normal", "sandboxed", "reused"]) {
      for (const world of WORLDS) {
        await expect.soft(page.locator("html")).toHaveAttribute(`data-${frame}-${world}`, "saved");
      }
    }
  });

  test("同页不同环境的脚本共享 @storageName 时，互相收到值变更", async ({ context, extensionId, site }) => {
    const environments = {
      page: ["@inject-into page"],
      content: ["@inject-into content"],
      early: ["@inject-into page", "@run-at document-start", "@early-start"],
    };
    const names = Object.keys(environments);
    await installScripts(
      context,
      extensionId,
      Object.entries(environments).map(([name, headers]) => ({
        path: "/shared",
        result: name,
        grants: ["GM_setValue", "GM_addValueChangeListener"],
        headers: ["@storageName e2e-shared", ...headers],
        body: `const received = [];
          GM_addValueChangeListener("key", (key, oldValue, value, remote) => {
            received.push(value + ":" + remote);
            report(received.join());
          });
          addEventListener("write-${name}", () => GM_setValue("key", "from-${name}"));
          report("ready");`,
      }))
    );
    const page = await context.newPage();
    await page.goto(`${site.origin}/shared`);
    const html = page.locator("html");
    for (const name of names) await expect(html).toHaveAttribute(`data-${name}`, "ready");

    const expected: Record<string, string[]> = Object.fromEntries(names.map((name) => [name, []]));
    for (const writer of names) {
      await page.evaluate((writer) => dispatchEvent(new Event(`write-${writer}`)), writer);
      for (const name of names) {
        expected[name].push(`from-${writer}:${name !== writer}`);
        await expect(html).toHaveAttribute(`data-${name}`, expected[name].join());
      }
    }
  });

  test("GM_openInTab 的 onclose 在两种环境都会触发", async ({ context, extensionId, site }) => {
    await installScripts(
      context,
      extensionId,
      WORLDS.map((world) => ({
        path: "/opener",
        result: world,
        grants: ["GM_openInTab"],
        headers: [`@inject-into ${world}`],
        body: `const tab = GM_openInTab(location.origin + "/opened?${world}", { active: false });
          tab.onclose = () => report("closed");`,
      }))
    );
    const page = await context.newPage();
    await page.goto(`${site.origin}/opener`);

    for (const world of WORLDS) {
      const findTab = () => context.pages().find((tab) => tab.url().endsWith(`/opened?${world}`));
      await expect.poll(() => findTab() !== undefined).toBe(true);
      await findTab()!.close();
      await expect(page.locator("html")).toHaveAttribute(`data-${world}`, "closed");
    }
  });

  test("页面改动过内置对象时，脚本仍能使用 GM", async ({ context, extensionId, site }) => {
    const changes = {
      冻结内置对象: `for (const type of [Object, Array, Function, Map, Set, Promise, EventTarget, Event, Error]) {
          Object.freeze(type.prototype);
          Object.freeze(type);
        }`,
      "替换 Function.prototype.bind": `Function.prototype.bind = function (self) {
          const fn = this, args = [].slice.call(arguments, 1);
          return function () { return fn.apply(self, args.concat([].slice.call(arguments))); };
        };`,
      "包装 Promise 与 addEventListener": `const add = EventTarget.prototype.addEventListener;
        EventTarget.prototype.addEventListener = function (type, fn, options) {
          return add.call(this, type, typeof fn === "function" ? function () { return fn.apply(this, arguments); } : fn, options);
        };
        window.Promise = class extends Promise {};`,
      "以旧式写法替换 CustomEvent": `window.CustomEvent = function (type, init = {}) {
          const event = document.createEvent("CustomEvent");
          event.initCustomEvent(type, init.bubbles, init.cancelable, init.detail);
          return event;
        };`,
      "在数组与对象原型上定义 toJSON": `Array.prototype.toJSON = Object.prototype.toJSON = function () { return "page"; };`,
      "替换 Map": `window.Map = function () { throw new Error("not a real Map"); };`,
      "替换 performance": `Object.defineProperty(window, "performance", { value: {} });`,
    };
    await installScript(context, extensionId, {
      path: "/changed",
      grants: ["GM_setValue", "GM_getValue", "GM.setValue", "GM_addElement", "GM_xmlhttpRequest"],
      headers: ["@connect 127.0.0.1"],
      body: `GM_setValue("sync", { list: [1, 2] });
        await GM.setValue("async", "ok");
        const element = GM_addElement("i", { textContent: "text" });
        GM_xmlhttpRequest({
          url: location.origin + "/xhr",
          onload: (response) => report([GM_getValue("sync").list.length, GM_getValue("async"), element.textContent, response.status]),
          onerror: () => report("xhr error"),
        });`,
    });

    const page = await context.newPage();
    for (const [change, code] of Object.entries(changes)) {
      site.pages.set("/changed", `<script>${code}</script>`);
      await page.goto(`${site.origin}/changed`);
      await expect.soft(page.locator("html"), change).toHaveAttribute("data-result", "2,ok,text,200");
    }
  });

  test("其他扩展抢先留下无法撤下的访问器时，脚本仍能使用 GM", async ({ context, extensionId, site }) => {
    // 常见于保持页面激活的扩展与广告拦截规则。以父页面代替另一个扩展，在脚本之前改动子 frame
    const lockAccessors = () => {
      const frame = document.createElement("iframe");
      frame.src = "/locked?hold";
      document.body.append(frame);
      const timer = setInterval(() => {
        const target = frame.contentWindow as any;
        if (target.location.pathname !== "/locked") return;
        clearInterval(timer);
        if (target.document.documentElement) return; // 改动晚于文档建立，不放行正文，用例会因脚本未运行而失败
        const get = () => false;
        Object.defineProperty(target.document, "hidden", { get });
        Object.defineProperty(target.document, "cookie", { get });
        Object.defineProperty(target.performance, "timeOrigin", { get });
        Object.defineProperty(target.Object.prototype, "unknownToRuntime", { get });
        Object.defineProperty(target.Element.prototype, "unknownToRuntime", { get });
        // 已有的属性须写明 configurable 才会锁死
        for (const name of ["navigator", "screen", "innerWidth", "devicePixelRatio", "localStorage", "opener"]) {
          Object.defineProperty(target, name, { get, configurable: false });
        }
        void fetch("/release");
      }, 1);
    };
    site.pages.set("/locker", `<script>(${lockAccessors.toString()})()</script>`);
    await installScript(context, extensionId, {
      path: "/locked",
      grants: ["GM_setValue", "GM_getValue"],
      body: `GM_setValue("key", "ok"); report([GM_getValue("key"), document.hidden, ({}).unknownToRuntime, unsafeWindow.innerWidth]);`,
    });

    const page = await context.newPage();
    await page.goto(`${site.origin}/locker`);
    await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-result", "ok,false,false,false");
  });

  test("@early-start 脚本在隐身窗口中一启动就读到正确的 isIncognito，页面脚本不能借此得知是否隐身", async ({
    context,
    extensionId,
    site,
  }) => {
    for (const world of ["page", "content"]) {
      await installScript(context, extensionId, {
        path: "/incognito",
        grants: ["GM_xmlhttpRequest"],
        headers: ["@early-start", "@run-at document-start", `@inject-into ${world}`, "@connect 127.0.0.1"],
        body: `const { isIncognito } = GM_info;
          GM_xmlhttpRequest({ url: location.origin + "/script?${world}=" + isIncognito });`,
        result: world,
      });
    }
    site.pages.set(
      "/incognito",
      `<script>
        const ask = (env) => !performance.dispatchEvent(new CustomEvent("scriptcat.incognito." + env, { cancelable: true }));
        fetch("/asked?" + [ask("it"), ask("ct")]);
      </script>`
    );
    const received = () =>
      site.requests
        .map(({ url }) => url!)
        .filter((url) => /^\/(script|asked)/.test(url))
        .sort();

    const page = await context.newPage();
    await page.goto(`${site.origin}/incognito`);
    await expect.poll(received).toEqual(["/asked?false,false", "/script?content=false", "/script?page=false"]);

    site.requests.length = 0;
    const options = await openOptionsPage(context, extensionId);
    await options.evaluate((url) => chrome.windows.create({ incognito: true, url }), `${site.origin}/incognito`);
    await expect.poll(received).toEqual(["/asked?false,false", "/script?content=true", "/script?page=true"]);
  });
});
