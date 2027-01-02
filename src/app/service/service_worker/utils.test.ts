import { describe, it, expect, vi, afterEach } from "vitest";
import {
  isBase64,
  parseUrlSRI,
  getCombinedMeta,
  selfMetadataUpdate,
  getUserScriptRegister,
  compileInjectionCode,
  shouldAutoOpenChangelog,
  scriptURLPatternResults,
  openNotificationUrl,
  buildScriptRunResourceBasic,
  parseScriptLoadInfo,
} from "./utils";
import type { SCMetadata, Script, ScriptRunResource } from "@App/app/repo/scripts";
import { SELF_METADATA_ONLY_RUN_ON_URL } from "@App/app/repo/metadata";
import { SCRIPT_TYPE_NORMAL, SCRIPT_STATUS_ENABLE, SCRIPT_RUN_STATUS_COMPLETE } from "@App/app/repo/scripts";
import type { ScriptMatchInfo } from "./types";
import { extractUrlPatterns, RuleTypeBit } from "@App/pkg/utils/url_matcher";
import { isUrlExcluded, isUrlIncluded } from "@App/pkg/utils/match";

describe.concurrent("parseUrlSRI", () => {
  it.concurrent("should parse URL SRI", () => {
    const sha512b64 = "Pa4Jto+LuCGBHy2/POQEbTh0reuoiEXQWXGn8S7aRlhcwpVkO8+4uoZVSOqUjdCsE+77oygfu2Tl+7qGHGIWsw==";
    const url1 = `https://cdnjs.cloudflare.com/ajax/libs/jquery/3.4.0/jquery.min.js#sha512=${sha512b64}`;
    const result1 = parseUrlSRI(url1);
    expect(result1.url).toEqual("https://cdnjs.cloudflare.com/ajax/libs/jquery/3.4.0/jquery.min.js");
    expect(result1.hash).toEqual({ sha512: sha512b64 });
    const url2 = "https://example.com/script.js#md5=AbCd";
    const result2 = parseUrlSRI(url2);
    expect(result2.url).toEqual("https://example.com/script.js");
    expect(result2.hash).toEqual({ md5: "AbCd" });

    const url3 = `https://cdnjs.cloudflare.com/ajax/libs/jquery/3.4.0/jquery.min.js#sha512-${sha512b64}`;
    const result3 = parseUrlSRI(url3);
    expect(result3.url).toEqual("https://cdnjs.cloudflare.com/ajax/libs/jquery/3.4.0/jquery.min.js");
    expect(result3.hash).toEqual({ sha512: sha512b64 });
    const url4 = "https://example.com/script.js#md5-AbCd";
    const result4 = parseUrlSRI(url4);
    expect(result4.url).toEqual("https://example.com/script.js");
    expect(result4.hash).toEqual({ md5: "AbCd" });
  });
  it.concurrent("多个哈希值", () => {
    const sha512b64 = "zKeerWHHuP3ar7kX2WKBSENzb+GJytFSBL6HrR2nPSR1kOX1qjm+oHooQtbDpDBSITgyl7QXZApvDfDWvKjkUw==";
    const sha384b64 = "7qAoOXltbVP82dhxHAUje59V5r2YsVfBafyUDxEdApLPmcdhBPg1DKg1ERo0BZlK";
    const sha256hex = "95e979ec98a6d7f096e08d621246877b12bf27d87f6519de78e44a890b8d3888";
    const md5hex = "20780829333b37d19f72573fddec1bbe";
    const url1 = `https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js#sha384=${sha384b64},sha512=${sha512b64}`;
    const result1 = parseUrlSRI(url1);
    expect(result1.url).toEqual("https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js");
    expect(result1.hash).toEqual({ sha384: sha384b64, sha512: sha512b64 });
    const url2 = `https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js#sha256=${sha256hex};md5=${md5hex}`;
    const result2 = parseUrlSRI(url2);
    expect(result2.url).toEqual("https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js");
    expect(result2.hash).toEqual({ sha256: sha256hex, md5: md5hex });

    const url3 = `https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js#sha384-${sha384b64},sha512-${sha512b64}`;
    const result3 = parseUrlSRI(url3);
    expect(result3.url).toEqual("https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js");
    expect(result3.hash).toEqual({ sha384: sha384b64, sha512: sha512b64 });
    const url4 = `https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js#sha256-${sha256hex},md5-${md5hex}`;
    const result4 = parseUrlSRI(url4);
    expect(result4.url).toEqual("https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js");
    expect(result4.hash).toEqual({ sha256: sha256hex, md5: md5hex });
  });
  it.concurrent("没有哈希值", () => {
    const url = "https://example.com/script.js";
    const result = parseUrlSRI(url);
    expect(result.url).toEqual("https://example.com/script.js");
    expect(result.hash).toBeUndefined();
  });
  it.concurrent("不规则的SRI", () => {
    const url = "https://example.com/script.js#sha256"; // 格式错误不视为哈希值
    const result = parseUrlSRI(url);
    expect(result.url).toEqual("https://example.com/script.js");
    expect(result.hash).toBeUndefined();
    const url2 = "https://example.com/script.js#sha256=abc123==,md5";
    const result2 = parseUrlSRI(url2);
    expect(result2.url).toEqual("https://example.com/script.js");
    expect(result2.hash).toEqual({ sha256: "abc123==" });
    const sha256b64 = "lel57Jim1/CW4I1iEkaHexK/J9h/ZRneeORKiQuNOIg=";
    const url3 = `https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js#sha256=${sha256b64},md5`;
    const result3 = parseUrlSRI(url3);
    expect(result3.url).toEqual("https://cdn.jsdelivr.net/npm/bootstrap@5.3.7/dist/js/bootstrap.min.js");
    expect(result3.hash).toEqual({ sha256: sha256b64 });
  });
});

describe.concurrent("isBase64", () => {
  it.concurrent("should return true for valid base64 strings", () => {
    expect(isBase64("dGVzdA==")).toBe(true);
    expect(isBase64("7qAoOXltbVP82dhxHAUje59V5r2YsVfBafyUDxEdApLPmcdhBPg1DKg1ERo0BZlK")).toBe(true);
    expect(isBase64("zKeerWHHuP3ar7kX2WKBSENzb+GJytFSBL6HrR2nPSR1kOX1qjm+oHooQtbDpDBSITgyl7QXZApvDfDWvKjkUw==")).toBe(
      true
    );
  });

  it.concurrent("should return false for invalid base64 strings", () => {
    expect(isBase64("invalid_base64")).toBe(false);
    expect(isBase64("12345")).toBe(false);
    expect(isBase64("c4ca4238a0b923820dcc509a6f75849b")).toBe(false);
    expect(isBase64("356a192b7913b04c54574d18c28d46e6395428ab")).toBe(false);
    expect(isBase64("DaC17f958d2ee523a2206206994597c13D831eC7")).toBe(false);
    expect(isBase64("6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b")).toBe(false);
    expect(
      isBase64("47f05d367b0c32e438fb63e6cf4a5f35c2aa2f90dc7543f8a41a0f95ce8a40a313ab5cf36134a2068c4c969cb50db776")
    ).toBe(false);
    expect(
      isBase64(
        "4dff4ea340f0a823f15d3f4f01ab62eae0e5da579ccb851f8db9dfe84c58b2b37b89903a740e1ee172da793a6e79d560e5f7f9bd058a12a280433ed6fa46510a"
      )
    ).toBe(false);
    expect(isBase64("")).toBe(false);
  });
});

describe.concurrent("shouldAutoOpenChangelog", () => {
  it.concurrent("beta 版本更新时应该自动打开更新页面", () => {
    expect(shouldAutoOpenChangelog("1.5.0-beta")).toBe(true);
    expect(shouldAutoOpenChangelog("1.5.1-beta.2")).toBe(true);
  });

  it.concurrent("正式版仅在次版本发布时自动打开更新页面", () => {
    expect(shouldAutoOpenChangelog("1.5.0")).toBe(true);
    expect(shouldAutoOpenChangelog("1.5.1")).toBe(false);
  });
});

describe("openNotificationUrl", () => {
  const changelogUrl = "https://docs.scriptcat.org/docs/change/#1.5.0";
  const originalChrome = globalThis.chrome;

  const stubTabs = (existing: Partial<chrome.tabs.Tab> | undefined) => {
    const api = {
      get: vi.fn((tabId: number) =>
        existing?.id === tabId ? Promise.resolve(existing as chrome.tabs.Tab) : Promise.reject(new Error("No tab"))
      ),
      update: vi.fn().mockResolvedValue(undefined),
      create: vi.fn().mockResolvedValue({ id: 99 }),
      windowsUpdate: vi.fn().mockResolvedValue(undefined),
    };
    vi.stubGlobal("chrome", {
      ...originalChrome,
      tabs: { ...originalChrome.tabs, get: api.get, update: api.update, create: api.create },
      windows: { update: api.windowsUpdate },
    });
    return api;
  };

  afterEach(() => {
    vi.stubGlobal("chrome", originalChrome);
  });

  // #1769：扩展更新时已自动打开过更新日志，点击更新通知不应再开一个同样的页面
  it("记录的标签页仍停留在该页面时，应激活它并聚焦其窗口而不是新开", async () => {
    const api = stubTabs({ id: 5, windowId: 7, url: "https://docs.scriptcat.org/docs/change/#1.5.0" });

    await openNotificationUrl(changelogUrl, 5);

    expect(api.update).toHaveBeenCalledWith(5, { active: true });
    expect(api.windowsUpdate).toHaveBeenCalledWith(7, { focused: true });
    expect(api.create).not.toHaveBeenCalled();
  });

  it("页面内跳转锚点只改变 hash，仍视为同一页面", async () => {
    const api = stubTabs({ id: 5, windowId: 7, url: "https://docs.scriptcat.org/docs/change/#v1-5-0" });

    await openNotificationUrl(changelogUrl, 5);

    expect(api.update).toHaveBeenCalledWith(5, { active: true });
    expect(api.create).not.toHaveBeenCalled();
  });

  it("标签页仍在加载时以 pendingUrl 判断", async () => {
    const api = stubTabs({ id: 5, windowId: 7, url: "", pendingUrl: changelogUrl });

    await openNotificationUrl(changelogUrl, 5);

    expect(api.update).toHaveBeenCalledWith(5, { active: true });
    expect(api.create).not.toHaveBeenCalled();
  });

  it("记录的标签页已被关闭时，应新开页面", async () => {
    const api = stubTabs(undefined);

    await openNotificationUrl(changelogUrl, 5);

    expect(api.create).toHaveBeenCalledWith({ url: changelogUrl });
    expect(api.update).not.toHaveBeenCalled();
  });

  it("记录的标签页已跳转到其他页面时，不应抢占它而是新开页面", async () => {
    const api = stubTabs({ id: 5, windowId: 7, url: "https://example.com/" });

    await openNotificationUrl(changelogUrl, 5);

    expect(api.create).toHaveBeenCalledWith({ url: changelogUrl });
    expect(api.update).not.toHaveBeenCalled();
  });

  it("没有记录标签页时，应直接新开页面", async () => {
    const api = stubTabs({ id: 5, windowId: 7, url: changelogUrl });

    await openNotificationUrl(changelogUrl);

    expect(api.get).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledWith({ url: changelogUrl });
  });
});

describe.concurrent("getCombinedMeta", () => {
  const baseMetadata: SCMetadata = {
    name: ["Test Script"],
    version: ["1.0.0"],
    match: ["https://example.com/*"],
    grant: ["none"],
  };

  it.concurrent("应该合并并覆盖元数据", () => {
    const custom: SCMetadata = {
      match: ["https://custom.com/*"],
      exclude: ["https://custom.com/admin/*"],
    };

    const result = getCombinedMeta(baseMetadata, custom);

    expect(result).toEqual({
      name: ["Test Script"],
      version: ["1.0.0"],
      match: ["https://custom.com/*"],
      grant: ["none"],
      exclude: ["https://custom.com/admin/*"],
    });
  });

  it.concurrent("应该处理空的自定义元数据", () => {
    const result = getCombinedMeta(baseMetadata, {});
    expect(result).toEqual(baseMetadata);
    expect(result).not.toBe(baseMetadata); // 确保是一个新对象
  });

  it.concurrent("应该处理特殊值（undefined 和空数组）", () => {
    const custom: SCMetadata = {
      match: undefined,
      grant: [],
      exclude: ["https://admin.com/*"],
    };

    const result = getCombinedMeta(baseMetadata, custom);

    expect(result.match).toBeUndefined();
    expect(result.grant).toEqual([]);
    expect(result.exclude).toEqual(["https://admin.com/*"]);
  });

  it.concurrent("不应把 onlyRunOnUrl provenance 合并为有效 metadata", () => {
    const result = getCombinedMeta(baseMetadata, {
      [SELF_METADATA_ONLY_RUN_ON_URL]: ["*://current.example/*"],
    });

    expect(result).toEqual(baseMetadata);
  });
});

describe.concurrent("selfMetadataUpdate", () => {
  const createMockScript = (selfMetadata?: SCMetadata): Script => ({
    uuid: "test-uuid",
    name: "Test Script",
    namespace: "https://test.com",
    author: "Test Author",
    type: SCRIPT_TYPE_NORMAL,
    status: SCRIPT_STATUS_ENABLE,
    sort: 1,
    runStatus: SCRIPT_RUN_STATUS_COMPLETE,
    createtime: Date.now(),
    checktime: Date.now(),
    metadata: {
      name: ["Test Script"],
      version: ["1.0.0"],
      match: ["https://example.com/*"],
      grant: ["none"],
    },
    selfMetadata,
  });

  it.concurrent("应该添加和更新字段", () => {
    const script = createMockScript({
      exclude: ["https://admin.com/*"],
    });

    const result = selfMetadataUpdate(script, "include", new Set(["https://new.com/*"]));

    expect(result.selfMetadata).toEqual({
      exclude: ["https://admin.com/*"],
      include: ["https://new.com/*"],
    });
    expect(result).not.toBe(script);
  });

  it.concurrent("传入 undefined 应删除用户覆盖并处理空对象", () => {
    const script = createMockScript({
      exclude: ["https://admin.com/*"],
    });

    const result = selfMetadataUpdate(script, "exclude", undefined);

    expect(result.selfMetadata).toBeUndefined();
  });

  it.concurrent("传入空集合应保存为空覆盖而非删除用户覆盖", () => {
    const script = createMockScript({
      exclude: ["https://admin.com/*"],
    });

    const result = selfMetadataUpdate(script, "exclude", new Set());

    // 空覆盖代表「用户显式清空」，与 undefined(撤销覆盖、回落脚本自带 metadata) 是两回事
    expect(result.selfMetadata).toEqual({ exclude: [] });
  });

  it.concurrent("传入 undefined 应只删除指定 key，保留其他覆盖", () => {
    const script = createMockScript({
      exclude: ["https://admin.com/*"],
      match: ["https://user.com/*"],
    });

    const result = selfMetadataUpdate(script, "exclude", undefined);

    expect(result.selfMetadata).toEqual({ match: ["https://user.com/*"] });
  });

  it.concurrent("应该处理没有 selfMetadata 的脚本", () => {
    const script = createMockScript();

    const result = selfMetadataUpdate(script, "exclude", new Set(["https://new.com/*"]));

    expect(result.selfMetadata).toEqual({
      exclude: ["https://new.com/*"],
    });
  });

  it.concurrent("应该过滤非字符串值", () => {
    const script = createMockScript();
    const mixedValues = new Set(["valid", 123 as any, null as any, "another-valid"]);

    const result = selfMetadataUpdate(script, "test", mixedValues);

    expect(result.selfMetadata?.test).toEqual(["valid", "another-valid"]);
  });
});

describe.concurrent("getUserScriptRegister", () => {
  it.concurrent("should return a valid RegisteredUserScript object", () => {
    const mockScriptMatchInfo: ScriptMatchInfo = {
      uuid: "test-uuid",
      name: "Test Script",
      metadata: {
        "run-at": ["document-end"],
        noframes: [],
      },
      scriptUrlPatterns: [
        {
          ruleType: 1, // MATCH_INCLUDE
          ruleContent: "*://example.com/*",
          ruleTag: "match",
          patternString: "*://example.com/*",
        },
      ],
      originalUrlPatterns: [],
      // 其他必需字段
      namespace: "test",
      type: 1,
      status: 1,
      sort: 0,
      runStatus: "running",
      createtime: Date.now(),
      checktime: Date.now(),
    };

    const result = getUserScriptRegister(mockScriptMatchInfo);

    expect(result).toHaveProperty("registerScript");
    expect(result.registerScript.id).toBe("test-uuid");
    expect(result.registerScript.matches).toContain("*://example.com/*");
    expect(result.registerScript.allFrames).toBe(false);
    expect(result.registerScript.world).toBe("MAIN");
    expect(result.registerScript.runAt).toBe("document_end");
  });

  it.concurrent.each([
    ["普通脚本需提前注入，由页面侧等待 body", {}, "document_start"],
    ["@unwrap 脚本注入即执行、无法等待 body，保持 document_idle", { unwrap: [""] }, "document_idle"],
  ])("@run-at document-body：%s", (_title, metadata, runAt) => {
    const { registerScript } = getUserScriptRegister({
      uuid: "test-document-body",
      name: "Document Body",
      metadata: { "run-at": ["document-body"], ...metadata },
      scriptUrlPatterns: extractUrlPatterns(["@match https://example.com/*"]),
      originalUrlPatterns: [],
      namespace: "test",
      type: 1,
      status: 1,
      sort: 0,
      runStatus: "running",
      createtime: Date.now(),
      checktime: Date.now(),
    });

    expect(registerScript.runAt).toBe(runAt);
  });

  it.concurrent("不应把 userScripts 不支持的 @match scheme 交给注册 API", () => {
    const mockScriptMatchInfo: ScriptMatchInfo = {
      uuid: "test-invalid-match-scheme",
      name: "Invalid Match Scheme",
      metadata: {},
      scriptUrlPatterns: extractUrlPatterns(["@match https://*/*", "@match http://*/*", "@match notsupported://*/*"]),
      originalUrlPatterns: [],
      namespace: "test",
      type: 1,
      status: 1,
      sort: 0,
      runStatus: "running",
      createtime: Date.now(),
      checktime: Date.now(),
    };

    const { registerScript } = getUserScriptRegister(mockScriptMatchInfo);

    expect(registerScript.matches).toEqual(["https://*/*", "http://*/*"]);
  });

  it.concurrent("excludeMatches 丢弃浏览器不支持的 scheme", () => {
    const scriptMatchInfo = {
      uuid: "exclude-scheme",
      metadata: {},
      scriptUrlPatterns: extractUrlPatterns([
        "@match https://example.com/*",
        "@exclude edge://settings/*",
        "@exclude https://example.com/private/*",
      ]),
    } as unknown as ScriptMatchInfo;

    const { registerScript } = getUserScriptRegister(scriptMatchInfo);

    expect(registerScript.excludeMatches).toEqual(["https://example.com/private/*"]);
  });
});

describe.concurrent("compileInjectionCode", () => {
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
    flag: "#-test-uuid",
    resource: {},
    metadata: {},
    originalMetadata: {},
    ...overrides,
  });

  it.concurrent("unwrap 脚本走 scriptlet 编译路径", () => {
    const scriptRes = createMockScriptRes({
      metadata: { unwrap: [""] },
    });
    const patterns = extractUrlPatterns(["@match https://example.com/*"]);
    const result = compileInjectionCode(scriptRes, scriptRes.code, patterns);

    // 包含 URL 条件包裹和 flag 注册
    expect(result).toMatch(/^if\(/);
    expect(result).toContain(`window['#-test-uuid']=function(){};`);
    // 不包含沙箱封装
    expect(result).not.toContain("with(arguments[0]||this.$)");
    expect(result).not.toContain("return(async function(){");
  });

  it.concurrent("非 unwrap 脚本走普通编译路径", () => {
    const scriptRes = createMockScriptRes({
      metadata: {},
    });
    const patterns = extractUrlPatterns(["@match https://example.com/*"]);
    const result = compileInjectionCode(scriptRes, scriptRes.code, patterns);

    // 包含沙箱封装
    expect(result).toContain("with(arguments[0]||this.$)");
    expect(result).toContain("return(async function(){");
    // 使用 compileInjectScript 包裹（window[flag] = function(){...}）
    expect(result).toContain("window['#-test-uuid']");
  });

  it.concurrent(
    "script-module 脚本注入 <script type=module> 并透过 document 暴露沙盒变量（含真实授予的 GM 能力）",
    () => {
      const scriptRes = createMockScriptRes({
        metadata: { "script-module": [""], grant: ["GM.getValue", "GM.setValue"] },
      });
      const patterns = extractUrlPatterns(["@match https://example.com/*"]);
      const result = compileInjectionCode(scriptRes, scriptRes.code, patterns);

      // 仍然走普通编译路径的沙箱封装（module 包装是在沙箱之内注入），
      // 这意味着 module 拿到的 GM 与外层沙盒授予的能力（本例为 GM.getValue/GM.setValue）一致
      expect(result).toContain("with(arguments[0]||this.$)");
      expect(result).toContain("return(async function(){");
      expect(result).toContain("window['#-test-uuid']");

      // 生成 <script type="module"> 并挂载到 document
      expect(result).toContain('jsScript.type = "module"');
      expect(result).toContain('document.createElement("script")');
      expect(result).toMatch(
        /\(document\.body \|\| document\.head \|\| document\.documentElement\)\.appendChild\(jsScript\)/
      );

      // 通过临时 document 属性传递沙盒变量给 module script，并在读取后删除
      expect(result).toMatch(
        /document\.__[a-z0-9]+_[a-z0-9]+\s*=\s*\{GM, top, parent, window, globalThis: window, unsafeWindow:/
      );
      expect(result).toMatch(
        /const \{GM, top, parent, window, unsafeWindow, globalThis\} = document\.__[a-z0-9]+_[a-z0-9]+; delete document\.__[a-z0-9]+_[a-z0-9]+;/
      );

      // 原始脚本代码被内嵌到注入的 module 字符串中
      expect(result).toContain(scriptRes.code);

      // import 失败/被页面 CSP 拦截时有可观测的错误处理
      expect(result).toContain('jsScript.addEventListener("error"');
    }
  );

  it.concurrent("script-module 与 inject-into content 同时存在时不生效", () => {
    const scriptRes = createMockScriptRes({
      metadata: { "script-module": [""], "inject-into": ["content"] },
    });
    const patterns = extractUrlPatterns(["@match https://example.com/*"]);
    const result = compileInjectionCode(scriptRes, scriptRes.code, patterns);

    // 不生成 module script 包装
    expect(result).not.toContain('jsScript.type = "module"');
    expect(result).not.toContain('document.createElement("script")');
    // 仍走普通编译路径
    expect(result).toContain("with(arguments[0]||this.$)");
    expect(result).toContain("window['#-test-uuid']");
  });

  it.concurrent("script-module 搭配 @require 时不生效（module 无法访问外层词法变量）", () => {
    const scriptRes = createMockScriptRes({
      metadata: { "script-module": [""], require: ["https://example.com/lib.js"] },
    });
    const patterns = extractUrlPatterns(["@match https://example.com/*"]);
    const result = compileInjectionCode(scriptRes, scriptRes.code, patterns);

    expect(result).not.toContain('jsScript.type = "module"');
    expect(result).toContain("with(arguments[0]||this.$)");
  });

  it.concurrent("script-module 脚本搭配 early-start 时走预注入编译路径", () => {
    const scriptRes = createMockScriptRes({
      metadata: { "script-module": [""], "early-start": [""], "run-at": ["document-start"] },
    });
    const patterns = extractUrlPatterns(["@match https://example.com/*"]);
    const result = compileInjectionCode(scriptRes, scriptRes.code, patterns);

    // early-start 编译路径特征：window[flag] = function(){...} 且带 performance 事件派发
    expect(result).toContain("window['#-test-uuid'] = function(){");
    expect(result).toContain("performance.dispatchEvent");
    // module script 包装仍然生效
    expect(result).toContain('jsScript.type = "module"');
  });
});

describe.concurrent("scriptURLPatternResults", () => {
  const createScriptRes = (metadata: SCMetadata, selfMetadata?: SCMetadata) => ({
    metadata: selfMetadata ? getCombinedMeta(metadata, selfMetadata) : metadata,
    originalMetadata: metadata,
    selfMetadata,
  });

  it.concurrent("无任何匹配规则的脚本应返回 null", () => {
    expect(scriptURLPatternResults(createScriptRes({ name: ["no match"] }))).toBeNull();
  });

  it.concurrent("用户把匹配清空后应保留原始规则，使脚本仍能在 Popup 中被恢复", () => {
    const result = scriptURLPatternResults(createScriptRes({ match: ["*://example.com/*"] }, { match: [] }));

    // 生效规则不含任何 inclusion => 不匹配任何站点；
    // 原始规则仍在 => Popup 仍以「未生效」列出该脚本，可点「允许在此执行」恢复
    expect(result!.scriptUrlPatterns.some((rule) => rule.ruleType & RuleTypeBit.INCLUSION)).toBe(false);
    expect(result!.originalUrlPatterns.map((rule) => rule.patternString)).toEqual(["*://example.com/*"]);
  });
});

describe.concurrent("@exclude-match 进入生效规则与注册", () => {
  const createScript = (metadata: SCMetadata, selfMetadata?: SCMetadata): Script => ({
    uuid: "exclude-match-uuid",
    name: "exclude-match",
    namespace: "test",
    type: SCRIPT_TYPE_NORMAL,
    status: SCRIPT_STATUS_ENABLE,
    sort: 0,
    runStatus: SCRIPT_RUN_STATUS_COMPLETE,
    createtime: 0,
    checktime: 0,
    metadata,
    selfMetadata,
  });
  const toMatchInfo = (script: Script) => {
    const scriptRes = buildScriptRunResourceBasic(script);
    const patterns = scriptURLPatternResults(scriptRes)!;
    return { scriptRes, patterns, matchInfo: { ...scriptRes, ...patterns } as ScriptMatchInfo };
  };

  it.concurrent("作者的 @exclude-match 进入 excludeMatches，不产生 excludeGlobs", () => {
    const { matchInfo } = toMatchInfo(
      createScript({
        match: ["*://example.com/*"],
        "exclude-match": ["*://example.com/admin/*", "https://example.com/private/*"],
      })
    );

    const { registerScript } = getUserScriptRegister(matchInfo);

    expect(registerScript.matches).toEqual(["*://example.com/*"]);
    expect(registerScript.excludeMatches).toEqual(["*://example.com/admin/*", "https://example.com/private/*"]);
    expect(registerScript.excludeGlobs).toEqual([]);
  });

  it.concurrent("用户覆盖匹配后原始规则仍带 @exclude-match，Popup 判断不会把被排除的站点算作原本匹配", () => {
    const { patterns } = toMatchInfo(
      createScript(
        { match: ["*://example.com/*"], "exclude-match": ["*://example.com/admin/*"] },
        { match: ["*://other.example/*"] }
      )
    );

    expect(isUrlIncluded("https://example.com/admin/x", patterns.originalUrlPatterns)).toBe(false);
    expect(isUrlIncluded("https://example.com/home", patterns.originalUrlPatterns)).toBe(true);
  });

  it.concurrent("用户以空列表覆盖 @exclude-match 时生效规则不再排除，原始规则仍排除", () => {
    const { patterns } = toMatchInfo(
      createScript(
        { match: ["*://example.com/*"], "exclude-match": ["*://example.com/admin/*"] },
        { "exclude-match": [] }
      )
    );

    expect(isUrlIncluded("https://example.com/admin/x", patterns.scriptUrlPatterns)).toBe(true);
    expect(isUrlIncluded("https://example.com/admin/x", patterns.originalUrlPatterns)).toBe(false);
  });

  it.concurrent("early-start 含正则时注入代码携带的规则同样排除 @exclude-match", () => {
    const { scriptRes, patterns } = toMatchInfo(
      createScript({ include: ["/example\\.com/"], "exclude-match": ["*://example.com/admin/*"] })
    );

    const loadInfo = parseScriptLoadInfo(scriptRes, patterns.scriptUrlPatterns);

    expect(isUrlExcluded("https://example.com/admin/x", loadInfo.scriptUrlPatterns!)).toBe(true);
    expect(isUrlExcluded("https://example.com/home", loadInfo.scriptUrlPatterns!)).toBe(false);
  });
});
