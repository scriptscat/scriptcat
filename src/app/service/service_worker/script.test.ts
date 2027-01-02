import { CompiledResourceNamespace } from "@App/app/repo/resource";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "crypto";
import { initTestEnv } from "@Tests/utils";
import { ScriptService } from "./script";
import { ScriptDAO, SCRIPT_TYPE_NORMAL, SCRIPT_STATUS_ENABLE, SCRIPT_RUN_STATUS_COMPLETE } from "@App/app/repo/scripts";
import { TrashScriptDAO, type TrashScript } from "@App/app/repo/trash_script";
import type { Script } from "@App/app/repo/scripts";
import { PendingUpdateCodeDAO } from "@App/app/repo/pending_update_code";
import { SubscribeDAO, type Subscribe } from "@App/app/repo/subscribe";
import { MessageQueue } from "@Packages/message/message_queue";
import { MockMessage } from "@Packages/message/mock_message";
import { Server } from "@Packages/message/server";
import { SystemConfig } from "@App/pkg/config/config";
import EventEmitter from "eventemitter3";
import type { ValueService } from "./value";
import type { ResourceService } from "./resource";
import type { TDeleteScript, TInstallScript, TSortedScript } from "@App/app/service/queue";
import { CLOUD_SYNC_QUEUE_KEY } from "@App/app/service/queue";
import { createMockOPFS } from "@App/app/repo/test-helpers";
import type { Group } from "@Packages/message/server";
import type { IMessageQueue } from "@Packages/message/message_queue";
import type { MessageSend } from "@Packages/message/types";
import { ScriptClient } from "./client";
import { SELF_METADATA_ONLY_RUN_ON_URL } from "@App/app/repo/metadata";
import { BatchUpdateListActionCode } from "./types";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import type * as ScriptUtils from "@App/pkg/utils/script";
import { ScriptSourceError } from "@App/pkg/utils/script";
import type * as Utils from "@App/pkg/utils/utils";

// 打开更新详情页会真的发网络请求并开标签页；这两处替换成可断言的桩
const h = vi.hoisted(() => ({
  fetchScriptBody: vi.fn(),
  openInCurrentTab: vi.fn(),
}));

vi.mock("@App/pkg/utils/script", async (importOriginal) => ({
  ...(await importOriginal<typeof ScriptUtils>()),
  fetchScriptBody: h.fetchScriptBody,
}));

vi.mock("@App/pkg/utils/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof Utils>()),
  openInCurrentTab: h.openInCurrentTab,
}));

initTestEnv();

beforeEach(() => createMockOPFS());

const makeScript = (overrides: Partial<Script> = {}): Script => ({
  uuid: "uuid-1",
  name: "测试脚本",
  namespace: "ns",
  type: SCRIPT_TYPE_NORMAL,
  status: SCRIPT_STATUS_ENABLE,
  sort: 0,
  runStatus: SCRIPT_RUN_STATUS_COMPLETE,
  createtime: Date.now(),
  checktime: Date.now(),
  metadata: {},
  ...overrides,
});

const makeTrashScript = (overrides: Partial<TrashScript> = {}): TrashScript => ({
  ...makeScript(),
  deleteTime: Date.now(),
  deleteBy: "user",
  ...overrides,
});

/** 构造一个依赖齐备的 ScriptService,并返回可断言的协作者 */
export const buildService = () => {
  const mq = new MessageQueue();
  const messages = new EventEmitter<string>();
  const server = new Server("test", new MockMessage(messages));
  const group = server.group("script");
  const systemConfig = new SystemConfig(mq);
  const scriptDAO = new ScriptDAO();
  // installScript 会调 updateResourceByTypes 下载资源;单元测试不关心资源下载,给个 no-op 即可
  const resourceService = { updateResourceByTypes: async () => {} } as unknown as ResourceService;
  const service = new ScriptService(systemConfig, group, mq, {} as ValueService, resourceService, scriptDAO);
  service.scriptCodeDAO.useCache = false;
  // 复用 service 自己持有的实例（而非各 new 一份）：ScriptService 只给这两个 DAO 开了缓存，
  // 若测试另起一份未缓存的实例，写读会各自维护一份模块内缓存，读写顺序一旦不再是先写后读就会静默错数据。
  return {
    service,
    mq,
    scriptDAO,
    systemConfig,
    resourceService,
    messages,
    trashDAO: service.trashScriptDAO,
    codeDAO: service.scriptCodeDAO,
  };
};

const saveTrashWithCode = (dao: TrashScriptDAO, overrides: Partial<TrashScript>, code = "// trash code") =>
  dao.save(makeTrashScript(overrides), code);

const resetActiveScriptData = () => chrome.storage.local.clear();

describe("local watch install ordering", () => {
  it.each(["user", "system"] as const)("keeps a completed %s reinstall over a stale watch write", async (upsertBy) => {
    const { service, codeDAO, scriptDAO, mq } = buildService();
    const script = makeScript({ uuid: randomUUID(), metadata: { version: ["1.0.0"] } });
    const watch = { id: "first", start: true };
    const ownUpdate = { ...watch, start: false };
    await service.installScript({ script, code: "local", watch });
    await service.installScript({ script, code: "own", watch: ownUpdate });
    const other = makeScript({ uuid: randomUUID() });
    await service.installScript({ script: other, code: "unrelated", upsertBy });
    await service.installScript({ script, code: "still watching", watch: ownUpdate });
    expect((await codeDAO.get(script.uuid))?.code).toBe("still watching");

    const externalScript = { ...script, name: "external installer" };
    const publish = vi.spyOn(mq, "publish");
    const external = service.installScript({ script: externalScript, code: "external", upsertBy });
    const queued = service.installScript({ script, code: "stale", watch: ownUpdate });
    await Promise.all([external, queued]);
    expect((await codeDAO.get(script.uuid))?.code).toBe("external");
    expect((await scriptDAO.get(script.uuid))?.name).toBe("external installer");
    expect(publish).toHaveBeenCalledWith("localWatchInvalidated", { uuid: script.uuid, id: watch.id });
    expect((await codeDAO.get(other.uuid))?.code).toBe("unrelated");

    await service.installScript({ script, code: "rewatched", watch: { id: "second", start: true } });
    await service.installScript({ script, code: "old session", watch: ownUpdate });
    await service.installScript({ script, code: "new session", watch: { id: "second", start: false } });
    expect((await codeDAO.get(script.uuid))?.code).toBe("new session");
  });

  it("keeps the watcher after a failed install but revokes it after an identical successful reinstall", async () => {
    const { service, codeDAO, scriptDAO } = buildService();
    const script = makeScript({ uuid: randomUUID() });
    await service.installScript({ script, code: "identical", watch: { id: "watch-session", start: true } });
    vi.spyOn(scriptDAO, "save").mockRejectedValueOnce(new Error("metadata write failed"));
    await expect(service.installScript({ script, code: "failed" })).rejects.toThrow("metadata write failed");
    await service.installScript({ script, code: "own edit", watch: { id: "watch-session", start: false } });
    expect((await codeDAO.get(script.uuid))?.code).toBe("own edit");

    await service.installScript({ script, code: "own edit" });
    await service.installScript({ script, code: "late edit", watch: { id: "watch-session", start: false } });
    expect((await codeDAO.get(script.uuid))?.code).toBe("own edit");
  });

  it("rejects a previous worker's queued save after an external install in a new worker", async () => {
    const { service, codeDAO } = buildService();
    const script = makeScript({ uuid: randomUUID() });
    await service.installScript({ script, code: "local", watch: { id: "first-worker", start: true } });

    const resumed = buildService().service;
    await resumed.installScript({ script, code: "own after restart", watch: { id: "first-worker", start: false } });
    expect((await codeDAO.get(script.uuid))?.code).toBe("own after restart");
    await resumed.installScript({ script, code: "external", upsertBy: "system" });
    const restarted = buildService().service;
    await restarted.installScript({ script, code: "late save", watch: { id: "first-worker", start: false } });
    expect((await codeDAO.get(script.uuid))?.code).toBe("external");
  });

  it("revokes a watcher after code is written without broadcasting a failed install as successful", async () => {
    const { service, codeDAO, mq, resourceService } = buildService();
    const script = makeScript({ uuid: randomUUID() });
    const watch = { id: "prior-watch", start: false };
    await service.installScript({ script, code: "local", watch: { ...watch, start: true } });
    const publish = vi.spyOn(mq, "publish");
    vi.spyOn(resourceService, "updateResourceByTypes").mockRejectedValueOnce(new Error("resource refresh failed"));

    await expect(service.installScript({ script, code: "replacement" })).rejects.toThrow("resource refresh failed");
    await service.installScript({ script, code: "late save", watch });
    expect((await codeDAO.get(script.uuid))?.code).toBe("replacement");
    expect(publish).not.toHaveBeenCalledWith("installScript", expect.anything());
  });

  it("manual stop revokes its own lease and an old stop leaves the new lease active", async () => {
    const { service, messages, codeDAO, systemConfig } = buildService();
    const previousAlarms = Object.getOwnPropertyDescriptor(chrome, "alarms");
    const clear = vi.fn().mockResolvedValue(false);
    Object.defineProperty(chrome, "alarms", { configurable: true, value: { clear } });
    vi.spyOn(systemConfig, "getCheckScriptUpdateCycle").mockResolvedValue(0);
    vi.spyOn(service, "listenerScriptInstall").mockImplementation(() => {});
    try {
      service.init();
      await vi.waitFor(() => expect(clear).toHaveBeenCalledWith("checkScriptUpdate"));
    } finally {
      if (previousAlarms) Object.defineProperty(chrome, "alarms", previousAlarms);
      else Reflect.deleteProperty(chrome, "alarms");
    }
    const script = makeScript({ uuid: randomUUID() });
    const stop = (id: string) =>
      new Promise<{ code: number }>((resolve) =>
        messages.emit("message", { action: "test/script/stopLocalWatch", data: { uuid: script.uuid, id } }, resolve, {
          id: chrome.runtime.id,
          url: chrome.runtime.getURL("src/install.html"),
        })
      );
    await service.installScript({ script, code: "first", watch: { id: "old", start: true } });
    expect((await stop("old")).code).toBe(0);
    const rejected = await service.installScript({ script, code: "after stop", watch: { id: "old", start: false } });
    expect(rejected.watchSuperseded).toBe(true);
    await service.installScript({ script, code: "rearmed", watch: { id: "new", start: true } });
    expect((await stop("old")).code).toBe(0);
    await service.installScript({ script, code: "own latest save", watch: { id: "new", start: false } });
    expect((await codeDAO.get(script.uuid))?.code).toBe("own latest save");
  });

  it("invalidates the page at code commit even when resource refresh fails", async () => {
    const { service, mq, resourceService } = buildService();
    const script = makeScript({ uuid: randomUUID() });
    await service.installScript({ script, code: "local", watch: { id: "first", start: true } });
    const publish = vi.spyOn(mq, "publish");
    vi.spyOn(resourceService, "updateResourceByTypes").mockRejectedValueOnce(new Error("refresh failed"));
    await expect(service.installScript({ script, code: "partial" })).rejects.toThrow("refresh failed");
    expect(publish).toHaveBeenCalledWith("localWatchInvalidated", { uuid: script.uuid, id: "first" });
    expect(publish).not.toHaveBeenCalledWith("installScript", expect.anything());
    await service.installScript({ script, code: "next" });
    expect(publish).toHaveBeenCalledWith(
      "installScript",
      expect.objectContaining({ script: expect.objectContaining({ uuid: script.uuid }) })
    );
  });

  it.each([false, true])(
    "handles an install displaced during resource refresh (watch: %s)",
    async (watched) => {
      const { service, mq, resourceService, codeDAO } = buildService();
      const script = makeScript({ uuid: randomUUID() });
      let release!: () => void;
      let started!: () => void;
      const refreshStarted = new Promise<void>((resolve) => (started = resolve));
      const refresh = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(resourceService, "updateResourceByTypes").mockImplementationOnce(async () => {
        started();
        await refresh;
      });
      const publish = vi.spyOn(mq, "publish");
      const older = service.installScript({
        script: { ...script, name: "older" },
        code: "old",
        ...(watched && { watch: { id: "slow-watch", start: true } }),
      });
      const completed = older.then(
        (result) => ({ result }),
        (error: unknown) => ({ error })
      );
      await refreshStarted;
      try {
        const newer = service.installScript({ script, code: "new" });
        await newer;
        expect((await codeDAO.get(script.uuid))?.code).toBe("new");
      } finally {
        release();
        await completed;
      }
      const installs = publish.mock.calls.filter(([topic]) => topic === "installScript");
      expect(installs).toHaveLength(1);
      expect(installs[0][1]).toMatchObject({ script: { name: script.name } });
      expect((await codeDAO.get(script.uuid))?.code).toBe("new");
      if (watched) {
        expect(await completed).toMatchObject({ result: { installSuperseded: true } });
      } else {
        expect(await completed).toEqual({ error: new Error("script installation superseded") });
      }
    },
    1000
  );

  it.each([true, false])("revokes the session on removal (trash enabled: %s)", async (trashEnabled) => {
    const { service, scriptDAO, systemConfig, codeDAO, mq } = buildService();
    const uuid = randomUUID();
    const script = makeScript({ uuid, namespace: uuid });
    vi.spyOn(systemConfig, "getTrashEnabled").mockResolvedValue(trashEnabled);
    const watch = { id: "watch", start: false };
    await service.installScript({ script, code: "local", watch: { ...watch, start: true } });
    const publish = vi.spyOn(mq, "publish");
    await service.deleteScripts([script.uuid]);
    expect(publish).toHaveBeenCalledWith("localWatchInvalidated", { uuid, id: watch.id, reason: "removed" });
    const stale = await service.installScript({ script, code: "stale", watch });
    expect(stale.watchSuperseded).toBe(true);
    expect(await scriptDAO.get(script.uuid)).toBeUndefined();
    if (trashEnabled) {
      await service.restoreScripts([script.uuid]);
      await service.installScript({ script, code: "stale again", watch });
      expect((await codeDAO.get(script.uuid))?.code).toBe("local");
    }
  });

  it.each([
    [true, "get"],
    [true, "remove"],
    [false, "get"],
    [false, "remove"],
  ] as const)("finishes removal with trash %s when session storage %s fails", async (trashEnabled, operation) => {
    const { service, scriptDAO, systemConfig, codeDAO, mq, trashDAO } = buildService();
    const uuid = randomUUID();
    const script = makeScript({ uuid, namespace: uuid });
    const watch = { id: "leftover-watch", start: false };
    vi.spyOn(systemConfig, "getTrashEnabled").mockResolvedValue(trashEnabled);
    await service.installScript({ script, code: "local", watch: { ...watch, start: true } });
    const cacheKey = `compiled_resource:${CompiledResourceNamespace}:${uuid}`;
    await chrome.storage.local.set({ [cacheKey]: { uuid } });
    expect((await chrome.storage.local.get(null))[cacheKey]).toEqual({ uuid });
    const publish = vi.spyOn(mq, "publish");
    vi.spyOn(chrome.storage.session, operation).mockRejectedValueOnce(new Error("session unavailable"));

    await expect(service.deleteScripts([uuid])).resolves.toBe(true);
    expect(await scriptDAO.get(uuid)).toBeUndefined();
    expect(await codeDAO.get(uuid)).toBeUndefined();
    expect(await chrome.storage.local.get(null)).not.toHaveProperty(cacheKey);
    expect(publish).toHaveBeenCalledWith("trashScripts", [expect.objectContaining({ uuid })]);
    if (trashEnabled) {
      expect(await trashDAO.getCode(uuid)).toBe("local");
      expect(publish).not.toHaveBeenCalledWith("deleteScripts", expect.anything());
    } else {
      expect(publish).toHaveBeenCalledWith("deleteScripts", [expect.objectContaining({ uuid })]);
    }

    const key = `script-local-watch:${uuid}`;
    expect((await chrome.storage.session.get(key))[key]).toBe(watch.id);
    await expect(service.installScript({ script, code: "stale", watch })).resolves.toMatchObject({
      watchSuperseded: true,
      watchStopReason: "removed",
    });
    expect(await codeDAO.get(uuid)).toBeUndefined();
    expect(publish).not.toHaveBeenCalledWith("installScript", expect.anything());
  });

  it("revokes a leftover session when restoring the same UUID", async () => {
    const { service, scriptDAO, trashDAO, codeDAO, mq } = buildService();
    const uuid = randomUUID();
    const script = makeScript({ uuid, namespace: uuid });
    const watch = { id: "leftover-watch", start: false };
    await service.installScript({ script, code: "local", watch: { ...watch, start: true } });
    await saveTrashWithCode(trashDAO, script, "trash copy");
    await scriptDAO.delete(uuid);
    await codeDAO.delete(uuid);
    const publish = vi.spyOn(mq, "publish");

    await service.restoreScripts([uuid]);
    expect(publish).toHaveBeenCalledWith("localWatchInvalidated", { uuid, id: watch.id });
    const stale = await service.installScript({ script, code: "stale", watch });
    expect(stale.watchSuperseded).toBe(true);
    expect((await codeDAO.get(uuid))?.code).toBe("trash copy");
  });
});

describe("ScriptService.purgeScripts —— 彻底删除", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
    // trash_enabled/trash_retention_days 不在 STORAGE_LOCAL_KEYS 里，走 chrome.storage.sync，
    // 不清会把上一个用例写入的值泄漏到这里
    await chrome.storage.sync.clear();
  });

  it("应从回收站移除脚本并删除其代码", async () => {
    const { service, trashDAO, codeDAO } = buildService();
    await trashDAO.save(makeTrashScript({ uuid: "p1" }));
    await codeDAO.save({ uuid: "p1", code: "// code" });

    await service.purgeScripts(["p1"]);

    expect(await trashDAO.get("p1")).toBeUndefined();
    expect(await codeDAO.get("p1")).toBeUndefined();
  });

  it("应广播 deleteScripts 事件,载荷含 uuid/storageName/type", async () => {
    const { service, mq, trashDAO } = buildService();
    await trashDAO.save(makeTrashScript({ uuid: "p2", type: SCRIPT_TYPE_NORMAL }));
    const received: TDeleteScript[][] = [];
    mq.subscribe<TDeleteScript[]>("deleteScripts", (d) => void received.push(d));

    await service.purgeScripts(["p2"]);

    // 注：裸 MessageQueue.publish() 在同一实例内会经由 chrome.runtime 回环 + 直接 EE.emit 双重投递给本地订阅者，
    // 这是 packages/message/message_queue.ts 既有行为（deleteScript/deleteScripts 早已如此），与 purgeScripts 无关，
    // 因此这里只断言"至少广播了一次，且载荷正确"，不绑定具体次数。
    expect(received.length).toBeGreaterThan(0);
    expect(received[0][0]).toMatchObject({ uuid: "p2", storageName: "p2", type: SCRIPT_TYPE_NORMAL });
  });

  it("回收站中不存在该脚本时应抛错", async () => {
    const { service } = buildService();
    await expect(service.purgeScripts(["nope"])).rejects.toThrow("trash scripts not found");
  });
});

describe("ScriptService.sortScript", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
  });

  it("拖动排序只更新位置变化的脚本并发布排序更新时间", async () => {
    const { service, scriptDAO, mq } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: 0, updatetime: 100 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 1, updatetime: 1_000 }));
    const sorted: TSortedScript[][] = [];
    mq.subscribe<TSortedScript[]>("sortedScripts", (value) => void sorted.push(value));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    try {
      await service.sortScript({ before: ["first", "second"], after: ["second", "first"] });
    } finally {
      now.mockRestore();
    }

    await expect(scriptDAO.get("first")).resolves.toMatchObject({ sort: 1, updatetime: 100 });
    await expect(scriptDAO.get("second")).resolves.toMatchObject({ sort: 0, updatetime: 1_000 });
    expect(sorted[0]).toEqual([
      { uuid: "second", sort: 0, sortUpdatetime: 1_000 },
      { uuid: "first", sort: 1, sortUpdatetime: 1_000 },
    ]);
  });

  it("拖动部分列表时不写入位置未变化的脚本", async () => {
    const { service, scriptDAO } = buildService();
    for (let index = 0; index < 4; index += 1) {
      await scriptDAO.save(makeScript({ uuid: `script-${index}`, sort: index, updatetime: 100 + index }));
    }
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    try {
      await service.sortScript({
        before: ["script-0", "script-1", "script-2", "script-3"],
        after: ["script-1", "script-0", "script-2", "script-3"],
      });
    } finally {
      now.mockRestore();
    }

    await expect(scriptDAO.get("script-1")).resolves.toMatchObject({ sort: 0, updatetime: 101 });
    await expect(scriptDAO.get("script-0")).resolves.toMatchObject({ sort: 1, updatetime: 100 });
    await expect(scriptDAO.get("script-2")).resolves.toMatchObject({ sort: 2, updatetime: 102 });
    await expect(scriptDAO.get("script-3")).resolves.toMatchObject({ sort: 3, updatetime: 103 });
  });

  it("全量同步进行时排序 mutation 不应穿插执行", async () => {
    const { service, scriptDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: 0 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 1 }));
    const allSpy = vi.spyOn(scriptDAO, "all");
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const syncPromise = stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => syncGate);
    let sortResolved = false;
    const sortPromise = service.sortScript({ before: ["first", "second"], after: ["second", "first"] }).then(() => {
      sortResolved = true;
    });

    await Promise.resolve();
    expect(allSpy).not.toHaveBeenCalled();
    expect(sortResolved).toBe(false);

    releaseSync();
    await Promise.all([syncPromise, sortPromise]);
    expect(allSpy).toHaveBeenCalledTimes(1);
    await expect(scriptDAO.get("second")).resolves.toMatchObject({ sort: 0 });
  });
});

describe("ScriptService.getAllScripts", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
  });

  it("规范化旧排序时只登记位置变化的脚本", async () => {
    const { service, scriptDAO, mq } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: -1, updatetime: 100 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 1, updatetime: 200 }));
    const sorted: TSortedScript[][] = [];
    mq.subscribe<TSortedScript[]>("sortedScripts", (value) => void sorted.push(value));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    try {
      await service.getAllScripts();
      // 归一化写入排在同步队列里异步执行，入队一个空任务等它跑完
      await stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => undefined);
    } finally {
      now.mockRestore();
    }

    await expect(scriptDAO.get("first")).resolves.toMatchObject({ sort: 0, updatetime: 100 });
    await expect(scriptDAO.get("second")).resolves.toMatchObject({ sort: 1, updatetime: 200 });
    expect(sorted[0]).toEqual([
      { uuid: "first", sort: 0, sortUpdatetime: 1_000 },
      { uuid: "second", sort: 1 },
    ]);
  });

  it("同步队列被占用时仍立即返回列表，归一化写入等队列放行后才执行", async () => {
    const { service, scriptDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: 5 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 9 }));
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const syncPromise = stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => syncGate);

    const list = await service.getAllScripts();

    expect(list.map(({ uuid, sort }) => ({ uuid, sort }))).toEqual([
      { uuid: "first", sort: 0 },
      { uuid: "second", sort: 1 },
    ]);
    await expect(scriptDAO.get("first")).resolves.toMatchObject({ sort: 5 });

    releaseSync();
    await syncPromise;
    await stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => undefined);
    await expect(scriptDAO.get("first")).resolves.toMatchObject({ sort: 0 });
    await expect(scriptDAO.get("second")).resolves.toMatchObject({ sort: 1 });
  });

  it("归一化任务排队期间重复读取只入队一次", async () => {
    const { service, scriptDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: 5 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 9 }));
    const allSpy = vi.spyOn(scriptDAO, "all");
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const syncPromise = stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => syncGate);

    await Promise.all([service.getAllScripts(), service.getAllScripts(), service.getAllScripts()]);
    expect(allSpy).toHaveBeenCalledTimes(3);

    releaseSync();
    await syncPromise;
    // 等归一化任务完成；若每次读取都重复入队，all() 会额外执行三次而不是一次。
    await stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => undefined);

    expect(allSpy).toHaveBeenCalledTimes(4);
    await expect(scriptDAO.get("first")).resolves.toMatchObject({ sort: 0 });
    await expect(scriptDAO.get("second")).resolves.toMatchObject({ sort: 1 });
  });

  it("排序已连续时不入队归一化任务", async () => {
    const { service, scriptDAO, mq } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: 0 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 1 }));
    const sorted: TSortedScript[][] = [];
    mq.subscribe<TSortedScript[]>("sortedScripts", (value) => void sorted.push(value));
    const updatesSpy = vi.spyOn(scriptDAO, "updates");

    await service.getAllScripts();
    await stackAsyncTask(CLOUD_SYNC_QUEUE_KEY, () => undefined);

    expect(updatesSpy).not.toHaveBeenCalled();
    expect(sorted).toEqual([]);
  });
});

describe("ScriptService.pinToTop", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
  });

  it("置顶只更新位置变化的脚本并发布同一个排序更新时间", async () => {
    const { service, scriptDAO, mq } = buildService();
    await scriptDAO.save(makeScript({ uuid: "first", sort: 0, updatetime: 100 }));
    await scriptDAO.save(makeScript({ uuid: "second", sort: 1, updatetime: 200 }));
    await scriptDAO.save(makeScript({ uuid: "third", sort: 2, updatetime: 300 }));
    const sorted: TSortedScript[][] = [];
    mq.subscribe<TSortedScript[]>("sortedScripts", (value) => void sorted.push(value));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    try {
      await service.pinToTop(["second"]);
    } finally {
      now.mockRestore();
    }

    await expect(scriptDAO.get("first")).resolves.toMatchObject({ sort: 1, updatetime: 100 });
    await expect(scriptDAO.get("second")).resolves.toMatchObject({ sort: 0, updatetime: 200 });
    await expect(scriptDAO.get("third")).resolves.toMatchObject({ sort: 2, updatetime: 300 });
    expect(sorted[0]).toEqual([
      { uuid: "second", sort: 0, sortUpdatetime: 1_000 },
      { uuid: "first", sort: 1, sortUpdatetime: 1_000 },
      { uuid: "third", sort: 2 },
    ]);
  });
});

describe("ScriptService.deleteScripts —— 进回收站", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
    // trash_enabled/trash_retention_days 不在 STORAGE_LOCAL_KEYS 里，走 chrome.storage.sync，
    // 不清会把上一个用例写入的值泄漏到这里
    await chrome.storage.sync.clear();
  });

  it("应把脚本搬进回收站并从活跃表移除", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "t1" }));
    await codeDAO.save({ uuid: "t1", code: "// trash code" });

    await service.deleteScripts(["t1"]);

    expect(await scriptDAO.get("t1")).toBeUndefined();
    const trashed = await trashDAO.get("t1");
    expect(trashed?.uuid).toBe("t1");
    expect(trashed?.deleteBy).toBe("user");
    expect(typeof trashed?.deleteTime).toBe("number");
    expect(await trashDAO.getCode("t1")).toBe("// trash code");
    expect(await codeDAO.get("t1")).toBeUndefined();
  });

  it("应记录传入的删除来源", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "t2" }));
    await codeDAO.save({ uuid: "t2", code: "// code" });

    await service.deleteScripts(["t2"], "sync");

    expect((await trashDAO.get("t2"))?.deleteBy).toBe("sync");
  });

  it("应广播 trashScripts 且绝不广播 deleteScripts", async () => {
    const { service, mq, scriptDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "t3" }));
    await codeDAO.save({ uuid: "t3", code: "// code" });
    const trashEvents: TDeleteScript[][] = [];
    const deleteEvents: TDeleteScript[][] = [];
    mq.subscribe<TDeleteScript[]>("trashScripts", (d) => void trashEvents.push(d));
    mq.subscribe<TDeleteScript[]>("deleteScripts", (d) => void deleteEvents.push(d));

    await service.deleteScripts(["t3"]);

    // 注：裸 MessageQueue.publish() 在同一实例内会经由 chrome.runtime 回环 + 直接 EE.emit 双重投递给本地订阅者，
    // 这是 packages/message/message_queue.ts 既有行为，与本方法无关，因此这里只断言"至少广播了一次，且载荷正确"，
    // 不绑定具体次数（deleteScripts 绝不广播这一条是关键分界线，次数为 0 不受该 mock 行为影响，须精确断言）。
    expect(trashEvents.length).toBeGreaterThan(0);
    expect(trashEvents[0][0]).toMatchObject({ uuid: "t3", deleteBy: "user" });
    expect(deleteEvents).toHaveLength(0);
  });

  it("必须保留脚本代码,否则还原出来是空壳", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "t4" }));
    await codeDAO.save({ uuid: "t4", code: "// 我必须活下来" });

    await service.deleteScripts(["t4"]);

    expect(await codeDAO.get("t4")).toBeUndefined();
    expect(await trashDAO.getCode("t4")).toBe("// 我必须活下来");
  });

  it("批量参数混入不存在的 uuid 时不得把有效脚本与错误代码下标配对", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "valid" }));
    await codeDAO.save({ uuid: "valid", code: "// valid code" });

    await service.deleteScripts(["missing", "valid"]);

    expect(await trashDAO.getCode("valid")).toBe("// valid code");
  });

  it("deleteScript 单条应委托给 deleteScripts 并透传来源", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "t5" }));
    await codeDAO.save({ uuid: "t5", code: "// code" });

    await service.deleteScript("t5", "subscribe");

    expect((await trashDAO.get("t5"))?.deleteBy).toBe("subscribe");
    expect(await scriptDAO.get("t5")).toBeUndefined();
  });

  it("写回收站失败时不得删除活跃表中的脚本(宁可短暂重复,不可丢数据)", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "t6" }));
    await codeDAO.save({ uuid: "t6", code: "// code" });
    vi.spyOn(service.trashScriptDAO, "save").mockRejectedValueOnce(new Error("opfs boom"));

    await expect(service.deleteScripts(["t6"])).rejects.toThrow("opfs boom");
    expect(await scriptDAO.get("t6")).toBeDefined();
  });
});

describe("ScriptService.restoreScripts —— 还原", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
    // trash_enabled/trash_retention_days 不在 STORAGE_LOCAL_KEYS 里，走 chrome.storage.sync，
    // 不清会把上一个用例写入的值泄漏到这里
    await chrome.storage.sync.clear();
  });

  it("应把脚本搬回活跃表并从回收站移除", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await saveTrashWithCode(trashDAO, { uuid: "r1", name: "还我" }, "// restored code");

    const ret = await service.restoreScripts(["r1"]);

    expect(ret.restored).toEqual(["r1"]);
    expect(ret.conflicts).toEqual([]);
    expect((await scriptDAO.get("r1"))?.name).toBe("还我");
    expect(await trashDAO.get("r1")).toBeUndefined();
    expect(await codeDAO.get("r1")).toEqual({ uuid: "r1", code: "// restored code" });
  });

  it("还原后的脚本不得残留删除元数据", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    await saveTrashWithCode(trashDAO, { uuid: "r2" });

    await service.restoreScripts(["r2"]);

    const restored = await scriptDAO.get("r2");
    expect(restored).toBeDefined();
    expect(restored).not.toHaveProperty("deleteTime");
    expect(restored).not.toHaveProperty("deleteBy");
  });

  it("回收站代码缺失时不得恢复空壳脚本或删除 OPFS 原件", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    await trashDAO.save(makeTrashScript({ uuid: "missing-code" }));

    await expect(service.restoreScripts(["missing-code"])).rejects.toThrow("trash script code not found");

    expect(await scriptDAO.get("missing-code")).toBeUndefined();
    expect(await trashDAO.get("missing-code")).toBeDefined();
  });

  it("恢复元数据失败时应回滚已写入 local storage 的代码并保留 OPFS 原件", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await saveTrashWithCode(trashDAO, { uuid: "restore-failed" }, "// original code");
    vi.spyOn(scriptDAO, "save").mockRejectedValueOnce(new Error("metadata save failed"));

    await expect(service.restoreScripts(["restore-failed"])).rejects.toThrow("metadata save failed");

    expect(await scriptDAO.get("restore-failed")).toBeUndefined();
    expect(await codeDAO.get("restore-failed")).toBeUndefined();
    expect(await trashDAO.getCode("restore-failed")).toBe("// original code");
  });

  it("应广播 installScript 以重新注册脚本并上传云端", async () => {
    const { service, mq, trashDAO } = buildService();
    await saveTrashWithCode(trashDAO, { uuid: "r3" });
    const events: TInstallScript[] = [];
    mq.subscribe<TInstallScript>("installScript", (d) => void events.push(d));

    await service.restoreScripts(["r3"]);

    // 注：MessageQueue.publish() 在测试环境会双投递给同实例本地订阅者（chrome-extension-mock 回环 + 直接 EE.emit，
    // 实测恒为 2 次），是既有 mock 假象而非业务行为，故只断言"至少投递一次 + 载荷正确"，不绑定次数。
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].script.uuid).toBe("r3");
    expect(events[0].update).toBe(false);
  });

  it("已存在同 name+namespace 的活跃脚本时应拒绝还原,且回收站条目保留", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "alive", name: "撞名", namespace: "ns" }));
    await trashDAO.save(makeTrashScript({ uuid: "r4", name: "撞名", namespace: "ns" }));

    const ret = await service.restoreScripts(["r4"]);

    expect(ret.restored).toEqual([]);
    expect(ret.conflicts).toEqual([{ uuid: "r4", name: "撞名" }]);
    expect(await scriptDAO.get("r4")).toBeUndefined();
    expect(await trashDAO.get("r4")).toBeDefined();
  });

  it("订阅已不存在时应清空 subscribeUrl,避免还原后被订阅更新再次删除", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    await saveTrashWithCode(trashDAO, { uuid: "r5", subscribeUrl: "https://gone.example/s.json" });

    await service.restoreScripts(["r5"]);

    expect((await scriptDAO.get("r5"))?.subscribeUrl).toBeUndefined();
  });

  it("订阅仍存在时应保留 subscribeUrl", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    const url = "https://live.example/s.json";
    await new SubscribeDAO().save({
      url,
      name: "订阅",
      code: "",
      author: "",
      scripts: {},
      metadata: {},
      status: 1,
      createtime: Date.now(),
      updatetime: Date.now(),
      checktime: Date.now(),
    } satisfies Subscribe);
    await saveTrashWithCode(trashDAO, { uuid: "r6", subscribeUrl: url });

    await service.restoreScripts(["r6"]);

    expect((await scriptDAO.get("r6"))?.subscribeUrl).toBe(url);
  });

  it("部分冲突时应还原其余脚本", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "alive2", name: "占位", namespace: "ns" }));
    await trashDAO.save(makeTrashScript({ uuid: "r7", name: "占位", namespace: "ns" }));
    await saveTrashWithCode(trashDAO, { uuid: "r8", name: "没占位", namespace: "ns" });

    const ret = await service.restoreScripts(["r7", "r8"]);

    expect(ret.restored).toEqual(["r8"]);
    expect(ret.conflicts).toEqual([{ uuid: "r7", name: "占位" }]);
  });
});

describe("installScript —— 回收站 uuid 不变量", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
    // trash_enabled/trash_retention_days 不在 STORAGE_LOCAL_KEYS 里，走 chrome.storage.sync，
    // 不清会把上一个用例写入的值泄漏到这里
    await chrome.storage.sync.clear();
  });

  it("安装同 uuid 的脚本时应清除回收站中的旧条目,两张表不得共存", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    const uuid = "inv-1";
    await trashDAO.save(makeTrashScript({ uuid, name: "复活脚本", deleteBy: "sync" }));

    await service.installScript({
      script: makeScript({ uuid, name: "复活脚本" }),
      code: "// code",
      upsertBy: "sync",
    });

    expect(await scriptDAO.get(uuid)).toBeDefined();
    expect(await trashDAO.get(uuid)).toBeUndefined();
  });

  it("安装恢复时原订阅已不存在应清除 subscribeUrl", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    const uuid = "revive-gone-subscribe";
    const subscribeUrl = "https://gone.example/sub.json";
    await trashDAO.save(makeTrashScript({ uuid, subscribeUrl }), "// old code");

    await service.installScript({
      script: makeScript({ uuid, subscribeUrl }),
      code: "// new code",
      upsertBy: "user",
    });

    expect((await scriptDAO.get(uuid))?.subscribeUrl).toBeUndefined();
  });

  it("安装恢复时原订阅仍存在应保留 subscribeUrl", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    const uuid = "revive-live-subscribe";
    const subscribeUrl = "https://live.example/sub.json";
    await new SubscribeDAO().save({
      url: subscribeUrl,
      name: "订阅",
      code: "",
      author: "",
      scripts: {},
      metadata: {},
      status: 1,
      createtime: Date.now(),
      updatetime: Date.now(),
      checktime: Date.now(),
    } satisfies Subscribe);
    await trashDAO.save(makeTrashScript({ uuid, subscribeUrl }), "// old code");

    await service.installScript({
      script: makeScript({ uuid, subscribeUrl }),
      code: "// new code",
      upsertBy: "user",
    });

    expect((await scriptDAO.get(uuid))?.subscribeUrl).toBe(subscribeUrl);
  });

  it("复活脚本保存失败时应保留 OPFS 回收站原件和代码", async () => {
    const { service, scriptDAO, trashDAO } = buildService();
    const uuid = "revive-failed";
    await trashDAO.save(makeTrashScript({ uuid }), "// old trash code");
    vi.spyOn(scriptDAO, "save").mockRejectedValueOnce(new Error("save failed"));

    await expect(
      service.installScript({ script: makeScript({ uuid }), code: "// new code", upsertBy: "user" })
    ).rejects.toThrow("save failed");

    expect(await trashDAO.get(uuid)).toBeDefined();
    expect(await trashDAO.getCode(uuid)).toBe("// old trash code");
  });

  it("安装无关脚本时不得动回收站中的其他条目", async () => {
    const { service, trashDAO } = buildService();
    await trashDAO.save(makeTrashScript({ uuid: "keep-me" }));

    await service.installScript({
      script: makeScript({ uuid: "other" }),
      code: "// code",
      upsertBy: "user",
    });

    expect(await trashDAO.get("keep-me")).toBeDefined();
  });
});

describe("ScriptService.cleanupExpiredTrash —— 到期自动清理", () => {
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    await resetActiveScriptData();
    // trash_enabled/trash_retention_days 不在 STORAGE_LOCAL_KEYS 里，走 chrome.storage.sync，
    // 不清会把上一个用例写入的值泄漏到这里
    await chrome.storage.sync.clear();
  });

  it("应清理超过保留天数的条目,保留未到期的", async () => {
    const { service, trashDAO, systemConfig } = buildService();
    systemConfig.setTrashRetentionDays(30);
    await trashDAO.save(makeTrashScript({ uuid: "old", deleteTime: Date.now() - 31 * DAY }));
    await trashDAO.save(makeTrashScript({ uuid: "fresh", deleteTime: Date.now() - 3 * DAY }));

    const cleaned = await service.cleanupExpiredTrash();

    expect(cleaned).toBe(1);
    expect(await trashDAO.get("old")).toBeUndefined();
    expect(await trashDAO.get("fresh")).toBeDefined();
  });

  it("到期条目在清理期间已被手动清空时应视为成功", async () => {
    const { service, trashDAO, systemConfig } = buildService();
    systemConfig.setTrashRetentionDays(30);
    await trashDAO.save(makeTrashScript({ uuid: "expired-race", deleteTime: Date.now() - 31 * DAY }));
    const purge = vi.spyOn(service, "purgeScripts").mockRejectedValueOnce(new Error("trash scripts not found"));

    await expect(service.cleanupExpiredTrash()).resolves.toBe(0);
    expect(purge).toHaveBeenCalledWith(["expired-race"]);
  });

  it("清理应走彻底删除链路并广播 deleteScripts", async () => {
    const { service, mq, trashDAO, systemConfig } = buildService();
    systemConfig.setTrashRetentionDays(30);
    await trashDAO.save(makeTrashScript({ uuid: "old2", deleteTime: Date.now() - 40 * DAY }));
    const events: TDeleteScript[][] = [];
    mq.subscribe<TDeleteScript[]>("deleteScripts", (d) => void events.push(d));

    await service.cleanupExpiredTrash();

    // 注：MessageQueue.publish() 在测试环境会双投递给同实例本地订阅者（chrome-extension-mock 回环 + 直接 EE.emit，
    // 实测恒为 2 次），是既有 mock 假象而非业务行为，故只断言"至少投递一次 + 载荷正确"，不绑定次数。
    expect(events.length).toBeGreaterThan(0);
    expect(events[0][0].uuid).toBe("old2");
  });

  it("保留时间设为永不(0)时一个都不清", async () => {
    const { service, trashDAO, systemConfig } = buildService();
    systemConfig.setTrashRetentionDays(0);
    await trashDAO.save(makeTrashScript({ uuid: "ancient", deleteTime: Date.now() - 999 * DAY }));

    expect(await service.cleanupExpiredTrash()).toBe(0);
    expect(await trashDAO.get("ancient")).toBeDefined();
  });

  it("回收站为空时应安全返回 0", async () => {
    const { service, systemConfig } = buildService();
    systemConfig.setTrashRetentionDays(30);
    expect(await service.cleanupExpiredTrash()).toBe(0);
  });

  it("回收站关闭时不清理任何残留条目", async () => {
    const { service, trashDAO, systemConfig } = buildService();
    systemConfig.setTrashEnabled(false);
    systemConfig.setTrashRetentionDays(30);
    await trashDAO.save(makeTrashScript({ uuid: "leftover", deleteTime: Date.now() - 99 * DAY }));

    expect(await service.cleanupExpiredTrash()).toBe(0);
    expect(await trashDAO.get("leftover")).toBeDefined();
  });

  it("回收站关闭后残留条目仍可还原", async () => {
    const { service, scriptDAO, trashDAO, systemConfig } = buildService();
    systemConfig.setTrashEnabled(false);
    await saveTrashWithCode(trashDAO, { uuid: "leftover2" });

    const ret = await service.restoreScripts(["leftover2"]);

    expect(ret.restored).toEqual(["leftover2"]);
    expect(await scriptDAO.get("leftover2")).toBeDefined();
    expect(await trashDAO.get("leftover2")).toBeUndefined();
  });
});

describe("ScriptService —— 回收站 DAO 缓存", () => {
  it("构造后回收站 DAO 应启用缓存,避免重复枚举 OPFS 目录", () => {
    const { service } = buildService();

    expect(service.trashScriptDAO.useCache).toBe(true);
  });

  // TrashScriptDAO 自身不能默认开缓存：它也会在安装页/编辑器/导入页等页面上下文里被 new 出来
  // （见 pkg/utils/script.ts），若缓存下放到构造函数，这些页面会把整个回收站常驻加载进内存。
  // 缓存只应由 ScriptService 构造时按需 enableCache()。
  it("TrashScriptDAO 自身不应默认开缓存,否则会在页面上下文里把整个回收站常驻内存", () => {
    expect(new TrashScriptDAO().useCache).toBe(false);
  });
});

describe("ScriptService.deleteScripts —— 回收站关闭时直接销毁", () => {
  beforeEach(async () => {
    await resetActiveScriptData();
    // trash_enabled/trash_retention_days 不在 STORAGE_LOCAL_KEYS 里，走 chrome.storage.sync，
    // 不清会把上一个用例写入的值泄漏到这里
    await chrome.storage.sync.clear();
  });

  it("未设置 trash_enabled 时默认仍走回收站,脚本代码保存在 OPFS", async () => {
    const { service, scriptDAO, trashDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "d1" }));
    await codeDAO.save({ uuid: "d1", code: "// code" });

    await service.deleteScripts(["d1"]);

    expect(await trashDAO.get("d1")).toBeDefined();
    expect(await trashDAO.getCode("d1")).toBe("// code");
    expect(await codeDAO.get("d1")).toBeUndefined();
  });

  it("关闭回收站后删除不写回收站表,并一并销毁脚本代码", async () => {
    const { service, scriptDAO, trashDAO, codeDAO, systemConfig } = buildService();
    systemConfig.setTrashEnabled(false);
    await scriptDAO.save(makeScript({ uuid: "d2" }));
    await codeDAO.save({ uuid: "d2", code: "// code" });

    await service.deleteScripts(["d2"]);

    expect(await scriptDAO.get("d2")).toBeUndefined();
    expect(await trashDAO.get("d2")).toBeUndefined();
    expect(await codeDAO.get("d2")).toBeUndefined();
  });

  it("关闭回收站后删除必须同时广播 trashScripts(停用)与 deleteScripts(销毁)", async () => {
    const { service, mq, scriptDAO, systemConfig } = buildService();
    systemConfig.setTrashEnabled(false);
    await scriptDAO.save(makeScript({ uuid: "d3" }));
    const trashEvents: TDeleteScript[][] = [];
    const deleteEvents: TDeleteScript[][] = [];
    mq.subscribe<TDeleteScript[]>("trashScripts", (d) => void trashEvents.push(d));
    mq.subscribe<TDeleteScript[]>("deleteScripts", (d) => void deleteEvents.push(d));

    await service.deleteScripts(["d3"]);

    // 漏发 trashScripts 的后果:runtime 不注销、cron 不停、云端不删 —— 脚本删了却还在跑。
    // 次数不断言:MessageQueue.publish() 在测试环境会双投递(见 cleanupExpiredTrash 测试的注释)。
    expect(trashEvents.length).toBeGreaterThan(0);
    expect(deleteEvents.length).toBeGreaterThan(0);
    expect(trashEvents[0][0].uuid).toBe("d3");
    expect(deleteEvents[0][0].uuid).toBe("d3");
  });
});

/**
 * selfMetadata 是「用户对脚本自带 @metadata 的覆盖」。
 * undefined 表示撤销覆盖(生效值回落脚本自带 metadata)，空数组表示用户显式清空，两者语义不同。
 */
describe("ScriptClient 站点范围消息", () => {
  it("排除已匹配站点时应发送对应操作与站点规则", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ data: true });
    const client = new ScriptClient({ sendMessage } as unknown as MessageSend);

    await client.excludeFromMatch("script-uuid", "current.example", "https://current.example/page");

    expect(sendMessage).toHaveBeenCalledWith({
      action: "serviceWorker/script/excludeFromMatch",
      data: { uuid: "script-uuid", host: "current.example", url: "https://current.example/page" },
    });
  });
});

describe("ScriptService selfMetadata 用户覆盖", () => {
  let scriptService: ScriptService;
  let mockScriptDAO: ScriptDAO;
  let mockGroup: Group;
  let mockMessageQueue: IMessageQueue;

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
      name: ["test-script"],
      match: ["*://script.com/*"],
      exclude: ["*://ads.script.com/*"],
      tag: ["script-tag"],
    },
    ...overrides,
  });

  const savedSelfMetadata = () => vi.mocked(mockScriptDAO.update).mock.calls[0][1].selfMetadata;

  beforeEach(() => {
    const eventEmitter = new EventEmitter<string, any>();
    const server = new Server("test", new MockMessage(eventEmitter));
    mockGroup = server.group("script");
    mockMessageQueue = new MessageQueue();
    mockMessageQueue.publish = vi.fn();

    mockScriptDAO = {
      get: vi.fn(),
      update: vi.fn().mockResolvedValue(true),
    } as any;

    const mockSystemConfig = {
      getCheckScriptUpdateCycle: vi.fn().mockResolvedValue(0),
      addListener: vi.fn(),
    } as unknown as SystemConfig;

    scriptService = new ScriptService(
      mockSystemConfig,
      mockGroup,
      mockMessageQueue,
      {} as ValueService,
      {} as ResourceService,
      mockScriptDAO
    );
  });

  describe("popup 站点范围快捷操作", () => {
    const host = "current.example";
    const url = "https://current.example/page";

    it("初始化时应注册排除已匹配站点操作", async () => {
      const alarmsDescriptor = Object.getOwnPropertyDescriptor(chrome, "alarms");
      Object.defineProperty(chrome, "alarms", {
        configurable: true,
        value: { clear: vi.fn().mockResolvedValue(false) },
      });
      const on = vi.spyOn(mockGroup, "on");
      vi.spyOn(scriptService, "listenerScriptInstall").mockImplementation(() => {});

      try {
        scriptService.init();
        await vi.waitFor(() => expect(chrome.alarms.clear).toHaveBeenCalledWith("checkScriptUpdate"));

        expect(on).toHaveBeenCalledWith("excludeFromMatch", expect.any(Function));
      } finally {
        if (alarmsDescriptor) {
          Object.defineProperty(chrome, "alarms", alarmsDescriptor);
        } else {
          Reflect.deleteProperty(chrome, "alarms");
        }
      }
    });

    it("仅在当前站点执行应以当前站点替换匹配列表并清空作者 include", async () => {
      const script = createMockScript({
        metadata: { include: ["*://included.example/*"] },
        selfMetadata: { match: ["*://old.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.onlyRunOnUrl({ uuid: script.uuid, matchPattern: "*://current.example/*" });

      expect(savedSelfMetadata()).toEqual({
        match: ["*://current.example/*"],
        include: [],
        [SELF_METADATA_ONLY_RUN_ON_URL]: ["*://current.example/*"],
      });
    });

    it("并发站点范围操作应保留两个操作的覆盖变更", async () => {
      let stored = createMockScript();
      let signalFirstUpdate!: () => void;
      let releaseFirstUpdate!: () => void;
      const firstUpdateStarted = new Promise<void>((resolve) => {
        signalFirstUpdate = resolve;
      });
      const firstUpdateRelease = new Promise<void>((resolve) => {
        releaseFirstUpdate = resolve;
      });
      let updateCount = 0;
      vi.mocked(mockScriptDAO.get).mockImplementation(async () => stored);
      vi.mocked(mockScriptDAO.update).mockImplementation(async (_uuid, next) => {
        updateCount += 1;
        if (updateCount === 1) {
          signalFirstUpdate();
          await firstUpdateRelease;
        }
        stored = { ...stored, ...next };
        return stored;
      });

      const onlyRun = scriptService.onlyRunOnUrl({ uuid: stored.uuid, matchPattern: "*://current.example/*" });
      await firstUpdateStarted;
      const exclude = scriptService.excludeFromMatch({ uuid: stored.uuid, host, url });
      await Promise.resolve();
      await Promise.resolve();
      releaseFirstUpdate();
      await Promise.all([onlyRun, exclude]);

      // 串行执行才能让 excludeFromMatch 看到 onlyRunOnUrl 写入的匹配覆盖并把它移出
      expect(stored.selfMetadata).toEqual({ match: [], include: [] });
    });

    it("并发 onlyRunOnUrl 与 resetMatch 应串行执行并保留两次读改写", async () => {
      let stored = createMockScript();
      let signalFirstUpdate!: () => void;
      let releaseFirstUpdate!: () => void;
      const firstUpdateStarted = new Promise<void>((resolve) => {
        signalFirstUpdate = resolve;
      });
      const firstUpdateRelease = new Promise<void>((resolve) => {
        releaseFirstUpdate = resolve;
      });
      let updateCount = 0;
      vi.mocked(mockScriptDAO.get).mockImplementation(async () => stored);
      vi.mocked(mockScriptDAO.update).mockImplementation(async (_uuid, next) => {
        updateCount += 1;
        if (updateCount === 1) {
          signalFirstUpdate();
          await firstUpdateRelease;
        }
        stored = { ...stored, ...next };
        return stored;
      });

      const onlyRun = scriptService.onlyRunOnUrl({ uuid: stored.uuid, matchPattern: "*://current.example/*" });
      await firstUpdateStarted;
      const reset = scriptService.resetMatch({ uuid: stored.uuid, match: ["*://edited.example/*"] });
      await Promise.resolve();
      await Promise.resolve();
      releaseFirstUpdate();
      await Promise.all([onlyRun, reset]);

      // popup 的 onlyRunOnUrl 与设置页的 resetMatch 并发读改写须串行：resetMatch 后写，其
      // match 覆盖生效，同时不覆盖 onlyRunOnUrl 写入的 include 覆盖
      expect(stored.selfMetadata).toEqual({ match: ["*://edited.example/*"], include: [] });
    });

    it("自定义匹配未覆盖当前站点时应把当前站点加入允许列表", async () => {
      const script = createMockScript({
        selfMetadata: { match: ["*://allowed.example/*"], exclude: ["*://current.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.allowUrl({
        uuid: script.uuid,
        matchPattern: "*://current.example/*",
        excludePattern: "*://current.example/*",
      });

      // 作者 @exclude（ads.script.com）并入用户覆盖，避免移除当前项时丢作者规则
      expect(savedSelfMetadata()).toEqual({
        match: ["*://allowed.example/*", "*://current.example/*"],
        exclude: ["*://ads.script.com/*"],
      });
    });

    it("因排除规则不生效时应移除当前站点排除而不创建匹配覆盖", async () => {
      const script = createMockScript({ selfMetadata: { exclude: ["*://current.example/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.allowUrl({
        uuid: script.uuid,
        matchPattern: "*://current.example/*",
        excludePattern: "*://current.example/*",
      });

      // 移除当前站点时并入作者 @exclude，避免用户覆盖整体替换丢作者规则
      expect(savedSelfMetadata()).toEqual({ exclude: ["*://ads.script.com/*"] });
    });

    it("只有匹配覆盖而没有排除覆盖时应保留作者排除", async () => {
      const script = createMockScript({
        metadata: { exclude: ["*://current.example/*"] },
        selfMetadata: { match: ["*://allowed.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.allowUrl({
        uuid: script.uuid,
        matchPattern: "*://current.example/*",
        excludePattern: "*://current.example/*",
      });

      expect(savedSelfMetadata()).toEqual({
        match: ["*://allowed.example/*", "*://current.example/*"],
      });
    });

    it("已有用户排除覆盖时 allowUrl 移除当前站点应保留作者与用户排除规则", async () => {
      const script = createMockScript({
        metadata: { exclude: ["*://author-blocked.example/*"] },
        selfMetadata: { exclude: ["*://current.example/*", "*://user-blocked.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.allowUrl({
        uuid: script.uuid,
        matchPattern: "*://current.example/*",
        excludePattern: "*://current.example/*",
      });

      // 用户覆盖整体替换作者规则，allowUrl 移除当前项时须并入作者 @exclude，避免丢作者规则
      expect(savedSelfMetadata()).toEqual({
        exclude: ["*://author-blocked.example/*", "*://user-blocked.example/*"],
      });
    });

    it("匹配中有当前站点的专属规则时应只移出匹配，不写入排除", async () => {
      const script = createMockScript({
        metadata: { match: ["*://current.example/*", "*://other.example/*"] },
        selfMetadata: { exclude: ["*://blocked.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      // 移出匹配后脚本已不在本站生效，无需再写排除，用户的排除列表保持原样
      expect(savedSelfMetadata()).toEqual({
        match: ["*://other.example/*"],
        exclude: ["*://blocked.example/*"],
      });
    });

    it("同一站点的多条路径匹配应一并移出", async () => {
      const script = createMockScript({
        metadata: { match: ["https://current.example/a*", "http://current.example/b*", "*://other.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      expect(savedSelfMetadata()).toEqual({ match: ["*://other.example/*"] });
    });

    it("移出的是最后一条匹配时应保留显式空匹配覆盖", async () => {
      const script = createMockScript({ metadata: { match: ["*://current.example/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      expect(savedSelfMetadata()).toEqual({ match: [] });
    });

    it("通配匹配移不掉当前站点时应回退为写入排除", async () => {
      const script = createMockScript({ metadata: { match: ["*://*/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      // 通配匹配删不掉单一站点，只有排除能真正关掉；同时不该创建匹配覆盖
      expect(savedSelfMetadata()).toEqual({ exclude: ["*://current.example/*"] });
    });

    it("不应移除通配子域匹配，改以排除关掉当前子域", async () => {
      const script = createMockScript({ metadata: { match: ["*://*.example.com/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      // 移除 *://*.example.com/* 会连兄弟子域一起关掉，超出「不在 www.example.com 执行」的范围
      await scriptService.excludeFromMatch({
        uuid: script.uuid,
        host: "www.example.com",
        url: "https://www.example.com/page",
      });

      expect(savedSelfMetadata()).toEqual({ exclude: ["*://www.example.com/*"] });
    });

    it("@include 仍命中当前站点时应在移出匹配后补写排除", async () => {
      const script = createMockScript({
        metadata: { match: ["*://current.example/*"], include: ["*://current.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      expect(savedSelfMetadata()).toEqual({
        match: [],
        exclude: ["*://current.example/*"],
      });
    });

    it("仅在当前站点执行后再关掉当前站点应清空匹配并撤销来源标记", async () => {
      const script = createMockScript({
        selfMetadata: {
          match: ["*://current.example/*"],
          include: [],
          [SELF_METADATA_ONLY_RUN_ON_URL]: ["*://current.example/*"],
        },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      expect(savedSelfMetadata()).toEqual({ match: [], include: [] });
    });

    it("写入排除时应同时保留作者与用户已有的排除规则", async () => {
      const script = createMockScript({
        metadata: { match: ["*://*/*"], exclude: ["*://author-blocked.example/*"] },
        selfMetadata: { exclude: ["*://user-blocked.example/*"] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      // 用户覆盖整体替换作者规则，因此写排除时须并入作者 @exclude，避免丢作者规则
      expect(savedSelfMetadata()).toEqual({
        exclude: ["*://author-blocked.example/*", "*://user-blocked.example/*", "*://current.example/*"],
      });
    });

    it("作者 @exclude-match 已排除当前网址时不应再写入排除", async () => {
      const script = createMockScript({ metadata: { match: ["*://*/*"], "exclude-match": ["*://current.example/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      expect(mockScriptDAO.update).not.toHaveBeenCalled();
    });

    it("当前站点本就不在匹配范围内时不应写入任何覆盖", async () => {
      const script = createMockScript({ metadata: { match: ["*://other.example/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.excludeFromMatch({ uuid: script.uuid, host, url });

      expect(mockScriptDAO.update).not.toHaveBeenCalled();
    });
  });

  describe("resetMatch / resetExclude - 编辑器匹配列表", () => {
    it("传入 undefined(重置)应删除用户覆盖", async () => {
      const script = createMockScript({ selfMetadata: { match: ["*://user.com/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetMatch({ uuid: script.uuid, match: undefined });

      expect(savedSelfMetadata()).toBeUndefined();
    });

    it("传入空数组(删除最后一项)应保存空覆盖", async () => {
      const script = createMockScript({ selfMetadata: { match: ["*://user.com/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetMatch({ uuid: script.uuid, match: [] });

      expect(savedSelfMetadata()).toEqual({ match: [] });
    });

    it("重置时应同时撤销 onlyRunOnUrl 写入的 include 覆盖，恢复作者 include", async () => {
      const script = createMockScript({
        metadata: { include: ["*://included.example/*"] },
        selfMetadata: {
          match: ["*://current.example/*"],
          include: [],
          [SELF_METADATA_ONLY_RUN_ON_URL]: ["*://current.example/*"],
        },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetMatch({ uuid: script.uuid, match: undefined });

      // match 与 include 覆盖是 onlyRunOnUrl 一并写入的 URL 范围单元，重置须一并撤销
      expect(savedSelfMetadata()).toBeUndefined();
    });

    it("重置 match 时应保留独立的 include 覆盖", async () => {
      const script = createMockScript({ selfMetadata: { include: ["*://user.example/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetMatch({ uuid: script.uuid, match: undefined });

      expect(savedSelfMetadata()).toEqual({ include: ["*://user.example/*"] });
    });

    it("传入空数组(删除最后一项)时应保留 include 覆盖", async () => {
      const script = createMockScript({
        selfMetadata: { match: ["*://current.example/*"], include: [] },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetMatch({ uuid: script.uuid, match: [] });

      expect(savedSelfMetadata()).toEqual({ match: [], include: [] });
    });

    it("resetExclude 传入 undefined(重置)应删除用户覆盖", async () => {
      const script = createMockScript({ selfMetadata: { exclude: ["*://user.com/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetExclude({ uuid: script.uuid, exclude: undefined });

      expect(savedSelfMetadata()).toBeUndefined();
    });

    it("resetExclude 传入空数组(删除最后一项)应保存空覆盖", async () => {
      const script = createMockScript({ selfMetadata: { exclude: ["*://user.com/*"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.resetExclude({ uuid: script.uuid, exclude: [] });

      expect(savedSelfMetadata()).toEqual({ exclude: [] });
    });
  });

  describe("updateMetadata - 标签与运行环境", () => {
    it("删除最后一个标签时应保存空覆盖，而不是回落脚本自带的 tag", async () => {
      const script = createMockScript({ selfMetadata: { tag: ["user-tag"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.updateMetadata({ uuid: script.uuid, key: "tag", value: [] });

      expect(savedSelfMetadata()).toEqual({ tag: [] });
    });

    it("传入 undefined 应删除用户覆盖(run-in 选择「默认」即跟随脚本)", async () => {
      const script = createMockScript({ selfMetadata: { "run-in": ["content-script"] } });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.updateMetadata({ uuid: script.uuid, key: "run-in", value: undefined });

      expect(savedSelfMetadata()).toBeUndefined();
    });

    it("通用 metadata 更新可保存 include 覆盖并清除 onlyRunOnUrl provenance", async () => {
      const script = createMockScript({
        selfMetadata: {
          match: ["*://current.example/*"],
          include: [],
          [SELF_METADATA_ONLY_RUN_ON_URL]: ["*://current.example/*"],
        },
      });
      vi.mocked(mockScriptDAO.get).mockResolvedValue(script);

      await scriptService.updateMetadata({ uuid: script.uuid, key: "include", value: ["*://user.example/*"] });

      expect(savedSelfMetadata()).toEqual({
        match: ["*://current.example/*"],
        include: ["*://user.example/*"],
      });
    });
  });
});

describe("ScriptService.batchUpdateListAction —— 更新动作的执行结果", () => {
  const userscript = (version: string) =>
    [
      "// ==UserScript==",
      "// @name        批量更新目标",
      "// @namespace   scriptcat-test",
      `// @version     ${version}`,
      "// ==/UserScript==",
      "console.log(1);",
    ].join("\n");

  /** 构造一条「有更新」的检查记录并写进 ScriptUpdateCheck 的内存缓存 */
  const primeCache = (service: ScriptService, entries: { uuid: string; newCode?: string }[]) => {
    const list = entries.map(({ uuid, newCode }) => ({
      uuid,
      checkUpdate: true as const,
      oldCode: userscript("1.0.0"),
      newCode: newCode as string,
      newMeta: { version: ["2.0.0"], connect: [] },
      script: makeScript({ uuid, name: "批量更新目标", namespace: "scriptcat-test" }),
      codeSimilarity: 0.9,
      sites: [],
      withNewConnect: false,
    }));
    service["scriptUpdateCheck"].setCacheFull({ checktime: Date.now(), list });
  };

  it("Service Worker 检查结果缓存丢失时应返回明确的失败原因而非静默 undefined", async () => {
    const { service } = buildService();

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.UPDATE,
      actionPayload: [{ uuid: "gone" }],
    });

    expect(res).toEqual({ ok: false, reason: "record_expired", items: [] });
  });

  it("安装成功时应逐条返回 success 并把该条目移出缓存", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "u-ok", name: "批量更新目标", namespace: "scriptcat-test" }));
    await codeDAO.save({ uuid: "u-ok", code: userscript("1.0.0") });
    primeCache(service, [{ uuid: "u-ok", newCode: userscript("2.0.0") }]);

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.UPDATE,
      actionPayload: [{ uuid: "u-ok" }],
    });

    expect(res).toEqual({ ok: true, items: [{ uuid: "u-ok", success: true }] });
    expect(service["scriptUpdateCheck"].cacheFull?.list?.some((e) => e.uuid === "u-ok")).toBe(false);
  });

  it("安装抛错时应把失败原因透传给调用方而不是吞掉", async () => {
    const { service, scriptDAO } = buildService();
    await scriptDAO.save(makeScript({ uuid: "u-bad", name: "批量更新目标", namespace: "scriptcat-test" }));
    primeCache(service, [{ uuid: "u-bad", newCode: userscript("2.0.0") }]);
    vi.spyOn(service, "installByCode").mockRejectedValue(new Error("下载新版本失败"));

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.UPDATE,
      actionPayload: [{ uuid: "u-bad" }],
    });

    expect(res).toEqual({ ok: true, items: [{ uuid: "u-bad", success: false, error: "下载新版本失败" }] });
    expect(service["scriptUpdateCheck"].cacheFull?.list?.some((e) => e.uuid === "u-bad")).toBe(true);
  });

  it("缓存仍在但请求的脚本记录已不存在时应视为缓存过期", async () => {
    const { service } = buildService();
    primeCache(service, [{ uuid: "cached", newCode: userscript("2.0.0") }]);

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.UPDATE,
      actionPayload: [{ uuid: "missing" }],
    });

    expect(res).toEqual({ ok: false, reason: "record_expired", items: [] });
  });

  it("当前脚本版本高于缓存版本时应拒绝更新而不发生降级", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    await scriptDAO.save(
      makeScript({
        uuid: "u-stale",
        name: "批量更新目标",
        namespace: "scriptcat-test",
        metadata: { name: ["批量更新目标"], namespace: ["scriptcat-test"], version: ["3.0.0"] },
      })
    );
    await codeDAO.save({ uuid: "u-stale", code: userscript("3.0.0") });
    service["scriptUpdateCheck"].setCacheFull({
      checktime: Date.now(),
      list: [
        {
          uuid: "u-stale",
          checkUpdate: true,
          oldCode: userscript("1.0.0"),
          newCode: userscript("2.0.0"),
          newMeta: { version: ["2.0.0"], connect: [] },
          script: makeScript({
            uuid: "u-stale",
            name: "批量更新目标",
            namespace: "scriptcat-test",
            metadata: { name: ["批量更新目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
          }),
          codeSimilarity: 0.9,
          sites: [],
          withNewConnect: false,
        },
      ],
    });

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.UPDATE,
      actionPayload: [{ uuid: "u-stale" }],
    });

    expect(res).toEqual({ ok: false, reason: "record_expired", items: [] });
    expect((await scriptDAO.get("u-stale"))?.metadata.version).toEqual(["3.0.0"]);
  });
});

describe("ScriptService._checkScriptUpdate —— 检查期间脚本被更新", () => {
  const userscript = (version: string) =>
    [
      "// ==UserScript==",
      "// @name        竞态目标",
      "// @namespace   scriptcat-test",
      `// @version     ${version}`,
      "// ==/UserScript==",
      "console.log(1);",
    ].join("\n");

  const URL = "https://example.test/race.user.js";

  /** 保存一个「可检查更新」的 v1.0.0 脚本 */
  const saveCheckable = async (service: ScriptService, scriptDAO: ScriptDAO) => {
    await scriptDAO.save(
      makeScript({
        uuid: "u-race",
        name: "竞态目标",
        namespace: "scriptcat-test",
        metadata: { name: ["竞态目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
        // downloadUrl 与 checkUpdateUrl 相同：检查结果里的 code 直接复用，不发第二次网络请求
        downloadUrl: URL,
        checkUpdateUrl: URL,
        checkUpdate: true,
      })
    );
    await service.scriptCodeDAO.save({ uuid: "u-race", code: userscript("1.0.0") });
  };

  const entryOf = (service: ScriptService) =>
    service["scriptUpdateCheck"].cacheFull?.list?.find((e) => e.uuid === "u-race");

  it("检查期间该脚本已装上新版本时,检查结束不应把它重新列为待更新", async () => {
    const { service, scriptDAO } = buildService();
    await saveCheckable(service, scriptDAO);
    // 检查是个耗时过程（每条 250~1600ms 的节流延迟）。用户在这段窗口里从更新页把这条更新装上了。
    vi.spyOn(service, "checkUpdatesAvailable").mockImplementation(async () => {
      await service.installByCode({ uuid: "u-race", code: userscript("2.0.0"), upsertBy: "user" });
      return [
        { updateAvailable: true as const, code: userscript("2.0.0"), codeUrl: URL, metadata: { version: ["2.0.0"] } },
      ];
    });

    await service.checkScriptUpdate({ checkType: "user" });

    expect(entryOf(service)?.checkUpdate).not.toBe(true);
  });

  it("检查期间该脚本未被改动时,仍应正常列为待更新", async () => {
    const { service, scriptDAO } = buildService();
    await saveCheckable(service, scriptDAO);
    vi.spyOn(service, "checkUpdatesAvailable").mockResolvedValue([
      { updateAvailable: true as const, code: userscript("2.0.0"), codeUrl: URL, metadata: { version: ["2.0.0"] } },
    ]);

    await service.checkScriptUpdate({ checkType: "user" });

    expect(entryOf(service)?.checkUpdate).toBe(true);
    expect(entryOf(service)?.newMeta?.version).toEqual(["2.0.0"]);
  });

  it("检查期间该脚本被删除时,检查结束不应把它留在记录里", async () => {
    const { service, scriptDAO } = buildService();
    await saveCheckable(service, scriptDAO);
    vi.spyOn(service, "checkUpdatesAvailable").mockImplementation(async () => {
      await scriptDAO.delete("u-race");
      return [
        { updateAvailable: true as const, code: userscript("2.0.0"), codeUrl: URL, metadata: { version: ["2.0.0"] } },
      ];
    });

    await service.checkScriptUpdate({ checkType: "user" });

    expect(entryOf(service)?.checkUpdate).not.toBe(true);
  });

  describe("下载期间的脚本变更", () => {
    beforeEach(async () => {
      await chrome.storage.local.clear();
    });
    afterEach(async () => {
      await chrome.storage.local.clear();
    });

    it("下载期间删除脚本及其代码时仍保留其他更新", async () => {
      const { service, scriptDAO, codeDAO } = buildService();
      await saveCheckable(service, scriptDAO);
      const script = await scriptDAO.get("u-race");
      if (!script) throw new Error("missing test script");
      await scriptDAO.save({ ...script, uuid: "u-stable", sort: 1 });
      await codeDAO.save({ uuid: "u-stable", code: userscript("1.0.0") });
      vi.spyOn(service, "checkUpdatesAvailable").mockImplementation(async () => {
        await scriptDAO.delete("u-race");
        await codeDAO.delete("u-race");
        const result = {
          updateAvailable: true as const,
          code: userscript("2.0.0"),
          codeUrl: URL,
          metadata: { version: ["2.0.0"] },
        };
        return [result, result];
      });

      await expect(service.checkScriptUpdate({ checkType: "user" })).resolves.toMatchObject({ ok: true });
      const entries = service["scriptUpdateCheck"].cacheFull?.list;
      expect(entries?.find((e) => e.uuid === "u-race")).toBeUndefined();
      expect(entries?.find((e) => e.uuid === "u-stable")?.checkUpdate).toBe(true);
    });

    it("检查期间移除本地权限时按当前脚本显示新增权限", async () => {
      const { service, scriptDAO, systemConfig } = buildService();
      systemConfig.setSilenceUpdateScript(false);
      await saveCheckable(service, scriptDAO);
      const metadata = { name: ["竞态目标"], namespace: ["scriptcat-test"], version: ["1.0.0"], connect: ["api.test"] };
      await scriptDAO.update("u-race", { metadata });
      const code = userscript("2.0.0").replace("// ==/UserScript==", "// @connect api.test\n// ==/UserScript==");
      vi.spyOn(service, "checkUpdatesAvailable").mockImplementation(async () => {
        const latest = await scriptDAO.get("u-race");
        if (!latest) throw new Error("missing test script");
        // 必须存新对象：未启用缓存时 update 会原地改掉检查开始时的快照，测不出「检查期间变更」
        await scriptDAO.save({ ...latest, metadata: { ...metadata, connect: [] }, ignoreVersion: "1.5.0" });
        return [
          {
            updateAvailable: true as const,
            code,
            codeUrl: URL,
            metadata: { version: ["2.0.0"], connect: ["api.test"] },
          },
        ];
      });

      await expect(service.checkScriptUpdate({ checkType: "user" })).resolves.toMatchObject({ ok: true });
      expect(entryOf(service)).toMatchObject({ withNewConnect: true, script: { ignoreVersion: "1.5.0" } });
    });
  });

  it("部分脚本在检查期间变更时,无脚本的退化记录也不应导致缓存排序崩溃", async () => {
    const { service, scriptDAO } = buildService();
    const stableUrl = "https://example.test/stable.user.js";
    await scriptDAO.save(
      makeScript({
        uuid: "u-changed",
        name: "变更目标",
        namespace: "scriptcat-test",
        sort: 0,
        metadata: { name: ["变更目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
        downloadUrl: URL,
        checkUpdateUrl: URL,
        checkUpdate: true,
      })
    );
    await scriptDAO.save(
      makeScript({
        uuid: "u-stable",
        name: "稳定目标",
        namespace: "scriptcat-test",
        sort: 1,
        metadata: { name: ["稳定目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
        downloadUrl: stableUrl,
        checkUpdateUrl: stableUrl,
        checkUpdate: true,
      })
    );
    await service.scriptCodeDAO.save({ uuid: "u-changed", code: userscript("1.0.0") });
    await service.scriptCodeDAO.save({ uuid: "u-stable", code: userscript("1.0.0") });
    vi.spyOn(service, "checkUpdatesAvailable").mockImplementation(async () => {
      await service.installByCode({ uuid: "u-changed", code: userscript("2.0.0"), upsertBy: "user" });
      return [
        { updateAvailable: true as const, code: userscript("2.0.0"), codeUrl: URL, metadata: { version: ["2.0.0"] } },
        {
          updateAvailable: true as const,
          code: userscript("2.0.0"),
          codeUrl: stableUrl,
          metadata: { version: ["2.0.0"] },
        },
      ];
    });

    await expect(service.checkScriptUpdate({ checkType: "user" })).resolves.toMatchObject({ ok: true });
    expect(service["scriptUpdateCheck"].cacheFull?.list?.find((e) => e.uuid === "u-changed")?.checkUpdate).toBe(false);
    expect(service["scriptUpdateCheck"].cacheFull?.list?.find((e) => e.uuid === "u-stable")?.checkUpdate).toBe(true);
  });
});

describe("ScriptService._checkScriptUpdate —— 同一版本的新代码只下载一次", () => {
  const DOWNLOAD_URL = "https://example.test/once.user.js";
  const META_URL = "https://example.test/once.meta.js";

  const userscript = (version: string, body = "console.log(1);") =>
    [
      "// ==UserScript==",
      "// @name        只下载一次",
      "// @namespace   scriptcat-test",
      `// @version     ${version}`,
      "// ==/UserScript==",
      body,
    ].join("\n");

  const updateTo = (version: string, extra: Record<string, string[]> = {}) => ({
    updateAvailable: true as const,
    code: "",
    codeUrl: META_URL,
    metadata: { name: ["只下载一次"], namespace: ["scriptcat-test"], version: [version], ...extra },
  });

  type CheckResults = Awaited<ReturnType<ScriptService["checkUpdatesAvailable"]>>;

  /** 每轮都用新的 ScriptService：内存里的检查结果随 Service Worker 回收而消失，跨轮复用只能靠落盘的代码 */
  const check = async (result: CheckResults[number], checkType: "system" | "user" = "system") => {
    const { service } = buildService();
    vi.spyOn(service, "checkUpdatesAvailable").mockResolvedValue([result]);
    await expect(service.checkScriptUpdate({ checkType })).resolves.toMatchObject({ ok: true });
    return service["scriptUpdateCheck"].cacheFull?.list?.find((e) => e.uuid === "u-once");
  };

  beforeEach(async () => {
    await chrome.storage.local.clear();
    await chrome.storage.sync.clear();
    h.fetchScriptBody.mockReset();
    const { scriptDAO, codeDAO } = buildService();
    await scriptDAO.save(
      makeScript({
        uuid: "u-once",
        name: "只下载一次",
        namespace: "scriptcat-test",
        metadata: { name: ["只下载一次"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
        downloadUrl: DOWNLOAD_URL,
        checkUpdateUrl: META_URL,
        checkUpdate: true,
      })
    );
    await codeDAO.save({ uuid: "u-once", code: userscript("1.0.0") });
  });

  it("用户一直没有更新时,后续检查应复用已下载的新代码", async () => {
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));

    const first = await check(updateTo("2.0.0"));
    const second = await check(updateTo("2.0.0"));

    expect(h.fetchScriptBody.mock.calls).toEqual([[DOWNLOAD_URL]]);
    expect(second?.newCode).toBe(userscript("2.0.0"));
    expect(second?.codeSimilarity).toBe(first?.codeSimilarity);
  });

  it("用户已忽略该版本时,后续检查也不应重复下载", async () => {
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));
    await buildService().scriptDAO.update("u-once", { ignoreVersion: "2.0.0" });

    await check(updateTo("2.0.0"));
    const second = await check(updateTo("2.0.0"));

    expect(h.fetchScriptBody).toHaveBeenCalledTimes(1);
    expect(second?.newCode).toBe(userscript("2.0.0"));
  });

  it("作者又发布了新版本时,应下载新版本的代码", async () => {
    h.fetchScriptBody.mockResolvedValueOnce(userscript("2.0.0")).mockResolvedValueOnce(userscript("3.0.0"));

    await check(updateTo("2.0.0"));
    const second = await check(updateTo("3.0.0"));

    expect(h.fetchScriptBody).toHaveBeenCalledTimes(2);
    expect(second?.newCode).toBe(userscript("3.0.0"));
  });

  it("版本号没变但元数据变了时,应重新下载以免展示的 @connect 与代码不符", async () => {
    h.fetchScriptBody
      .mockResolvedValueOnce(userscript("2.0.0", "old();"))
      .mockResolvedValueOnce(userscript("2.0.0", "fixed();"));

    await check(updateTo("2.0.0"));
    const second = await check(updateTo("2.0.0", { connect: ["api.example.test"] }));

    expect(h.fetchScriptBody).toHaveBeenCalledTimes(2);
    expect(second?.newCode).toBe(userscript("2.0.0", "fixed();"));
  });

  it("用户手动检查时应重新下载,拿到作者未改版本号就重新发布的代码,之后的后台检查沿用新的这份", async () => {
    h.fetchScriptBody
      .mockResolvedValueOnce(userscript("2.0.0", "old();"))
      .mockResolvedValueOnce(userscript("2.0.0", "fixed();"));

    await check(updateTo("2.0.0"));
    const manual = await check(updateTo("2.0.0"), "user");
    const background = await check(updateTo("2.0.0"));

    expect(manual?.newCode).toBe(userscript("2.0.0", "fixed();"));
    expect(background?.newCode).toBe(userscript("2.0.0", "fixed();"));
    expect(h.fetchScriptBody).toHaveBeenCalledTimes(2);
  });

  it("下载地址变了时,不应复用旧地址下载的代码", async () => {
    const movedUrl = "https://mirror.example.test/once.user.js";
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));

    await check(updateTo("2.0.0"));
    await buildService().scriptDAO.update("u-once", { downloadUrl: movedUrl });
    await check(updateTo("2.0.0"));

    expect(h.fetchScriptBody.mock.calls).toEqual([[DOWNLOAD_URL], [movedUrl]]);
  });

  it("下载失败时不应留下记录,下一轮应重新下载", async () => {
    h.fetchScriptBody.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(userscript("2.0.0"));

    expect(await check(updateTo("2.0.0"))).toBeUndefined();
    const second = await check(updateTo("2.0.0"));

    expect(h.fetchScriptBody).toHaveBeenCalledTimes(2);
    expect(second?.newCode).toBe(userscript("2.0.0"));
  });

  it.each([
    ["下载地址仍返回旧版本", userscript("1.5.0")],
    ["返回的不是脚本", "Service Unavailable"],
  ])("%s时不应当作新版本保存,下一轮应重新下载", async (_name, wrongBody) => {
    h.fetchScriptBody.mockResolvedValueOnce(wrongBody).mockResolvedValueOnce(userscript("2.0.0"));

    expect(await check(updateTo("2.0.0"))).toBeUndefined();
    const second = await check(updateTo("2.0.0"));

    expect(h.fetchScriptBody).toHaveBeenCalledTimes(2);
    expect(second?.newCode).toBe(userscript("2.0.0"));
  });

  it("某一轮检查失败时应保留已下载的代码", async () => {
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));

    await check(updateTo("2.0.0"));
    await check({ failure: { kind: "network", message: "offline" } });
    await check(updateTo("2.0.0"));

    expect(h.fetchScriptBody).toHaveBeenCalledTimes(1);
  });

  it("脚本已无待更新时应清掉保存的代码", async () => {
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));

    await check(updateTo("2.0.0"));
    expect(await new PendingUpdateCodeDAO().uuids()).toEqual(["u-once"]);
    await check(false);

    expect(await new PendingUpdateCodeDAO().uuids()).toEqual([]);
  });

  it("本地存储不可用时,检查仍应列出更新并带上刚下载的代码", async () => {
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));
    vi.mocked(navigator.storage.getDirectory).mockRejectedValue(new DOMException("denied", "SecurityError"));

    const entry = await check(updateTo("2.0.0"));

    expect(entry?.checkUpdate).toBe(true);
    expect(entry?.newCode).toBe(userscript("2.0.0"));
  });
});

describe("ScriptService.installScript —— 批量更新缓存对账 (#1777)", () => {
  const userscript = (version: string, connect: string[] = [], body = "console.log(1);") =>
    [
      "// ==UserScript==",
      "// @name        对账目标",
      "// @namespace   scriptcat-test",
      `// @version     ${version}`,
      ...connect.map((c) => `// @connect     ${c}`),
      "// ==/UserScript==",
      body,
    ].join("\n");

  const setup = async (cachedNewVersion = "3.0.0") => {
    const { service, scriptDAO, codeDAO } = buildService();
    const local = makeScript({
      uuid: "u-rec",
      name: "对账目标",
      namespace: "scriptcat-test",
      metadata: { name: ["对账目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
    });
    await scriptDAO.save(local);
    await codeDAO.save({ uuid: "u-rec", code: userscript("1.0.0") });
    const newCode = userscript(cachedNewVersion, ["api.example.com"], "console.log('new');");
    service["scriptUpdateCheck"].setCacheFull({
      checktime: 123,
      list: [
        {
          uuid: "u-rec",
          checkUpdate: true,
          oldCode: userscript("1.0.0"),
          newCode,
          newMeta: { version: [cachedNewVersion], connect: ["api.example.com"] },
          script: local,
          codeSimilarity: 0.1,
          sites: ["example.com"],
          withNewConnect: true,
        },
      ],
    });
    return { service, newCode };
  };

  const install = (service: ScriptService, code: string) =>
    service.installByCode({ uuid: "u-rec", code, upsertBy: "user" });
  const entryOf = (service: ScriptService) =>
    service["scriptUpdateCheck"].cacheFull?.list?.find((e) => e.uuid === "u-rec");

  it("从其他入口装上了缓存里的目标版本后,过期的待更新记录应被移除", async () => {
    const { service, newCode } = await setup("2.0.0");

    await install(service, newCode);

    expect(entryOf(service)).toBeUndefined();
  });

  it("本地版本超过缓存目标版本时也应移除记录", async () => {
    const { service } = await setup("2.0.0");

    await install(service, userscript("2.5.0"));

    expect(entryOf(service)).toBeUndefined();
  });

  it("本地改到仍低于缓存目标的版本时应按新本地状态刷新记录且不改检查时间", async () => {
    const { service, newCode } = await setup("3.0.0");
    const edited = userscript("2.0.0", ["api.example.com"], "console.log('new');");

    await install(service, edited);

    const entry = entryOf(service);
    expect(entry?.checkUpdate).toBe(true);
    expect(entry?.oldCode).toBe(edited);
    expect(entry?.newCode).toBe(newCode);
    expect(entry?.script?.metadata.version).toEqual(["2.0.0"]);
    // 本地已有该 @connect,不再算新增 connect;代码几乎一致,相似度应明显升高
    expect(entry?.withNewConnect).toBe(false);
    expect(entry?.codeSimilarity).toBeGreaterThan(0.5);
    expect(service["scriptUpdateCheck"].cacheFull?.checktime).toBe(123);
  });

  it("只改代码不改版本号时也应用新代码重算相似度", async () => {
    const { service } = await setup("3.0.0");
    const edited = userscript("1.0.0", [], "console.log('new');");

    await install(service, edited);

    expect(entryOf(service)?.oldCode).toBe(edited);
    expect(entryOf(service)?.codeSimilarity).toBeGreaterThan(0.1);
  });

  it("缓存里没有该脚本时安装不应改动缓存", async () => {
    const { service } = await setup("3.0.0");
    const before = service["scriptUpdateCheck"].cacheFull;

    await service.installByCode({
      uuid: "u-other",
      code: userscript("1.0.0").replace("对账目标", "无关脚本"),
      upsertBy: "user",
    });

    expect(service["scriptUpdateCheck"].cacheFull).toBe(before);
    expect(entryOf(service)?.codeSimilarity).toBe(0.1);
  });

  it("对账目标条目时不应改动缓存里的其它脚本条目", async () => {
    const { service, newCode } = await setup("2.0.0");
    const otherScript = makeScript({
      uuid: "u-keep",
      name: "其他脚本",
      namespace: "scriptcat-test",
      metadata: { name: ["其他脚本"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
    });
    const otherEntry = {
      uuid: "u-keep",
      checkUpdate: true as const,
      oldCode: userscript("1.0.0"),
      newCode: userscript("2.0.0"),
      newMeta: { version: ["2.0.0"], connect: [] },
      script: otherScript,
      codeSimilarity: 0.42,
      sites: ["other.example.com"],
      withNewConnect: false,
    };
    const existing = service["scriptUpdateCheck"].cacheFull!;
    service["scriptUpdateCheck"].setCacheFull({
      ...existing,
      list: [...existing.list!, otherEntry],
    });

    await install(service, newCode);

    expect(entryOf(service)).toBeUndefined();
    expect(service["scriptUpdateCheck"].cacheFull?.list?.find((e) => e.uuid === "u-keep")).toBe(otherEntry);
  });

  it("缓存条目为 checkUpdate:false 时安装不应改动缓存或广播刷新", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    const local = makeScript({
      uuid: "u-rec",
      name: "对账目标",
      namespace: "scriptcat-test",
      metadata: { name: ["对账目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
    });
    await scriptDAO.save(local);
    await codeDAO.save({ uuid: "u-rec", code: userscript("1.0.0") });
    service["scriptUpdateCheck"].setCacheFull({
      checktime: 123,
      list: [{ uuid: "u-rec", checkUpdate: false }],
    });
    const before = service["scriptUpdateCheck"].cacheFull;
    const announceSpy = vi.spyOn(service["scriptUpdateCheck"], "announceMessage");

    await install(service, userscript("2.0.0"));

    expect(service["scriptUpdateCheck"].cacheFull).toBe(before);
    expect(announceSpy).not.toHaveBeenCalled();
  });

  it("本地移除缓存目标所需的 @connect 后 withNewConnect 应由 false 翻为 true", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    const local = makeScript({
      uuid: "u-rec",
      name: "对账目标",
      namespace: "scriptcat-test",
      metadata: {
        name: ["对账目标"],
        namespace: ["scriptcat-test"],
        version: ["1.0.0"],
        connect: ["api.example.com"],
      },
    });
    await scriptDAO.save(local);
    await codeDAO.save({ uuid: "u-rec", code: userscript("1.0.0", ["api.example.com"]) });
    service["scriptUpdateCheck"].setCacheFull({
      checktime: 123,
      list: [
        {
          uuid: "u-rec",
          checkUpdate: true,
          oldCode: userscript("1.0.0", ["api.example.com"]),
          newCode: userscript("3.0.0", ["api.example.com"], "console.log('new');"),
          newMeta: { version: ["3.0.0"], connect: ["api.example.com"] },
          script: local,
          codeSimilarity: 0.9,
          sites: ["example.com"],
          withNewConnect: false,
        },
      ],
    });

    await install(service, userscript("2.0.0", [], "console.log('new');"));

    expect(entryOf(service)?.withNewConnect).toBe(true);
  });

  it("缓存条目的 newMeta 缺少 version 字段时不应抛错并按 0.0 对账", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    const local = makeScript({
      uuid: "u-rec",
      name: "对账目标",
      namespace: "scriptcat-test",
      metadata: { name: ["对账目标"], namespace: ["scriptcat-test"], version: ["0.0-alpha"] },
    });
    await scriptDAO.save(local);
    await codeDAO.save({ uuid: "u-rec", code: userscript("0.0-alpha") });
    // _checkScriptUpdate 写入的是 { ...result.metadata }，远端无 @version 时 newMeta.version 为 undefined
    service["scriptUpdateCheck"].setCacheFull({
      checktime: 123,
      list: [
        {
          uuid: "u-rec",
          checkUpdate: true,
          oldCode: userscript("0.0-alpha"),
          newCode: "// ==UserScript==\n// @name 对账目标\n// ==/UserScript==\nconsole.log('new');",
          newMeta: {},
          script: local,
          codeSimilarity: 0.5,
          sites: [],
          withNewConnect: false,
        },
      ],
    });

    await expect(install(service, userscript("0.0.1"))).resolves.toBeDefined();
    expect(entryOf(service)).toBeUndefined();
  });

  it("对账内部抛错时不应把已写库成功的安装报成失败", async () => {
    const { service, newCode } = await setup("2.0.0");
    vi.spyOn(service["scriptUpdateCheck"], "reconcileInstalledScript").mockImplementation(() => {
      throw new Error("reconcile boom");
    });

    await expect(install(service, newCode)).resolves.toBeDefined();
  });

  it("批量更新路径执行多条安装时只应在整批结束后刷新并广播一次缓存", async () => {
    const { service, scriptDAO, codeDAO } = buildService();
    for (const uuid of ["u-1", "u-2"]) {
      const name = `批量目标-${uuid}`;
      await scriptDAO.save(
        makeScript({
          uuid,
          name,
          namespace: "scriptcat-test",
          metadata: { name: [name], namespace: ["scriptcat-test"], version: ["1.0.0"] },
        })
      );
      await codeDAO.save({ uuid, code: userscript("1.0.0").replace("对账目标", name) });
    }
    service["scriptUpdateCheck"].setCacheFull({
      checktime: 123,
      list: ["u-1", "u-2"].map((uuid) => {
        const name = `批量目标-${uuid}`;
        return {
          uuid,
          checkUpdate: true as const,
          oldCode: userscript("1.0.0").replace("对账目标", name),
          newCode: userscript("2.0.0").replace("对账目标", name),
          newMeta: { version: ["2.0.0"], connect: [] },
          script: makeScript({
            uuid,
            name,
            namespace: "scriptcat-test",
            metadata: { name: [name], namespace: ["scriptcat-test"], version: ["1.0.0"] },
          }),
          codeSimilarity: 0.9,
          sites: [],
          withNewConnect: false,
        };
      }),
    });
    const setCacheSpy = vi.spyOn(service["scriptUpdateCheck"], "setCacheFull");
    const announceSpy = vi.spyOn(service["scriptUpdateCheck"], "announceMessage");

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.UPDATE,
      actionPayload: [{ uuid: "u-1" }, { uuid: "u-2" }],
    });

    expect(res).toEqual({
      ok: true,
      items: [
        { uuid: "u-1", success: true },
        { uuid: "u-2", success: true },
      ],
    });
    expect(service["scriptUpdateCheck"].cacheFull?.list).toEqual([]);
    expect(setCacheSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith({ refreshRecord: true });
  });
});

describe("ScriptService.openUpdatePageByUUID —— 打开单条更新详情", () => {
  const URL = "https://example.test/open.user.js";
  const userscript = (version: string) =>
    [
      "// ==UserScript==",
      "// @name        更新详情目标",
      "// @namespace   scriptcat-test",
      `// @version     ${version}`,
      "// ==/UserScript==",
      "console.log(1);",
    ].join("\n");

  const saveTarget = async (service: ScriptService, scriptDAO: ScriptDAO) => {
    await scriptDAO.save(
      makeScript({
        uuid: "u-open",
        name: "更新详情目标",
        namespace: "scriptcat-test",
        metadata: { name: ["更新详情目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
        downloadUrl: URL,
        checkUpdateUrl: URL,
        checkUpdate: true,
      })
    );
    await service.scriptCodeDAO.save({ uuid: "u-open", code: userscript("1.0.0") });
  };

  const primeCache = (service: ScriptService, newCode: string) =>
    service["scriptUpdateCheck"].setCacheFull({
      checktime: Date.now(),
      list: [
        {
          uuid: "u-open",
          checkUpdate: true,
          oldCode: userscript("1.0.0"),
          newCode,
          newMeta: { version: ["2.0.0"], connect: [] },
          script: makeScript({ uuid: "u-open", name: "更新详情目标", namespace: "scriptcat-test" }),
          codeSimilarity: 0.9,
          sites: [],
          withNewConnect: false,
        },
      ],
    });

  beforeEach(() => {
    h.fetchScriptBody.mockReset();
    h.openInCurrentTab.mockReset().mockResolvedValue({ id: 1 });
  });

  it("检查记录里已带新版代码时直接打开安装页,不再重新拉取脚本", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(service, scriptDAO);
    primeCache(service, userscript("2.0.0"));

    await expect(service.openUpdatePageByUUID("u-open")).resolves.toBe("opened");

    expect(h.fetchScriptBody).not.toHaveBeenCalled();
    expect(h.openInCurrentTab).toHaveBeenCalledWith("/src/install.html?uuid=u-open");
  });

  it("检查记录已失效时回退到网络拉取并照常打开安装页", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(service, scriptDAO);
    h.fetchScriptBody.mockResolvedValue(userscript("2.0.0"));

    await expect(service.openUpdatePageByUUID("u-open")).resolves.toBe("opened");

    expect(h.fetchScriptBody).toHaveBeenCalledWith(URL);
    expect(h.openInCurrentTab).toHaveBeenCalledWith("/src/install.html?uuid=u-open");
  });

  it("拉取失败时回报 failed,让更新页能给出失败反馈而不是一直转圈", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(service, scriptDAO);
    h.fetchScriptBody.mockRejectedValue(new Error("network error"));

    await expect(service.openUpdatePageByUUID("u-open")).resolves.toBe("failed");

    expect(h.openInCurrentTab).not.toHaveBeenCalled();
  });

  it("脚本已不存在时回报 failed 而不是静默无反应", async () => {
    const { service } = buildService();

    await expect(service.openUpdatePageByUUID("missing")).resolves.toBe("failed");

    expect(h.openInCurrentTab).not.toHaveBeenCalled();
  });

  it("命中静默更新时回报 silent:不开安装页,由调用方补一条反馈", async () => {
    const { service, scriptDAO, systemConfig } = buildService();
    await saveTarget(service, scriptDAO);
    systemConfig.setSilenceUpdateScript(true);
    primeCache(service, userscript("2.0.0"));

    await expect(service.openUpdatePageByUUID("u-open")).resolves.toBe("silent");

    // 静默更新是真的装了,只是页面上什么都不会发生
    expect(h.openInCurrentTab).not.toHaveBeenCalled();
    expect((await scriptDAO.get("u-open"))?.metadata.version?.[0]).toBe("2.0.0");
  });
});

describe("ScriptService.openBatchUpdatePage —— 批量更新页全局唯一 (#1878)", () => {
  const originalChrome = globalThis.chrome;
  let tabs: chrome.tabs.Tab[];
  const activate = vi.fn(async (_id: number, _props: chrome.tabs.UpdateProperties) => ({}));

  beforeEach(() => {
    tabs = [];
    activate.mockClear();
    h.openInCurrentTab.mockReset();
    h.openInCurrentTab.mockImplementation(async (url: string) => {
      // 真实浏览器里标签页要过一会儿才建好，期间 tabs.query 查不到它
      await new Promise((resolve) => setTimeout(resolve, 0));
      const tab = { id: tabs.length + 1, windowId: 1, url } as chrome.tabs.Tab;
      tabs.push(tab);
      return tab;
    });
    vi.stubGlobal("chrome", {
      ...originalChrome,
      tabs: { ...originalChrome.tabs, query: async () => [...tabs], update: activate },
      windows: { update: vi.fn(async () => ({})) },
    });
  });

  afterEach(() => {
    vi.stubGlobal("chrome", originalChrome);
    h.openInCurrentTab.mockReset();
  });

  it("多个网站同时触发时只打开一个更新页", async () => {
    const { service } = buildService();

    await Promise.all(
      ["a.com", "b.com", "c.com"].map((site) => service.openBatchUpdatePage({ q: `site=${site}`, dontCheckNow: true }))
    );

    expect(tabs.map((tab) => tab.url)).toEqual([chrome.runtime.getURL("/src/batchupdate.html?site=a.com")]);
  });

  it("更新页关闭后再次触发应重新打开", async () => {
    const { service } = buildService();
    await service.openBatchUpdatePage({ q: "", dontCheckNow: true });
    tabs = [];

    await service.openBatchUpdatePage({ q: "", dontCheckNow: true });

    expect(tabs).toHaveLength(1);
  });

  it("打开失败后再次触发应重试", async () => {
    const { service } = buildService();
    h.openInCurrentTab.mockRejectedValueOnce(new Error("tabs.create failed"));
    await expect(service.openBatchUpdatePage({ q: "", dontCheckNow: true })).rejects.toThrow("tabs.create failed");

    await service.openBatchUpdatePage({ q: "", dontCheckNow: true });

    expect(tabs).toHaveLength(1);
  });

  it("与自动弹出同时发生的手动检查仍应执行检查", async () => {
    const { service } = buildService();
    const check = vi.spyOn(service, "checkScriptUpdate").mockResolvedValue({ ok: false });

    await Promise.all([
      service.openBatchUpdatePage({ q: "site=a.com", dontCheckNow: true }),
      service.openBatchUpdatePage({ q: "", dontCheckNow: false }),
    ]);

    expect(tabs).toHaveLength(1);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("ScriptService.batchUpdateListAction —— 忽略更新", () => {
  const saveIgnoreTarget = (scriptDAO: ScriptDAO) =>
    scriptDAO.save(
      makeScript({
        uuid: "u-ignore",
        name: "忽略目标",
        namespace: "scriptcat-test",
        metadata: { name: ["忽略目标"], namespace: ["scriptcat-test"], version: ["1.0.0"] },
      })
    );

  it("逐条回报忽略结果,页面据此收起该行", async () => {
    const { service, scriptDAO } = buildService();
    await saveIgnoreTarget(scriptDAO);

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.IGNORE,
      actionPayload: [{ uuid: "u-ignore", ignoreVersion: "2.0.0" }],
    });

    expect(res).toEqual({ ok: true, items: [{ uuid: "u-ignore", success: true }] });
    expect((await scriptDAO.get("u-ignore"))?.ignoreVersion).toBe("2.0.0");
  });

  it("检查缓存已随 Service Worker 回收时,忽略照样生效并照常回报", async () => {
    const { service, scriptDAO } = buildService();
    await saveIgnoreTarget(scriptDAO);
    // 忽略写的是脚本自身的 ignoreVersion,与检查缓存无关
    expect(service["scriptUpdateCheck"].cacheFull).toBeFalsy();

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.IGNORE,
      actionPayload: [{ uuid: "u-ignore", ignoreVersion: "2.0.0" }],
    });

    expect(res).toEqual({ ok: true, items: [{ uuid: "u-ignore", success: true }] });
    expect((await scriptDAO.get("u-ignore"))?.ignoreVersion).toBe("2.0.0");
  });

  it("脚本已不存在时该条回报失败,而不是静默当作成功", async () => {
    const { service } = buildService();

    const res = await service.batchUpdateListAction({
      actionCode: BatchUpdateListActionCode.IGNORE,
      actionPayload: [{ uuid: "missing", ignoreVersion: "2.0.0" }],
    });

    expect(res?.ok).toBe(true);
    expect(res?.items[0]).toMatchObject({ uuid: "missing", success: false });
  });
});

describe("ScriptService 检查更新 —— 推算的 meta.js 不可用时回退 (#1840)", () => {
  // 未声明 @updateURL/@downloadURL 的脚本：检查地址由安装地址的 user.js 推算成 meta.js，
  // GitHub raw、镜像站等托管方并不提供 meta.js
  const USER_URL = "https://example.test/gh-pages/main.user.js";
  const META_URL = "https://example.test/gh-pages/main.meta.js";
  const userscript = (version: string) =>
    [
      "// ==UserScript==",
      "// @name        回退目标",
      "// @namespace   scriptcat-test",
      `// @version     ${version}`,
      "// ==/UserScript==",
      "console.log(1);",
    ].join("\n");

  const saveTarget = (scriptDAO: ScriptDAO, overrides: Partial<Script> = {}, uuid = "u-fallback") =>
    scriptDAO.save(
      makeScript({
        uuid,
        name: "回退目标",
        namespace: "scriptcat-test",
        metadata: { name: ["回退目标"], namespace: ["scriptcat-test"], version: ["1.9.4.4-2026-11-01"] },
        origin: USER_URL,
        downloadUrl: USER_URL,
        checkUpdateUrl: META_URL,
        checkUpdate: true,
        ...overrides,
      })
    );

  const metaNotFound = (code: string) => async (url: string) => {
    if (url === META_URL) throw new Error("fetch script info failed");
    if (url === USER_URL) return code;
    throw new Error(`unexpected url ${url}`);
  };

  beforeEach(() => {
    h.fetchScriptBody.mockReset();
  });

  const minimalMeta = "// ==UserScript==\n// @version    2.0\n// @name    回退目标\n// ==/UserScript==";

  it("OpenUserJS 的独立检查地址只返回 @version 和 @name 时也能发现更新 (#1945)", async () => {
    const { service, scriptDAO } = buildService();
    const checkUpdateUrl = "https://openuserjs.org/meta/example/test.meta.js";
    await saveTarget(scriptDAO, { checkUpdateUrl });
    h.fetchScriptBody.mockResolvedValue(minimalMeta);

    await expect(service.checkUpdateAvailable("u-fallback")).resolves.toMatchObject({ uuid: "u-fallback" });
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([checkUpdateUrl]);
  });

  it("meta.js 请求失败时改用安装地址检查，仅日期后缀变化也判定为有更新", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(scriptDAO);
    h.fetchScriptBody.mockImplementation(metaNotFound(userscript("1.9.4.4-2026-11-08")));

    await expect(service.checkUpdateAvailable("u-fallback")).resolves.toMatchObject({ uuid: "u-fallback" });
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([META_URL, USER_URL]);
  });

  it("回退拉到的版本未变化时判定为已是最新", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(scriptDAO);
    h.fetchScriptBody.mockImplementation(metaNotFound(userscript("1.9.4.4-2026-11-01")));

    await expect(service.checkUpdateAvailable("u-fallback")).resolves.toBe(false);
  });

  it("meta.js 可用时不再请求安装地址", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(scriptDAO);
    h.fetchScriptBody.mockResolvedValue(userscript("1.9.4.4-2026-11-08"));

    await expect(service.checkUpdateAvailable("u-fallback")).resolves.toMatchObject({ uuid: "u-fallback" });
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([META_URL]);
  });

  it("推算地址与安装地址都失败时如实报告检查失败，而不是已是最新", async () => {
    const { service, scriptDAO } = buildService();
    await saveTarget(scriptDAO);
    h.fetchScriptBody.mockRejectedValue(new Error("fetch script info failed"));

    await expect(service.checkUpdateAvailable("u-fallback")).rejects.toThrow("fetch script info failed");
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([META_URL, USER_URL]);
  });

  it("作者显式声明的检查地址失败时不回退，直接报告失败", async () => {
    const { service, scriptDAO } = buildService();
    const explicitUpdateUrl = "https://updates.example.test/script.meta.js";
    await saveTarget(scriptDAO, { checkUpdateUrl: explicitUpdateUrl });
    h.fetchScriptBody.mockRejectedValue(new Error("fetch script info failed"));

    await expect(service.checkUpdateAvailable("u-fallback")).rejects.toThrow("fetch script info failed");
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([explicitUpdateUrl]);
  });

  const noVersionMeta = userscript("2.0").replace(/.*@version.*\n/, "");

  it.each([
    ["只有 @name", "// ==UserScript==\n// @name 回退目标\n// ==/UserScript=="],
    ["字段齐全但没有 @version", noVersionMeta.replace("// ==/", "// @description 说明\n// ==/")],
  ])("推算的 meta.js %s时改用安装地址检查", async (_label, meta) => {
    const { service, scriptDAO } = buildService();
    await saveTarget(scriptDAO);
    h.fetchScriptBody.mockImplementation(async (url: string) => (url === META_URL ? meta : userscript("2.0")));

    await expect(service.checkUpdateAvailable("u-fallback")).resolves.toMatchObject({ uuid: "u-fallback" });
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([META_URL, USER_URL]);
  });

  it("作者显式声明的检查地址没有 @version 时不回退，判定为已是最新", async () => {
    const { service, scriptDAO } = buildService();
    const explicitUpdateUrl = "https://updates.example.test/script.meta.js";
    await saveTarget(scriptDAO, { checkUpdateUrl: explicitUpdateUrl });
    h.fetchScriptBody.mockResolvedValue(noVersionMeta);

    await expect(service.checkUpdateAvailable("u-fallback")).resolves.toBe(false);
    expect(h.fetchScriptBody.mock.calls.map(([url]) => url)).toEqual([explicitUpdateUrl]);
  });

  it("批量检查中单个脚本失败不影响其它脚本的检查结果", async () => {
    const { service, scriptDAO } = buildService();
    const brokenUrl = "https://broken.example.test/a.meta.js";
    await saveTarget(scriptDAO, { checkUpdateUrl: brokenUrl }, "u-broken");
    await saveTarget(scriptDAO, {}, "u-fallback");
    h.fetchScriptBody.mockImplementation(async (url: string) => {
      if (url === brokenUrl) throw new Error("fetch script info failed");
      return metaNotFound(userscript("1.9.4.4-2026-11-08"))(url);
    });

    const results = await service.checkUpdatesAvailable(["u-broken", "u-fallback"], { MIN_DELAY: 0, MAX_DELAY: 0 });

    // 失败必须能与「已是最新」（false）区分开，否则批量更新页会把断网说成均为最新
    expect(results[0]).toMatchObject({ failure: { kind: "unknown", message: "fetch script info failed" } });
    expect(results[1]).toMatchObject({ updateAvailable: true, metadata: { version: ["1.9.4.4-2026-11-08"] } });
  });

  describe("下载更新脚本", () => {
    const newBody = (body: string) => userscript("1.9.4.4-2026-11-08").replace("console.log(1);", body);

    /** 每轮用新的 ScriptService，返回该轮请求过的地址 */
    const checkRound = async (code: string, meta?: string) => {
      const built = buildService();
      h.fetchScriptBody.mockReset();
      h.fetchScriptBody.mockImplementation(metaNotFound(code));
      if (meta) h.fetchScriptBody.mockResolvedValueOnce(meta);
      const checking = built.service.checkScriptUpdate({ checkType: "system" });
      await vi.runAllTimersAsync();
      await expect(checking).resolves.toMatchObject({ ok: true });
      return { ...built, urls: h.fetchScriptBody.mock.calls.map(([url]) => url) };
    };

    beforeEach(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.sync.clear();
      const { scriptDAO, codeDAO } = buildService();
      await saveTarget(scriptDAO);
      await codeDAO.save({ uuid: "u-fallback", code: userscript("1.9.4.4-2026-11-01") });
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("直接使用检查时取到的全文，不再下载一遍，也不会换成以前下载的旧代码", async () => {
      const first = await checkRound(newBody("old();"));
      const second = await checkRound(newBody("fixed();"));

      expect(first.urls).toEqual([META_URL, USER_URL]);
      expect(second.urls).toEqual([META_URL, USER_URL]);
      expect(second.service["scriptUpdateCheck"].cacheFull?.list?.[0]?.newCode).toBe(newBody("fixed();"));
    });

    it.each([true, false])("精简元数据按全文确认新增权限且只下载一次 (#1945)，静默 %s", async (silent) => {
      buildService().systemConfig.setSilenceUpdateScript(silent);
      const code = userscript("2.0").replace("// ==/UserScript==", "// @connect api.example.test\n// ==/UserScript==");
      expect((await checkRound(code, minimalMeta)).urls).toEqual([META_URL, USER_URL]);
      const second = await checkRound(code, minimalMeta);
      expect(second.urls).toEqual([META_URL]);
      expect((await second.codeDAO.get("u-fallback"))?.code).toBe(userscript("1.9.4.4-2026-11-01"));
      const entry = second.service["scriptUpdateCheck"].cacheFull?.list?.[0];
      expect(entry).toMatchObject({ newCode: code, newMeta: { connect: ["api.example.test"] }, withNewConnect: true });
    });

    it.each([userscript("1.0"), userscript("2.0").replaceAll("UserScript", "UserSubscribe")])(
      "单条和批量更新都拒绝旧版本或订阅文件 %#",
      async (code) => {
        const { service, systemConfig } = buildService();
        systemConfig.setSilenceUpdateScript(true);
        h.fetchScriptBody.mockResolvedValueOnce(minimalMeta).mockResolvedValueOnce(code);
        await expect(service.requestCheckUpdate("u-fallback")).resolves.toMatchObject({
          status: "failed",
          reason: { kind: "invalid" },
        });
        const batch = await checkRound(code, minimalMeta);
        expect(batch.service["scriptUpdateCheck"].cacheFull?.summary?.failures).toMatchObject([{ kind: "invalid" }]);
        expect((await batch.codeDAO.get("u-fallback"))?.code).toBe(userscript("1.9.4.4-2026-11-01"));
      }
    );

    it.each([true, false])("新版代码下载失败时计入失败汇总且不改动本地代码，静默 %s", async (silent) => {
      const { service, codeDAO, systemConfig } = buildService();
      systemConfig.setSilenceUpdateScript(silent);
      h.fetchScriptBody
        .mockResolvedValueOnce(minimalMeta)
        .mockRejectedValueOnce(new ScriptSourceError("network", "Failed to fetch"));
      const checking = service.checkScriptUpdate({ checkType: "system" });
      await vi.runAllTimersAsync();
      await expect(checking).resolves.toMatchObject({ ok: true });
      expect(service["scriptUpdateCheck"].cacheFull).toMatchObject({
        list: [],
        summary: { total: 1, failures: [{ kind: "network", message: "Failed to fetch" }] },
      });
      expect((await codeDAO.get("u-fallback"))?.code).toBe(userscript("1.9.4.4-2026-11-01"));
    });

    it("下载期间本地已更新时不能静默降级", async () => {
      const { service, scriptDAO, systemConfig } = buildService();
      systemConfig.setSilenceUpdateScript(true);
      h.fetchScriptBody.mockResolvedValueOnce(minimalMeta).mockImplementationOnce(async () => {
        await scriptDAO.update("u-fallback", { metadata: { version: ["3.0"] } });
        return userscript("2.0");
      });
      const checking = service.checkScriptUpdate({ checkType: "system" });
      await vi.runAllTimersAsync();
      await expect(checking).resolves.toMatchObject({ ok: true });
      expect((await scriptDAO.get("u-fallback"))?.metadata.version).toEqual(["3.0"]);
    });

    const headerOnly = userscript("2.0").replace("\nconsole.log(1);", "\n");

    it.each([
      ["只有 @name 和 @version", minimalMeta],
      ["字段齐全", headerOnly],
      ["带 @require", headerOnly.replace("// ==/", "// @require https://example.test/lib.js\n// ==/")],
    ])("新版丢失正文时批量检查不静默覆盖，转入待确认列表：%s", async (_label, code) => {
      buildService().systemConfig.setSilenceUpdateScript(true);

      const { service, scriptDAO, codeDAO } = await checkRound(code, minimalMeta);

      expect((await codeDAO.get("u-fallback"))?.code).toBe(userscript("1.9.4.4-2026-11-01"));
      expect((await scriptDAO.get("u-fallback"))?.metadata.version).toEqual(["1.9.4.4-2026-11-01"]);
      expect(service["scriptUpdateCheck"].cacheFull?.list).toMatchObject([
        { uuid: "u-fallback", checkUpdate: true, newCode: code },
      ]);
    });

    it.each([
      ["普通脚本", undefined],
      ["订阅安装的脚本", "https://example.test/list.user.sub.js"],
    ])("新版丢失正文时单条更新打开安装页确认：%s", async (_label, subscribeUrl) => {
      const { service, scriptDAO, codeDAO, systemConfig } = buildService();
      systemConfig.setSilenceUpdateScript(true);
      await scriptDAO.update("u-fallback", { subscribeUrl });
      h.openInCurrentTab.mockReset().mockResolvedValue({ id: 1 });
      h.fetchScriptBody.mockResolvedValueOnce(minimalMeta).mockResolvedValueOnce(headerOnly);

      await expect(service.requestCheckUpdate("u-fallback")).resolves.toEqual({ status: "found" });

      expect(h.openInCurrentTab).toHaveBeenCalledWith("/src/install.html?uuid=u-fallback");
      expect((await codeDAO.get("u-fallback"))?.code).toBe(userscript("1.9.4.4-2026-11-01"));
    });

    it("关闭静默更新时，下载地址恢复返回同版本全文后，待确认列表换成全文", async () => {
      buildService().systemConfig.setSilenceUpdateScript(false);
      await checkRound(headerOnly, minimalMeta);

      const { service, urls } = await checkRound(userscript("2.0"), minimalMeta);

      expect(urls).toEqual([META_URL, USER_URL]);
      expect(service["scriptUpdateCheck"].cacheFull?.list?.[0]?.newCode).toBe(userscript("2.0"));
    });

    it("原本就只靠 @require、没有正文的脚本仍可静默更新", async () => {
      const { codeDAO, systemConfig } = buildService();
      systemConfig.setSilenceUpdateScript(true);
      const requireOnly = headerOnly.replace("// ==/", "// @require https://example.test/lib.js\n// ==/");
      await codeDAO.save({ uuid: "u-fallback", code: requireOnly.replace("2.0", "1.9.4.4-2026-11-01") });

      const second = await checkRound(requireOnly, minimalMeta);

      expect((await second.codeDAO.get("u-fallback"))?.code).toBe(requireOnly);
    });

    it("静默更新直接安装检查时取到的全文，不再下载一遍", async () => {
      buildService().systemConfig.setSilenceUpdateScript(true);

      const { urls, codeDAO } = await checkRound(newBody("silent();"));

      expect(urls).toEqual([META_URL, USER_URL]);
      expect((await codeDAO.get("u-fallback"))?.code).toBe(newBody("silent();"));
    });
  });

  it("批量检查的记录带上检查总数与失败原因，不检查更新的脚本不计入", async () => {
    vi.useFakeTimers();
    try {
      const { service, scriptDAO } = buildService();
      // 批量检查覆盖全部脚本，而 storage mock 在用例间共享：先清掉其它用例留下的脚本
      for (const script of await scriptDAO.all()) await scriptDAO.delete(script.uuid);
      const brokenUrl = "https://broken.example.test/a.meta.js";
      await saveTarget(scriptDAO, { checkUpdateUrl: brokenUrl, checkUpdate: true }, "u-broken");
      await saveTarget(scriptDAO, { checkUpdate: true }, "u-latest");
      await saveTarget(scriptDAO, { checkUpdate: false }, "u-off");
      h.fetchScriptBody.mockImplementation(async (url: string) => {
        if (url === brokenUrl) throw new Error("offline");
        return userscript("1.9.4.4-2026-11-01");
      });

      const checking = service.checkScriptUpdate({ checkType: "user" });
      await vi.runAllTimersAsync();
      await expect(checking).resolves.toMatchObject({ ok: true, fresh: true });

      const lite = JSON.parse(service["scriptUpdateCheck"].makeDeliveryPacket(0).chunk);
      expect(lite.list).toEqual([]);
      expect(lite.summary).toEqual({ total: 2, failures: [{ kind: "unknown", message: "offline" }] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ScriptService.requestCheckUpdate —— 返回带类型的检查结果 (#1872)", () => {
  // 消息通道只能把异常压成字符串，页面要按失败原因分组给出处理建议，所以失败必须以返回值携带类型
  const URL_ = "https://updates.example.test/typed.meta.js";
  const meta = (version: string) =>
    [
      "// ==UserScript==",
      "// @name 类型结果",
      "// @namespace scriptcat-test",
      `// @version ${version}`,
      "// ==/UserScript==",
    ].join("\n");
  const setup = async () => {
    const { service, scriptDAO } = buildService();
    await scriptDAO.save(
      makeScript({
        uuid: "u-typed",
        name: "类型结果",
        namespace: "scriptcat-test",
        metadata: { name: ["类型结果"], namespace: ["scriptcat-test"], version: ["1.0"] },
        checkUpdateUrl: URL_,
        checkUpdate: true,
      })
    );
    const openUpdatePage = vi.spyOn(service, "openUpdatePage").mockResolvedValue("opened");
    return { service, openUpdatePage };
  };

  beforeEach(() => {
    h.fetchScriptBody.mockReset();
  });

  it("有新版本时返回 found，并照常打开更新页", async () => {
    const { service, openUpdatePage } = await setup();
    h.fetchScriptBody.mockResolvedValue(meta("2.0"));

    await expect(service.requestCheckUpdate("u-typed")).resolves.toEqual({ status: "found" });
    expect(openUpdatePage).toHaveBeenCalledWith(expect.objectContaining({ uuid: "u-typed" }), "user", meta("2.0"));
    expect(h.fetchScriptBody).toHaveBeenCalledTimes(1);
  });

  it("无法打开更新页时返回 failed", async () => {
    const { service, openUpdatePage } = await setup();
    h.fetchScriptBody.mockResolvedValue(meta("2.0"));
    openUpdatePage.mockResolvedValueOnce("failed");
    await expect(service.requestCheckUpdate("u-typed")).resolves.toMatchObject({ status: "failed" });
  });

  it("版本未变时返回 latest，不打开更新页", async () => {
    const { service, openUpdatePage } = await setup();
    h.fetchScriptBody.mockResolvedValue(meta("1.0"));

    await expect(service.requestCheckUpdate("u-typed")).resolves.toEqual({ status: "latest" });
    expect(openUpdatePage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "网络不可达",
      new ScriptSourceError("network", "Failed to fetch"),
      { kind: "network", message: "Failed to fetch" },
    ],
    [
      "HTTP 404",
      new ScriptSourceError("http", "fetch script info failed", { status: 404 }),
      { kind: "http", status: 404, message: "fetch script info failed" },
    ],
    ["返回网页", new ScriptSourceError("html", "url is html"), { kind: "html", message: "url is html" }],
    ["未分类的异常", new Error("boom"), { kind: "unknown", message: "boom" }],
  ])("%s 时返回 failed 及对应原因", async (_label, error, reason) => {
    const { service, openUpdatePage } = await setup();
    h.fetchScriptBody.mockRejectedValue(error);

    await expect(service.requestCheckUpdate("u-typed")).resolves.toEqual({ status: "failed", reason });
    expect(openUpdatePage).not.toHaveBeenCalled();
  });

  it.each([
    ["读不出脚本元数据", "not a userscript"],
    ["@name 为空白", meta("2.0").replace("@name 类型结果", "@name")],
    ["是订阅文件", meta("2.0").replaceAll("UserScript", "UserSubscribe")],
  ])("地址返回的内容%s时返回 invalid", async (_label, body) => {
    const { service } = await setup();
    h.fetchScriptBody.mockResolvedValue(body);

    await expect(service.requestCheckUpdate("u-typed")).resolves.toEqual({
      status: "failed",
      reason: { kind: "invalid", message: "parse metadata failed" },
    });
  });
});
