import { runInNewContext } from "node:vm";
import { initTestEnv } from "@Tests/utils";
import chromeMock from "@Packages/chrome-extension-mock";
import { RuntimeService } from "./runtime";
import { vi, describe, it, expect, beforeEach, afterEach, type MockedFunction } from "vitest";
import { randomUUID } from "crypto";
import type { Script, ScriptLoadInfo, ScriptRunResource } from "@App/app/repo/scripts";
import {
  SCRIPT_STATUS_DISABLE,
  SCRIPT_STATUS_ENABLE,
  SCRIPT_TYPE_BACKGROUND,
  SCRIPT_TYPE_NORMAL,
} from "@App/app/repo/scripts";
import { buildScriptRunResourceBasic, getCombinedMeta, scriptURLPatternResults } from "./utils";
import type { SystemConfig } from "@App/pkg/config/config";
import { SenderRuntime, type Group } from "@Packages/message/server";
import type { ServiceWorkerMessageSend, WindowMessageBody } from "@Packages/message/window_message";
import type { IMessageQueue } from "@Packages/message/message_queue";
import type { ValueService } from "./value";
import type { ScriptService } from "./script";
import type { ResourceService } from "./resource";
import type { ScriptDAO } from "@App/app/repo/scripts";
import { LocalStorageDAO } from "@App/app/repo/localStorage";
import type { MessageConnect, TMessage } from "@Packages/message/types";
import { obtainBlackList } from "@App/pkg/utils/utils";
import type { CompiledResource, Resource } from "@App/app/repo/resource";
import { encodeRValue } from "@App/pkg/utils/message_value";
import { trimScriptInfo } from "@App/app/service/content/utils";
import type { SCMetadata } from "@App/app/repo/metadata";
import { ensureBridgeKeys, readBridgeKeys } from "@Packages/message/bridge_key";
import { deliveryEvents } from "../content/utils";
import { PAGE_SCRIPT_LAUNCHER, SCRIPT_REGISTRAR } from "./runtime.consts";
import { startRegistrationId } from "./utils";

initTestEnv();

describe("RuntimeService - updateSites 脚本运行过的网站", () => {
  const setup = () => {
    const localStorageDAO = new LocalStorageDAO();
    const group = { use: vi.fn().mockReturnThis() } as unknown as Group;
    const mq = { group: vi.fn().mockReturnValue(group) } as unknown as IMessageQueue;
    const runtime = new RuntimeService(
      {} as SystemConfig,
      group,
      {} as ServiceWorkerMessageSend,
      mq,
      {} as ValueService,
      {} as ScriptService,
      {} as ResourceService,
      {} as ScriptDAO,
      localStorageDAO
    );
    const visit = (domain: string, uuids = ["script"]) => {
      runtime.recordSite(uuids, domain);
      return runtime.updateSites();
    };
    const readSites = async () => (await localStorageDAO.getValue<Record<string, string[]>>("sites"))!;
    return { localStorageDAO, runtime, visit, readSites };
  };

  it("最近运行的网站排在最前，最多保留 50 个；记录没有变化时不写入", async () => {
    const { localStorageDAO, visit } = setup();
    for (let i = 0; i < 51; i++) await visit(`site${i}.test`);
    const save = vi.spyOn(localStorageDAO, "saveValue");

    await visit("site50.test");
    expect(save).not.toHaveBeenCalled();

    await visit("site10.test");
    expect(save).toHaveBeenCalledOnce();
    const sites = await localStorageDAO.getValue<Record<string, string[]>>("sites");
    expect(sites!.script).toHaveLength(50);
    expect(sites!.script.slice(0, 3)).toEqual(["site10.test", "site50.test", "site49.test"]);
  });

  it("写入失败时保留这批记录，与写入期间的新访问一起随下次访问写入，最近的在前", async () => {
    const { localStorageDAO, visit, readSites } = setup();
    let failWrite: (error: Error) => void = () => {};
    const save = vi
      .spyOn(localStorageDAO, "saveValue")
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (failWrite = reject)));

    const failing = visit("failed.test");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    await visit("during.test");
    failWrite(new Error("quota"));
    await failing;
    // 持续失败时（如配额用尽）不能立刻反复重试
    expect(save).toHaveBeenCalledOnce();

    await visit("next.test");
    expect((await readSites()).script.slice(0, 3)).toEqual(["next.test", "during.test", "failed.test"]);
  });

  it.each(["getValue", "saveValue"] as const)(
    "%s 持续失败后恢复：保留各脚本最近的 50 个网站，期间占用不增长、只记录一次错误",
    async (method) => {
      const { localStorageDAO, runtime, visit, readSites } = setup();
      // 存储在用例之间共用，每次用不同的脚本
      const [first, second] = [`${method}-1`, `${method}-2`];
      const failing = vi.spyOn(localStorageDAO, method).mockRejectedValue(new Error("quota"));
      const logError = vi.spyOn(runtime.logger, "error").mockImplementation(() => {});
      for (let i = 0; i < 200; i++) await visit(`d${i}.test`, i === 0 ? [first, second] : [first]);
      await visit("d180.test", [first]);

      expect([...runtime.pendingSites.values()].map((domains) => domains.length)).toEqual([50, 1]);
      expect(logError).toHaveBeenCalledOnce();

      failing.mockRestore();
      await visit("recovery.test", [first]);
      const latest = Array.from({ length: 50 }, (_, i) => `d${199 - i}.test`).filter((d) => d !== "d180.test");
      const sites = await readSites();
      expect(sites[first]).toEqual(["recovery.test", "d180.test", ...latest].slice(0, 50));
      expect(sites[second]).toEqual(["d0.test"]);
      expect(runtime.pendingSites.size).toBe(0);

      // 恢复后再次失败属于新的问题，须重新记录
      vi.spyOn(localStorageDAO, method).mockRejectedValueOnce(new Error("quota"));
      await visit("again.test", [first]);
      expect(logError).toHaveBeenCalledTimes(2);
    }
  );
});

describe.concurrent("RuntimeService - getPageScriptMatchingResultByUrl 脚本匹配", () => {
  let runtime: RuntimeService;
  let mockSystemConfig: {
    getBlacklist: MockedFunction<() => string>;
    getLanguage: MockedFunction<() => Promise<string>>;
  };
  let mockScriptService: {
    buildScriptRunResource: MockedFunction<(script: Script, scriptFlag?: string) => ScriptRunResource>;
  };

  // 测试数据创建工具函数
  const createMockScript = (overrides: Partial<Script> = {}): Script => ({
    uuid: randomUUID(),
    name: "test-script",
    namespace: "test-namespace",
    type: SCRIPT_TYPE_NORMAL,
    status: SCRIPT_STATUS_ENABLE,
    sort: 0,
    runStatus: "running" as const,
    createtime: Date.now(),
    checktime: Date.now(),
    metadata: {
      match: ["https://www.example.com/*"],
    },
    ...overrides,
  });

  const createScriptRunResource = (script: Script): ScriptRunResource => {
    let metadata = { ...script.metadata };
    const { match, include, exclude } = metadata;
    const originalMetadata = { match, include, exclude }; // 目前只需要 match, include, exclude
    if (script.selfMetadata) {
      metadata = getCombinedMeta(script.metadata, script.selfMetadata);
    }
    return {
      ...script,
      code: "// test code",
      flag: "",
      value: {},
      resource: {},
      metadata,
      originalMetadata,
    };
  };

  const createRuntimeTestContext = () => {
    const localMockSystemConfig = {
      getBlacklist: vi.fn().mockReturnValue(""),
      getLanguage: vi.fn().mockResolvedValue("en-US"),
    };

    const localMockScriptService = {
      buildScriptRunResource: vi.fn(),
    };

    const mockGroup = {
      use: vi.fn().mockReturnThis(),
    } as unknown as Group;
    const mockSender = {
      async init() {},
      messageHandle(_data: WindowMessageBody) {},
      async connect(_data: TMessage): Promise<MessageConnect> {
        return {} as MessageConnect;
      },
      async sendMessage<T = any>(_data: TMessage): Promise<T> {
        return {} as T;
      },
    } as ServiceWorkerMessageSend;
    const mockMessageQueue = {
      group: vi.fn().mockReturnValue(mockGroup),
    } as unknown as IMessageQueue;
    const mockValueService = {} as ValueService;
    const mockResourceService = {} as ResourceService;
    const localMockScriptDAO = {
      all: vi.fn().mockResolvedValue([]),
    };
    const mockLocalStorageDAO = new LocalStorageDAO();

    const localRuntime = new RuntimeService(
      localMockSystemConfig as unknown as SystemConfig,
      mockGroup,
      mockSender,
      mockMessageQueue,
      mockValueService,
      localMockScriptService as unknown as ScriptService,
      mockResourceService,
      localMockScriptDAO as unknown as ScriptDAO,
      mockLocalStorageDAO
    );

    return {
      runtime: localRuntime,
      mockSystemConfig: localMockSystemConfig,
      mockScriptService: localMockScriptService,
      mockScriptDAO: localMockScriptDAO,
    };
  };

  beforeEach(() => {
    // 创建所有必需的mock对象
    const context = createRuntimeTestContext();
    runtime = context.runtime;
    mockSystemConfig = context.mockSystemConfig;
    mockScriptService = context.mockScriptService;
  });

  describe.concurrent("脚本匹配基础功能", () => {
    it.concurrent("应该匹配没有自定义metadata的脚本", async () => {
      // Arrange
      const script = createMockScript({
        metadata: {
          match: ["https://www.example.com/*"],
        },
      });

      const scriptRunResource = createScriptRunResource(script);
      mockScriptService.buildScriptRunResource.mockReturnValue(scriptRunResource);

      // Act
      const scriptMatchInfo = await runtime.applyScriptMatchInfo(scriptRunResource);
      expect(scriptMatchInfo).toBeDefined();
      const result = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/path");

      // Assert
      expect(result.has(script.uuid)).toBe(true);

      const matchInfo = result.get(script.uuid);
      expect(matchInfo).toBeDefined();
      expect(matchInfo!.effective).toBe(true);
    });

    it.concurrent("应该正确处理被自定义规则排除的脚本", async () => {
      // Arrange
      const script = createMockScript({
        metadata: {
          match: ["https://www.example.com/*"],
        },
        selfMetadata: {
          exclude: ["https://www.example.com/*"],
        },
      });

      const scriptRunResource = createScriptRunResource(script);
      mockScriptService.buildScriptRunResource.mockReturnValue(scriptRunResource);

      // Act
      const scriptMatchInfo = await runtime.applyScriptMatchInfo(scriptRunResource);
      expect(scriptMatchInfo).toBeDefined();

      // 测试默认查询（不包含无效匹配）
      const defaultResult = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/path");

      // 测试包含无效匹配的查询
      const allResult = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/path", true);

      // Assert
      // 默认查询应该不包含被排除的脚本
      expect(defaultResult.has(script.uuid)).toBe(false);

      // 包含无效匹配的查询应该包含被排除的脚本，但标记为无效
      expect(allResult.has(script.uuid)).toBe(true);
      const matchInfo = allResult.get(script.uuid);
      expect(matchInfo).toBeDefined();
      expect(matchInfo!.effective).toBe(false);
    });
  });

  describe.concurrent("脚本匹配边界情况", () => {
    it.concurrent("应该正确处理多个匹配规则的脚本", async () => {
      // Arrange
      const script = createMockScript({
        metadata: {
          match: ["https://www.example.com/*", "https://www.test.com/*"],
          include: ["*://*/api/*"],
        },
      });

      const scriptRunResource = createScriptRunResource(script);
      mockScriptService.buildScriptRunResource.mockReturnValue(scriptRunResource);

      // Act
      const scriptMatchInfo = await runtime.applyScriptMatchInfo(scriptRunResource);
      expect(scriptMatchInfo).toBeDefined();

      // 测试匹配第一个规则
      const result1 = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/path");
      // 测试匹配第二个规则
      const result2 = runtime.getPageScriptMatchingResultByUrl("https://www.test.com/page");
      // 测试匹配include规则
      const result3 = runtime.getPageScriptMatchingResultByUrl("https://example.org/api/users");
      // 测试不匹配的URL
      const result4 = runtime.getPageScriptMatchingResultByUrl("https://other.com/page");

      // Assert
      expect(result1.has(script.uuid)).toBe(true);
      expect(result1.get(script.uuid)?.effective).toBe(true);

      expect(result2.has(script.uuid)).toBe(true);
      expect(result2.get(script.uuid)?.effective).toBe(true);

      expect(result3.has(script.uuid)).toBe(true);
      expect(result3.get(script.uuid)?.effective).toBe(true);

      expect(result4.has(script.uuid)).toBe(false);
    });

    it.concurrent("应该正确处理include和exclude规则的优先级", async () => {
      // Arrange
      const script = createMockScript({
        metadata: {
          include: ["*://www.example.com/*"],
        },
        selfMetadata: {
          exclude: ["*://www.example.com/admin/*"],
        },
      });

      const scriptRunResource = createScriptRunResource(script);
      mockScriptService.buildScriptRunResource.mockReturnValue(scriptRunResource);

      // Act
      const scriptMatchInfo = await runtime.applyScriptMatchInfo(scriptRunResource);
      expect(scriptMatchInfo).toBeDefined();

      // 测试被include但不被exclude的URL
      const includeResult = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/user");
      // 测试被include但也被exclude的URL
      const excludeResult = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/admin/panel");
      // 测试被include但也被exclude的URL（包含无效匹配）
      const excludeAllResult = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/admin/panel", true);

      // Assert
      expect(includeResult.has(script.uuid)).toBe(true);
      expect(includeResult.get(script.uuid)?.effective).toBe(true);

      expect(excludeResult.has(script.uuid)).toBe(false);

      expect(excludeAllResult.has(script.uuid)).toBe(true);
      expect(excludeAllResult.get(script.uuid)?.effective).toBe(false);
    });
  });

  describe.concurrent("错误处理", () => {
    it.concurrent("应该正确处理空metadata的脚本", async () => {
      // Arrange
      const script = createMockScript({
        metadata: {},
      });

      const scriptRunResource = createScriptRunResource(script);
      mockScriptService.buildScriptRunResource.mockReturnValue(scriptRunResource);

      // Act
      const scriptMatchInfo = await runtime.applyScriptMatchInfo(scriptRunResource);
      expect(scriptMatchInfo).toBeUndefined();
      const result = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/path");

      // Assert
      expect(result.has(script.uuid)).toBe(false);
    });
  });

  it.concurrent("match 覆盖清空后此前的匹配规则不再生效，但仍以未生效列出", async () => {
    const { runtime } = createRuntimeTestContext();
    const script = createMockScript({
      metadata: { match: ["https://www.example.com/*"] },
      selfMetadata: { match: ["https://www.example.com/*"] },
    });

    await runtime.applyScriptMatchInfo(createScriptRunResource(script));
    expect(runtime.getPageScriptMatchingResultByUrl("https://www.example.com/").has(script.uuid)).toBe(true);

    const emptyMatchOverride = createScriptRunResource({
      ...script,
      selfMetadata: { match: [] },
    });
    await runtime.applyScriptMatchInfo(emptyMatchOverride);

    expect(runtime.getPageScriptMatchingResultByUrl("https://www.example.com/").has(script.uuid)).toBe(false);
    // 原始规则仍在匹配器内，Popup 才能把它列为未生效并给出「允许在此执行」的恢复入口
    expect(runtime.getPageScriptMatchingResultByUrl("https://www.example.com/", true).get(script.uuid)?.effective).toBe(
      false
    );
  });

  it.concurrent("match 覆盖清空的脚本不应被注册（空规则会被 UserScripts API 退回成全站匹配）", async () => {
    const { runtime } = createRuntimeTestContext();
    (runtime as any).resource = {
      getScriptResourceValueByType: vi.fn().mockResolvedValue({ require: {}, "require-css": {}, resource: {} }),
    };
    const script = createMockScript({
      metadata: { match: ["https://www.example.com/*"] },
      selfMetadata: { match: [] },
    });

    expect(await runtime.buildAndSaveCompiledResourceFromScript(script)).toBeUndefined();
  });

  it.concurrent("空匹配覆盖时应删除持久化 CompiledResource 并注销旧注册", async () => {
    const { runtime, mockScriptService } = createRuntimeTestContext();
    const script = createMockScript({
      metadata: { match: ["https://www.example.com/*"] },
      selfMetadata: { match: [] },
      status: SCRIPT_STATUS_ENABLE,
    });
    const scriptRunResource = createScriptRunResource(script);
    mockScriptService.buildScriptRunResource.mockResolvedValue(scriptRunResource);

    const deleteSpy = vi.spyOn(runtime.compiledResourceDAO, "delete").mockResolvedValue(undefined);
    const unregisterSpy = vi.spyOn(runtime, "unregistryPageScripts").mockResolvedValue(undefined);

    await runtime.updateResourceOnScriptChange(script);

    // 空覆盖 = 全站不匹配：旧 CompiledResource 与浏览器注册必须被清掉，否则 SW 重启后旧范围复活
    expect(deleteSpy).toHaveBeenCalledWith(script.uuid);
    expect(unregisterSpy).toHaveBeenCalledWith([script.uuid]);
  });

  it.concurrent(
    "正则 @include 收不窄的脚本改随 pageLoad 下发：记入 CompiledResource 并注销旧注册，不再注册代码",
    async () => {
      const { runtime, mockScriptService } = createRuntimeTestContext();
      (runtime as any).resource = {
        getScriptResourceValueByType: vi.fn().mockResolvedValue({ require: {}, "require-css": {}, resource: {} }),
      };
      runtime.isUserScriptsAvailable = true;
      const script = createMockScript({
        metadata: { include: ["/live\\.bilibili\\.com/"] },
        status: SCRIPT_STATUS_ENABLE,
      });
      mockScriptService.buildScriptRunResource.mockResolvedValue(createScriptRunResource(script));
      const saveSpy = vi.spyOn(runtime.compiledResourceDAO, "save").mockResolvedValue(undefined as never);
      const ids = [script.uuid, startRegistrationId(script.uuid)];
      await chrome.userScripts.register([{ id: script.uuid, matches: ["<all_urls>"], js: [{ code: "old" }] }]);

      await runtime.updateResourceOnScriptChange(script);

      expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ uuid: script.uuid, deliverOnPageLoad: true }));
      expect((await chrome.userScripts.getScripts({ ids })).map(({ id }) => id)).toEqual([
        startRegistrationId(script.uuid),
      ]);
    }
  );

  describe.concurrent("includeDisabled 选项", () => {
    it.concurrent("当 includeDisabled=false 时不返回禁用脚本；当 includeDisabled=true 时返回禁用脚本", async () => {
      // Arrange
      // The top-level suite is concurrent, so this test must not use the shared
      // runtime/mockScriptDAO variables while awaiting Popup's lazy disabled matcher.
      const { runtime, mockScriptDAO, mockScriptService } = createRuntimeTestContext();

      // 启用脚本
      const enabledScript = createMockScript({
        metadata: {
          match: ["https://www.example.com/*"],
        },
        status: SCRIPT_STATUS_ENABLE,
      });

      // 禁用脚本
      const disabledScript = createMockScript({
        metadata: {
          match: ["https://www.example.com/*"],
        },
        status: SCRIPT_STATUS_DISABLE,
      });

      const enabledRunResource = createScriptRunResource(enabledScript);
      const disabledRunResource = createScriptRunResource(disabledScript);

      mockScriptService.buildScriptRunResource
        .mockReturnValueOnce(enabledRunResource)
        .mockReturnValueOnce(disabledRunResource);

      // Act
      // Enabled rules are written eagerly; disabled rules are built lazily from DAO for Popup.
      const enabledMatchInfo = await runtime.applyScriptMatchInfo(enabledRunResource);
      const disabledMatchInfo = await runtime.applyScriptMatchInfo(disabledRunResource);
      mockScriptDAO.all.mockResolvedValue([disabledScript]);

      expect(enabledMatchInfo).toBeDefined();
      expect(disabledMatchInfo).toBeDefined();

      // 默认查询（不包含禁用）
      const defaultResult = runtime.getPageScriptMatchingResultByUrl("https://www.example.com/path");
      // Popup 查询包含禁用脚本
      const withDisabledResult = await runtime.getPopupPageScriptMatchingResultByUrl("https://www.example.com/path");

      // Assert
      // 默认不包含禁用脚本
      expect(defaultResult.has(enabledScript.uuid)).toBe(true);
      expect(defaultResult.get(enabledScript.uuid)?.effective).toBe(true);
      expect(defaultResult.has(disabledScript.uuid)).toBe(false);

      // includeDisabled=true 时应包含禁用脚本
      expect(withDisabledResult.has(enabledScript.uuid)).toBe(true);
      expect(withDisabledResult.get(enabledScript.uuid)?.effective).toBe(true);

      expect(withDisabledResult.has(disabledScript.uuid)).toBe(true);
      // 禁用脚本在匹配器中同样是“命中”的，故 effective=true
      expect(withDisabledResult.get(disabledScript.uuid)?.effective).toBe(true);
    });
  });

  describe("redo matcher cache behavior", () => {
    it("安装或排序更新后，已缓存 URL 的下一次匹配顺序应立即反映新 sort", async () => {
      const { runtime } = createRuntimeTestContext();
      const slowScript = createMockScript({ sort: 20 });
      const fastScript = createMockScript({ sort: 10 });
      await runtime.applyScriptMatchInfo(createScriptRunResource(slowScript));
      await runtime.applyScriptMatchInfo(createScriptRunResource(fastScript));

      const url = "https://www.example.com/path";
      expect([...runtime.getPageScriptMatchingResultByUrl(url).keys()]).toEqual([slowScript.uuid, fastScript.uuid]);

      (runtime as any).updateSorter((next: Record<string, number>) => {
        (runtime as any).setScriptSort(next, slowScript);
        (runtime as any).setScriptSort(next, fastScript);
      });

      expect([...runtime.getPageScriptMatchingResultByUrl(url).keys()]).toEqual([fastScript.uuid, slowScript.uuid]);
    });

    it("两个 RuntimeService 实例的 sorter 互不影响", async () => {
      const { runtime, mockSystemConfig, mockScriptService, mockScriptDAO } = createRuntimeTestContext();
      const scriptA = createMockScript({ sort: 2 });
      const scriptB = createMockScript({ sort: 1 });
      const anotherRuntime = new RuntimeService(
        mockSystemConfig as unknown as SystemConfig,
        { use: vi.fn().mockReturnThis() } as unknown as Group,
        {} as ServiceWorkerMessageSend,
        { group: vi.fn().mockReturnValue({ use: vi.fn().mockReturnThis() }) } as unknown as IMessageQueue,
        {} as ValueService,
        mockScriptService as unknown as ScriptService,
        {} as ResourceService,
        mockScriptDAO as unknown as ScriptDAO,
        new LocalStorageDAO()
      );

      await runtime.applyScriptMatchInfo(createScriptRunResource(scriptA));
      await runtime.applyScriptMatchInfo(createScriptRunResource(scriptB));
      await anotherRuntime.applyScriptMatchInfo(createScriptRunResource(scriptA));
      await anotherRuntime.applyScriptMatchInfo(createScriptRunResource(scriptB));

      (runtime as any).updateSorter((next: Record<string, number>) => {
        (runtime as any).setScriptSort(next, scriptA);
        (runtime as any).setScriptSort(next, scriptB);
      });

      const url = "https://www.example.com/path";
      expect([...runtime.getPageScriptMatchingResultByUrl(url).keys()]).toEqual([scriptB.uuid, scriptA.uuid]);
      expect([...anotherRuntime.getPageScriptMatchingResultByUrl(url).keys()]).toEqual([scriptA.uuid, scriptB.uuid]);
    });
  });

  describe("Popup disabled matcher lazy cache", () => {
    it("构建 disabled matcher 期间失效不会丢失，本次 Popup 会重取最新快照", async () => {
      const { runtime, mockScriptDAO } = createRuntimeTestContext();
      const staleDisabled = createMockScript({ status: SCRIPT_STATUS_DISABLE, name: "stale" });
      const latestDisabled = createMockScript({ status: SCRIPT_STATUS_DISABLE, name: "latest" });
      let resolveFirst!: (scripts: Script[]) => void;
      mockScriptDAO.all
        .mockImplementationOnce(() => new Promise<Script[]>((resolve) => (resolveFirst = resolve)))
        .mockResolvedValueOnce([latestDisabled]);

      const popupResult = runtime.getPopupPageScriptMatchingResultByUrl("https://www.example.com/path");
      (runtime as any).invalidateDisabledMatcher();
      resolveFirst([staleDisabled]);

      const result = await popupResult;
      expect(result.has(staleDisabled.uuid)).toBe(false);
      expect(result.has(latestDisabled.uuid)).toBe(true);
      expect(mockScriptDAO.all).toHaveBeenCalledTimes(2);
    });

    it("并发 Popup 请求共享同一次 disabled matcher 构建", async () => {
      const { runtime, mockScriptDAO } = createRuntimeTestContext();
      const disabledScript = createMockScript({ status: SCRIPT_STATUS_DISABLE });
      mockScriptDAO.all.mockResolvedValue([disabledScript]);

      const [first, second] = await Promise.all([
        runtime.getPopupPageScriptMatchingResultByUrl("https://www.example.com/path"),
        runtime.getPopupPageScriptMatchingResultByUrl("https://www.example.com/path"),
      ]);

      expect(first.has(disabledScript.uuid)).toBe(true);
      expect(second.has(disabledScript.uuid)).toBe(true);
      expect(mockScriptDAO.all).toHaveBeenCalledTimes(1);
    });
  });

  describe("getScriptsForTab 页面脚本加载与缓存", () => {
    const pageUrl = "https://www.example.com/path";

    const createCacheTestContext = () => {
      const { runtime, mockScriptDAO } = createRuntimeTestContext();

      const script = createMockScript({
        metadata: { match: ["https://www.example.com/*"], grant: ["GM_getValue"] },
        status: SCRIPT_STATUS_ENABLE,
        createtime: 1000,
        updatetime: 2000,
      });

      const scriptRes = createScriptRunResource(script);
      const patterns = scriptURLPatternResults(scriptRes)!;
      const compiledResource: CompiledResource = {
        name: script.name,
        flag: "",
        uuid: script.uuid,
        require: [],
        matches: ["https://www.example.com/*"],
        includeGlobs: [],
        excludeMatches: [],
        excludeGlobs: [],
        allFrames: false,
        world: "USER_SCRIPT",
        runAt: "document-idle",
        scriptUrlPatterns: patterns.scriptUrlPatterns,
        originalUrlPatterns: null,
        deliverOnPageLoad: false,
      };

      const mockCompiledResourceDAO = {
        gets: vi.fn().mockResolvedValue([compiledResource]),
        get: vi.fn().mockResolvedValue(compiledResource),
        save: vi.fn().mockResolvedValue(undefined),
      };

      const mockScriptCodeDAO = {
        get: vi.fn().mockResolvedValue({ code: "// test code" }),
      };

      const mockResourceService = {
        getScriptResourceValueByType: vi.fn().mockResolvedValue({ require: {}, "require-css": {}, resource: {} }),
      };

      const mockValueService = {
        getScriptValue: vi.fn().mockResolvedValue({}),
      };

      (mockScriptDAO as any).gets = vi.fn().mockResolvedValue([script]);
      (mockScriptDAO as any).scriptCodeDAO = mockScriptCodeDAO;
      runtime.compiledResourceDAO = mockCompiledResourceDAO as any;
      (runtime as any).resource = mockResourceService;
      (runtime as any).value = mockValueService;

      return {
        runtime,
        script,
        scriptRes,
        compiledResource,
        mockCompiledResourceDAO,
        mockScriptCodeDAO,
        mockResourceService,
        mockValueService,
        mockScriptDAO,
      };
    };

    it("首次加载时从 compiledResourceDAO 获取 compiledResource 并写入缓存，返回脚本信息", async () => {
      const { runtime, script, scriptRes, mockCompiledResourceDAO, mockScriptCodeDAO, mockValueService } =
        createCacheTestContext();
      await runtime.applyScriptMatchInfo(scriptRes);

      const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

      expect(result).not.toBeNull();
      expect(mockCompiledResourceDAO.gets).toHaveBeenCalledTimes(1);
      expect(mockScriptCodeDAO.get).toHaveBeenCalledWith(script.uuid);
      expect(mockValueService.getScriptValue).toHaveBeenCalledTimes(1);
      expect(result!.injectScriptList.length + result!.contentScriptList.length).toBe(1);
    });

    it("第二次请求命中缓存，不再调用 compiledResourceDAO，但每次都重新加载 value", async () => {
      const { runtime, scriptRes, mockCompiledResourceDAO, mockScriptCodeDAO, mockValueService } =
        createCacheTestContext();
      await runtime.applyScriptMatchInfo(scriptRes);

      await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
      await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

      expect(mockCompiledResourceDAO.gets).toHaveBeenCalledTimes(1);
      expect(mockScriptCodeDAO.get).toHaveBeenCalledTimes(1);
      expect(mockValueService.getScriptValue).toHaveBeenCalledTimes(2);
    });

    it("deleteScriptRuntimeCache 后下一次请求重新从 DAO 获取 compiledResource", async () => {
      const { runtime, script, scriptRes, mockCompiledResourceDAO } = createCacheTestContext();
      await runtime.applyScriptMatchInfo(scriptRes);

      await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
      expect(mockCompiledResourceDAO.gets).toHaveBeenCalledTimes(1);

      (runtime as any).deleteScriptRuntimeCache(script.uuid);

      await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
      expect(mockCompiledResourceDAO.gets).toHaveBeenCalledTimes(2);
    });
  });

  describe.concurrent("黑名單測試", async () => {
    it.concurrent("黑名單測試 A", async () => {
      // Arrange
      const blacklistString = "*://www.blacklisted.com/*";
      mockSystemConfig.getBlacklist.mockReturnValue(blacklistString);
      runtime.blacklist = obtainBlackList(blacklistString); //  this.systemConfig.addListener("blacklist", ... ) 裡自動更新 blacklist
      runtime.loadBlacklist();
      expect(runtime.blackMatch?.rulesMap?.size || 0).toBe(1);
      expect(runtime.blackMatch?.rulesMap.get("BK")?.length || 0).toBe(1);
      expect(runtime.blacklistExcludeMatches?.length || 0).toBe(1);
      expect(runtime.blacklistExcludeGlobs?.length || 0).toBe(0);

      // 测试正常URL
      const normalResult = runtime.isUrlBlacklist("https://www.example.com/page");
      // 测试黑名单URL
      const blacklistResult = runtime.isUrlBlacklist("https://www.blacklisted.com/page");

      // Assert
      expect(normalResult).toBe(false);

      expect(blacklistResult).toBe(true);
    });

    it.concurrent("黑名單測試 B", async () => {
      // Arrange
      const blacklistString = "*://www.blacklisted.com/*\nhttps://*.google.com/*";
      mockSystemConfig.getBlacklist.mockReturnValue(blacklistString);
      runtime.blacklist = obtainBlackList(blacklistString); //  this.systemConfig.addListener("blacklist", ... ) 裡自動更新 blacklist
      runtime.loadBlacklist();
      expect(runtime.blackMatch?.rulesMap?.size || 0).toBe(1);
      expect(runtime.blackMatch?.rulesMap.get("BK")?.length || 0).toBe(2);
      expect(runtime.blacklistExcludeMatches?.length || 0).toBe(1);
      expect(runtime.blacklistExcludeGlobs?.length || 0).toBe(1);

      // 测试正常URL
      const normalResult1 = runtime.isUrlBlacklist("https://www.example.com/page");
      // 测试黑名单URL
      const blacklistResult1 = runtime.isUrlBlacklist("https://www.blacklisted.com/page");
      // 测试黑名单URL
      const blacklistResult2 = runtime.isUrlBlacklist("https://www.google.com/page");
      // 测试正常URL
      const normalResult2 = runtime.isUrlBlacklist("https://www.google.cn/page");

      // Assert
      expect(normalResult1).toBe(false);
      expect(blacklistResult1).toBe(true);
      expect(blacklistResult2).toBe(true);
      expect(normalResult2).toBe(false);
    });

    it.concurrent("黑名单含浏览器不支持的 scheme 时不进入注册用的 excludeMatches，但仍参与黑名单判断", async () => {
      const blacklistString = "edge://settings/*\n*://www.blacklisted.com/*";
      mockSystemConfig.getBlacklist.mockReturnValue(blacklistString);
      runtime.blacklist = obtainBlackList(blacklistString);
      runtime.loadBlacklist();

      expect(runtime.blacklistExcludeMatches).toEqual(["*://www.blacklisted.com/*"]);
      expect(runtime.isUrlBlacklist("edge://settings/profiles")).toBe(true);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 以下为新增测试，覆盖原有测试未触及的分支
// ─────────────────────────────────────────────────────────────────────────────

// 公共辅助：与外层 describe 同款，但提升到文件级供新 describe 复用。
const _createMockScript = (overrides: Partial<Script> = {}): Script => ({
  uuid: randomUUID(),
  name: "test-script",
  namespace: "test-namespace",
  type: SCRIPT_TYPE_NORMAL,
  status: SCRIPT_STATUS_ENABLE,
  sort: 0,
  runStatus: "running" as const,
  createtime: Date.now(),
  checktime: Date.now(),
  metadata: { match: ["https://www.example.com/*"] },
  ...overrides,
});

const _createScriptRunResource = (script: Script): ScriptRunResource => {
  let metadata = { ...script.metadata };
  const { match, include, exclude } = metadata;
  const originalMetadata = { match, include, exclude };
  if (script.selfMetadata) metadata = getCombinedMeta(script.metadata, script.selfMetadata);
  return { ...script, code: "// test", flag: "", value: {}, resource: {}, metadata, originalMetadata };
};

const _createRuntimeContext = () => {
  const mockSystemConfig = {
    getBlacklist: vi.fn().mockReturnValue(""),
    getEnableScriptIncognito: vi.fn().mockResolvedValue(true),
    getLanguage: vi.fn().mockResolvedValue("zh-CN"),
    addListener: vi.fn(),
  };
  const mockScriptService = { buildScriptRunResource: vi.fn() };
  const mockGroup = {
    use: vi.fn().mockReturnThis(),
    emit: vi.fn(),
    publish: vi.fn(),
  };
  const mockSender = {
    async init() {},
    messageHandle(_data: WindowMessageBody) {},
    async connect(_data: TMessage): Promise<MessageConnect> {
      return {} as MessageConnect;
    },
    async sendMessage<T = any>(_data: TMessage): Promise<T> {
      return {} as T;
    },
  } as ServiceWorkerMessageSend;
  const mockMQ = { group: vi.fn().mockReturnValue(mockGroup) } as unknown as IMessageQueue;
  const mockScriptDAO = {
    all: vi.fn().mockResolvedValue([]),
    gets: vi.fn().mockResolvedValue([]),
    find: vi.fn().mockResolvedValue([]),
  };
  const runtime = new RuntimeService(
    mockSystemConfig as unknown as SystemConfig,
    mockGroup as unknown as Group,
    mockSender,
    mockMQ,
    {} as ValueService,
    mockScriptService as unknown as ScriptService,
    {} as ResourceService,
    mockScriptDAO as unknown as ScriptDAO,
    new LocalStorageDAO()
  );
  return { runtime, mockSystemConfig, mockScriptService, mockScriptDAO, mockGroup };
};

// 页面环境的脚本由 content.js 放进页面：取得交接用的密钥与在页面执行的代码
const _pageScriptOf = (registeredCode: string) => {
  const launch = vi.fn();
  new Function("window", registeredCode)({ [PAGE_SCRIPT_LAUNCHER]: launch });
  expect(launch).toHaveBeenCalledOnce();
  const [key, code] = launch.mock.calls[0] as [string, string];
  return { key, code };
};

// 执行直接注册在页面环境的代码（Firefox），返回它交给 content.js 的函数
const _deliveredFrom = (code: string, notice: string) => {
  const dispatchEvent = vi.fn();
  new Function("performance", code)({ addEventListener() {}, dispatchEvent });
  expect(dispatchEvent).toHaveBeenCalledOnce();
  const event = dispatchEvent.mock.calls[0][0] as CustomEvent;
  expect(event.type).toBe(deliveryEvents(notice).deliver);
  return event.detail;
};

// 执行注册给浏览器的脚本代码，返回它登记时传入的参数
const _registrationOf = (code: string) => {
  const registrar = vi.fn();
  // 页面脚本的代码求值得到一个函数，由 content.js 以登记函数调用
  if (code.startsWith("((key") && code.trimEnd().endsWith(")"))
    new Function("register", `(${code})(register)`)(registrar);
  else new Function("window", code)({ [SCRIPT_REGISTRAR]: registrar });
  expect(registrar).toHaveBeenCalledOnce();
  const [key, flag, func, earlyScriptInfo] = registrar.mock.calls[0];
  return { key, flag, func, earlyScriptInfo };
};

const _createPageLoadScriptInfo = (
  runtime: RuntimeService,
  scriptRes: ScriptRunResource,
  cache: Record<string, unknown>
) => {
  const createPageLoadScriptInfo = (
    runtime as unknown as {
      createPageLoadScriptInfo: (scriptRes: ScriptRunResource, cache: Record<string, unknown>) => ScriptLoadInfo;
    }
  ).createPageLoadScriptInfo.bind(runtime);
  return createPageLoadScriptInfo(scriptRes, cache);
};

// ─────────────────────────────────────────────────────────────────────────────

describe("shouldSkipPageLoadScript 页面脚本加载过滤规则", () => {
  it("启用脚本且无特殊 metadata → 不跳过（返回 false）", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(_createMockScript());
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined)).toBe(false);
  });

  it("脚本状态为 DISABLE → 跳过（返回 true）", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(_createMockScript({ status: SCRIPT_STATUS_DISABLE }));
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined)).toBe(true);
  });

  it("metadata.noframes 为真 + frameId 非 0（子框架）→ 跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], noframes: [""] } })
    );
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, 5)).toBe(true);
  });

  it("metadata.noframes 为真 + frameId 未定义（主框架）→ 不跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], noframes: [""] } })
    );
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined)).toBe(false);
  });

  it("run-in: normal-tabs（测试环境默认非隐身）→ 与当前环境匹配，不跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], "run-in": ["normal-tabs"] } })
    );
    // chrome.extension.inIncognitoContext 在测试环境中为 false，"normal-tabs" 匹配
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined)).toBe(false);
  });

  it("run-in: incognito-tabs（测试环境非隐身）→ 与当前环境不匹配，跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], "run-in": ["incognito-tabs"] } })
    );
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined)).toBe(true);
  });

  it("run-in: incognito-tabs 在真实隐身标签页中匹配，不跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], "run-in": ["incognito-tabs"] } })
    );

    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined, true)).toBe(false);
  });

  it("run-in: normal-tabs 在真实隐身标签页中不匹配，跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], "run-in": ["normal-tabs"] } })
    );

    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined, true)).toBe(true);
  });

  it("run-in: all → 任意环境均不跳过", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(
      _createMockScript({ metadata: { match: ["https://example.com/*"], "run-in": ["all"] } })
    );
    expect((runtime as any).shouldSkipPageLoadScript(scriptRes, undefined)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("getPageLoadScriptCacheKey 页面加载缓存键生成", () => {
  const { runtime } = _createRuntimeContext();

  it("相同脚本两次调用生成同一缓存键", () => {
    const script = _createMockScript({ updatetime: 100 });
    const res = buildScriptRunResourceBasic(script);
    const k1 = (runtime as any).getPageLoadScriptCacheKey(res);
    const k2 = (runtime as any).getPageLoadScriptCacheKey(res);
    expect(k1).toBe(k2);
  });

  it("updatetime 不同 → 缓存键不同", () => {
    const base = _createMockScript({ updatetime: 100 });
    const updated = { ...base, updatetime: 200 };
    const k1 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(base));
    const k2 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(updated));
    expect(k1).not.toBe(k2);
  });

  it("match 规则变化 → 缓存键不同", () => {
    const s1 = _createMockScript({ metadata: { match: ["https://a.com/*"] } });
    const s2 = _createMockScript({ ...s1, metadata: { match: ["https://b.com/*"] } });
    const k1 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(s1));
    const k2 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(s2));
    expect(k1).not.toBe(k2);
  });

  it("@exclude-match 规则变化 → 缓存键不同", () => {
    const s1 = _createMockScript({ metadata: { match: ["https://a.com/*"], "exclude-match": ["https://a.com/x/*"] } });
    const s2 = _createMockScript({
      ...s1,
      metadata: { match: ["https://a.com/*"], "exclude-match": ["https://a.com/y/*"] },
    });
    const k1 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(s1));
    const k2 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(s2));
    expect(k1).not.toBe(k2);
  });

  it("status 不同 → 缓存键不同（禁用脚本 key 与启用脚本 key 区分）", () => {
    const enabled = _createMockScript({ updatetime: 50, status: SCRIPT_STATUS_ENABLE });
    const disabled = { ...enabled, status: SCRIPT_STATUS_DISABLE };
    const k1 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(enabled));
    const k2 = (runtime as any).getPageLoadScriptCacheKey(buildScriptRunResourceBasic(disabled));
    expect(k1).not.toBe(k2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("page-load resource cache", () => {
  it("保留分类资源并在重建页面 payload 时保持 legacy resource 视图", () => {
    const { runtime } = _createRuntimeContext();
    const sharedKey = "https://example.com/shared";
    const makeResource = (type: Resource["type"], content: string): Resource => ({
      url: sharedKey,
      content,
      base64: "",
      hash: { md5: "", sha1: "", sha256: "", sha384: "", sha512: "" },
      type,
      link: {},
      contentType: "text/plain",
      createtime: Date.now(),
    });
    const scriptRes = _createScriptRunResource(_createMockScript());
    const cache = {
      scriptCacheKey: "cache-key",
      code: "console.log(1)",
      scriptUrlPatterns: [],
      originalUrlPatterns: null,
      metadataStr: "",
      userConfigStr: "",
      userConfig: undefined,
      resourceByType: {
        require: { [sharedKey]: makeResource("require", "require content") },
        "require-css": { [sharedKey]: makeResource("require-css", "css content") },
        resource: { [sharedKey]: makeResource("resource", "resource content") },
      },
      localResources: [],
    };

    const pageInfo = _createPageLoadScriptInfo(runtime, scriptRes, cache);

    expect(pageInfo.resourceByType!.require[sharedKey].content).toBe("require content");
    expect(pageInfo.resourceByType!["require-css"][sharedKey].content).toBe("css content");
    expect(pageInfo.resourceByType!.resource[sharedKey].content).toBe("resource content");
    expect(pageInfo.resource[sharedKey].content).toBe("resource content");
  });

  it("keeps the service-worker page-load producer within the page bridge DTO", () => {
    const { runtime } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(_createMockScript());
    const cache = {
      scriptCacheKey: "cache-key",
      code: "console.log(1)",
      scriptUrlPatterns: [],
      originalUrlPatterns: [],
      metadataStr: "",
      userConfigStr: "",
      userConfig: undefined,
      resourceByType: { require: {}, "require-css": {}, resource: {} },
      localResources: [],
    };

    const pageInfo = _createPageLoadScriptInfo(runtime, scriptRes, cache);
    const trimmed = trimScriptInfo(pageInfo as ScriptLoadInfo);

    expect(Object.keys(trimmed).sort()).toEqual(
      [
        "checktime",
        "code",
        "createtime",
        "flag",
        "metadata",
        "metadataStr",
        "name",
        "namespace",
        "resource",
        "requireCssResource",
        "scriptUrlPatterns",
        "userConfig",
        "userConfigStr",
        "uuid",
        "value",
      ].sort()
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("getScriptsForTab 附加边界场景", () => {
  const pageUrl = "https://www.example.com/path";

  /** 带完整 mock 的测试上下文，可按需覆盖各层依赖 */
  const createFullContext = (scriptOverrides: Partial<Script> = {}) => {
    const { runtime, mockScriptDAO, mockSystemConfig } = _createRuntimeContext();

    const script = _createMockScript({
      metadata: { match: ["https://www.example.com/*"] },
      status: SCRIPT_STATUS_ENABLE,
      createtime: 1000,
      updatetime: 2000,
      ...scriptOverrides,
    });

    const scriptRes = _createScriptRunResource(script);
    const patterns = scriptURLPatternResults(scriptRes)!;
    const compiledResource: CompiledResource = {
      name: script.name,
      flag: "",
      uuid: script.uuid,
      require: [],
      matches: ["https://www.example.com/*"],
      includeGlobs: [],
      excludeMatches: [],
      excludeGlobs: [],
      allFrames: false,
      world: "USER_SCRIPT",
      runAt: "document-idle",
      scriptUrlPatterns: patterns.scriptUrlPatterns,
      originalUrlPatterns: null,
      deliverOnPageLoad: false,
    };

    const mockCompiledResourceDAO = {
      gets: vi.fn().mockResolvedValue([compiledResource]),
      get: vi.fn().mockResolvedValue(compiledResource),
      save: vi.fn().mockResolvedValue(undefined),
    };
    const mockScriptCodeDAO = { get: vi.fn().mockResolvedValue({ code: "// test" }) };
    const mockResourceService = {
      getScriptResourceValueByType: vi.fn().mockResolvedValue({ require: {}, "require-css": {}, resource: {} }),
      getResourceModel: vi.fn().mockResolvedValue(undefined),
      updateResource: vi.fn().mockResolvedValue(undefined),
    };
    const mockValueService = { getScriptValue: vi.fn().mockResolvedValue({}) };

    (mockScriptDAO as any).gets = vi.fn().mockResolvedValue([script]);
    (mockScriptDAO as any).scriptCodeDAO = mockScriptCodeDAO;
    runtime.compiledResourceDAO = mockCompiledResourceDAO as any;
    (runtime as any).resource = mockResourceService;
    (runtime as any).value = mockValueService;

    return {
      runtime,
      script,
      scriptRes,
      compiledResource,
      mockCompiledResourceDAO,
      mockResourceService,
      mockValueService,
      mockScriptDAO,
      mockScriptCodeDAO,
      mockSystemConfig,
    };
  };

  it("isLoadScripts 为 false 时直接返回 null，不查匹配器", async () => {
    const { runtime, scriptRes } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes);
    runtime.isLoadScripts = false;

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
    expect(result).toBeNull();
  });

  it("隐身标签页关闭隐身脚本总开关时直接返回 null", async () => {
    const { runtime, scriptRes, mockSystemConfig } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes);
    mockSystemConfig.getEnableScriptIncognito.mockResolvedValue(false);

    const result = await runtime.getScriptsForTab({
      url: pageUrl,
      tabId: 12,
      frameId: 0,
      incognito: true,
    });

    expect(result).toBeNull();
  });

  it("URL 在黑名单时返回 null", async () => {
    const { runtime, scriptRes } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes);
    // 设置黑名单
    runtime.blacklist = obtainBlackList("https://www.example.com/*");
    runtime.loadBlacklist();

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
    expect(result).toBeNull();
  });

  it("无任何脚本匹配当前 URL 时返回 null", async () => {
    const { runtime } = createFullContext();
    // 不调用 applyScriptMatchInfo，匹配器为空

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
    expect(result).toBeNull();
  });

  it("某个脚本的值读取失败时只跳过它，同页的其他脚本照常加载", async () => {
    const { runtime, script, scriptRes, compiledResource, ...mocks } = createFullContext({
      metadata: { match: ["https://www.example.com/*"], grant: ["GM_getValue"] },
    });
    const broken = _createMockScript({ ...script, uuid: "broken-uuid", name: "broken" });
    await runtime.applyScriptMatchInfo(_createScriptRunResource(broken));
    await runtime.applyScriptMatchInfo(scriptRes);
    const scripts = [broken, script];
    (mocks.mockScriptDAO as any).gets = vi.fn(async (uuids: string[]) =>
      uuids.map((uuid) => scripts.find((item) => item.uuid === uuid))
    );
    mocks.mockCompiledResourceDAO.gets.mockImplementation(async (uuids: string[]) =>
      uuids.map((uuid) => ({ ...compiledResource, uuid }))
    );
    mocks.mockValueService.getScriptValue.mockImplementation(async ({ uuid }: Script) => {
      if (uuid === broken.uuid) throw new Error("value shards missing");
      return { k: 1 };
    });

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

    const loaded = [...result!.injectScriptList, ...result!.contentScriptList];
    expect(loaded.map(({ uuid, value }) => ({ uuid, value }))).toEqual([{ uuid: script.uuid, value: { k: 1 } }]);
    expect(result!.scriptmenus.map(({ uuid }) => uuid)).toEqual([script.uuid]);
  });

  it.each([
    ["GM_getValue", { grant: ["GM_getValue"] }, true],
    ["GM.listValues", { grant: ["GM.listValues"] }, true],
    ["GM_addValueChangeListener", { grant: ["GM_addValueChangeListener"] }, true],
    ["只能写值", { grant: ["GM_setValue", "GM_deleteValue"] }, false],
    ["@grant none", { grant: ["none"] }, false],
    ["没有 @grant", {}, false],
  ])("只为能读到值的脚本取值下发：%s", async (_name, metadata: SCMetadata, needsValue) => {
    const { runtime, scriptRes, mockValueService } = createFullContext({
      metadata: { match: ["https://www.example.com/*"], ...metadata },
    });
    await runtime.applyScriptMatchInfo(scriptRes);
    mockValueService.getScriptValue.mockResolvedValue({ k: 1 });

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

    expect([...result!.injectScriptList, ...result!.contentScriptList].map(({ value }) => value)).toEqual([
      needsValue ? { k: 1 } : {},
    ]);
    expect(mockValueService.getScriptValue).toHaveBeenCalledTimes(needsValue ? 1 : 0);
  });

  it("匹配结果中的脚本被 DAO 返回为 DISABLE 状态时，shouldSkipPageLoadScript 过滤后返回 null", async () => {
    const { runtime, script, scriptRes, mockScriptDAO } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes); // 启用时写入匹配器

    // DAO 返回禁用状态（模拟「事件与 DAO 读取之间状态已变」的竞态）
    (mockScriptDAO as any).gets = vi.fn().mockResolvedValue([{ ...script, status: SCRIPT_STATUS_DISABLE }]);

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
    expect(result).toBeNull();
  });

  it("file:/// 资源首次读取失败未进入缓存时，后续刷新失败不污染缓存，恢复可读后可热加载", async () => {
    const localRequireUrl = "file:///tmp/dev-helper.js";
    const localResourceUrl = "file:///tmp/dev-data.txt";
    const { runtime, script, scriptRes, mockResourceService } = createFullContext({
      metadata: {
        match: ["https://www.example.com/*"],
        require: [localRequireUrl],
        resource: [`data ${localResourceUrl}`],
        grant: ["GM_getResourceText"],
      },
    });
    await runtime.applyScriptMatchInfo(scriptRes);

    const getScriptsSpy = vi
      .spyOn(chrome.userScripts as any, "getScripts")
      .mockResolvedValue([{ id: script.uuid, js: [{ code: "" }] }]);
    const updateUserscriptsSpy = vi.spyOn(chrome.userScripts, "update").mockResolvedValue(undefined);

    try {
      // 首次构建缓存时 file:/// 读取失败，getScriptResourceValueByType 不返回空占位
      mockResourceService.getScriptResourceValueByType.mockResolvedValue({
        require: {},
        "require-css": {},
        resource: {},
      });
      // 首次刷新仍失败（返回空占位），不应污染缓存也不应触发 userScripts.update
      mockResourceService.updateResource.mockImplementation(async (_uuid, u, type) => ({
        url: u.url,
        content: "",
        contentType: "",
        base64: "",
        hash: { md5: "", sha1: "", sha256: "", sha384: "", sha512: "" },
        link: { [script.uuid]: true },
        type,
        createtime: 1000,
        updatetime: 1000,
      }));

      const firstLoad = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: 0 });
      expect(firstLoad).not.toBeNull();
      const firstList = [...firstLoad!.injectScriptList, ...firstLoad!.contentScriptList];
      expect(firstList).toHaveLength(1);
      expect(firstList[0].resource.data).toBeUndefined();
      expect(updateUserscriptsSpy).not.toHaveBeenCalled();

      // 后续本地文件恢复可读，命中 pageLoadCaches 时应刷新并热加载 @require 与 @resource
      mockResourceService.updateResource.mockImplementation(async (_uuid, u, type) =>
        type === "require"
          ? {
              url: u.url,
              content: "window.devHelper = true;",
              contentType: "application/javascript",
              base64: "data:application/javascript;base64,d2luZG93LmRldkhlbHBlciA9IHRydWU7",
              hash: { md5: "m1", sha1: "", sha256: "", sha384: "", sha512: "sha512-require" },
              link: { [script.uuid]: true },
              type,
              createtime: 1000,
              updatetime: 2000,
            }
          : {
              url: u.url,
              content: "hello-local",
              contentType: "text/plain",
              base64: "data:text/plain;base64,aGVsbG8tbG9jYWw=",
              hash: { md5: "m2", sha1: "", sha256: "", sha384: "", sha512: "sha512-resource" },
              link: { [script.uuid]: true },
              type,
              createtime: 1000,
              updatetime: 2000,
            }
      );

      const secondLoad = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: 0 });
      expect(secondLoad).not.toBeNull();
      const secondList = [...secondLoad!.injectScriptList, ...secondLoad!.contentScriptList];
      expect(secondList).toHaveLength(1);
      expect(secondList[0].resource.data?.content).toBe("hello-local");
      expect(updateUserscriptsSpy).toHaveBeenCalledTimes(1);
      const updatedScripts = updateUserscriptsSpy.mock.calls[0][0] as Array<{ js?: Array<{ code?: string }> }>;
      expect(updatedScripts[0].js?.[0].code).toContain("window.devHelper = true;");
    } finally {
      getScriptsSpy.mockRestore();
      updateUserscriptsSpy.mockRestore();
    }
  });

  describe("file:/// 资源更新后重新写入注册代码", () => {
    const updateLocalRequire = async (injectInto: "page" | "content") => {
      const { runtime, script, scriptRes, mockResourceService } = createFullContext({
        metadata: {
          match: ["https://www.example.com/*"],
          require: ["file:///tmp/dev-helper.js"],
          "inject-into": [injectInto],
        },
      });
      await runtime.applyScriptMatchInfo(scriptRes);
      mockResourceService.updateResource.mockImplementation(async (_uuid, u, type) => ({
        url: u.url,
        content: "window.devHelper = true;",
        contentType: "application/javascript",
        hash: { sha512: "sha512-require" },
        type,
      }));
      chromeMock.userScripts.resetMock();
      await chrome.userScripts.register([
        { id: script.uuid, world: "USER_SCRIPT", js: [{ code: "before" }], matches: ["<all_urls>"] },
      ]);
      await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: 0 });
      return (await chrome.userScripts.getScripts({ ids: [script.uuid] }))[0].js![0].code!;
    };

    beforeEach(() => chrome.storage.local.clear());

    afterEach(() => {
      chromeMock.extension.inIncognitoContext = false;
      chromeMock.userScripts.resetMock();
    });

    it.each([
      ["page", "main"],
      ["content", "user"],
    ] as const)("@inject-into %s 的脚本写入对应的密钥", async (injectInto, name) => {
      const registered = await updateLocalRequire(injectInto);
      const code = injectInto === "page" ? _pageScriptOf(registered).code : registered;

      expect(code).toContain("window.devHelper = true;");
      expect(_registrationOf(code).key).toBe((await readBridgeKeys())![name]);
    });

    it("取不到密钥时保留原有注册", async () => {
      chromeMock.extension.inIncognitoContext = true;

      expect(await updateLocalRequire("page")).toBe("before");
    });
  });

  it("noframes 脚本在 frameId 非 0（子框架请求）时被过滤，返回 null", async () => {
    // 创建带 noframes 的脚本
    const { runtime, script, scriptRes, mockScriptDAO } = createFullContext({
      metadata: { match: ["https://www.example.com/*"], noframes: [""] },
    });
    await runtime.applyScriptMatchInfo(scriptRes);

    // DAO 返回含 noframes metadata 的脚本
    (mockScriptDAO as any).gets = vi
      .fn()
      .mockResolvedValue([{ ...script, metadata: { match: ["https://www.example.com/*"], noframes: [""] } }]);

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: 5 });
    expect(result).toBeNull();
  });

  it("noframes 脚本在 frameId 为 undefined（主框架请求）时不被过滤，返回脚本列表", async () => {
    const { runtime, script, scriptRes, mockScriptDAO } = createFullContext({
      metadata: { match: ["https://www.example.com/*"], noframes: [""] },
    });
    await runtime.applyScriptMatchInfo(scriptRes);
    (mockScriptDAO as any).gets = vi
      .fn()
      .mockResolvedValue([{ ...script, metadata: { match: ["https://www.example.com/*"], noframes: [""] } }]);

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });
    expect(result).not.toBeNull();
    expect(result!.injectScriptList.length + result!.contentScriptList.length).toBe(1);
  });

  it("隐身标签页返回的 GM_info 环境标记为隐身", async () => {
    const { runtime, script, scriptRes, mockScriptDAO } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes);
    (mockScriptDAO as any).gets = vi.fn().mockResolvedValue([script]);

    const result = await runtime.getScriptsForTab({
      url: pageUrl,
      tabId: 12,
      frameId: 0,
      incognito: true,
    });

    expect(result?.envInfo.isIncognito).toBe(true);
  });

  it("返回的 GM_info 环境携带脚本猫当前界面语言", async () => {
    const { runtime, script, scriptRes, mockScriptDAO, mockSystemConfig } = createFullContext();
    mockSystemConfig.getLanguage.mockResolvedValue("ja-JP");
    await runtime.applyScriptMatchInfo(scriptRes);
    (mockScriptDAO as any).gets = vi.fn().mockResolvedValue([script]);

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: 12, frameId: 0 });

    expect(result?.envInfo.userLanguage).toBe("ja-JP");
  });

  it("compiledResource 不存在时应调用 buildAndSaveCompiledResourceFromScript 重新构建", async () => {
    const { runtime, scriptRes, compiledResource, mockCompiledResourceDAO } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes);

    // 让 gets 返回 undefined（缓存丢失），spy buildAndSave 使其返回新构建结果
    mockCompiledResourceDAO.gets.mockResolvedValue([undefined]);
    const buildSpy = vi
      .spyOn(runtime as any, "buildAndSaveCompiledResourceFromScript")
      .mockResolvedValue({ compiledResource });

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(result).not.toBeNull();
  });

  it.each([
    ["MAIN", {}, "injectScriptList", "main", "user"],
    ["USER_SCRIPT", { "inject-into": ["content"] }, "contentScriptList", "user", "main"],
  ] as const)(
    "未预注册（deliverOnPageLoad）的 %s 脚本随 pageLoad 下发登记代码，只带所在环境的密钥",
    async (_, extra, listName, own, other) => {
      const metadata = { match: ["https://www.example.com/*"], ...extra } as unknown as SCMetadata;
      const { runtime, script, scriptRes, compiledResource, mockScriptDAO } = createFullContext({ metadata });
      compiledResource.deliverOnPageLoad = true;
      await runtime.applyScriptMatchInfo(scriptRes);
      (mockScriptDAO as any).gets = vi.fn().mockResolvedValue([{ ...script, metadata }]);

      const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

      const keys = (await ensureBridgeKeys())!;
      const [info] = result![listName];
      expect(info.code).toContain("// test");
      expect(info.code).toContain(keys[own]);
      expect(info.code).not.toContain(keys[other]);
    }
  );

  it("已预注册的脚本 pageLoad 不携带代码", async () => {
    const { runtime, scriptRes } = createFullContext();
    await runtime.applyScriptMatchInfo(scriptRes);

    const result = await runtime.getScriptsForTab({ url: pageUrl, tabId: undefined, frameId: undefined });

    expect(result!.injectScriptList[0].code).toBe("");
  });

  it.each([
    [false, true],
    [true, false],
  ])("批量注册时 deliverOnPageLoad=%s 的脚本是否注册代码：%s", async (deliverOnPageLoad, registered) => {
    const { runtime, script, compiledResource, mockScriptDAO } = createFullContext();
    compiledResource.deliverOnPageLoad = deliverOnPageLoad;
    (mockScriptDAO as any).all = vi.fn().mockResolvedValue([script]);
    vi.spyOn(runtime, "restoreJSCodeFromCompiledResource").mockResolvedValue("register()");
    const bridgeKeys = (await ensureBridgeKeys())!;

    const list = await runtime.getParticularScriptList({ excludeMatches: [], excludeGlobs: [], bridgeKeys });

    const ids = [...(registered ? [script.uuid] : []), startRegistrationId(script.uuid)];
    expect(list.map(({ id }) => id)).toEqual(ids);
  });
});

describe("pageLoad 按消息发送方标签页区分隐身上下文", () => {
  const createSender = (incognito: boolean): chrome.runtime.MessageSender => ({
    id: "scriptcat-test",
    url: "https://www.example.com/page",
    frameId: 0,
    tab: {
      id: incognito ? 22 : 11,
      index: 0,
      windowId: incognito ? 2 : 1,
      active: true,
      highlighted: true,
      selected: true,
      pinned: false,
      incognito,
      discarded: false,
      frozen: false,
      autoDiscardable: true,
      groupId: -1,
      url: "https://www.example.com/page",
    },
  });

  it.each([
    ["普通", false],
    ["隐身", true],
  ] as const)("真实 RuntimeMessageSender 的%s标签页状态会传给脚本匹配", async (_label, incognito) => {
    const { runtime } = _createRuntimeContext();
    const getScriptsForTab = vi.spyOn(runtime, "getScriptsForTab").mockResolvedValue(null);

    await runtime.pageLoad(undefined, new SenderRuntime(createSender(incognito)));

    expect(getScriptsForTab).toHaveBeenCalledWith({
      url: "https://www.example.com/page",
      tabId: incognito ? 22 : 11,
      frameId: 0,
      incognito,
    });
  });

  // bfcache 还原不会重新注入 content script，页面里的脚本却还活着；
  // 这条上报只用来重新确认「本页扩展触及得到」，绝不能顺带重放脚本。
  it("bfcache 还原上报只广播 popupPageRestored，不重新下发脚本", async () => {
    const { runtime, mockGroup } = _createRuntimeContext();
    const getScriptsForTab = vi.spyOn(runtime, "getScriptsForTab");

    await runtime.pageShow({ storageNames: [], uuids: [] }, new SenderRuntime(createSender(false)));

    expect(getScriptsForTab).not.toHaveBeenCalled();
    expect(mockGroup.emit).toHaveBeenCalledWith("popupPageRestored", {
      tabId: 11,
      frameId: 0,
      url: "https://www.example.com/page",
    });
  });
});

// 弹窗把 tabId -1 当作「后台脚本」命名空间；不属于任何标签页的页面若也记到 -1，
// 普通脚本就会出现在「开启和运行的后台脚本」里（#1774）。
describe("pageLoad 页面运行计数只记到真实标签页", () => {
  const pageUrl = "https://www.example.com/page";
  const scriptsForTab = {
    injectScriptList: [],
    contentScriptList: [],
    envInfo: {},
    scriptmenus: [],
  } as unknown as Awaited<ReturnType<RuntimeService["getScriptsForTab"]>>;
  const popupPageLoadEmits = (emit: ReturnType<typeof vi.fn>) =>
    emit.mock.calls.filter(([topic]) => topic === "popupPageLoadUpdate");

  it.each([
    ["没有 tab", {}],
    ["tab.id 为 TAB_ID_NONE(-1)", { tab: { id: -1 } }],
  ])("%s 时照常下发脚本，但不记入任何标签页的运行计数", async (_label, senderTab) => {
    const { runtime, mockGroup } = _createRuntimeContext();
    vi.spyOn(runtime, "getScriptsForTab").mockResolvedValue(scriptsForTab);

    const res = await runtime.pageLoad(
      undefined,
      new SenderRuntime({
        id: "scriptcat-test",
        url: pageUrl,
        frameId: 0,
        ...senderTab,
      } as chrome.runtime.MessageSender)
    );

    expect(res.ok).toBe(true);
    expect(popupPageLoadEmits(mockGroup.emit)).toEqual([]);
  });

  it("真实标签页照常记入该标签页", async () => {
    const tabId = 11;
    const { runtime, mockGroup } = _createRuntimeContext();
    vi.spyOn(runtime, "getScriptsForTab").mockResolvedValue(scriptsForTab);

    await runtime.pageLoad(
      undefined,
      new SenderRuntime({
        id: "scriptcat-test",
        url: pageUrl,
        frameId: 0,
        tab: { id: tabId, incognito: false },
      } as chrome.runtime.MessageSender)
    );

    expect(popupPageLoadEmits(mockGroup.emit)).toEqual([
      ["popupPageLoadUpdate", { tabId, frameId: 0, url: pageUrl, scriptmenus: [] }],
    ]);
  });
});

describe("sandbox verified 初始化重放", () => {
  it("忽略 fallback 通知，并且真实握手与重复握手只初始化一次脚本和语言监听", async () => {
    const { runtime, mockSystemConfig, mockScriptDAO } = _createRuntimeContext();
    mockScriptDAO.all.mockResolvedValue([
      _createMockScript({ uuid: "background-script", type: SCRIPT_TYPE_BACKGROUND, status: SCRIPT_STATUS_ENABLE }),
    ]);
    const handlePreparationOffscreen = (
      runtime as unknown as { handlePreparationOffscreen(data: { verified: boolean }): Promise<void> }
    ).handlePreparationOffscreen.bind(runtime);

    await handlePreparationOffscreen({ verified: false });
    await handlePreparationOffscreen({ verified: true });
    await handlePreparationOffscreen({ verified: true });

    expect(mockScriptDAO.all).toHaveBeenCalledTimes(1);
    expect((runtime.mq as unknown as { publish: ReturnType<typeof vi.fn> }).publish).toHaveBeenCalledWith(
      "enableScripts",
      [{ uuid: "background-script", enable: true }]
    );
    expect((runtime.mq as unknown as { publish: ReturnType<typeof vi.fn> }).publish).toHaveBeenCalledWith(
      "setSandboxLanguage",
      "zh-CN"
    );
    expect(mockSystemConfig.addListener).toHaveBeenCalledTimes(1);
    expect(mockSystemConfig.addListener).toHaveBeenCalledWith("language", expect.any(Function));
  });

  it("先下发界面语言再启用后台脚本，保证启动即运行的脚本读到的 GM_info.userLanguage 已就绪", async () => {
    const { runtime, mockScriptDAO } = _createRuntimeContext();
    mockScriptDAO.all.mockResolvedValue([
      _createMockScript({ uuid: "background-script", type: SCRIPT_TYPE_BACKGROUND, status: SCRIPT_STATUS_ENABLE }),
    ]);
    const publish = (runtime.mq as unknown as { publish: ReturnType<typeof vi.fn> }).publish;
    publish.mockClear();

    await (
      runtime as unknown as { handlePreparationOffscreen(data: { verified: boolean }): Promise<void> }
    ).handlePreparationOffscreen({ verified: true });

    const topics = publish.mock.calls.map(([topic]) => topic);
    expect(topics.indexOf("setSandboxLanguage")).toBeGreaterThanOrEqual(0);
    expect(topics.indexOf("setSandboxLanguage")).toBeLessThan(topics.indexOf("enableScripts"));
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("MQ 事件处理效果（enableScripts / deleteScripts / sortedScripts）", () => {
  /**
   * 这些测试直接调用 runtime 内部方法，验证各事件处理器执行后的可观测状态。
   * 注释标注了对应事件处理器中的调用路径。
   */
  const pageUrl = "https://www.example.com/path";

  it("deleteScripts 效果：匹配器规则清除、运行时缓存删除、sorter 权重移除", async () => {
    const { runtime } = _createRuntimeContext();
    const script = _createMockScript({ sort: 5 });
    const scriptRes = _createScriptRunResource(script);

    await runtime.applyScriptMatchInfo(scriptRes);
    // 初始状态：脚本在匹配器中可以找到
    expect(runtime.getPageScriptMatchingResultByUrl(pageUrl).has(script.uuid)).toBe(true);

    // 模拟 deleteScripts 处理器执行的操作
    (runtime as any).invalidateDisabledMatcher();
    (runtime as any).updateSorter((next: Record<string, number>) => {
      (runtime as any).deleteScriptRuntimeCache(script.uuid);
      (runtime as any).deleteScriptSort(next, script.uuid);
      runtime.scriptMatchEnable.clearRules(script.uuid);
      runtime.scriptMatchEnable.clearRules((runtime as any).getOriginalMatchUuid(script.uuid));
    });

    // 删除后：匹配器中找不到，sorter 中也无该 uuid
    expect(runtime.getPageScriptMatchingResultByUrl(pageUrl).has(script.uuid)).toBe(false);
    expect((runtime as any).sorter[script.uuid]).toBeUndefined();
    expect((runtime as any).pageLoadCaches.has(script.uuid)).toBe(false);
  });

  it("sortedScripts 效果：updateSorter 使 URL 结果缓存失效，下次匹配反映新顺序", async () => {
    const { runtime } = _createRuntimeContext();
    const scriptA = _createMockScript({ sort: 10 });
    const scriptB = _createMockScript({ sort: 20 });
    await runtime.applyScriptMatchInfo(_createScriptRunResource(scriptA));
    await runtime.applyScriptMatchInfo(_createScriptRunResource(scriptB));

    // 首次查询（建立 URL 缓存）
    const before = [...runtime.getPageScriptMatchingResultByUrl(pageUrl).keys()];
    expect(before[0]).toBe(scriptA.uuid); // sort 10 在前

    // 模拟 sortedScripts 处理器：调换 sort 权重
    (runtime as any).updateSorter((next: Record<string, number>) => {
      (runtime as any).setScriptSort(next, { uuid: scriptA.uuid, sort: 30 }); // 调低
      (runtime as any).setScriptSort(next, { uuid: scriptB.uuid, sort: 5 }); // 调高
    });

    const after = [...runtime.getPageScriptMatchingResultByUrl(pageUrl).keys()];
    expect(after[0]).toBe(scriptB.uuid); // sort 5 在前
  });

  it("enableScripts 禁用效果：清除匹配器规则和运行时缓存，脚本不再出现在 getPageScriptMatchingResultByUrl", async () => {
    const { runtime } = _createRuntimeContext();
    const script = _createMockScript();
    await runtime.applyScriptMatchInfo(_createScriptRunResource(script));
    expect(runtime.getPageScriptMatchingResultByUrl(pageUrl).has(script.uuid)).toBe(true);

    // 模拟 enableScripts（disable 分支）处理器执行的操作
    (runtime as any).invalidateDisabledMatcher();
    (runtime as any).deleteScriptRuntimeCache(script.uuid);
    runtime.scriptMatchEnable.clearRules(script.uuid);
    runtime.scriptMatchEnable.clearRules((runtime as any).getOriginalMatchUuid(script.uuid));

    expect(runtime.getPageScriptMatchingResultByUrl(pageUrl).has(script.uuid)).toBe(false);
    expect((runtime as any).disabledMatcher).toBeNull();
  });

  it("installScript 效果：invalidateDisabledMatcher 使 disabledMatcher 缓存失效", async () => {
    const { runtime, mockScriptDAO } = _createRuntimeContext();
    const disabledScript = _createMockScript({ status: SCRIPT_STATUS_DISABLE });
    mockScriptDAO.all.mockResolvedValue([disabledScript]);

    // 建立 disabled matcher 缓存
    await runtime.getPopupPageScriptMatchingResultByUrl(pageUrl);
    expect((runtime as any).disabledMatcher).not.toBeNull();

    // 模拟 installScript 处理器最开始做的事
    (runtime as any).invalidateDisabledMatcher();

    expect((runtime as any).disabledMatcher).toBeNull();
  });

  it("deleteScriptRuntimeCache 一次性清除三层缓存（pageLoadCaches / codeCacheMap / cachedPatterns）", () => {
    const { runtime } = _createRuntimeContext();
    const uuid = randomUUID();

    // 手动往三层缓存里写入假数据
    (runtime as any).pageLoadCaches.set(uuid, { scriptCacheKey: "k" });
    (runtime as any).codeCacheMap.set(uuid, { cacheKey: "c" });
    (runtime as any).cachedPatterns.set(uuid, { scriptUrlPatterns: [], originalUrlPatterns: [] });

    (runtime as any).deleteScriptRuntimeCache(uuid);

    expect((runtime as any).pageLoadCaches.has(uuid)).toBe(false);
    expect((runtime as any).codeCacheMap.has(uuid)).toBe(false);
    expect((runtime as any).cachedPatterns.has(uuid)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("restoreJSCodeFromCompiledResource 还原代码时的生效 metadata", () => {
  const bridgeKeys = { main: "main-key", user: "user-key", notice: "notice" };

  // 设置面板改运行时机只写 selfMetadata，脚本自带 metadata 原封不动；
  // 还原路径若只看自带 metadata，重新注册后用户覆写就会静默失效（#1649）。
  const createContext = (script: Script) => {
    const { runtime, mockScriptService } = _createRuntimeContext();
    const scriptRes = _createScriptRunResource(script);
    const compiledResource: CompiledResource = {
      name: script.name,
      flag: `#-${script.uuid}`,
      uuid: script.uuid,
      require: [],
      matches: ["https://www.example.com/*"],
      includeGlobs: [],
      excludeMatches: [],
      excludeGlobs: [],
      allFrames: false,
      world: "MAIN",
      runAt: "document_idle",
      scriptUrlPatterns: scriptURLPatternResults(scriptRes)!.scriptUrlPatterns,
      originalUrlPatterns: null,
      deliverOnPageLoad: false,
    };
    mockScriptService.buildScriptRunResource.mockResolvedValue(scriptRes);
    (runtime as any).script = {
      ...mockScriptService,
      scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "console.log(1);" }) },
    };
    (runtime as any).resource = { resourceDAO: { get: vi.fn().mockResolvedValue(undefined) } };
    return { runtime, compiledResource };
  };

  it("selfMetadata 覆写 run-at=context-menu 时，还原的代码应包裹 GM_registerMenuCommand", async () => {
    const script = _createMockScript({
      metadata: { match: ["https://www.example.com/*"], "run-at": ["document-idle"] },
      selfMetadata: { "run-at": ["context-menu"] },
    });
    const { runtime, compiledResource } = createContext(script);

    const code = await runtime.restoreJSCodeFromCompiledResource(script, compiledResource, bridgeKeys);

    expect(code).toContain("GM_registerMenuCommand");
  });

  it("selfMetadata 覆写为 early-start 时，还原的代码应走预注入编译", async () => {
    const script = _createMockScript({
      metadata: { match: ["https://www.example.com/*"], "run-at": ["document-idle"] },
      selfMetadata: { "early-start": [""], "run-at": ["document-start"] },
    });
    const { runtime, compiledResource } = createContext(script);

    const code = await runtime.restoreJSCodeFromCompiledResource(script, compiledResource, bridgeKeys);

    expect(_registrationOf(_pageScriptOf(code).code).earlyScriptInfo).toMatchObject({ uuid: script.uuid });
  });
});

describe("值更新后刷新 early-start 脚本的注册代码", () => {
  // early-start 脚本等不到 pageLoad，启动时的值编在注册代码里；值变了不更新，新开的页面就会读到旧值
  const earlyMeta = {
    match: ["https://www.example.com/*"],
    "run-at": ["document-start"],
    "early-start": [""],
    grant: ["GM_getValue"],
  };
  const storageName = "shared-store";
  const earlyScript = (overrides: Partial<Script> = {}) =>
    _createMockScript({ metadata: { ...earlyMeta, storagename: [storageName] }, ...overrides });

  const setup = async (scripts: Script[]) => {
    const { runtime, mockScriptDAO } = _createRuntimeContext();
    const store = { value: {} as Record<string, unknown>, code: "// v1" };
    const findScript = (uuid: string) => scripts.find((script) => script.uuid === uuid);
    Object.assign(mockScriptDAO, {
      get: vi.fn(async (uuid: string) => findScript(uuid)),
      find: vi.fn(async (filter: (key: string, script: Script) => boolean) =>
        scripts.filter((script) => filter(script.uuid, script))
      ),
    });
    (runtime as any).script = {
      buildScriptRunResource: vi.fn(async (script: Script) => ({
        ..._createScriptRunResource(script),
        value: { ...store.value },
        code: store.code,
      })),
    };
    runtime.compiledResourceDAO = {
      get: vi.fn(async (uuid: string) => ({
        uuid,
        scriptUrlPatterns: scriptURLPatternResults(_createScriptRunResource(findScript(uuid)!))!.scriptUrlPatterns,
      })),
      save: vi.fn().mockResolvedValue(undefined),
    } as any;
    runtime.isUserScriptsAvailable = true;
    runtime.isLoadScripts = true;
    for (const script of scripts) {
      if (script.status === SCRIPT_STATUS_ENABLE) await runtime.updateResourceOnScriptChange(script);
    }
    const write = (script: Script, value: Record<string, unknown>, options: { resync?: boolean } = {}) => {
      Object.assign(store.value, value);
      return runtime.pushValueUpdate(script, {
        id: "",
        entries: Object.entries(value).map(([key, item]) => [key, encodeRValue(item), encodeRValue(undefined)]),
        uuid: script.uuid,
        storageName,
        sender: { runFlag: "", tabId: -1 },
        valueUpdated: true,
        ...options,
      });
    };
    return { runtime, store, write, update: vi.spyOn(chrome.userScripts, "update") };
  };

  const registered = async ({ uuid }: Script) => (await chrome.userScripts.getScripts({ ids: [uuid] }))[0];
  const registeredCode = async (script: Script) => _pageScriptOf((await registered(script)).js![0].code!).code;
  const registeredValue = async (script: Script) => _registrationOf(await registeredCode(script)).earlyScriptInfo.value;

  beforeEach(async () => {
    chromeMock.userScripts.resetMock();
    await chrome.storage.local.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    chromeMock.userScripts.resetMock();
  });

  it("early-start 来自用户覆写时，注册代码同样换成最新的值", async () => {
    const script = earlyScript({
      metadata: { ...earlyMeta, storagename: [storageName], "early-start": undefined, "run-at": ["document-idle"] },
      selfMetadata: { "early-start": [""], "run-at": ["document-start"] },
    });
    const { write } = await setup([script]);

    await write(script, { k: 1 });

    expect(await registeredValue(script)).toEqual({ k: 1 });
  });

  it("只替换代码，保留批量注册时加入的黑名单排除规则", async () => {
    const script = earlyScript();
    const { write } = await setup([script]);
    const excludeMatches = ["https://blocked.example/*"];
    await chrome.userScripts.update([{ ...(await registered(script)), excludeMatches }]);

    await write(script, { k: 1 });

    expect(await registered(script)).toMatchObject({ excludeMatches, matches: ["https://www.example.com/*"] });
    expect(await registeredValue(script)).toEqual({ k: 1 });
  });

  it("共用 storageName 的其他 early-start 脚本一并更新，不论写入方是哪种脚本", async () => {
    const [first, second] = [earlyScript(), earlyScript()];
    const normal = earlyScript({ metadata: { ...earlyMeta, storagename: [storageName], "early-start": undefined } });
    const { write } = await setup([first, second, normal]);

    await write(first, { k: "early" });
    expect(await registeredValue(second)).toEqual({ k: "early" });

    await write(normal, { k: "normal" });
    expect(await registeredValue(first)).toEqual({ k: "normal" });
    expect(await registeredValue(second)).toEqual({ k: "normal" });
  });

  it("更新期间到达的写入合并成下一次，最终仍是最新的值", async () => {
    const script = earlyScript();
    const { write, update } = await setup([script]);

    await Promise.all(Array.from({ length: 50 }, (_, i) => write(script, { k: i })));

    expect(update.mock.calls.length).toBeLessThanOrEqual(2);
    expect(await registeredValue(script)).toEqual({ k: 49 });
  });

  it("更新已经读过值之后才到达的写入，会再更新一次", async () => {
    const script = earlyScript();
    const { write, update } = await setup([script]);
    let finish = () => {};
    const blocked = new Promise<void>((resolve) => (finish = resolve));
    const started = new Promise<void>((resolve) => {
      const original = chromeMock.userScripts.update.bind(chromeMock.userScripts);
      update.mockImplementationOnce((async (scripts: any[]) => {
        resolve();
        await blocked;
        return original(scripts);
      }) as any);
    });

    const first = write(script, { k: "old" });
    await started;
    const second = write(script, { k: "new" });
    finish();
    await Promise.all([first, second]);

    expect(await registeredValue(script)).toEqual({ k: "new" });
  });

  it("一次更新失败不影响之后的写入", async () => {
    const script = earlyScript();
    const { write, update } = await setup([script]);
    update.mockRejectedValueOnce(new Error("update failed"));

    await write(script, { k: 1 });
    await write(script, { k: 2 });

    expect(await registeredValue(script)).toEqual({ k: 2 });
  });

  it("更新期间安装了新版本代码，最终注册的是新代码", async () => {
    const script = earlyScript();
    const { runtime, store, write, update } = await setup([script]);
    let finish = () => {};
    const blocked = new Promise<void>((resolve) => (finish = resolve));
    const started = new Promise<void>((resolve) => {
      const original = chromeMock.userScripts.update.bind(chromeMock.userScripts);
      update.mockImplementationOnce((async (scripts: any[]) => {
        resolve();
        await blocked;
        return original(scripts);
      }) as any);
    });

    const writing = write(script, { k: 1 });
    await started;
    store.code = "// v2";
    const installing = runtime.updateResourceOnScriptChange(script);
    // 安装若没有排在更新之后，会在这段时间内先完成注册，再被迟到的旧代码覆盖
    await Promise.race([installing, new Promise((resolve) => setTimeout(resolve, 20))]);
    finish();
    await Promise.all([writing, installing]);

    expect(await registeredCode(script)).toContain("// v2");
    expect(await registeredValue(script)).toEqual({ k: 1 });
  });

  it("写值唤醒 Service Worker 时，等初始化完成后再更新", async () => {
    const script = earlyScript();
    const { runtime, write } = await setup([script]);
    runtime.isUserScriptsAvailable = false;
    let finishInit = () => {};
    runtime.initReady = new Promise<boolean>((resolve) => {
      finishInit = () => {
        runtime.isUserScriptsAvailable = true;
        resolve(true);
      };
    });

    const writing = write(script, { k: 1 });
    await vi.waitFor(() => expect((runtime as any).scriptDAO.find).toHaveBeenCalled());
    finishInit();
    await writing;

    expect(await registeredValue(script)).toEqual({ k: 1 });
  });

  it("没有注册的脚本不会因为写值被注册，已禁用的脚本也不会", async () => {
    const unregistered = earlyScript();
    const disabled = earlyScript({ status: SCRIPT_STATUS_DISABLE });
    const { write } = await setup([unregistered, disabled]);
    await chrome.userScripts.unregister({ ids: [unregistered.uuid] });

    await write(unregistered, { k: 1 });

    expect(await chrome.userScripts.getScripts({ ids: [unregistered.uuid, disabled.uuid] })).toEqual([]);
  });

  it("没有读值与监听权限的 early-start 脚本不需要更新", async () => {
    const script = earlyScript({ metadata: { ...earlyMeta, storagename: [storageName], grant: ["GM_setValue"] } });
    const { write, update } = await setup([script]);

    await write(script, { k: 1 });

    expect(update).not.toHaveBeenCalled();
  });

  it("安装时保存默认值只更新共用存储的其他脚本，正在安装的脚本由随后的安装事件注册", async () => {
    const [installing, other] = [earlyScript(), earlyScript()];
    const { write, update } = await setup([installing, other]);

    await write(installing, { k: "default" }, { resync: true });

    expect(await registeredValue(other)).toEqual({ k: "default" });
    expect(update.mock.calls.flatMap(([scripts]) => scripts.map(({ id }) => id))).toEqual([other.uuid]);
  });
});

describe("值更新按 pageLoad / pageShow 登记的 document 投递", () => {
  const scriptsFor = (...storageNames: string[]) =>
    ({
      injectScriptList: storageNames.map((name) => ({ uuid: name, metadata: {} })),
      contentScriptList: [],
      envInfo: {},
      scriptmenus: [],
    }) as unknown as Awaited<ReturnType<RuntimeService["getScriptsForTab"]>>;
  const frameSender = (frameId: number, documentId: string) =>
    new SenderRuntime({
      id: "scriptcat-test",
      url: "https://www.example.com/page",
      frameId,
      documentId,
      tab: { id: 11, incognito: false },
    } as chrome.runtime.MessageSender);
  const sendData = (storageName: string) => ({
    id: "id-1",
    entries: [],
    uuid: "uuid-1",
    storageName,
    sender: { runFlag: "", tabId: -1 },
    valueUpdated: true,
  });
  // SW 向 document 打开的 Port 以及经它送出的值更新
  type OpenedPort = {
    tabId: number;
    options?: chrome.tabs.ConnectInfo;
    sent: { action?: string; data?: { storageName: string } }[];
  };
  let openedPorts: OpenedPort[];
  let originalConnect: typeof chrome.tabs.connect;
  const sentTargets = () =>
    openedPorts.flatMap((p) =>
      p.sent.filter((msg) => msg.data).map((msg) => [p.tabId, msg.data!.storageName, p.options])
    );

  beforeEach(async () => {
    await chrome.storage.session.clear();
    openedPorts = [];
    originalConnect = chrome.tabs.connect;
    chrome.tabs.connect = vi.fn((tabId: number, options?: chrome.tabs.ConnectInfo) => {
      const opened: OpenedPort = { tabId, options, sent: [] };
      openedPorts.push(opened);
      return {
        name: "",
        postMessage: (msg: OpenedPort["sent"][number]) => opened.sent.push(msg),
        onMessage: { addListener: () => {}, removeListener: () => {} },
        onDisconnect: { addListener: () => {}, removeListener: () => {} },
        disconnect: () => {},
      } as unknown as chrome.runtime.Port;
    }) as typeof chrome.tabs.connect;
  });

  afterEach(() => {
    chrome.tabs.connect = originalConnect;
    vi.restoreAllMocks();
  });

  it("允许在隐身模式运行时，值更新会通知另一个窗口模式的 SW", async () => {
    vi.spyOn(chrome.runtime, "getManifest").mockReturnValue({ incognito: "split" } as chrome.runtime.Manifest);
    vi.spyOn(chrome.extension, "isAllowedIncognitoAccess").mockImplementation(async () => true);
    const { runtime } = _createRuntimeContext();

    await runtime.pushValueUpdate(_createMockScript(), {
      ...sendData("a"),
      entries: [["k", encodeRValue(1), encodeRValue(undefined)]],
      valueUpdated: true,
    });

    await vi.waitFor(async () =>
      expect((await chrome.storage.local.get("valueUpdateRelay")).valueUpdateRelay).toMatchObject({
        storageName: "a",
        keys: ["k"],
      })
    );
  });

  // 不再经 chrome.storage.local 广播：每个 frame 都要监听 local.onChanged，任何一次 local 写入都会扇出到所有 frame（#1834）
  it("pageLoad 登记后，值更新经 SW 打开的 Port 发给该 document，不写 chrome.storage.local", async () => {
    const { runtime } = _createRuntimeContext();
    vi.spyOn(runtime, "getScriptsForTab").mockResolvedValue(scriptsFor("a"));
    const setSpy = vi.spyOn(chrome.storage.local, "set");

    await runtime.pageLoad(undefined, frameSender(0, "doc-top"));
    await runtime.pushValueUpdate(_createMockScript(), sendData("a"));

    expect(sentTargets()).toEqual([[11, "a", { frameId: 0, documentId: "doc-top" }]]);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("顶层 frame 的 pageLoad 一到达就清掉旧页面，先于它完成登记的新子 frame 保留", async () => {
    const { runtime } = _createRuntimeContext();
    let resolveTop!: (v: Awaited<ReturnType<RuntimeService["getScriptsForTab"]>>) => void;
    vi.spyOn(runtime, "getScriptsForTab")
      .mockResolvedValueOnce(scriptsFor("b")) // 旧页面的子 frame
      .mockReturnValueOnce(new Promise((resolve) => (resolveTop = resolve))) // 新页面顶层，较慢
      .mockResolvedValueOnce(scriptsFor("b")); // 新页面的子 frame

    await runtime.pageLoad(undefined, frameSender(5, "old-sub"));
    const top = runtime.pageLoad(undefined, frameSender(0, "new-top"));
    await runtime.pageLoad(undefined, frameSender(9, "new-sub"));
    resolveTop(scriptsFor("a"));
    await top;
    await runtime.pushValueUpdate(_createMockScript(), sendData("b"));

    expect(sentTargets()).toEqual([[11, "b", { frameId: 9, documentId: "new-sub" }]]);
  });

  // early-start 脚本在 document_start 就已运行，pageLoad 查询脚本期间其他标签页的写入也要送达（main 上 scripting
  // 从初始化起就监听，pageLoad 返回前两侧都转发）
  it("pageLoad 查询脚本期间，其他标签页的更新也会投递给这个 document", async () => {
    const { runtime } = _createRuntimeContext();
    let resolveScripts!: (v: Awaited<ReturnType<RuntimeService["getScriptsForTab"]>>) => void;
    vi.spyOn(runtime, "getScriptsForTab").mockReturnValue(new Promise((resolve) => (resolveScripts = resolve)));

    const loading = runtime.pageLoad(undefined, frameSender(0, "early-doc"));
    await runtime.pushValueUpdate(_createMockScript(), sendData("early-store"));
    resolveScripts(scriptsFor("early-store"));
    await loading;

    expect(sentTargets()).toEqual([[11, "early-store", { frameId: 0, documentId: "early-doc" }]]);
  });

  it("pageLoad 查完脚本后只投递该 document 实际运行的 storageName", async () => {
    const { runtime } = _createRuntimeContext();
    vi.spyOn(runtime, "getScriptsForTab").mockResolvedValue(scriptsFor("a"));

    await runtime.pageLoad(undefined, frameSender(0, "doc"));
    await runtime.pushValueUpdate(_createMockScript(), sendData("other"));

    expect(sentTargets()).toEqual([]);
  });

  it("bfcache 还原时 pageShow 带上的 storageName 重新登记，同时照常广播 popupPageRestored", async () => {
    const { runtime, mockGroup } = _createRuntimeContext();
    vi.spyOn(runtime, "getScriptsForTab").mockResolvedValue(scriptsFor());

    // 跳到不运行脚本的页面后再后退
    await runtime.pageLoad(undefined, frameSender(0, "other-page"));
    await runtime.pageShow({ storageNames: ["a"], uuids: [] }, frameSender(0, "restored"));
    await runtime.pushValueUpdate(_createMockScript(), sendData("a"));

    expect(sentTargets()).toEqual([[11, "a", { frameId: 0, documentId: "restored" }]]);
    expect(mockGroup.emit).toHaveBeenCalledWith("popupPageRestored", {
      tabId: 11,
      frameId: 0,
      url: "https://www.example.com/page",
    });
  });

  it("bfcache 还原时补发各脚本的当前值；已删除或取值失败的脚本不影响其他脚本", async () => {
    const { runtime, mockScriptDAO } = _createRuntimeContext();
    mockScriptDAO.gets.mockResolvedValue([
      _createMockScript({ uuid: "broken" }),
      undefined,
      _createMockScript({ uuid: "ok" }),
    ]);
    const deliverCurrentValue: ValueService["deliverCurrentValue"] = async (script, deliver) => {
      if (script.uuid === "broken") throw new Error("read failed");
      await deliver({ k: 1 });
    };
    (runtime as unknown as { value: Partial<ValueService> }).value = { deliverCurrentValue };

    await runtime.pageShow(
      { storageNames: ["broken", "ok"], uuids: ["broken", "deleted", "ok"] },
      frameSender(0, "restored")
    );

    expect(mockScriptDAO.gets).toHaveBeenCalledWith(["broken", "deleted", "ok"]);
    expect(openedPorts.flatMap((p) => p.sent.filter((msg) => msg.data))).toEqual([
      { action: "runtime/valueSnapshot", data: { uuid: "ok", storageName: "ok", value: { k: 1 } } },
    ]);
  });
});

describe("registerUserscripts 注册健康检查", () => {
  let runtime: RuntimeService;
  let originalScripting: unknown;

  beforeEach(async () => {
    runtime = _createRuntimeContext().runtime;
    originalScripting = (chrome as any).scripting;
    const keys = await ensureBridgeKeys();
    (chrome as any).scripting = {
      getRegisteredContentScripts: vi.fn().mockResolvedValue([{ id: "scriptcat-scripting" }]),
      registerContentScripts: vi.fn().mockResolvedValue(undefined),
      unregisterContentScripts: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(chrome.userScripts as any, "getScripts").mockResolvedValue([
      { id: "scriptcat-content", js: [{ code: `("${keys!.main}")` }] },
    ]);
    vi.spyOn(chrome.userScripts, "register").mockResolvedValue(undefined);
    vi.spyOn(chrome.userScripts, "resetWorldConfiguration").mockResolvedValue(undefined);
    vi.spyOn(runtime, "unregisterUserscripts").mockResolvedValue(undefined);
    vi.spyOn(runtime as any, "getParticularScriptList").mockResolvedValue([]);
    vi.spyOn(runtime as any, "getContentAndInjectScript").mockResolvedValue({ content: [], inject: [] });
    runtime.isUserScriptsAvailable = true;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime.unregisterUserscripts();
    (chrome as any).scripting = originalScripting;
  });

  const primeRegisteredState = async () => {
    await runtime.registerUserscripts();
    vi.clearAllMocks();
  };

  it("已注册用户脚本但 scripting 广播者丢失时重新注册", async () => {
    await primeRegisteredState();
    (chrome as any).scripting.getRegisteredContentScripts.mockResolvedValue([]);

    await runtime.registerUserscripts();

    expect(chrome.userScripts.getScripts).toHaveBeenCalledWith({ ids: ["scriptcat-content"] });
    expect((chrome as any).scripting.getRegisteredContentScripts).toHaveBeenCalledWith({
      ids: ["scriptcat-scripting"],
    });
    expect(runtime.unregisterUserscripts).toHaveBeenCalled();
    expect(chrome.userScripts.register).toHaveBeenCalled();
  });

  it("scripting.js 先于用户脚本注册，浏览器按此次序执行", async () => {
    vi.mocked((runtime as any).getContentAndInjectScript).mockResolvedValue({
      content: [{ id: "scriptcat-scripting" }],
      inject: [{ id: "scriptcat-content" }],
    });
    await primeRegisteredState();
    (chrome as any).scripting.getRegisteredContentScripts.mockResolvedValue([]);

    await runtime.registerUserscripts();

    const [scripting] = vi.mocked((chrome as any).scripting.registerContentScripts).mock.invocationCallOrder;
    const [userScripts] = vi.mocked(chrome.userScripts.register).mock.invocationCallOrder;
    expect(scripting).toBeLessThan(userScripts);
  });

  it("已注册代码中的密钥与存储不一致时重新注册", async () => {
    await primeRegisteredState();
    await chrome.storage.local.clear();

    await runtime.registerUserscripts();

    expect(runtime.unregisterUserscripts).toHaveBeenCalled();
    expect(chrome.userScripts.register).toHaveBeenCalled();
  });

  it("用户脚本和 scripting 广播者都在时跳过重复注册", async () => {
    await primeRegisteredState();

    await runtime.registerUserscripts();

    expect(chrome.userScripts.getScripts).toHaveBeenCalledWith({ ids: ["scriptcat-content"] });
    expect((chrome as any).scripting.getRegisteredContentScripts).toHaveBeenCalledWith({
      ids: ["scriptcat-scripting"],
    });
    expect(runtime.unregisterUserscripts).not.toHaveBeenCalled();
    expect(chrome.userScripts.register).not.toHaveBeenCalled();
  });
});

describe("registerUserscripts 写入消息桥密钥", () => {
  let runtime: RuntimeService;
  let originalScripting: unknown;

  // 注册代码里的脚本体换成探针，执行后得到它上报的内容；inject.js 的代码由 content.js 携带
  const run = (code: string) => {
    const report = vi.fn();
    new Function("report", "createError", code)(report, () => runInNewContext("Error"));
    return { code, seen: report.mock.calls[0][0] };
  };
  // inject.js 的代码是启动函数，见 compilePageRuntime。它会锁死 Error.prepareStackTrace，因此改用另一个环境的 Error
  const startIn = `const otherError = createError(); const page = new Proxy(window, {
    get: (target, name) => (name === "Error" ? otherError : Reflect.get(target, name)),
  });`;
  const runPageRuntime = (code: string) => run(`${startIn} (${code})(page, page, "given-key");`);
  const reportedByRuntimes = async () => {
    const [script] = await chrome.userScripts.getScripts({ ids: ["scriptcat-content"] });
    expect(script.world).toBe("USER_SCRIPT");
    const content = run(script.js![0].code!);
    return { content, inject: runPageRuntime(content.seen.pageRuntime) };
  };

  beforeEach(async () => {
    runtime = _createRuntimeContext().runtime;
    runtime.isUserScriptsAvailable = true;
    const probe = `report({
      main: typeof MainBridgeKey === "undefined" ? undefined : MainBridgeKey,
      user: typeof UserBridgeKey === "undefined" ? undefined : UserBridgeKey,
      notice: typeof NoticeName === "undefined" ? undefined : NoticeName,
      pageRuntime: typeof PageRuntimeCode === "undefined" ? undefined : PageRuntimeCode,
    });`;
    runtime.injectJsCodePromise = Promise.resolve(probe);
    runtime.contentJsCodePromise = Promise.resolve(probe);
    originalScripting = (chrome as any).scripting;
    (chrome as any).scripting = {
      getRegisteredContentScripts: vi.fn().mockResolvedValue([{ id: "scriptcat-scripting" }]),
      registerContentScripts: vi.fn().mockResolvedValue(undefined),
      unregisterContentScripts: vi.fn().mockResolvedValue(undefined),
    };
    chromeMock.userScripts.resetMock();
    await chrome.storage.local.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime.unregisterUserscripts();
    (chrome as any).scripting = originalScripting;
    chromeMock.extension.inIncognitoContext = false;
  });

  it("inject.js 的代码里没有密钥，只有调用者给它的；content.js 都有，且与存储一致", async () => {
    await runtime.registerUserscripts();

    const keys = await readBridgeKeys();
    const { inject, content } = await reportedByRuntimes();
    expect(keys).toBeDefined();
    expect(inject.seen).toEqual({
      main: "given-key",
      user: undefined,
      notice: undefined,
      pageRuntime: undefined,
    });
    expect(inject.code).not.toContain(keys!.main);
    expect(inject.code).not.toContain(keys!.user);
    expect(content.seen).toMatchObject(keys!);
    expect(await chrome.userScripts.getScripts({ ids: ["scriptcat-inject"] })).toEqual([]);
  });

  it("Firefox 的 inject.js 单独注册在 content.js 之后，只把启动函数交给 content.js，其中没有密钥", async () => {
    runtime.injectJsCodePromise = Promise.resolve("report(MainBridgeKey);");
    runtime.contentJsCodePromise = Promise.resolve("report(PageRuntimeCode);");
    Object.defineProperty(globalThis, "mozInnerScreenX", { value: 0, configurable: true });
    try {
      await runtime.registerUserscripts();
    } finally {
      Reflect.deleteProperty(globalThis, "mozInnerScreenX");
    }

    const runtimeIds = ["scriptcat-content", "scriptcat-inject"];
    const [content, inject] = await chrome.userScripts.getScripts({ ids: runtimeIds });
    const registered = (await chrome.userScripts.getScripts()).map(({ id }) => id);
    expect(registered.filter((id) => runtimeIds.includes(id))).toEqual(runtimeIds);
    expect([...runtimeIds].sort()).toEqual(runtimeIds); // Firefox 重启后按 ID 的字典序执行

    expect(inject.world).toBe("MAIN");
    const code = inject.js![0].code!;
    const keys = (await readBridgeKeys())!;
    expect(code).not.toContain(keys.main);
    expect(code).not.toContain(keys.user);
    // content.js 据此核对收到的函数
    expect(String(_deliveredFrom(code, keys.notice))).toBe(run(content.js![0].code!).seen);
  });

  it("隐身 Service Worker 在密钥生成前不触碰共用的注册表", async () => {
    await chrome.userScripts.register([{ id: "registered-by-normal", matches: ["<all_urls>"], js: [{ code: "" }] }]);
    chromeMock.extension.inIncognitoContext = true;

    await runtime.registerUserscripts();

    expect((await chrome.userScripts.getScripts()).map((script) => script.id)).toEqual(["registered-by-normal"]);
    expect(await readBridgeKeys()).toBeUndefined();
  });

  it("密钥写入失败时记录错误且不注册脚本", async () => {
    vi.spyOn(chrome.storage.local, "set").mockImplementation(() => Promise.reject(new Error("quota exceeded")));
    const logError = vi.spyOn(runtime.logger, "error");

    await runtime.registerUserscripts();

    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: "quota exceeded" }));
    expect(await chrome.userScripts.getScripts()).toEqual([]);
  });

  describe("用户脚本", () => {
    const match = ["https://www.example.com/*"];
    const early = { "early-start": [""], "run-at": ["document-start"] };
    const cases = [
      { metadata: { match }, key: "main" },
      { metadata: { match, ...early }, key: "main" },
      { metadata: { match, "inject-into": ["content"] }, key: "user" },
      { metadata: { match, "inject-into": ["content"], ...early }, key: "user" },
    ] as const;
    let scripts: Array<{ script: Script; key: "main" | "user" }>;

    beforeEach(() => {
      scripts = cases.map(({ metadata, key }) => ({
        script: _createMockScript({ metadata: metadata as unknown as Script["metadata"] }),
        key,
      }));
      Object.assign(runtime, {
        script: {
          buildScriptRunResource: async (script: Script) => ({
            ..._createScriptRunResource(script),
            flag: `#-${script.uuid}`,
          }),
          scriptCodeDAO: { get: async () => ({ code: "// test" }) },
        },
        resource: {
          getScriptResourceValueByType: async () => ({ require: {}, "require-css": {}, resource: {} }),
        },
        scriptDAO: { all: async () => scripts.map(({ script }) => script) },
      });
    });

    const expectRegisteredWithOwnKey = async () => {
      const keys = (await readBridgeKeys())!;
      for (const { script, key } of scripts) {
        const [registered] = await chrome.userScripts.getScripts({ ids: [script.uuid] });
        let code = registered.js![0].code!;
        expect(registered.world).toBe("USER_SCRIPT");
        if (key === "main") {
          const pageScript = _pageScriptOf(code);
          expect(pageScript.key).toBe(keys.user);
          code = pageScript.code;
        }
        expect(_registrationOf(code)).toMatchObject({ key: keys[key], flag: `#-${script.uuid}` });
        expect(code).not.toContain(key === "main" ? keys.user : keys.main);
      }
    };

    it("首次编译与从 CompiledResource 还原的代码都只带所在环境的密钥", async () => {
      await runtime.registerUserscripts();
      await expectRegisteredWithOwnKey();

      const compile = vi.spyOn(runtime, "buildAndSaveCompiledResourceFromScript");
      await runtime.unregisterUserscripts();
      await runtime.registerUserscripts();
      expect(compile).not.toHaveBeenCalled();
      await expectRegisteredWithOwnKey();
    });

    it("安装或启用时注册的代码只带所在环境的密钥", async () => {
      for (const { script } of scripts) await runtime.updateResourceOnScriptChange(script);

      await expectRegisteredWithOwnKey();
    });

    it("Firefox 的页面脚本直接注册在页面环境，交出的函数里没有密钥与脚本代码", async () => {
      Object.defineProperty(globalThis, "mozInnerScreenX", { value: 0, configurable: true });
      const { main, notice } = await ensureBridgeKeys().then((keys) => keys!);
      try {
        // 依次为首次编译与从 CompiledResource 还原
        for (let i = 0; i < 2; i++) {
          await runtime.unregisterUserscripts();
          await runtime.registerUserscripts();
          for (const { script, key } of scripts) {
            const [{ world, js }] = await chrome.userScripts.getScripts({ ids: [script.uuid] });
            expect(world).toBe(key === "main" ? "MAIN" : "USER_SCRIPT");
            if (key !== "main") continue;
            const courier = _deliveredFrom(js![0].code!, notice);
            const register = vi.fn();
            courier("guess", register);
            expect(register).not.toHaveBeenCalled();
            expect(String(courier)).not.toContain(main);
            courier(main, register);
            expect(register.mock.calls[0].slice(0, 3)).toEqual([main, `#-${script.uuid}`, expect.any(Function)]);
          }
        }
      } finally {
        Reflect.deleteProperty(globalThis, "mozInnerScreenX");
      }
    });

    describe("页面运行时的启动注册", () => {
      const startOf = async (uuid: string) =>
        (await chrome.userScripts.getScripts({ ids: [startRegistrationId(uuid)] }))[0];
      const setMetadata = (metadata: object) => {
        const { script } = scripts[0];
        script.metadata = { match, ...metadata } as Script["metadata"];
        return script;
      };

      it.each([
        ["整体注册", () => runtime.registerUserscripts()],
        ["安装或启用", () => runtime.updateResourceOnScriptChange(scripts[0].script)],
      ])("%s时，页面脚本在自己的范围内于 document_start 请求启动，且不带脚本代码", async (_, register) => {
        const { uuid } = setMetadata({ "exclude-match": ["https://www.example.com/no/*"], noframes: [""] });

        await register();

        const [script] = await chrome.userScripts.getScripts({ ids: [uuid] });
        const start = await startOf(uuid);
        expect(start).toMatchObject({
          matches: match,
          excludeMatches: script.excludeMatches,
          allFrames: false,
          runAt: "document_start",
          world: "USER_SCRIPT",
        });
        expect(start.excludeMatches).toContain("https://www.example.com/no/*");
        expect(_pageScriptOf(start.js![0].code!)).toEqual({ key: (await readBridgeKeys())!.user, code: "" });
      });

      it.each([
        ["@unwrap 脚本由浏览器直接执行", { unwrap: [""] }],
        ["@run-at document-start 的脚本自己就会启动运行时", { "run-at": ["document-start"] }],
      ])("%s，不另行请求启动", async (_, metadata) => {
        const { uuid } = setMetadata(metadata);
        await runtime.registerUserscripts();

        expect(await chrome.userScripts.getScripts({ ids: [uuid] })).toHaveLength(1);
        expect(await startOf(uuid)).toBeUndefined();
      });

      it("代码随 pageLoad 下发的脚本没有自己的注册，document-start 的也要请求启动", async () => {
        const { uuid } = setMetadata({ match: undefined, include: ["/example/"], "run-at": ["document-start"] });
        await runtime.updateResourceOnScriptChange(scripts[0].script);

        expect(await chrome.userScripts.getScripts({ ids: [uuid] })).toEqual([]);
        expect(await startOf(uuid)).toBeDefined();
      });

      it("改为 @inject-into content、停用后不再请求启动", async () => {
        const { script } = scripts[0];
        await runtime.updateResourceOnScriptChange(script);
        expect(await startOf(script.uuid)).toBeDefined();
        setMetadata({ "inject-into": ["content"] });
        await runtime.updateResourceOnScriptChange(script);
        expect(await startOf(script.uuid)).toBeUndefined();
        expect(await chrome.userScripts.getScripts({ ids: [script.uuid] })).toHaveLength(1);

        setMetadata({});
        await runtime.updateResourceOnScriptChange(script);
        expect(await startOf(script.uuid)).toBeDefined();
        await runtime.unregistryPageScripts([script.uuid]);
        expect(await chrome.userScripts.getScripts()).toEqual([]);
      });

      it("Firefox 的脚本直接注册在页面环境，document-start 的也要请求启动", async () => {
        const { uuid } = setMetadata({ "run-at": ["document-start"] });
        Object.defineProperty(globalThis, "mozInnerScreenX", { value: 0, configurable: true });
        try {
          await runtime.registerUserscripts();
        } finally {
          Reflect.deleteProperty(globalThis, "mozInnerScreenX");
        }

        const [script] = await chrome.userScripts.getScripts({ ids: [uuid] });
        expect(script.world).toBe("MAIN");
        expect(await startOf(uuid)).toMatchObject({ matches: match, runAt: "document_start", world: "USER_SCRIPT" });
      });
    });

    it("隐身 Service Worker 在密钥生成前不注册变更的脚本，但更新匹配信息", async () => {
      chromeMock.extension.inIncognitoContext = true;

      await runtime.updateResourceOnScriptChange(scripts[0].script);

      expect(await chrome.userScripts.getScripts()).toEqual([]);
      expect(runtime.getPageScriptMatchingResultByUrl("https://www.example.com/").has(scripts[0].script.uuid)).toBe(
        true
      );
    });

    it("匹配信息不等密钥读取完成就更新，弹窗不会读到旧状态", async () => {
      let readKeys!: () => void;
      const reading = new Promise<void>((resolve) => (readKeys = resolve));
      vi.spyOn(chrome.storage.local, "get").mockImplementation(() =>
        reading.then(() => ({ bridge_keys: { main: "main-key", user: "user-key", notice: "notice" } }))
      );

      const updated = runtime.updateResourceOnScriptChange(scripts[0].script);

      await vi.waitFor(() =>
        expect(runtime.getPageScriptMatchingResultByUrl("https://www.example.com/").has(scripts[0].script.uuid)).toBe(
          true
        )
      );
      readKeys();
      await updated;
      expect(await chrome.userScripts.getScripts({ ids: [scripts[0].script.uuid] })).toHaveLength(1);
    });

    it("密钥读取失败时记录错误且不注册变更的脚本", async () => {
      const get = chrome.storage.local.get.bind(chrome.storage.local) as (key: unknown) => Promise<object>;
      vi.spyOn(chrome.storage.local, "get").mockImplementation(((key: unknown) =>
        key === "bridge_keys" ? Promise.reject(new Error("read failed")) : get(key)) as typeof get);
      const logError = vi.spyOn(runtime.logger, "error");

      await runtime.updateResourceOnScriptChange(scripts[0].script);

      expect(logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: "read failed" }));
      expect(await chrome.userScripts.getScripts()).toEqual([]);
    });
  });
});
