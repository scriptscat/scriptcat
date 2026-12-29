import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  compileScriptCode,
  compileScript,
  compileScriptletCode,
  isScriptletUnwrap,
  addStyle,
  addStyleSheet,
  trimScriptInfo,
  scheduleScriptExec,
  compileInjectScriptByFlag,
  compilePageScript,
  waitBody,
} from "./utils";
import { PAGE_SCRIPT_LAUNCHER } from "../service_worker/runtime.consts";
import type { SCMetadata, ScriptLoadInfo, ScriptRunResource } from "@App/app/repo/scripts";
import type { ScriptFunc } from "./types";
import { startScript } from "./page/script_scope";
import { RuleType, type URLRuleEntry } from "@App/pkg/utils/url_matcher";

// 设置 console mock 来避免测试输出污染
vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("utils", () => {
  describe.concurrent("compileScriptCode", () => {
    const createMockScriptRes = (overrides: Partial<ScriptRunResource> = {}): ScriptRunResource => ({
      uuid: "test-uuid",
      name: "Test Script",
      namespace: "test.namespace",
      type: 1,
      status: 1,
      sort: 0,
      runStatus: "complete",
      createtime: Date.now(),
      checktime: Date.now(),
      code: "console.log('test');",
      value: {},
      flag: "test-flag",
      resource: {},
      metadata: {},
      originalMetadata: {},
      ...overrides,
    });

    it.concurrent("应该正确编译基本脚本代码", () => {
      const scriptRes = createMockScriptRes({
        name: "Basic Script",
        code: "console.log('hello world');",
      });

      const result = compileScriptCode(scriptRes);

      expect(result).toContain("console.log('hello world');");
      expect(result).toContain("//# sourceURL=");
      expect(result).toContain("Basic%20Script.user.js");
    });

    it.concurrent("脚本可用 return 与顶层 await，this 为传入的上下文，读不到包装函数的参数", async () => {
      const scriptRes = createMockScriptRes({
        metadata: { require: ["lib"] },
        resource: { lib: { url: "lib", content: "var fromLib = this;" } } as unknown as ScriptRunResource["resource"],
        code: "return [this, fromLib, value, await Promise.resolve('awaited'), arguments.length]; // 行尾注释",
      });
      const context = {};
      const func = compileScript(compileScriptCode(scriptRes));

      const result = await startScript(func, { context, named: { value: "named" } });

      expect(result).toEqual([context, context, "named", "awaited", 0]);
      expect(result[0]).toBe(context);
      expect(result[1]).toBe(context);
    });

    it("脚本与 @require 直接调用页面函数时，调用栈上没有以上下文为 this 的栈帧", async () => {
      const context = {};
      // 相当于被页面改写过的内置方法，返回能否从调用栈取得上下文。
      // 须为非严格函数且不用 map：V8 遇到严格函数后会隐藏其外层栈帧的 this
      const pageHook = new Function(
        "context",
        `return function () {
          const { prepareStackTrace } = Error;
          Error.prepareStackTrace = (_, sites) => sites;
          const sites = new Error().stack;
          Error.prepareStackTrace = prepareStackTrace;
          for (const site of sites) if (site.getThis() === context) return true;
          return false;
        }`
      )(context);
      const scriptRes = createMockScriptRes({
        metadata: { require: ["lib"] },
        resource: {
          lib: { url: "lib", content: "var fromLib = pageHook();" },
        } as unknown as ScriptRunResource["resource"],
        code: `const direct = pageHook();
          const nested = (function () { return pageHook(); })();
          await null;
          const resumed = pageHook();
          const control = (function () { return pageHook(); }).call(this);
          return { fromLib, direct, nested, resumed, control };`,
      });
      const func = compileScript(compileScriptCode(scriptRes));

      const result = await startScript(func, { context, named: { pageHook } });

      // control：脚本自己以上下文为 this 调用的函数仍能被看到，说明检测有效
      expect(result).toEqual({ fromLib: false, direct: false, nested: false, resumed: false, control: true });
    });

    it.concurrent("@require 以 var 声明同名变量时，仍读写上下文中的值", async () => {
      const scriptRes = createMockScriptRes({
        metadata: { require: ["lib"] },
        resource: {
          lib: { url: "lib", content: "var provided = provided || 'polyfill'; var own = 'lib';" },
        } as unknown as ScriptRunResource["resource"],
        code: "return [provided, own];",
      });
      const func = compileScript(compileScriptCode(scriptRes));

      const result = await startScript(func, { context: {}, named: { provided: "context" } });

      expect(result).toEqual(["context", "lib"]);
    });

    // 沙盒的成员抄自 window，网页能在其中放任何名称
    it.concurrent("上下文里的同名成员不能遮蔽包装代码用到的变量，取得上下文", async () => {
      const received: unknown[] = [];
      const looked = new Set<PropertyKey>();
      const context: Record<PropertyKey, unknown> = new Proxy(
        {
          fromScript: 1,
          arguments: [1, 2, 3].map(
            () =>
              (...args: unknown[]) =>
                received.push(args)
          ),
        },
        {
          has(target, name) {
            looked.add(name);
            return Reflect.has(target, name);
          },
        }
      );
      const code = "return [fromScript, fromLib, this === context, arguments.length];";
      const scriptRes = createMockScriptRes({
        metadata: { require: ["lib"] },
        resource: { lib: { url: "lib", content: "var fromLib = 2;" } } as unknown as ScriptRunResource["resource"],
        code: code.replace("context", "self()"),
      });
      context.self = () => context;

      const result = await startScript(compileScript(compileScriptCode(scriptRes)), { context: {}, named: context });

      expect(result).toEqual([1, 2, false, 0]);
      expect(received).toEqual([]);
      expect([...looked].sort()).toEqual(["fromLib", "fromScript", "self"]);
    });

    it.concurrent("应该处理自定义脚本代码参数", () => {
      const scriptRes = createMockScriptRes();
      const customCode = "alert('custom code');";

      const result = compileScriptCode(scriptRes, customCode);

      expect(result).toContain("alert('custom code');");
      expect(result).not.toContain("console.log('test');");
    });

    it.concurrent("应该包含 require 资源", () => {
      const scriptRes = createMockScriptRes({
        metadata: {
          require: ["https://example.com/lib1.js", "https://example.com/lib2.js"],
        },
        resource: {
          "https://example.com/lib1.js": {
            url: "https://example.com/lib1.js",
            content: "// Library 1 content",
            base64: "",
            hash: {
              md5: "test",
              sha1: "test",
              sha256: "test",
              sha384: "test",
              sha512: "test",
            },
            type: "require",
            link: {},
            contentType: "text/javascript",
            createtime: Date.now(),
          },
          "https://example.com/lib2.js": {
            url: "https://example.com/lib2.js",
            content: "// Library 2 content",
            base64: "",
            hash: {
              md5: "test",
              sha1: "test",
              sha256: "test",
              sha384: "test",
              sha512: "test",
            },
            type: "require",
            link: {},
            contentType: "text/javascript",
            createtime: Date.now(),
          },
        },
      });

      const result = compileScriptCode(scriptRes);

      expect(result).toContain("// Library 1 content");
      expect(result).toContain("// Library 2 content");
      expect(result.indexOf("// Library 1 content")).toBeLessThan(result.indexOf("// Library 2 content"));
    });

    it.concurrent("应该从 category-specific resource map 编译冲突 key 的 require", () => {
      const sharedUrl = "https://example.com/shared.js";
      const scriptRes = createMockScriptRes({
        metadata: { require: [sharedUrl] },
        resource: {
          [sharedUrl]: {
            url: "https://example.com/wrong-resource.txt",
            content: "wrong resource content",
            base64: "",
            hash: {
              md5: "test",
              sha1: "test",
              sha256: "test",
              sha384: "test",
              sha512: "test",
            },
            type: "resource",
            link: {},
            contentType: "text/plain",
            createtime: Date.now(),
          },
        },
        resourceByType: {
          require: {
            [sharedUrl]: {
              url: sharedUrl,
              content: "correct library content",
              base64: "",
              hash: {
                md5: "test",
                sha1: "test",
                sha256: "test",
                sha384: "test",
                sha512: "test",
              },
              type: "require",
              link: {},
              contentType: "text/javascript",
              createtime: Date.now(),
            },
          },
          "require-css": {},
          resource: {},
        },
      });

      const result = compileScriptCode(scriptRes);

      expect(result).toContain("correct library content");
      expect(result).not.toContain("wrong resource content");
    });

    it.concurrent("应该忽略不存在的 require 资源", () => {
      const scriptRes = createMockScriptRes({
        metadata: {
          require: ["https://example.com/missing.js", "https://example.com/existing.js"],
        },
        resource: {
          "https://example.com/existing.js": {
            url: "https://example.com/existing.js",
            content: "// Existing content",
            base64: "",
            hash: {
              md5: "test",
              sha1: "test",
              sha256: "test",
              sha384: "test",
              sha512: "test",
            },
            type: "require",
            link: {},
            contentType: "text/javascript",
            createtime: Date.now(),
          },
        },
      });

      const result = compileScriptCode(scriptRes);

      expect(result).toContain("// Existing content");
      expect(result).not.toContain("missing.js");
    });

    it.concurrent("应该正确处理脚本名称中的特殊字符", () => {
      const scriptRes = createMockScriptRes({
        name: "Test Script with 中文 & Special!@#$%^&*() Characters",
      });

      const result = compileScriptCode(scriptRes);

      expect(result).toContain("sourceURL=");
      // 验证 encodeURI 被正确应用
      expect(chrome.runtime.getURL).toHaveBeenCalledWith(
        "/Test%20Script%20with%20%E4%B8%AD%E6%96%87%20&%20Special!@#$%25%5E&*()%20Characters.user.js"
      );
    });

    it.concurrent("应该处理空的 metadata", () => {
      const scriptRes = createMockScriptRes({
        metadata: {},
      });

      const result = compileScriptCode(scriptRes);

      expect(() => compileScript(result)).not.toThrow();
    });

    it.concurrent("应该处理 undefined require", () => {
      const scriptRes = createMockScriptRes({
        metadata: {
          require: undefined,
        },
      });

      const result = compileScriptCode(scriptRes);

      expect(() => compileScript(result)).not.toThrow();
    });

    it.concurrent("应该处理 @run-at context-menu", () => {
      const scriptRes = createMockScriptRes({
        name: 'ScriptCat\'s demo for "context-menu"',
        code: "console.log(567); // testing",
        metadata: {
          "run-at": ["context-menu"],
        },
      });

      const result = compileScriptCode(scriptRes);

      expect(result).toBeDefined();
      expect(result).toContain(
        `GM_registerMenuCommand(("ScriptCat's demo for \\"context-menu\\""), ()=>{\nconsole.log(567); // testing\n}, {nested:false});\n`
      );
    });

    it.concurrent("@run-at context-menu 的包装不得屏蔽脚本体自己的 GM_registerMenuCommand", () => {
      const scriptRes = createMockScriptRes({
        name: "menu registering script",
        code: 'GM_registerMenuCommand("Own Item", () => {});',
        metadata: {
          "run-at": ["context-menu"],
        },
      });

      const result = compileScriptCode(scriptRes);

      // 曾经在回调开头把 GM_registerMenuCommand 连同 window./GM. 上的引用一起置为 undefined，
      // 于是任何在脚本体里注册菜单的脚本一点菜单就 TypeError 中断，自己的菜单项也永远注册不上
      expect(result).not.toContain("GM_registerMenuCommand=undefined");
      expect(result).not.toContain("window.GM_registerMenuCommand");
      expect(result).not.toContain("GM.registerMenuCommand");
    });
  });

  describe("trimScriptInfo resource selection", () => {
    const assetName = "asset";
    const assetDeclaration = `${assetName} https://example.com/asset.bin`;
    const libraryUrl = "https://example.com/library.js";
    const styleUrl = "https://example.com/style.css";
    const resourceGrants = [
      "GM_getResourceText",
      "GM.getResourceText",
      "GM_getResourceURL",
      "GM.getResourceUrl",
      "GM.getResourceURL",
      "GM_getResourceUrl",
    ];

    const resource = (url: string, content: string) => ({
      url,
      content,
      base64: "",
      hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
      type: "resource" as const,
      link: {},
      contentType: "text/plain",
      createtime: Date.now(),
    });

    const createScript = (metadata: SCMetadata, resourceKeys: string[]) =>
      ({
        uuid: "trim-test-uuid",
        name: "Trim test",
        namespace: "trim.test",
        type: 1,
        status: 1,
        sort: 0,
        runStatus: "complete",
        createtime: Date.now(),
        checktime: Date.now(),
        code: "",
        value: {},
        flag: "trim-test-flag",
        resource: Object.fromEntries(
          resourceKeys.map((key) => [
            key,
            resource(
              key === assetName ? "https://example.com/asset.bin" : key,
              key === libraryUrl ? "library content" : key === styleUrl ? "body { color: red; }" : "asset content"
            ),
          ])
        ),
        metadata,
        originalMetadata: {},
      }) as unknown as ScriptLoadInfo;

    it.each([
      {
        name: "drops @resource without a resource grant",
        metadata: { resource: [assetDeclaration] },
        resourceKeys: [assetName],
        expected: [],
      },
      {
        name: "drops @resource for ordinary @grant none",
        metadata: { grant: ["none"], resource: [assetDeclaration] },
        resourceKeys: [assetName],
        expected: [],
      },
      {
        name: "does not forward @require after Service Worker compilation",
        metadata: { require: [libraryUrl] },
        resourceKeys: [libraryUrl],
        expected: [],
      },
      {
        name: "keeps @require-css independently of resource grants",
        metadata: { "require-css": [styleUrl] },
        resourceKeys: [styleUrl],
        expected: [],
        expectedCss: [styleUrl],
      },
      {
        name: "keeps CSS and granted @resource but not compiled @require",
        metadata: {
          grant: ["GM_getResourceText"],
          resource: [assetDeclaration],
          require: [libraryUrl],
          "require-css": [styleUrl],
        },
        resourceKeys: [assetName, libraryUrl, styleUrl],
        expected: [assetName],
        expectedCss: [styleUrl],
      },
      {
        name: "keeps CSS when @grant none disables resource APIs",
        metadata: {
          grant: ["none", "GM_getResourceText"],
          resource: [assetDeclaration],
          "require-css": [styleUrl],
        },
        resourceKeys: [assetName, styleUrl],
        expected: [],
        expectedCss: [styleUrl],
      },
    ])("$name", ({ metadata, resourceKeys, expected, expectedCss }) => {
      const trimmed = trimScriptInfo(createScript(metadata, resourceKeys));

      expect(Object.keys(trimmed.resource).sort()).toEqual(expected.sort());
      expect(Object.keys(trimmed.requireCssResource || {}).sort()).toEqual((expectedCss || []).sort());
    });

    it.each(resourceGrants)("keeps @resource for %s", (grant) => {
      const script = createScript({ grant: [grant], resource: [assetDeclaration] }, [assetName]);
      script.resourceByType = {
        require: {},
        "require-css": {},
        resource: { [assetName]: script.resource[assetName] },
      };
      const trimmed = trimScriptInfo(script);

      expect(Object.keys(trimmed.resource)).toEqual([assetName]);
    });

    it("keeps a resource grant in context-menu scripts after removing none", () => {
      const trimmed = trimScriptInfo(
        createScript(
          {
            grant: ["none", "GM_getResourceText"],
            resource: [assetDeclaration],
            "run-at": ["context-menu"],
          },
          [assetName]
        )
      );

      expect(Object.keys(trimmed.resource)).toEqual([assetName]);
    });

    it("keeps category-specific values when resource keys collide", () => {
      const sharedKey = "https://example.com/shared";
      const script = createScript(
        {
          grant: ["GM_getResourceText"],
          resource: [`${sharedKey} https://example.com/data.txt`],
          "require-css": [sharedKey],
        },
        [sharedKey]
      );
      script.resourceByType = {
        require: { [sharedKey]: resource(sharedKey, "library content") },
        "require-css": { [sharedKey]: resource(sharedKey, "body { color: red; }") },
        resource: { [sharedKey]: resource("https://example.com/data.txt", "resource content") },
      };

      const trimmed = trimScriptInfo(script);

      expect(trimmed.resource[sharedKey]?.content).toBe("resource content");
      expect(trimmed.requireCssResource?.[sharedKey]?.content).toBe("body { color: red; }");
    });

    it("does not expose malformed @resource declarations", () => {
      const script = createScript(
        {
          grant: ["GM_getResourceText"],
          resource: [assetName, `${assetName} https://example.com/asset.bin extra`],
        },
        [assetName]
      );

      expect(Object.keys(trimScriptInfo(script).resource)).toEqual([]);
    });

    it("does not mutate the full resource map while trimming", () => {
      const script = createScript(
        {
          grant: ["GM_getResourceText"],
          resource: [assetDeclaration],
          require: [libraryUrl],
          "require-css": [styleUrl],
        },
        [assetName, libraryUrl, styleUrl]
      );
      const originalResourceKeys = Object.keys(script.resource);

      const trimmed = trimScriptInfo(script);

      expect(Object.keys(script.resource)).toEqual(originalResourceKeys);
      expect(trimmed.resource[assetName]).toEqual({
        base64: "",
        content: "asset content",
        contentType: "text/plain",
      });
    });

    it("does not expose service-worker URL-pattern bookkeeping to the page bridge", () => {
      const script = createScript({}, []) as ScriptLoadInfo & { originalUrlPatterns?: unknown };
      script.originalUrlPatterns = [];

      const trimmed = trimScriptInfo(script);

      expect(Object.hasOwn(trimmed, "originalUrlPatterns")).toBe(false);
    });
  });

  describe("compileScript", () => {
    it.concurrent("应该返回一个函数", () => {
      const code = "return 'test result';";
      const result = compileScript(code);

      expect(typeof result).toBe("function");
    });

    it.concurrent("应该编译并执行简单代码", () => {
      const func: ScriptFunc = compileScript("return arguments[0].value;");

      expect(func({ value: 10 })).toBe(10);
    });

    it.concurrent("应该处理异步代码", async () => {
      const code = `
        return new Promise(resolve => {
          setTimeout(() => resolve(arguments[0].value * 2), 10);
        });
      `;
      const func: ScriptFunc = compileScript(code);

      const result = await func({ value: 5 });

      expect(result).toBe(10);
    });

    it.concurrent("应该正确处理错误", () => {
      const code = "throw new Error('Test error');";
      const func: ScriptFunc = compileScript(code);

      expect(() => func({})).toThrow("Test error");
    });
  });

  describe("scheduleScriptExec", () => {
    // @run-at 的时机由执行环境调度：随 pageLoad 下发代码的脚本没有浏览器注册的 runAt，已注册脚本的 flag 也总是在
    // 浏览器 runAt 之后才挂上，所以这里对两类脚本都是唯一且足够的闸
    const withReadyState = (state: DocumentReadyState, fn: () => void) => {
      Object.defineProperty(document, "readyState", { configurable: true, get: () => state });
      try {
        fn();
      } finally {
        delete (document as unknown as Record<string, unknown>).readyState;
      }
    };

    it("document-start 立即执行", () => {
      const exec = vi.fn();
      withReadyState("loading", () => scheduleScriptExec({ "run-at": ["document-start"] }, exec));
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it("context-menu 立即执行：脚本体本身已延后到菜单回调，注册要尽早", () => {
      const exec = vi.fn();
      withReadyState("loading", () => scheduleScriptExec({ "run-at": ["context-menu"] }, exec));
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it("document-body 在 body 已存在时直接执行", () => {
      const exec = vi.fn();
      withReadyState("loading", () => scheduleScriptExec({ "run-at": ["document-body"] }, exec));
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it("document-end 等到 DOMContentLoaded 才执行", () => {
      const exec = vi.fn();
      withReadyState("loading", () => scheduleScriptExec({ "run-at": ["document-end"] }, exec));
      expect(exec).not.toHaveBeenCalled();

      document.dispatchEvent(new Event("DOMContentLoaded"));
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it("document-end 在 DOM 已就绪时直接执行", () => {
      const exec = vi.fn();
      withReadyState("interactive", () => scheduleScriptExec({ "run-at": ["document-end"] }, exec));
      expect(exec).toHaveBeenCalledTimes(1);
    });

    // 让出一个宏任务，不是为了等待时间流逝，而是排在被调度的回调之后观察它
    const nextMacrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    it("document-idle 在 DOM 就绪后让出一个宏任务再执行，不等 load", async () => {
      const exec = vi.fn();
      withReadyState("loading", () => scheduleScriptExec({ "run-at": ["document-idle"] }, exec));
      expect(exec).not.toHaveBeenCalled();

      document.dispatchEvent(new Event("DOMContentLoaded"));
      expect(exec).not.toHaveBeenCalled();

      await nextMacrotask();
      expect(exec).toHaveBeenCalledTimes(1);
    });

    // 没写 @run-at 时浏览器默认就是 document_idle，调度侧必须对齐
    it("没写 @run-at 时按 document-idle 调度", async () => {
      const exec = vi.fn();
      withReadyState("loading", () => scheduleScriptExec({}, exec));
      expect(exec).not.toHaveBeenCalled();

      document.dispatchEvent(new Event("DOMContentLoaded"));
      await nextMacrotask();
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it("document-idle 在整页已加载完时直接执行", () => {
      const exec = vi.fn();
      withReadyState("complete", () => scheduleScriptExec({ "run-at": ["document-idle"] }, exec));
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it("脚本抛错不会打断调度方", () => {
      const exec = vi.fn(() => {
        throw new Error("boom");
      });
      expect(() => withReadyState("complete", () => scheduleScriptExec({}, exec))).not.toThrow();
      expect(exec).toHaveBeenCalledTimes(1);
    });
  });

  describe("addStyle", () => {
    afterEach(() => {
      // 清理 DOM
      document.head.innerHTML = "";
      document.body.innerHTML = "";
      document.documentElement.replaceChildren(document.head, document.body);
    });

    it("应该创建并添加 style 元素到 head", () => {
      const css = "body { background: red; }";

      const styleElement = addStyle(css);

      expect(styleElement).toBeInstanceOf(HTMLStyleElement);
      expect(styleElement.textContent).toBe(css);
      expect(document.head.contains(styleElement)).toBe(true);
    });

    it("应该在没有 head 时添加到 documentElement", () => {
      // 移除 head 元素
      const head = document.head;
      head.remove();

      const css = ".test { color: blue; }";
      const styleElement = addStyle(css);

      expect(styleElement).toBeInstanceOf(HTMLStyleElement);
      expect(styleElement.textContent).toBe(css);
      expect(document.documentElement.contains(styleElement)).toBe(true);

      // 恢复 head 元素以便其他测试
      document.documentElement.appendChild(head);
    });

    it("应该处理空的 CSS 字符串", () => {
      const css = "";

      const styleElement = addStyle(css);

      expect(styleElement.textContent).toBe("");
      expect(document.head.contains(styleElement)).toBe(true);
    });

    it("应该处理复杂的 CSS 规则", () => {
      const css = `
        .container {
          display: flex;
          justify-content: center;
          align-items: center;
        }
        
        @media (max-width: 768px) {
          .container {
            flex-direction: column;
          }
        }
        
        .item:hover {
          transform: scale(1.1);
          transition: transform 0.3s ease;
        }
      `;

      const styleElement = addStyle(css);

      expect(styleElement.textContent).toBe(css);
      expect(document.head.contains(styleElement)).toBe(true);
    });

    it("应该允许添加多个样式", () => {
      const css1 = ".class1 { color: red; }";
      const css2 = ".class2 { color: blue; }";

      const style1 = addStyle(css1);
      const style2 = addStyle(css2);

      expect(document.head.contains(style1)).toBe(true);
      expect(document.head.contains(style2)).toBe(true);
      expect(style1.textContent).toBe(css1);
      expect(style2.textContent).toBe(css2);
      expect(document.head.children.length).toBeGreaterThanOrEqual(2);
    });

    it("应该返回添加的 style 元素", () => {
      const css = ".return-test { font-size: 14px; }";

      const returnedElement = addStyle(css);
      const queriedElement = document.querySelector("style");

      expect(returnedElement).toBe(queriedElement);
      expect(returnedElement?.textContent).toBe(css);
    });
  });

  describe("addStyleSheet", () => {
    // 简单的 CSSStyleSheet mock，适配 DOM 测试环境
    beforeEach(() => {
      class MockCSSStyleSheet {
        cssText = "";
        replaceSync(css: string) {
          this.cssText = css;
        }
      }
      vi.stubGlobal("CSSStyleSheet", MockCSSStyleSheet);
      //@ts-expect-error
      if (!document.adoptedStyleSheets) document.adoptedStyleSheets = undefined;
      let adoptedSheets = [] as CSSStyleSheet[];
      const getSpy = vi.spyOn(document, "adoptedStyleSheets", "get");
      const setSpy = vi.spyOn(document, "adoptedStyleSheets", "set");

      // FrozenArray
      getSpy.mockImplementation(() => [...adoptedSheets]);
      setSpy.mockImplementation((value: CSSStyleSheet[]) => {
        adoptedSheets = Array.isArray(value) ? [...value] : [];
      });
    });

    afterEach(() => {
      vi.restoreAllMocks(); // Restores spies + stubGlobal
      vi.resetAllMocks(); // Clears call history
    });

    it("应该创建并返回 CSSStyleSheet 实例，并添加到 adoptedStyleSheets", () => {
      const css = "body { background: red; }";

      const sheet = addStyleSheet(css);

      expect(sheet).toBeInstanceOf(CSSStyleSheet);
      expect((sheet as any).cssText).toBe(css);

      const adopted = (document as any).adoptedStyleSheets as CSSStyleSheet[];
      expect(adopted.includes(sheet)).toBe(true);
    });

    it("应该在已有样式表的基础上追加新的样式表", () => {
      const existing = new (CSSStyleSheet as any)();
      (existing as any).replaceSync("html { color: black; }");

      (document as any).adoptedStyleSheets = [existing];

      const css = ".test { color: blue; }";
      const newSheet = addStyleSheet(css);

      const adopted = (document as any).adoptedStyleSheets as CSSStyleSheet[];

      expect(adopted.length).toBe(2);
      expect(adopted[0]).toBe(existing);
      expect(adopted[1]).toBe(newSheet);
      expect((newSheet as any).cssText).toBe(css);
    });

    it("应该处理空的 CSS 字符串", () => {
      const css = "";

      const sheet = addStyleSheet(css);

      expect(sheet).toBeInstanceOf(CSSStyleSheet);
      expect((sheet as any).cssText).toBe("");

      const adopted = (document as any).adoptedStyleSheets as CSSStyleSheet[];
      expect(adopted.includes(sheet)).toBe(true);
    });

    it("应该允许添加多个样式表", () => {
      const css1 = ".class1 { color: red; }";
      const css2 = ".class2 { color: blue; }";

      const sheet1 = addStyleSheet(css1);
      const sheet2 = addStyleSheet(css2);

      const adopted = (document as any).adoptedStyleSheets as CSSStyleSheet[];

      expect(adopted.length).toBe(2);
      expect(adopted[0]).toBe(sheet1);
      expect(adopted[1]).toBe(sheet2);
      expect((sheet1 as any).cssText).toBe(css1);
      expect((sheet2 as any).cssText).toBe(css2);
    });

    it("应该返回刚刚添加到 adoptedStyleSheets 末尾的样式表", () => {
      const css = ".return-test { font-size: 14px; }";

      const returnedSheet = addStyleSheet(css);

      const adopted = (document as any).adoptedStyleSheets as CSSStyleSheet[];
      const lastSheet = adopted[adopted.length - 1];

      expect(returnedSheet).toBe(lastSheet);
      expect((returnedSheet as any).cssText).toBe(css);
    });
  });

  describe.concurrent("isScriptletUnwrap", () => {
    it.concurrent("@unwrap 为空值时返回 true", () => {
      expect(isScriptletUnwrap({ unwrap: [""] })).toBe(true);
    });

    it.concurrent("@unwrap 为 true 时返回 true", () => {
      expect(isScriptletUnwrap({ unwrap: ["true"] })).toBe(true);
    });

    it.concurrent("没有 @unwrap 时返回 false", () => {
      expect(isScriptletUnwrap({})).toBe(false);
    });

    it.concurrent("@unwrap 为 false 时返回 false", () => {
      expect(isScriptletUnwrap({ unwrap: ["false"] })).toBe(false);
    });
  });

  describe.concurrent("compileScriptletCode", () => {
    const createMockScriptRes = (
      overrides: Partial<ScriptRunResource> = {},
      scriptUrlPatterns: URLRuleEntry[] = []
    ): { scriptRes: ScriptRunResource; scriptUrlPatterns: URLRuleEntry[] } => ({
      scriptRes: {
        uuid: "test-uuid",
        name: "Unwrap Script",
        namespace: "test.namespace",
        type: 1,
        status: 1,
        sort: 0,
        runStatus: "complete",
        createtime: Date.now(),
        checktime: Date.now(),
        code: "console.log('unwrap');",
        value: {},
        flag: "test-flag",
        resource: {},
        metadata: { unwrap: [""] },
        originalMetadata: {},
        ...overrides,
      },
      scriptUrlPatterns,
    });

    it.concurrent("应该正确编译基本 unwrap 脚本", () => {
      const patterns: URLRuleEntry[] = [
        {
          ruleType: RuleType.MATCH_INCLUDE,
          ruleContent: ["https", "example.com", "*"],
          ruleTag: "match",
          patternString: "https://example.com/*",
        },
      ];
      const { scriptRes } = createMockScriptRes({}, patterns);

      const result = compileScriptletCode(scriptRes, scriptRes.code, patterns);

      // 包含脚本代码
      expect(result).toContain("console.log('unwrap');");
      // 包含 sourceURL
      expect(result).toContain("sourceURL=");
      expect(chrome.runtime.getURL).toHaveBeenCalledWith("/Unwrap%20Script.user.js");
      // 包含 URL 条件包裹 (if(...){...})
      expect(result).toMatch(/^if\(/);
      // 直接在页面执行，不留下全局属性
      const page = {};
      const log = vi.fn();
      new Function("window", "location", "console", result)(page, { href: "https://example.com/" }, { log });
      expect(log).toHaveBeenCalledExactlyOnceWith("unwrap");
      expect(page).toEqual({});
    });

    it.concurrent("应该包含 require 资源", () => {
      const patterns: URLRuleEntry[] = [
        {
          ruleType: RuleType.MATCH_INCLUDE,
          ruleContent: ["*", "example.com", "*"],
          ruleTag: "match",
          patternString: "*://example.com/*",
        },
      ];
      const { scriptRes } = createMockScriptRes(
        {
          metadata: {
            unwrap: [""],
            require: ["https://cdn.example.com/lib.js"],
          },
          resource: {
            "https://cdn.example.com/lib.js": {
              url: "https://cdn.example.com/lib.js",
              content: "var libLoaded = true;",
              base64: "",
              hash: { md5: "t", sha1: "t", sha256: "t", sha384: "t", sha512: "t" },
              type: "require",
              link: {},
              contentType: "text/javascript",
              createtime: Date.now(),
            },
          },
        },
        patterns
      );

      const result = compileScriptletCode(scriptRes, scriptRes.code, patterns);

      expect(result).toContain("var libLoaded = true;");
      expect(result).toContain("console.log('unwrap');");
    });

    it.concurrent("应该包含 URL 条件检查代码", () => {
      const patterns: URLRuleEntry[] = [
        {
          ruleType: RuleType.MATCH_INCLUDE,
          ruleContent: ["https", "example.com", "*"],
          ruleTag: "match",
          patternString: "https://example.com/*",
        },
        {
          ruleType: RuleType.MATCH_EXCLUDE,
          ruleContent: ["https", "example.com", "admin/*"],
          ruleTag: "match",
          patternString: "https://example.com/admin/*",
        },
      ];
      const { scriptRes } = createMockScriptRes({}, patterns);

      const result = compileScriptletCode(scriptRes, scriptRes.code, patterns);

      // 生成的代码应包含 embeddedPatternChecker 调用
      expect(result).toContain("location.href");
      // if 条件包裹
      expect(result).toMatch(/^if\(/);
    });
  });
});

describe("由 content.js 放进页面的脚本代码", () => {
  it("求值得到只凭登记函数登记脚本的函数，自身不接触 window", () => {
    const code = compileInjectScriptByFlag("flag", "return arguments.length", {
      via: "launch",
      key: "key",
      notice: "n",
    });
    const start = new Function("window", "performance", `return (${code})`)(undefined, undefined);
    const register = vi.fn();
    start(register);

    expect(register).toHaveBeenCalledExactlyOnceWith("key", "flag", expect.any(Function), undefined);
    expect(String(start)).not.toContain('"key"');
  });
});

describe("compilePageScript", () => {
  const code = 'run("</script>", `\\n${1}`);\n// "quoted"';
  const inject = (page: object, addEventListener = vi.fn()) => {
    new Function("window", "performance", compilePageScript(code, { user: "user-key", notice: "ready" }))(page, {
      addEventListener,
    });
    return addEventListener;
  };

  it("content.js 已就绪时，立即把原样的代码与密钥交给它", () => {
    const launch = vi.fn();
    inject({ [PAGE_SCRIPT_LAUNCHER]: launch });

    expect(launch).toHaveBeenCalledExactlyOnceWith("user-key", code);
  });

  it("先于 content.js 执行时，等到入口就绪后交出一次；网页提前或重复发出通知没有影响", () => {
    const page: Record<string, unknown> = {};
    const [[eventName, onNotified]] = inject(page).mock.calls;
    onNotified();
    const launch = vi.fn();
    page[PAGE_SCRIPT_LAUNCHER] = launch;
    onNotified();
    onNotified();

    expect(eventName).toBe("ready");
    expect(launch).toHaveBeenCalledExactlyOnceWith("user-key", code);
  });

  it("等待时交给网页可改写的方法的内容里没有密钥与脚本代码", () => {
    const [[eventName, onNotified]] = inject({}).mock.calls;
    expect(`${eventName}${onNotified}`).not.toMatch(/user-key|quoted/);
  });
});

describe("waitBody", () => {
  it("body 已存在时立即执行", () => {
    const callback = vi.fn();
    waitBody(callback);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("body 一出现就执行且只执行一次，不必等到 DOMContentLoaded", async () => {
    const body = document.body;
    const callback = vi.fn();
    body.remove();
    try {
      waitBody(callback);
      document.head.appendChild(document.createElement("meta")).remove();
      await Promise.resolve();
      expect(callback).not.toHaveBeenCalled();

      document.documentElement.appendChild(body);
      await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1), { timeout: 100, interval: 5 });

      document.dispatchEvent(new Event("DOMContentLoaded"));
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      if (!document.body) document.documentElement.appendChild(body);
    }
  });
});
