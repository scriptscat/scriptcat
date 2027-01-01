import { initTestEnv } from "@Tests/utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cacheInstance } from "@App/app/cache";
import { CACHE_KEY_TAB_LOADED, CACHE_KEY_TAB_SCRIPT } from "@App/app/cache_key";
import { PopupService } from "./popup";
import type { ScriptMenu } from "./types";
import type { RuntimeService } from "./runtime";
import {
  SCRIPT_STATUS_ENABLE,
  SCRIPT_STATUS_DISABLE,
  SCRIPT_TYPE_NORMAL,
  SCRIPT_TYPE_BACKGROUND,
  SCRIPT_RUN_STATUS_RUNNING,
  SCRIPT_RUN_STATUS_COMPLETE,
  type Script,
  type ScriptDAO,
} from "@App/app/repo/scripts";
import type { IMessageQueue } from "@Packages/message/message_queue";
import type { Group } from "@Packages/message/server";
import type { SystemConfig } from "@App/pkg/config/config";
import type { TDeleteScript, TEnableScript, TInstallScript, TScriptRunStatus } from "../queue";
import type WebNavigationMock from "@Packages/chrome-extension-mock/web_navigation";
import type ExtensionMock from "@Packages/chrome-extension-mock/extension";
import type PermissionsMock from "@Packages/chrome-extension-mock/permissions";
import type ScriptingMock from "@Packages/chrome-extension-mock/scripting";

initTestEnv();

// ── 公共测试辅助（跨 describe 复用） ──────────────────────────────────────────

/** 构造最小可用 ScriptMenu 对象 */
const createMenu = (uuid: string, overrides: Partial<ScriptMenu> = {}): ScriptMenu => ({
  uuid,
  name: `script-${uuid}`,
  storageName: uuid,
  enable: true,
  updatetime: 1,
  hasUserConfig: false,
  runStatus: "running",
  runNum: 1,
  runNumByIframe: 0,
  menus: [],
  isEffective: true,
  hasMatchOverride: false,
  ...overrides,
});

/** 构造最小可用 Script 对象 */
const createScript = (uuid: string, overrides: Partial<Script> = {}): Script => ({
  uuid,
  name: `script-${uuid}`,
  namespace: "test-namespace",
  metadata: {},
  type: SCRIPT_TYPE_NORMAL,
  status: SCRIPT_STATUS_ENABLE,
  sort: 0,
  runStatus: "running",
  createtime: 1,
  checktime: 1,
  ...overrides,
});

/** 构造 PopupService 及其依赖的 mock，返回 service、订阅表、runtime、scriptDAO */
const createService = (overrides: { runtime?: Partial<RuntimeService>; scriptDAO?: Partial<ScriptDAO> } = {}) => {
  // 用 Map 记录所有 subscribe 调用，方便测试直接触发事件
  const subscriptions = new Map<string, Array<(message: unknown) => unknown>>();
  const mq = {
    subscribe: vi.fn((topic: string, handler: (message: unknown) => unknown) => {
      const handlers = subscriptions.get(topic) || [];
      handlers.push(handler);
      subscriptions.set(topic, handlers);
      return () => undefined;
    }),
    publish: vi.fn(),
    emit: vi.fn(),
    group: vi.fn(),
  } as unknown as IMessageQueue;
  const runtime = {
    getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(new Map()),
    isUrlBlacklist: vi.fn().mockReturnValue(false),
    emitEventToTab: vi.fn(),
    isLoadScripts: true,
    isUserScriptsAvailable: true,
    ...overrides.runtime,
  } as unknown as RuntimeService;
  const scriptDAO = {
    get: vi.fn(),
    gets: vi.fn().mockResolvedValue([]),
    ...overrides.scriptDAO,
  } as unknown as ScriptDAO;
  const systemConfig = {
    getScriptMenuDisplayType: vi.fn().mockResolvedValue("all"),
    getBadgeNumberType: vi.fn().mockResolvedValue("script_count"),
    getBadgeBackgroundColor: vi.fn().mockResolvedValue("#000000"),
    getBadgeTextColor: vi.fn().mockResolvedValue("#ffffff"),
  } as unknown as SystemConfig;
  const service = new PopupService({} as Group, mq, runtime, scriptDAO, systemConfig);
  return { service, subscriptions, runtime, scriptDAO };
};

// 等待 handler 内部 fire-and-forget 的 cacheInstance.tx 完成。
// stackAsyncTask 对同一 key 串行执行：向同一 key 入队一个尾随空事务，
// 它必然排在 handler 已入队的 tx 之后，且只在前面所有 tx 真正落库后 resolve。
// 相比 setTimeout(0) 轮转宏任务，这里精确等待实际完成，更快也更稳健（不依赖微/宏任务层数）。
const flushAsync = (tabId: number = -1) => cacheInstance.tx(`${CACHE_KEY_TAB_SCRIPT}${tabId}`, () => {});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService 删除脚本后 Popup 菜单残留清理", () => {
  beforeEach(async () => {
    await cacheInstance.clear();
    await cacheInstance.set(`${CACHE_KEY_TAB_LOADED}${1}`, "https://example.com");
  });

  it("getPopupData 读取 Popup 数据时，不应显示 runScripts 缓存中的未匹配脚本", async () => {
    const deletedUuid = "deleted-script";
    const liveUuid = "live-script";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(deletedUuid), createMenu(liveUuid)]);

    const { service, scriptDAO } = createService();

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList).toEqual([]);
    expect(scriptDAO.gets).toHaveBeenCalledWith([]);
  });

  it("updateRegisterMenuCommand 应忽略已删除脚本发来的迟到 GM_registerMenuCommand", async () => {
    const deletedUuid = "deleted-script";
    const { service, scriptDAO } = createService({
      scriptDAO: {
        gets: vi.fn(async () => [undefined]),
      },
    });

    await (service as any).updateRegisterMenuCommand(
      {
        uuid: deletedUuid,
        key: "late-menu",
        name: "Late menu",
        options: {},
        tabId: 1,
      },
      1 // ScriptMenuRegisterType.REGISTER
    );

    await expect(service.getScriptMenu(1)).resolves.toEqual([]);
    expect(scriptDAO.gets).toHaveBeenCalledWith([deletedUuid]);
  });

  it("trashScripts 事件应从所有标签页缓存（包含后台 -1）清除已删脚本，并清理待处理菜单命令", async () => {
    const deletedUuid = "deleted-script";
    const liveUuid = "live-script";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(deletedUuid), createMenu(liveUuid)]);
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${2}`, [createMenu(deletedUuid)]);
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [createMenu(deletedUuid)]);

    const { service, subscriptions } = createService();
    service.updateMenuCommands.set(1, [
      { uuid: deletedUuid, key: "deleted-menu", name: "Deleted menu", options: {}, tabId: 1, registerType: 1 },
      { uuid: liveUuid, key: "live-menu", name: "Live menu", options: {}, tabId: 1, registerType: 1 },
    ] as never);
    service.updateMenuCommands.set(2, [
      { uuid: deletedUuid, key: "deleted-menu", name: "Deleted menu", options: {}, tabId: 2, registerType: 1 },
    ] as never);
    service.dealBackgroundScriptInstall();

    // 删除脚本现在语义为“移入回收站”，该清理逻辑随 popup.ts 的订阅一并迁移到了 trashScripts 事件
    // （事件名变更，handler 本身未变）。
    const [deleteHandler] = subscriptions.get("trashScripts") || [];
    expect(deleteHandler).toBeDefined();
    await deleteHandler!([
      { uuid: deletedUuid, storageName: "deleted-script", type: SCRIPT_TYPE_NORMAL },
    ] satisfies TDeleteScript[]);

    await expect(service.getScriptMenu(1)).resolves.toEqual([createMenu(liveUuid)]);
    await expect(service.getScriptMenu(2)).resolves.toEqual([]);
    await expect(service.getScriptMenu(-1)).resolves.toEqual([]);
    expect(service.updateMenuCommands.get(1)?.map((command) => command.uuid)).toEqual([liveUuid]);
    expect(service.updateMenuCommands.has(2)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService addScriptRunNumber 页面脚本执行计数", () => {
  beforeEach(async () => {
    await cacheInstance.clear();
  });

  it("frameId 为 0 时视为页面重新加载，重置旧缓存后写入新脚本，runNum 初始为 1", async () => {
    const oldUuid = "uuid-old";
    const newUuid = "uuid-new";
    // 模拟上一次页面残留的旧缓存
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(oldUuid, { runNum: 5 })]);

    const { service } = createService();
    await service.addScriptRunNumber({
      tabId: 1,
      frameId: 0,
      url: "https://example.com/",
      scriptmenus: [createMenu(newUuid, { runNum: 0 })],
    });

    const menu = await service.getScriptMenu(1);
    expect(menu).toHaveLength(1);
    expect(menu[0].uuid).toBe(newUuid);
    expect(menu[0].runNum).toBe(1);
  });

  it("frameId 非 0（subframe）时应累加已有脚本的 runNum，并额外计入 runNumByIframe", async () => {
    const uuid = "uuid-test";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(uuid, { runNum: 2, runNumByIframe: 0 })]);

    const { service } = createService();
    await service.addScriptRunNumber({
      tabId: 1,
      frameId: 10, // subframe id
      url: "https://frame.example.com/",
      scriptmenus: [createMenu(uuid, { runNum: 0 })],
    });

    const menu = await service.getScriptMenu(1);
    expect(menu[0].runNum).toBe(3); // 2 + 1
    expect(menu[0].runNumByIframe).toBe(1);
  });

  it("缓存中不存在的脚本应新增记录，runNum 初始为 1，isEffective 为 true", async () => {
    const uuid = "uuid-brand-new";
    const { service } = createService();

    await service.addScriptRunNumber({
      tabId: 1,
      frameId: 0,
      url: "https://example.com/",
      scriptmenus: [createMenu(uuid, { runNum: 0, isEffective: true })],
    });

    const menu = await service.getScriptMenu(1);
    expect(menu).toHaveLength(1);
    expect(menu[0].uuid).toBe(uuid);
    expect(menu[0].runNum).toBe(1);
    expect(menu[0].isEffective).toBe(true);
  });

  it("scriptmenus 为空且缓存也为空时，不应写入 session 缓存（避免无谓的 storage 写入）", async () => {
    const { service } = createService();

    await service.addScriptRunNumber({ tabId: 1, frameId: 0, url: "https://example.com/", scriptmenus: [] });

    // 不应产生任何缓存记录
    await expect(service.getScriptMenu(1)).resolves.toEqual([]);
  });

  it("没有脚本的 subframe 不改变菜单记录，不写入 session 缓存", async () => {
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu("uuid-test", { runNum: 2 })]);
    const { service } = createService();
    const set = vi.spyOn(cacheInstance, "set");

    await service.addScriptRunNumber({
      tabId: 1,
      frameId: 10,
      url: "https://frame.example.com/",
      scriptmenus: [],
    });

    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
    await expect(service.getScriptMenu(1)).resolves.toMatchObject([{ uuid: "uuid-test", runNum: 2 }]);
  });

  it("subframe 加载时多个脚本应分别独立累加各自的 runNum（frameId 非 0 不重置缓存）", async () => {
    const uuidA = "uuid-a";
    const uuidB = "uuid-b";
    // frameId 非 0 时不会重置 data，旧缓存保留并叠加
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [
      createMenu(uuidA, { runNum: 1 }),
      createMenu(uuidB, { runNum: 3 }),
    ]);

    const { service } = createService();
    await service.addScriptRunNumber({
      tabId: 1,
      frameId: 5, // subframe，非 0 → 保留旧缓存叠加
      url: "https://frame.example.com/",
      scriptmenus: [createMenu(uuidA, { runNum: 0 }), createMenu(uuidB, { runNum: 0 })],
    });

    const menu = await service.getScriptMenu(1);
    const mA = menu.find((m) => m.uuid === uuidA);
    const mB = menu.find((m) => m.uuid === uuidB);
    expect(mA?.runNum).toBe(2);
    expect(mB?.runNum).toBe(4);
  });

  // tabScript:-1 是后台脚本的命名空间。旧实现在 frameId 为 0 时会先清空列表，所以不止「多出一个普通脚本」，
  // 还会把真正的后台脚本整批挤掉（#1774）。
  it.each([-1, 0])("tabId 为 %i（非真实标签页）时不得改动 tabScript:-1 缓存", async (tabId) => {
    const backgroundMenu = createMenu("bg-script", { runNum: 1, runStatus: SCRIPT_RUN_STATUS_RUNNING });
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [backgroundMenu]);
    const { service } = createService();

    for (const frameId of [0, undefined, 3]) {
      await service.addScriptRunNumber({
        tabId,
        frameId,
        url: "https://example.com/",
        scriptmenus: [createMenu("normal-script", { runNum: 0 })],
      });
    }

    await expect(service.getScriptMenu(-1)).resolves.toEqual([backgroundMenu]);
    await expect(service.getScriptMenu(tabId)).resolves.toEqual(tabId === -1 ? [backgroundMenu] : []);
  });

  // 消息/事件边界的运行时数据不一定符合类型，undefined / NaN 也不能落成 tabScript:undefined / tabScript:NaN。
  it.each([undefined, Number.NaN])("tabId 为 %s（越过类型的运行时数据）时不写入任何 tabScript 缓存", async (tabId) => {
    const { service } = createService();

    await service.addScriptRunNumber({
      tabId: tabId as never,
      frameId: 0,
      url: "https://example.com/",
      scriptmenus: [createMenu("normal-script", { runNum: 0 })],
    });

    const keys = await cacheInstance.list();
    expect(keys.filter((key) => key.startsWith(CACHE_KEY_TAB_SCRIPT))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService tabScript:-1 命名空间契约：页面事件不得触碰后台脚本列表", () => {
  const backgroundUuid = "bg-script";
  const normalUuid = "normal-script";
  const backgroundScript = createScript(backgroundUuid, { type: SCRIPT_TYPE_BACKGROUND });
  const normalScript = createScript(normalUuid, { type: SCRIPT_TYPE_NORMAL });
  const byUuid = (uuid: string) => [backgroundScript, normalScript].find((script) => script.uuid === uuid);

  beforeEach(async () => {
    await cacheInstance.clear();
  });

  it("无标签页的页面加载、iframe、菜单注册/注销、启停与运行状态事件之后，tabScript:-1 仍只含后台脚本", async () => {
    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi.fn(async (uuid: string) => byUuid(uuid)),
        gets: vi.fn(async (uuids: string[]) => uuids.map(byUuid)),
      },
    });
    service.dealBackgroundScriptInstall();
    const [installHandler] = subscriptions.get("installScript") || [];
    await installHandler!({
      script: backgroundScript,
      update: false,
    } as TInstallScript);
    // session 缓存的读取不拷贝，直接持有引用的话原地修改会连 expected 一起改掉，断言恒真。
    const expected = structuredClone(await service.getScriptMenu(-1));
    expect(expected.map((menu) => menu.uuid)).toEqual([backgroundUuid]);

    const expectNamespaceUntouched = async () => {
      await flushAsync();
      await expect(service.getScriptMenu(-1)).resolves.toEqual(expected);
    };

    // 无标签页的主 frame / iframe / tabId 0 页面加载
    for (const tabId of [-1, 0]) {
      for (const frameId of [0, 2]) {
        await service.addScriptRunNumber({
          tabId,
          frameId,
          url: "https://example.com/",
          scriptmenus: [createMenu(normalUuid, { runNum: 0 })],
        });
        await expectNamespaceUntouched();
      }
    }

    // 普通脚本在无标签页页面里的 GM_registerMenuCommand / GM_unregisterMenuCommand（tabId 会落成 -1）
    const menuMessage = { uuid: normalUuid, key: "menu", name: "Menu", options: {}, tabId: -1 };
    await (service as any).updateRegisterMenuCommand(menuMessage, 1 /* REGISTER */);
    await expectNamespaceUntouched();
    await (service as any).updateRegisterMenuCommand(menuMessage, 2 /* UNREGISTER */);
    await expectNamespaceUntouched();

    // 普通脚本的启用 / 禁用 / 运行状态事件
    const [enableHandler] = subscriptions.get("enableScripts") || [];
    await enableHandler!([{ uuid: normalUuid, enable: true }] satisfies TEnableScript[]);
    await expectNamespaceUntouched();
    await enableHandler!([{ uuid: normalUuid, enable: false }] satisfies TEnableScript[]);
    await expectNamespaceUntouched();
    const [runStatusHandler] = subscriptions.get("scriptRunStatus") || [];
    runStatusHandler!({ uuid: normalUuid, runStatus: SCRIPT_RUN_STATUS_RUNNING } satisfies TScriptRunStatus);
    await expectNamespaceUntouched();
    runStatusHandler!({ uuid: normalUuid, runStatus: SCRIPT_RUN_STATUS_COMPLETE } satisfies TScriptRunStatus);
    await expectNamespaceUntouched();
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService getPopupData Popup 数据获取与合并", () => {
  beforeEach(async () => {
    await cacheInstance.clear();
    // 这些用例只关心「匹配结果如何合并」，统一预置为「本页 content script 已报到」
    await cacheInstance.set(`${CACHE_KEY_TAB_LOADED}${1}`, "https://example.com");
  });

  it("URL 匹配的脚本（无运行缓存）应出现在 scriptList，isEffective 与 enable 按脚本状态设置", async () => {
    const uuid = "match-uuid";
    const matchMap = new Map([[uuid, { uuid, effective: true }]]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(matchMap),
        isUrlBlacklist: vi.fn().mockReturnValue(false),
      },
      scriptDAO: {
        gets: vi.fn().mockResolvedValue([createScript(uuid, { selfMetadata: { match: ["*://example.com/*"] } })]),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList).toHaveLength(1);
    expect(result.scriptList[0].uuid).toBe(uuid);
    expect(result.scriptList[0].isEffective).toBe(true);
    expect(result.scriptList[0].enable).toBe(true);
    expect(result.scriptList[0].hasMatchOverride).toBe(true);
    expect(result.pageStatus).toBe("ok");
  });

  it("无 match 覆盖的脚本（无运行缓存）hasMatchOverride 应为 false", async () => {
    const uuid = "no-match-uuid";
    const matchMap = new Map([[uuid, { uuid, effective: true }]]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(matchMap),
        isUrlBlacklist: vi.fn().mockReturnValue(false),
      },
      scriptDAO: {
        gets: vi.fn().mockResolvedValue([createScript(uuid)]),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList[0].hasMatchOverride).toBe(false);
  });

  it("脚本同时在匹配结果与运行缓存中，应复用缓存记录（保留 runNum）并更新 enable/isEffective/hasUserConfig", async () => {
    const uuid = "run-uuid";
    const matchMap = new Map([[uuid, { uuid, effective: false }]]);
    // 运行缓存中存有旧记录（模拟脚本已在页面运行过）
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(uuid, { runNum: 7, enable: false })]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(matchMap),
        isUrlBlacklist: vi.fn().mockReturnValue(false),
      },
      scriptDAO: {
        // 返回有 config 的脚本，使 hasUserConfig 为 true
        gets: vi.fn().mockResolvedValue([createScript(uuid, { config: { fields: {} } as any })]),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList[0].runNum).toBe(7); // 保留缓存中的执行次数
    expect(result.scriptList[0].enable).toBe(true); // 按脚本 status 更新
    expect(result.scriptList[0].isEffective).toBe(false); // 来自匹配结果
    expect(result.scriptList[0].hasUserConfig).toBe(true); // script.config 存在
  });

  it("合并 run 记录时应按当前脚本同步 hasMatchOverride（match 覆盖存在性）", async () => {
    const uuid = "run-uuid-2";
    const matchMap = new Map([[uuid, { uuid, effective: false }]]);
    // 运行缓存中存有旧的 hasMatchOverride 记录（模拟缓存来自更早的一次合并）
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(uuid, { runNum: 3, hasMatchOverride: false })]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(matchMap),
        isUrlBlacklist: vi.fn().mockReturnValue(false),
      },
      scriptDAO: {
        gets: vi.fn().mockResolvedValue([createScript(uuid, { selfMetadata: { match: ["*://example.com/*"] } })]),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList[0].runNum).toBe(3); // 保留缓存中的执行次数
    expect(result.scriptList[0].hasMatchOverride).toBe(true); // 按当前脚本的 match 覆盖同步
  });

  it("URL 无任何匹配脚本时，scriptList 为空；后台脚本应出现在 backScriptList", async () => {
    const bgUuid = "bg-uuid";
    // 预置后台菜单缓存（tabId = -1）
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [createMenu(bgUuid)]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(new Map()),
        isUrlBlacklist: vi.fn().mockReturnValue(false),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList).toHaveLength(0);
    expect(result.backScriptList).toHaveLength(1);
    expect(result.backScriptList[0].uuid).toBe(bgUuid);
  });

  it("未匹配当前 URL 但仍在运行的脚本，若脚本在 DAO 中已被删除，不应出现在 scriptList", async () => {
    const deletedUuid = "deleted-running";
    // 在运行缓存中有记录（模拟脚本曾经运行），但 DAO 返回 undefined（脚本已被删除）
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(deletedUuid)]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn().mockResolvedValue(new Map()),
        isUrlBlacklist: vi.fn().mockReturnValue(false),
      },
      scriptDAO: {
        gets: vi.fn().mockResolvedValue([undefined]), // 脚本已删除
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/" });

    expect(result.scriptList.map((s) => s.uuid)).not.toContain(deletedUuid);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService getPopupData 页面可达性（脚本猫无法触及的页面）", () => {
  const WEB_URL = "https://example.com/";
  // 与 webNavigation 同理：@types/chrome 的 callback 重载会让 vi.spyOn 取到返回 void 的那一个
  const extensionMock = chrome.extension as unknown as ExtensionMock;
  const scriptingMock = chrome.scripting as unknown as ScriptingMock;
  const webNavigationMock = chrome.webNavigation as unknown as WebNavigationMock;
  const matchOne = (uuid: string) => vi.fn().mockResolvedValue(new Map([[uuid, { uuid, effective: true }]]));

  /** 模拟 content script 报到：顶层 frame 载入事件 */
  const firePageLoad = (service: PopupService, tabId: number, url: string) =>
    service.markTabInjected({ tabId, frameId: 0, url });

  beforeEach(async () => {
    await cacheInstance.clear();
    vi.restoreAllMocks();
    // chrome mock 只在 setup 时初始化一次，用例里设置的授权状态会带到后续用例
    (chrome.permissions as unknown as PermissionsMock).reset();
  });

  it("浏览器内部页应返回 restricted，且不列出仅 pattern 命中的脚本", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: "chrome://settings/" });

    expect(result.pageStatus).toBe("restricted");
    expect(result.scriptList).toEqual([]);
  });

  it("受限页仍应返回后台脚本清单（后台脚本与当前页无关）", async () => {
    const bgUuid = "bg";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [createMenu(bgUuid)]);
    const { service } = createService({
      scriptDAO: { gets: vi.fn(async (uuids: string[]) => uuids.map((uuid) => createScript(uuid))) },
    });

    const result = await service.getPopupData({ tabId: 1, url: "chrome://settings/" });

    expect(result.backScriptList.map((s) => s.uuid)).toEqual([bgUuid]);
  });

  it("黑名单页应返回 blacklist，并列出匹配脚本（移出黑名单后它们就会跑）", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: matchOne(uuid),
        isUrlBlacklist: vi.fn().mockReturnValue(true),
      },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });
    await firePageLoad(service, 1, WEB_URL);

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("blacklist");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("可注入页收到 content script 报到后返回 ok，正常列出脚本", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });
    await firePageLoad(service, 1, WEB_URL);

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("ok");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("可注入页但从未收到报到（页面比扩展旧 / 被策略拦下）应返回 not-injected，并列出匹配脚本", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("not-injected");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("同 origin 内的后续导航（SPA 换页）仍算已注入", async () => {
    const { service } = createService();
    await firePageLoad(service, 1, "https://example.com/a");

    const result = await service.getPopupData({ tabId: 1, url: "https://example.com/b?c=1" });

    expect(result.pageStatus).toBe("ok");
  });

  it("跳到另一个 origin 后，旧报到记录不应让新页面被判为已注入", async () => {
    const { service } = createService();
    await firePageLoad(service, 1, "https://example.com/a");

    const result = await service.getPopupData({ tabId: 1, url: "https://other.com/a" });

    expect(result.pageStatus).toBe("not-injected");
  });

  it("扩展商店页未注入时报 restricted（浏览器保护自家商店）", async () => {
    const { service } = createService();

    const result = await service.getPopupData({
      tabId: 1,
      url: "https://microsoftedge.microsoft.com/addons/detail/abcdefgh",
    });

    expect(result.pageStatus).toBe("restricted");
  });

  it("扩展商店页若实际已注入则按 ok 处理：各浏览器只保护自家商店，别家商店在本浏览器是普通网页", async () => {
    const uuid = "allsite";
    const storeUrl = "https://microsoftedge.microsoft.com/addons/detail/abcdefgh";
    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });
    await firePageLoad(service, 1, storeUrl);

    const result = await service.getPopupData({ tabId: 1, url: storeUrl });

    expect(result.pageStatus).toBe("ok");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("file:// 页未授权文件访问时应返回 file-access-denied，并列出匹配脚本", async () => {
    vi.spyOn(extensionMock, "isAllowedFileSchemeAccess").mockResolvedValue(false);
    const uuid = "allsite";
    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: "file:///tmp/a.html" });

    expect(result.pageStatus).toBe("file-access-denied");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("未注入且浏览器收回了本站访问权限时应返回 site-access-denied，并列出匹配脚本（#1873）", async () => {
    (chrome.permissions as unknown as PermissionsMock).__setGrantedPermissions([], []);
    const uuid = "allsite";
    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("site-access-denied");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("本站访问权限已被授予但未注入时仍返回 not-injected", async () => {
    (chrome.permissions as unknown as PermissionsMock).__setGrantedPermissions([], ["https://example.com/*"]);
    const { service } = createService();

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("not-injected");
  });

  it("站点权限仍在、但用户设置了不允许扩展在本站运行（executeScript 被拦）时应返回 site-access-denied（#1873）", async () => {
    vi.spyOn(scriptingMock, "executeScript").mockRejectedValue(new Error("Blocked"));
    const { service } = createService();

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("site-access-denied");
  });

  it("页面本身加载失败（错误页）时不归咎于站点权限，仍返回 not-injected", async () => {
    vi.spyOn(webNavigationMock, "getFrame").mockResolvedValue({
      errorOccurred: true,
    } as chrome.webNavigation.GetFrameResultDetails);
    vi.spyOn(scriptingMock, "executeScript").mockRejectedValue(new Error("Frame with ID 0 is showing error page"));
    const { service } = createService();

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("not-injected");
  });

  it("站点访问被收回时直接判定，不等待 executeScript（「点击时」模式下它会挂起等用户点击）", async () => {
    (chrome.permissions as unknown as PermissionsMock).__setGrantedPermissions([], []);
    vi.spyOn(scriptingMock, "executeScript").mockReturnValue(new Promise(() => {}));
    const { service } = createService();

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("site-access-denied");
  });

  it("已收到 content script 报到时，不以 permissions.contains 否定已注入的事实", async () => {
    (chrome.permissions as unknown as PermissionsMock).__setGrantedPermissions([], []);
    const { service } = createService();
    await firePageLoad(service, 1, WEB_URL);

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("ok");
  });

  it("未注入且全局脚本开关已关闭时应指出开关，而不是让用户白刷新", async () => {
    const { service } = createService({ runtime: { isLoadScripts: false } });

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("scripts-disabled");
  });

  it("未注入且 UserScripts API 不可用时应指出浏览器设置，而不是让用户白刷新", async () => {
    const { service } = createService({ runtime: { isUserScriptsAvailable: false } });

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("userscripts-unavailable");
  });

  it("全局开关已关闭时，本 tab 报到过也应报 scripts-disabled：提示不能取决于标签页新旧", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: { isLoadScripts: false, getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });
    await firePageLoad(service, 1, WEB_URL);

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("scripts-disabled");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("全局开关已关闭的新标签页仍应列出按网址匹配的脚本", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: { isLoadScripts: false, getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("scripts-disabled");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("UserScripts API 不可用时同样列出匹配脚本：解除后这些脚本就会生效", async () => {
    const uuid = "allsite";
    const { service } = createService({
      runtime: { isUserScriptsAvailable: false, getPopupPageScriptMatchingResultByUrl: matchOne(uuid) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: WEB_URL });

    expect(result.pageStatus).toBe("userscripts-unavailable");
    expect(result.scriptList.map((s) => s.uuid)).toEqual([uuid]);
  });

  it("file:// 页已实际注入时按 ok 处理，不因权限查询结果误报", async () => {
    vi.spyOn(extensionMock, "isAllowedFileSchemeAccess").mockResolvedValue(false);
    const { service } = createService();
    await firePageLoad(service, 1, "file:///tmp/a.html");

    const result = await service.getPopupData({ tabId: 1, url: "file:///tmp/a.html" });

    expect(result.pageStatus).toBe("ok");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService getPopupData 子 frame（iframe）内运行的脚本", () => {
  const TOP_URL = "https://top.example.com/";
  const FRAME_URL = "https://embed.example.org/player";

  // @types/chrome 的 getAllFrames 以 callback 重载收尾，vi.spyOn 会取到返回 void 的那一个，
  // 因此改用 mock 实作的类型来 spy。
  const webNavigationMock = chrome.webNavigation as unknown as WebNavigationMock;

  /** 让 chrome.webNavigation.getAllFrames 返回指定的子 frame 网址（frameId 从 1 起） */
  const mockFrames = (urls: string[]) =>
    vi
      .spyOn(webNavigationMock, "getAllFrames")
      .mockResolvedValue([
        { frameId: 0, url: TOP_URL },
        ...urls.map((url, i) => ({ frameId: i + 1, url })),
      ] as chrome.webNavigation.GetAllFrameResultDetails[]);

  /** 匹配器：只有 matchedUrls 里的网址会命中 uuid */
  const matcherFor = (uuid: string, matchedUrls: string[], effective = true) =>
    vi.fn(async (url: string) => (matchedUrls.includes(url) ? new Map([[uuid, { uuid, effective }]]) : new Map()));

  beforeEach(async () => {
    await cacheInstance.clear();
    await cacheInstance.set(`${CACHE_KEY_TAB_LOADED}${1}`, "https://top.example.com");
    vi.restoreAllMocks();
  });

  it("只匹配 iframe 网址并已在该 frame 运行过的脚本，应出现在当前页脚本列表", async () => {
    const uuid = "iframe-only";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(uuid, { runNum: 1, runNumByIframe: 1 })]);
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(uuid, [FRAME_URL]) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList.map((s) => s.uuid)).toContain(uuid);
    expect(result.scriptList[0].runNumByIframe).toBe(1);
    expect(result.scriptList[0].isEffective).toBe(true);
  });

  it("仅匹配 iframe 的脚本应标记 matchesTopFrame = false，顶层匹配的脚本为 true", async () => {
    const topUuid = "top-script";
    const frameUuid = "iframe-script";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(frameUuid, { runNumByIframe: 1 })]);
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn(async (url: string) =>
          url === TOP_URL
            ? new Map([[topUuid, { uuid: topUuid, effective: true }]])
            : new Map([[frameUuid, { uuid: frameUuid, effective: true }]])
        ),
      },
      scriptDAO: {
        gets: vi.fn(async (uuids: string[]) => uuids.map((uuid) => createScript(uuid))),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    const byUuid = new Map(result.scriptList.map((s) => [s.uuid, s]));
    expect(byUuid.get(topUuid)?.matchesTopFrame).toBe(true);
    expect(byUuid.get(frameUuid)?.matchesTopFrame).toBe(false);
  });

  it("运行过但已不匹配任何 frame 的脚本（例如刚被排除本站），不应出现在列表", async () => {
    const uuid = "just-excluded";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(uuid, { runNum: 1 })]);
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(uuid, []) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([createScript(uuid)]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList).toHaveLength(0);
  });

  it("匹配 iframe 但已从 DAO 删除的脚本，不应出现在列表", async () => {
    const uuid = "deleted-iframe-script";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(uuid, { runNumByIframe: 1 })]);
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(uuid, [FRAME_URL]) },
      scriptDAO: { gets: vi.fn().mockResolvedValue([undefined]) },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList).toHaveLength(0);
  });

  it("getAllFrames 失败（标签页已关闭等）时降级为只看顶层匹配，不影响顶层脚本列表", async () => {
    const topUuid = "top-script";
    const frameUuid = "iframe-script";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu(frameUuid, { runNumByIframe: 1 })]);
    vi.spyOn(webNavigationMock, "getAllFrames").mockRejectedValue(new Error("No tab with id"));

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(topUuid, [TOP_URL]) },
      scriptDAO: { gets: vi.fn(async (uuids: string[]) => uuids.map((uuid) => createScript(uuid))) },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList.map((s) => s.uuid)).toEqual([topUuid]);
  });

  it("禁用且只匹配 iframe 网址的脚本（从未运行）应出现在列表，enable 为 false，便于在 Popup 里启用", async () => {
    const uuid = "disabled-iframe-script";
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(uuid, [FRAME_URL]) },
      scriptDAO: {
        gets: vi.fn(async (uuids: string[]) => uuids.map((u) => createScript(u, { status: SCRIPT_STATUS_DISABLE }))),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList).toHaveLength(1);
    expect(result.scriptList[0]).toMatchObject({ uuid, enable: false, matchesTopFrame: false, isEffective: true });
  });

  it("已启用但尚未在 iframe 运行过的脚本（例如在 Popup 里刚启用）仍应出现，不因开关切换而从列表消失", async () => {
    const uuid = "just-enabled-iframe-script";
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(uuid, [FRAME_URL]) },
      scriptDAO: { gets: vi.fn(async (uuids: string[]) => uuids.map((u) => createScript(u))) },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList).toHaveLength(1);
    expect(result.scriptList[0]).toMatchObject({ uuid, enable: true, matchesTopFrame: false, runNum: 0 });
  });

  it("带 @noframes 的脚本只匹配 iframe 网址时不应出现：它在 iframe 里永远不会运行", async () => {
    const uuid = "noframes-script";
    mockFrames([FRAME_URL]);

    const { service } = createService({
      runtime: { getPopupPageScriptMatchingResultByUrl: matcherFor(uuid, [FRAME_URL]) },
      scriptDAO: {
        gets: vi.fn(async (uuids: string[]) =>
          uuids.map((u) => createScript(u, { status: SCRIPT_STATUS_DISABLE, metadata: { noframes: [""] } }))
        ),
      },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList).toHaveLength(0);
  });

  it("同一脚本匹配多个 iframe 时只列一次，且任一 frame 生效即视为生效", async () => {
    const uuid = "multi-frame-script";
    const OTHER_FRAME_URL = "https://ads.example.net/slot";
    mockFrames([FRAME_URL, OTHER_FRAME_URL]);

    const { service } = createService({
      runtime: {
        getPopupPageScriptMatchingResultByUrl: vi.fn(async (url: string) =>
          url === TOP_URL ? new Map() : new Map([[uuid, { uuid, effective: url === OTHER_FRAME_URL }]])
        ),
      },
      scriptDAO: { gets: vi.fn(async (uuids: string[]) => uuids.map((u) => createScript(u))) },
    });

    const result = await service.getPopupData({ tabId: 1, url: TOP_URL });

    expect(result.scriptList).toHaveLength(1);
    expect(result.scriptList[0].isEffective).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService dealBackgroundScriptInstall 后台脚本菜单生命周期", () => {
  beforeEach(async () => {
    await cacheInstance.clear();
  });

  // ── installScript ──────────────────────────────────────────────────────────

  it("installScript：已启用的后台脚本（BACKGROUND 类型）应被加入 tabId=-1 缓存", async () => {
    const uuid = "bg-enabled";
    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi.fn().mockResolvedValue(createScript(uuid, { type: SCRIPT_TYPE_BACKGROUND })),
        gets: vi.fn().mockResolvedValue([]),
      },
    });
    service.dealBackgroundScriptInstall();

    const [handler] = subscriptions.get("installScript") || [];
    await handler!({
      script: {
        uuid,
        type: SCRIPT_TYPE_BACKGROUND,
        status: SCRIPT_STATUS_ENABLE,
        name: `script-${uuid}`,
        namespace: "ns",
      },
      update: false,
    } as TInstallScript);

    const menu = await service.getScriptMenu(-1);
    expect(menu.map((m) => m.uuid)).toContain(uuid);
  });

  it("installScript：普通页面脚本（SCRIPT_TYPE_NORMAL）不应进入后台菜单缓存", async () => {
    const uuid = "normal-install";
    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi.fn().mockResolvedValue(createScript(uuid, { type: SCRIPT_TYPE_NORMAL })),
        gets: vi.fn().mockResolvedValue([]),
      },
    });
    service.dealBackgroundScriptInstall();

    const [handler] = subscriptions.get("installScript") || [];
    await handler!({
      script: { uuid, type: SCRIPT_TYPE_NORMAL, status: SCRIPT_STATUS_ENABLE, name: `script-${uuid}`, namespace: "ns" },
      update: false,
    } as TInstallScript);

    const menu = await service.getScriptMenu(-1);
    expect(menu).toHaveLength(0);
  });

  it("installScript：禁用状态的后台脚本不应进入后台菜单缓存", async () => {
    const uuid = "bg-disabled";
    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi
          .fn()
          .mockResolvedValue(createScript(uuid, { type: SCRIPT_TYPE_BACKGROUND, status: SCRIPT_STATUS_DISABLE })),
        gets: vi.fn().mockResolvedValue([]),
      },
    });
    service.dealBackgroundScriptInstall();

    const [handler] = subscriptions.get("installScript") || [];
    await handler!({
      script: {
        uuid,
        type: SCRIPT_TYPE_BACKGROUND,
        status: SCRIPT_STATUS_DISABLE,
        name: `script-${uuid}`,
        namespace: "ns",
      },
      update: false,
    } as TInstallScript);

    const menu = await service.getScriptMenu(-1);
    expect(menu).toHaveLength(0);
  });

  it("installScript：已存在于 -1 缓存的后台脚本不应重复加入", async () => {
    const uuid = "bg-dup";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [createMenu(uuid)]);

    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi.fn().mockResolvedValue(createScript(uuid, { type: SCRIPT_TYPE_BACKGROUND })),
        gets: vi.fn().mockResolvedValue([]),
      },
    });
    service.dealBackgroundScriptInstall();

    const [handler] = subscriptions.get("installScript") || [];
    await handler!({
      script: {
        uuid,
        type: SCRIPT_TYPE_BACKGROUND,
        status: SCRIPT_STATUS_ENABLE,
        name: `script-${uuid}`,
        namespace: "ns",
      },
      update: false,
    } as TInstallScript);

    const menu = await service.getScriptMenu(-1);
    expect(menu).toHaveLength(1); // 无重复
  });

  // ── enableScripts ──────────────────────────────────────────────────────────

  it("enableScripts：启用后台脚本时应将其加入 tabId=-1 缓存", async () => {
    const uuid = "bg-enable";
    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi.fn(),
        gets: vi
          .fn()
          .mockResolvedValue([createScript(uuid, { type: SCRIPT_TYPE_BACKGROUND, status: SCRIPT_STATUS_ENABLE })]),
      },
    });
    service.dealBackgroundScriptInstall();

    const handlers = subscriptions.get("enableScripts") || [];
    await handlers[0]!([{ uuid, enable: true }] satisfies TEnableScript[]);
    // enableScripts handler 内部的 cacheInstance.tx 未被 await，需刷新微任务队列。
    await flushAsync();

    const menu = await service.getScriptMenu(-1);
    expect(menu.map((m) => m.uuid)).toContain(uuid);
  });

  it("enableScripts：禁用后台脚本时应将其从 tabId=-1 缓存中移除", async () => {
    const uuid = "bg-disable";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [createMenu(uuid)]);

    const { service, subscriptions } = createService({
      scriptDAO: {
        get: vi.fn(),
        gets: vi
          .fn()
          .mockResolvedValue([createScript(uuid, { type: SCRIPT_TYPE_BACKGROUND, status: SCRIPT_STATUS_DISABLE })]),
      },
    });
    service.dealBackgroundScriptInstall();

    const handlers = subscriptions.get("enableScripts") || [];
    await handlers[0]!([{ uuid, enable: false }] satisfies TEnableScript[]);
    await flushAsync();

    const menu = await service.getScriptMenu(-1);
    expect(menu.map((m) => m.uuid)).not.toContain(uuid);
  });

  // ── scriptRunStatus ────────────────────────────────────────────────────────

  it("scriptRunStatus：脚本开始运行时，应更新 -1 缓存的 runStatus 为 running，runNum 置 1", async () => {
    const uuid = "bg-running";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [
      createMenu(uuid, { runStatus: SCRIPT_RUN_STATUS_COMPLETE, runNum: 0 }),
    ]);

    const { service, subscriptions } = createService();
    service.dealBackgroundScriptInstall();

    const handlers = subscriptions.get("scriptRunStatus") || [];
    handlers[0]!({ uuid, runStatus: SCRIPT_RUN_STATUS_RUNNING } satisfies TScriptRunStatus);
    // scriptRunStatus handler 内的 cacheInstance.tx 未 await，需刷新微任务队列。
    await flushAsync();

    const menu = await service.getScriptMenu(-1);
    expect(menu[0].runStatus).toBe(SCRIPT_RUN_STATUS_RUNNING);
    expect(menu[0].runNum).toBe(1);
  });

  it("scriptRunStatus：脚本执行完毕时，runStatus 更新为 complete，runNum 归零", async () => {
    const uuid = "bg-complete";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [
      createMenu(uuid, { runStatus: SCRIPT_RUN_STATUS_RUNNING, runNum: 1 }),
    ]);

    const { service, subscriptions } = createService();
    service.dealBackgroundScriptInstall();

    const handlers = subscriptions.get("scriptRunStatus") || [];
    handlers[0]!({ uuid, runStatus: SCRIPT_RUN_STATUS_COMPLETE } satisfies TScriptRunStatus);
    await flushAsync();

    const menu = await service.getScriptMenu(-1);
    expect(menu[0].runStatus).toBe(SCRIPT_RUN_STATUS_COMPLETE);
    expect(menu[0].runNum).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService removeDeletedScriptsFromPendingMenuCommands 待处理命令队列清理", () => {
  it("应过滤掉属于已删除脚本的待处理菜单命令，保留其他脚本的命令", () => {
    const deletedUuid = "uuid-deleted";
    const liveUuid = "uuid-live";
    const { service } = createService();

    service.updateMenuCommands.set(1, [
      { uuid: deletedUuid, key: "k1", name: "n1", options: {}, tabId: 1, registerType: 1 },
      { uuid: liveUuid, key: "k2", name: "n2", options: {}, tabId: 1, registerType: 1 },
    ] as never);

    (service as any).removeDeletedScriptsFromPendingMenuCommands(new Set([deletedUuid]));

    const remaining = service.updateMenuCommands.get(1);
    expect(remaining?.map((c) => c.uuid)).toEqual([liveUuid]);
  });

  it("当一个 tabId 的所有命令都属于已删除脚本时，应从 updateMenuCommands 中完全移除该条目", () => {
    const deletedUuid = "uuid-all-gone";
    const { service } = createService();

    service.updateMenuCommands.set(2, [
      { uuid: deletedUuid, key: "k1", name: "n1", options: {}, tabId: 2, registerType: 1 },
    ] as never);

    (service as any).removeDeletedScriptsFromPendingMenuCommands(new Set([deletedUuid]));

    expect(service.updateMenuCommands.has(2)).toBe(false);
  });

  it("当无命令需要删除时，不应替换 updateMenuCommands 中的数组引用（保持原对象不变）", () => {
    const liveUuid = "uuid-unchanged";
    const { service } = createService();
    const originalCommands = [
      { uuid: liveUuid, key: "k1", name: "n1", options: {}, tabId: 3, registerType: 1 },
    ] as never[];
    service.updateMenuCommands.set(3, originalCommands);

    (service as any).removeDeletedScriptsFromPendingMenuCommands(new Set(["uuid-not-in-list"]));

    // 数组引用不变，说明没有进行无谓的替换
    expect(service.updateMenuCommands.get(3)).toBe(originalCommands);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("PopupService removeDeletedScriptsFromPopupCaches 缓存清理边界情况", () => {
  beforeEach(async () => {
    await cacheInstance.clear();
  });

  it("uuids 为空数组时直接返回 false，不执行任何 cache 扫描", async () => {
    const { service } = createService();

    const result = await (service as any).removeDeletedScriptsFromPopupCaches([]);

    expect(result).toBe(false);
  });

  it("缓存中没有目标 uuid 时返回 false，不修改任何缓存", async () => {
    const { service } = createService();
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${1}`, [createMenu("other-uuid")]);

    const result = await (service as any).removeDeletedScriptsFromPopupCaches(["uuid-not-present"]);

    expect(result).toBe(false);
    // 原缓存内容不受影响
    await expect(service.getScriptMenu(1)).resolves.toHaveLength(1);
  });

  it("清理后缓存条目为空时应删除该 cache key（调用 tx.del），getScriptMenu 返回空数组", async () => {
    const uuid = "sole-entry";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${5}`, [createMenu(uuid)]);

    const { service } = createService();
    const result = await (service as any).removeDeletedScriptsFromPopupCaches([uuid]);

    expect(result).toBe(true);
    await expect(service.getScriptMenu(5)).resolves.toEqual([]);
  });

  it("清理后缓存仍有剩余项时应更新缓存（调用 tx.set），保留未删除的脚本", async () => {
    const deletedUuid = "to-delete";
    const keepUuid = "to-keep";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${6}`, [createMenu(deletedUuid), createMenu(keepUuid)]);

    const { service } = createService();
    const result = await (service as any).removeDeletedScriptsFromPopupCaches([deletedUuid]);

    expect(result).toBe(true);
    const menu = await service.getScriptMenu(6);
    expect(menu.map((m) => m.uuid)).toEqual([keepUuid]);
  });

  it("应同时扫描多个标签页的缓存，每个含目标 uuid 的 tab 都会被清理", async () => {
    const deletedUuid = "multi-tab-deleted";
    const keepUuid = "survivor";
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${10}`, [createMenu(deletedUuid), createMenu(keepUuid)]);
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${11}`, [createMenu(deletedUuid)]);
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${-1}`, [createMenu(deletedUuid)]);

    const { service } = createService();
    const result = await (service as any).removeDeletedScriptsFromPopupCaches([deletedUuid]);

    expect(result).toBe(true);
    await expect(service.getScriptMenu(10)).resolves.toHaveLength(1);
    await expect(service.getScriptMenu(11)).resolves.toHaveLength(0);
    await expect(service.getScriptMenu(-1)).resolves.toHaveLength(0);
  });
});

describe("PopupService clearTabData 标签页关闭/替换时释放 tab 数据", () => {
  beforeEach(async () => {
    await cacheInstance.clear();
  });

  it("标签页被替换（如被丢弃后换了 tabId）时，GM_saveTab 数据迁移到新 tabId，旧 tabId 的缓存被清理", async () => {
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${10}`, [createMenu("saved"), createMenu("unsaved")]);
    await cacheInstance.set(`${CACHE_KEY_TAB_LOADED}${10}`, "https://example.com");
    await cacheInstance.set("GM_getTab:saved", { 10: { v: "tab10" }, 20: { v: "tab20" } });
    await cacheInstance.set("GM_getTab:unsaved", { 20: { v: "only-tab20" } });

    const { service } = createService();
    await service.clearTabData(10, 11);

    await expect(cacheInstance.get("GM_getTab:saved")).resolves.toEqual({ 11: { v: "tab10" }, 20: { v: "tab20" } });
    await expect(cacheInstance.get("GM_getTab:unsaved")).resolves.toEqual({ 20: { v: "only-tab20" } });
    await expect(service.getScriptMenu(10)).resolves.toEqual([]);
    await expect(cacheInstance.get(`${CACHE_KEY_TAB_LOADED}${10}`)).resolves.toBeUndefined();
  });

  it("标签页关闭时删除该 tabId 的 GM_saveTab 数据，不影响其他标签页", async () => {
    await cacheInstance.set(`${CACHE_KEY_TAB_SCRIPT}${10}`, [createMenu("saved")]);
    await cacheInstance.set("GM_getTab:saved", { 10: { v: "tab10" }, 20: { v: "tab20" } });

    const { service } = createService();
    await service.clearTabData(10);

    await expect(cacheInstance.get("GM_getTab:saved")).resolves.toEqual({ 20: { v: "tab20" } });
    await expect(service.getScriptMenu(10)).resolves.toEqual([]);
  });
});

describe("PopupService menuClick 事件透传 (#1443)", () => {
  it("应把 popup 捕获的事件快照与输入值一并发给脚本所在的 tab/frame", async () => {
    const { service, runtime } = createService();
    const event = { type: "click", ctrlKey: true, button: 0 };

    await service.menuClick({
      uuid: "u1",
      menus: [{ key: "k1", name: "m", groupKey: "g", tabId: 7, frameId: 2, documentId: "d" } as any],
      inputValue: "v",
      event,
    });

    expect(runtime.emitEventToTab).toHaveBeenCalledWith(
      { tabId: 7, frameId: 2, documentId: "d" },
      { uuid: "u1", event: "menuClick", eventId: "k1", data: { inputValue: "v", event } }
    );
  });

  it("省略 event（如浏览器右键菜单触发）时，应以 undefined 事件快照透传", async () => {
    const { service, runtime } = createService();

    await service.menuClick({
      uuid: "u1",
      menus: [{ key: "k1", name: "m", groupKey: "g", tabId: 7, frameId: 0, documentId: "d" } as any],
    });

    expect(runtime.emitEventToTab).toHaveBeenCalledWith(
      { tabId: 7, frameId: 0, documentId: "d" },
      { uuid: "u1", event: "menuClick", eventId: "k1", data: { inputValue: undefined, event: undefined } }
    );
  });
});
