import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import type { ScriptLoadInfo } from "../service_worker/types";
import type { TScriptInfo } from "@App/app/repo/scripts";
import { initEnvInfo, ScriptExecutor } from "./script_executor";
import { encodeRValue } from "@App/pkg/utils/message_value";
import type { ValueUpdateDataEncoded } from "./types";
import { compileInjectScript, compilePreInjectScript, compileScriptCode } from "./utils";
import { pageAddEventListener } from "@Packages/message/common";
import { SCRIPT_REGISTRAR } from "../service_worker/runtime.consts";
import { extractUrlPatterns } from "@App/pkg/utils/url_matcher";

const styleUrl = "https://example.com/style.css";
const secondStyleUrl = "https://example.com/second-style.css";

function makeScript(overrides: Partial<ScriptLoadInfo & Pick<TScriptInfo, "requireCssResource">> = {}): ScriptLoadInfo {
  return {
    uuid: "executor-test-uuid",
    name: "Executor test",
    namespace: "executor.test",
    type: 1,
    status: 1,
    sort: 0,
    runStatus: "complete",
    createtime: Date.now(),
    checktime: Date.now(),
    code: "",
    value: {},
    flag: "executor-test-flag",
    resource: {},
    metadata: {},
    originalMetadata: {},
    metadataStr: "",
    userConfigStr: "",
    ...overrides,
  };
}

const bridgeKey = "executor-test-key";
const envInfo = initEnvInfo;

// 换上全新的页面 window，返回在其中执行注册代码的方法
function openPage(props: Record<string, unknown> = {}) {
  const page: Record<string, any> = { location: window.location, ...props };
  vi.stubGlobal("window", page);
  const inject = (code: string) =>
    new Function("window", "performance", code)(page, { addEventListener: pageAddEventListener });
  return { page, inject };
}

function mockStyleSheets() {
  class MockCSSStyleSheet {
    cssText = "";

    replaceSync(css: string) {
      this.cssText = css;
    }
  }

  vi.stubGlobal("CSSStyleSheet", MockCSSStyleSheet);
  let sheets: CSSStyleSheet[] = [];
  vi.spyOn(document, "adoptedStyleSheets", "get").mockImplementation(() => [...sheets]);
  vi.spyOn(document, "adoptedStyleSheets", "set").mockImplementation((value: CSSStyleSheet[]) => {
    sheets = [...value];
  });
  return () => sheets.map((sheet) => (sheet as CSSStyleSheet & { cssText: string }).cssText);
}

describe("ScriptExecutor", () => {
  const originalWindow = window;

  afterEach(() => {
    vi.stubGlobal("window", originalWindow);
    vi.restoreAllMocks();
  });

  describe("脚本登记", () => {
    const script = makeScript({ metadata: { grant: ["none"] } });
    const early = makeScript({
      metadata: { grant: ["none"], "run-at": ["document-start"], "early-start": [""] },
    });
    let run: ReturnType<typeof vi.fn>;
    let executor: ScriptExecutor;

    beforeEach(() => {
      run = vi.fn();
      vi.stubGlobal("run", run);
      executor = new ScriptExecutor({} as Message, {} as Message);
    });

    it("脚本先登记、名单后到达时执行一次", () => {
      const { inject } = openPage();
      executor.listenScripts(bridgeKey, envInfo);

      inject(compileInjectScript(script, "run(...arguments)", bridgeKey));
      expect(run).not.toHaveBeenCalled();
      executor.startScripts([script], envInfo);

      expect(run).toHaveBeenCalledExactlyOnceWith(
        { GM: expect.anything(), GM_info: expect.anything() },
        script.name,
        expect.any(Function)
      );
    });

    it("读取没有存过的值时，得不到页面在 Object.prototype 上定义的同名属性", () => {
      const { inject } = openPage();
      const target = makeScript({ metadata: { grant: ["GM_getValue"] }, value: { saved: "script" } });
      executor.listenScripts(bridgeKey, envInfo);
      inject(compileInjectScript(target, "", bridgeKey));
      executor.startScripts([target], envInfo);
      const { sandboxContext } = executor.execScriptMap.get(target.uuid)!;

      const page = Object.prototype as unknown as Record<string, unknown>;
      page.unsavedKey = "page";
      try {
        expect(sandboxContext!.GM_getValue("saved")).toBe("script");
        expect(sandboxContext!.GM_getValue("unsavedKey")).toBeUndefined();
      } finally {
        delete page.unsavedKey;
      }
    });

    it.each([["名单先到达"], ["运行时先就绪"]])("普通脚本的注册代码先于运行时执行、随后%s时，执行一次", (order) => {
      const { inject } = openPage();

      inject(compileInjectScript(script, "run()", bridgeKey));
      if (order === "名单先到达") executor.startScripts([script], envInfo);
      executor.listenScripts(bridgeKey, envInfo);
      if (order === "运行时先就绪") executor.startScripts([script], envInfo);

      expect(run).toHaveBeenCalledOnce();
    });

    it.each([
      ["普通脚本", script, compileInjectScript],
      ["早期脚本", early, compilePreInjectScript],
    ])("%s的代码从注册代码的首行开始，报错行号不偏移", (_, target, compile) => {
      const [firstLine] = compile(target, "/* script body */", bridgeKey).split("\n");

      expect(firstLine).toContain("/* script body */");
    });

    it("名单先到达、脚本后登记时执行一次，重复登记不再执行", () => {
      const { inject } = openPage();
      executor.listenScripts(bridgeKey, envInfo);
      const code = compileInjectScript(script, "run()", bridgeKey);

      executor.startScripts([script], envInfo);
      expect(run).not.toHaveBeenCalled();
      inject(code);
      inject(code);

      expect(run).toHaveBeenCalledOnce();
    });

    it("不执行名单之外的脚本", () => {
      const { inject } = openPage();
      executor.listenScripts(bridgeKey, envInfo);

      inject(compileInjectScript(makeScript({ flag: "unlisted" }), "run()", bridgeKey));
      executor.startScripts([script], envInfo);

      expect(run).not.toHaveBeenCalled();
    });

    it("密钥不符的登记没有任何效果，不影响脚本自身的登记", () => {
      const { page, inject } = openPage();
      const forged = vi.fn();
      executor.listenScripts(bridgeKey, envInfo);

      for (const key of [undefined, "", "other-key"]) {
        expect(page[SCRIPT_REGISTRAR](key, script.flag, forged)).toBeUndefined();
        expect(page[SCRIPT_REGISTRAR](key, early.flag, forged, early)).toBeUndefined();
      }
      executor.startScripts([script], envInfo);
      page[SCRIPT_REGISTRAR]("other-key", script.flag, forged);
      inject(compileInjectScript(script, "run()", bridgeKey));

      expect(forged).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledOnce();
    });

    it.each([
      ["页面未占用同名属性", {}],
      ["页面已占用同名属性", { [SCRIPT_REGISTRAR]: () => {} }],
    ])("%s时，登记入口都不可改写、删除和枚举", (_, props) => {
      const { page } = openPage(props);
      executor.listenScripts(bridgeKey, envInfo);
      const registrar = page[SCRIPT_REGISTRAR];

      expect(Reflect.set(page, SCRIPT_REGISTRAR, () => {})).toBe(false);
      expect(Reflect.defineProperty(page, SCRIPT_REGISTRAR, { value: () => {} })).toBe(false);
      expect(Reflect.deleteProperty(page, SCRIPT_REGISTRAR)).toBe(false);
      expect(page[SCRIPT_REGISTRAR]).toBe(registrar);
      expect(Object.keys(page)).not.toContain(SCRIPT_REGISTRAR);
    });

    it.each([["运行时先就绪"], ["注册代码先执行"]])("%s时，早期脚本不等名单立即执行，且只执行一次", (order) => {
      const { inject } = openPage();
      const code = compilePreInjectScript(early, "run(...arguments)", bridgeKey);

      if (order === "运行时先就绪") executor.listenScripts(bridgeKey, envInfo);
      inject(code);
      if (order === "注册代码先执行") executor.listenScripts(bridgeKey, envInfo);

      expect(run).toHaveBeenCalledExactlyOnceWith(
        { GM: expect.anything(), GM_info: expect.anything() },
        early.name,
        expect.any(Function)
      );
      executor.startScripts([early], { ...envInfo, userLanguage: "ja-JP" });
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0][0].GM_info.userLanguage).toBe("ja-JP");
    });

    it("早期脚本按正则规则再次匹配当前网址，不符合时略过", () => {
      const { inject } = openPage({ location: { href: "https://example.com/private" } });
      executor.listenScripts(bridgeKey, envInfo);
      const compile = (rule: string) =>
        compilePreInjectScript(
          { ...early, scriptUrlPatterns: extractUrlPatterns([`@include ${rule}`]) },
          `run(${JSON.stringify(rule)})`,
          bridgeKey
        );

      inject(compile("/^https:\\/\\/example\\.com\\/public/"));
      inject(compile("/^https:\\/\\/example\\.com\\/private/"));

      expect(run.mock.calls).toEqual([["/^https:\\/\\/example\\.com\\/private/"]]);
    });

    it.each([
      ["普通脚本", script, compileInjectScript],
      ["早期脚本", early, compilePreInjectScript],
    ])("%s的代码与 @require 都读不到密钥", (_, target, compile) => {
      const { inject } = openPage();
      executor.listenScripts(bridgeKey, envInfo);
      const probe = `{
        const self = arguments.callee, registrar = window["${SCRIPT_REGISTRAR}"];
        run([
          () => [...arguments].join(), () => self, () => self.caller, () => new Error().stack,
          () => registrar, () => registrar.caller, () => registrar.arguments[0],
        ].map((read) => { try { return String(read()); } catch (e) { return e.name; } }));
      }`;
      const code = compileScriptCode(
        {
          ...target,
          metadata: { ...target.metadata, require: ["lib"] },
          resource: { lib: { url: "lib", content: probe, contentType: "text/javascript" } },
        } as unknown as ScriptLoadInfo,
        probe
      );

      inject(compile(target, code, bridgeKey));
      if (target === script) executor.startScripts([script], envInfo);

      expect(run).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(run.mock.calls)).not.toContain(bridgeKey);
    });

    it("@unwrap 脚本不经登记入口交付，仍应用 @require-css，且不执行页面放置的同名函数", () => {
      const styles = mockStyleSheets();
      const forged = vi.fn();
      const unwrap = makeScript({
        metadata: { grant: ["none"], unwrap: [""], "require-css": [styleUrl] },
        requireCssResource: { [styleUrl]: { content: "body { color: red; }", contentType: "text/css" } },
      });
      openPage({ [unwrap.flag]: forged });
      executor.listenScripts(bridgeKey, envInfo);

      executor.startScripts([unwrap], envInfo);

      expect(styles()).toEqual(["body { color: red; }"]);
      expect(forged).not.toHaveBeenCalled();
    });
  });

  it("页面改写 Map 迭代器后，投递值更新与更新早期脚本都不暴露脚本执行实例", () => {
    const executor = new ScriptExecutor({} as Message, {} as Message);
    const early = makeScript({ metadata: { grant: ["none"], "run-at": ["document-start"], "early-start": [""] } });
    const { inject } = openPage();
    executor.listenScripts(bridgeKey, envInfo);
    inject(compilePreInjectScript(early, "", bridgeKey));
    const exec = executor.execScriptMap.get(early.uuid)!;
    const valueUpdate = vi.spyOn(exec, "valueUpdate").mockImplementation(() => {});

    const iteratorPrototype = Object.getPrototypeOf(new Map().values());
    const next: () => IteratorResult<unknown> = iteratorPrototype.next;
    const seen: unknown[] = [];
    iteratorPrototype.next = function () {
      const result = Reflect.apply(next, this, []);
      seen.push(result.value);
      return result;
    };
    try {
      executor.valueUpdate({ uuid: early.uuid } as ValueUpdateDataEncoded);
      executor.startScripts([early], { ...envInfo, userLanguage: "ja-JP" });
    } finally {
      iteratorPrototype.next = next;
    }

    expect(valueUpdate).toHaveBeenCalledOnce();
    expect(exec.named?.GM_info.userLanguage).toBe("ja-JP");
    expect(seen.includes(exec)).toBe(false);
  });

  it("页面在 Object.prototype 上设访问器时，读不到脚本函数与消息桥", () => {
    const executor = new ScriptExecutor({} as Message, {} as Message);
    const scriptFunc = vi.fn();
    const seen: unknown[] = [];
    Object.defineProperty(Object.prototype, "globalInjection", {
      configurable: true,
      get() {
        seen.push(this);
        return undefined;
      },
    });
    try {
      executor.execScriptEntry({
        scriptLoadInfo: makeScript({ metadata: { grant: ["GM_log"] } }),
        scriptFlag: "",
        envInfo,
        scriptFunc,
      });
    } finally {
      delete (Object.prototype as Record<string, unknown>).globalInjection;
    }

    expect(scriptFunc).toHaveBeenCalledOnce();
    expect(seen).toEqual([]);
  });

  describe("resource execution", () => {
    let styles: () => string[];

    beforeEach(() => {
      styles = mockStyleSheets();
    });

    it("injects every resolved @require-css resource in declaration order", () => {
      const script = makeScript({
        metadata: { "require-css": [styleUrl, secondStyleUrl] },
        resource: {
          [secondStyleUrl]: {
            url: secondStyleUrl,
            content: "body { color: blue; }",
            base64: "",
            hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
            type: "require-css",
            link: {},
            contentType: "text/css",
            createtime: Date.now(),
          },
          [styleUrl]: {
            url: styleUrl,
            content: "body { color: red; }",
            base64: "",
            hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
            type: "require-css",
            link: {},
            contentType: "text/css",
            createtime: Date.now(),
          },
        },
      });

      const executor = new ScriptExecutor({} as Message, {} as Message);
      executor.execScriptEntry({
        scriptLoadInfo: script,
        scriptFlag: script.flag,
        envInfo: initEnvInfo,
        scriptFunc: () => undefined,
      });

      expect(styles()).toEqual(["body { color: red; }", "body { color: blue; }"]);
    });

    it("uses the category-specific CSS resource when a key collides", () => {
      const script = makeScript({
        metadata: { "require-css": [styleUrl] },
        resource: {
          [styleUrl]: {
            url: styleUrl,
            content: "not css",
            base64: "",
            hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
            type: "resource",
            link: {},
            contentType: "text/plain",
            createtime: Date.now(),
          },
        },
        requireCssResource: {
          [styleUrl]: {
            content: "body { color: green; }",
            contentType: "text/css",
          },
        },
      });

      const executor = new ScriptExecutor({} as Message, {} as Message);
      executor.execScriptEntry({
        scriptLoadInfo: script,
        scriptFlag: script.flag,
        envInfo: initEnvInfo,
        scriptFunc: () => undefined,
      });

      expect(styles()).toEqual(["body { color: green; }"]);
    });
  });

  // run-at document-end/idle 的脚本代码到对应时机才注入；pageLoad 之后、注入之前到达的值更新不能丢
  it("脚本代码到达前收到的值更新会写进它的初始值", () => {
    vi.stubGlobal("run", vi.fn());
    const { inject } = openPage();
    const executor = new ScriptExecutor({} as Message, {} as Message);
    const script = makeScript({ uuid: "pending", value: { k: "old", removed: 1 } });
    executor.listenScripts(bridgeKey, envInfo);
    executor.startScripts([script], envInfo);

    executor.valueUpdate({
      uuid: "pending",
      storageName: "pending",
      sender: { runFlag: "other", tabId: 2 },
      valueUpdated: true,
      entries: [
        ["k", encodeRValue("new"), encodeRValue("old")],
        ["removed", encodeRValue(undefined), encodeRValue(1)],
      ],
    });
    inject(compileInjectScript(script, "run()", bridgeKey));

    expect(executor.execScriptMap.get("pending")!.scriptRes.value).toEqual({ k: "new" });
  });
});
