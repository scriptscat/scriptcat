import { initTestEnv } from "@Tests/utils";
import { ValueService } from "./value";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "crypto";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_RUN_STATUS_COMPLETE, SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";
import { ValueDAO, type Value } from "@App/app/repo/value";
import { MockMessage } from "@Packages/message/mock_message";
import { Server } from "@Packages/message/server";
import EventEmitter from "eventemitter3";
import { MessageQueue } from "@Packages/message/message_queue";
import type { ValueUpdateSender } from "../content/types";
import { getStorageName } from "@App/pkg/utils/utils";
import type { TKeyValuePair } from "@App/pkg/utils/message_value";
import { encodeRValue, R_UNDEFINED } from "@App/pkg/utils/message_value";
import { TrashScriptDAO, type TrashScript } from "@App/app/repo/trash_script";
import type { TDeleteScript } from "@App/app/service/queue";
import { createMockOPFS } from "@App/app/repo/test-helpers";
import type { RuntimeService } from "./runtime";
import type { PopupService } from "./popup";

initTestEnv();

beforeEach(() => createMockOPFS());

const createService = () => {
  const service = new ValueService(
    new Server("test", new MockMessage(new EventEmitter<string, any>())).group("value"),
    new MessageQueue()
  );
  service.pushValueUpdate = vi.fn(async () => {});
  return service;
};

const createScript = (storageName: string = randomUUID()) =>
  ({ uuid: randomUUID(), metadata: { storagename: [storageName] } }) as unknown as Script;

const sender: ValueUpdateSender = { runFlag: "user", tabId: -2 };

// 让 storage.local.set 停在写入中，release 之后才完成
const holdNextSet = () => {
  const set = chrome.storage.local.set.bind(chrome.storage.local) as (...args: any[]) => any;
  let release!: () => void;
  vi.spyOn(chrome.storage.local, "set").mockImplementationOnce(((items: unknown, callback: () => void) => {
    release = () => set(items, callback);
  }) as any);
  return () => release();
};

const setLastError = (message?: string) => {
  (chrome.runtime as { lastError?: chrome.runtime.LastError }).lastError = message ? { message } : undefined;
};

describe("ValueService - setValues", () => {
  let service: ValueService;
  let script: Script;
  let storageName: string;
  const write = (values: Record<string, unknown>, options: { id?: string; isReplace?: boolean } = {}) =>
    service.setValues({
      uuid: script.uuid,
      id: options.id,
      keyValuePairs: Object.entries(values).map(([key, value]): TKeyValuePair => [key, encodeRValue(value)]),
      isReplace: options.isReplace ?? false,
      valueSender: sender,
    });
  const read = async () => (await new ValueDAO().get(storageName))?.data;
  const pushed = () => vi.mocked(service.pushValueUpdate).mock.calls.map(([, data]) => data);

  beforeEach(() => {
    service = createService();
    storageName = randomUUID();
    script = createScript(storageName);
    vi.spyOn(service.scriptDAO, "get").mockImplementation(async (uuid) => (uuid === script.uuid ? script : undefined));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("首次写入建立记录并通知", async () => {
    await write({ k: "v" }, { id: "id-1" });

    expect(await new ValueDAO().get(storageName)).toEqual({
      uuid: script.uuid,
      storageName,
      data: { k: "v" },
      createtime: expect.any(Number),
      updatetime: expect.any(Number),
    });
    expect(service.pushValueUpdate).toHaveBeenCalledTimes(1);
    expect(service.pushValueUpdate).toHaveBeenCalledWith(script, {
      id: "id-1",
      entries: [["k", encodeRValue("v"), R_UNDEFINED]],
      uuid: script.uuid,
      storageName,
      sender,
      valueUpdated: true,
    });
  });

  it("没有 storagename 时以 uuid 作为存储名", async () => {
    script.metadata = {};
    storageName = getStorageName(script);
    await write({ k: "v" });
    expect(await read()).toEqual({ k: "v" });
    expect(pushed()[0].storageName).toBe(script.uuid);
  });

  it("更新与删除只影响指定的 key，并带上旧值", async () => {
    await write({ a: 1, b: 2, c: 3 });
    await write({ a: 10, b: undefined });
    expect(await read()).toEqual({ a: 10, c: 3 });
    expect(pushed()[1].entries).toEqual([
      ["a", encodeRValue(10), encodeRValue(1)],
      ["b", R_UNDEFINED, encodeRValue(2)],
    ]);
  });

  it("整体替换会删除没有提供的 key", async () => {
    await write({ a: 1, b: 2 });
    await write({ b: 3 }, { isReplace: true });
    expect(await read()).toEqual({ b: 3 });
    expect(pushed()[1].entries).toEqual([
      ["b", encodeRValue(3), encodeRValue(2)],
      ["a", R_UNDEFINED, encodeRValue(1)],
    ]);
  });

  it("值未改变时不写存储，仍回执但标记为未更新", async () => {
    await write({ k: "same" });
    const set = vi.spyOn(chrome.storage.local, "set");
    await write({ k: "same" }, { id: "id-2" });
    expect(set).not.toHaveBeenCalled();
    expect(pushed()[1]).toMatchObject({ id: "id-2", entries: [], valueUpdated: false });
  });

  it("脚本不存在时报错且不写入", async () => {
    await expect(service.setValues({ uuid: "none", keyValuePairs: [], isReplace: false })).rejects.toThrow(
      "script not found"
    );
    expect(service.pushValueUpdate).not.toHaveBeenCalled();
  });

  describe("合并写入", () => {
    it("空闲时立即写入；写入期间到达的请求合并成一次落盘，每个请求仍按顺序各自通知", async () => {
      await write({ k: 0 });
      const release = holdNextSet();
      const first = write({ k: 1 }, { id: "1" });
      await vi.waitFor(() => expect(chrome.storage.local.set).toHaveBeenCalledTimes(1));
      const rest = [write({ k: 2 }, { id: "2" }), write({ other: "x" }, { id: "3" }), write({ k: 3 }, { id: "4" })];
      release();
      await Promise.all([first, ...rest]);

      expect(chrome.storage.local.set).toHaveBeenCalledTimes(2);
      expect(await read()).toEqual({ k: 3, other: "x" });
      expect(
        pushed()
          .slice(1)
          .map(({ id, entries }) => [id, entries])
      ).toEqual([
        ["1", [["k", encodeRValue(1), encodeRValue(0)]]],
        ["2", [["k", encodeRValue(2), encodeRValue(1)]]],
        ["3", [["other", encodeRValue("x"), R_UNDEFINED]]],
        ["4", [["k", encodeRValue(3), encodeRValue(2)]]],
      ]);
    });

    it("同一批里的整体替换以前面的写入为基础", async () => {
      await write({ a: 1 });
      await Promise.all([write({ b: 2 }), write({ c: 3 }, { isReplace: true }), write({ d: 4 })]);
      expect(await read()).toEqual({ c: 3, d: 4 });
      expect(pushed()[2].entries).toEqual([
        ["c", encodeRValue(3), R_UNDEFINED],
        ["a", R_UNDEFINED, encodeRValue(1)],
        ["b", R_UNDEFINED, encodeRValue(2)],
      ]);
    });

    it("一批落盘失败时该批全部报错、不通知、值不变，之后的写入不受影响", async () => {
      await write({ k: "old" });
      vi.spyOn(chrome.storage.local, "set").mockImplementationOnce(((_items: unknown, callback: () => void) => {
        setLastError("disk full");
        callback();
        setLastError();
      }) as any);
      const results = await Promise.allSettled([write({ k: "a" }), write({ other: "b" })]);

      expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
      expect(service.pushValueUpdate).toHaveBeenCalledTimes(1);
      expect(await service.getScriptValue(script)).toEqual({ k: "old" });

      await write({ k: "new" });
      expect(await read()).toEqual({ k: "new" });
    });

    // 快照若晚于后一次写入的投递到达，页面会被覆盖回旧值且不再收敛
    it("交付当前值时包含之前到达的写入；交付期间到达的写入等交付完成后才落盘和推送", async () => {
      await write({ k: "old" });
      const release = holdNextSet();
      const before = [write({ k: 1 })];
      await vi.waitFor(() => expect(chrome.storage.local.set).toHaveBeenCalled());
      before.push(write({ k: 2 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const events: unknown[] = [];
      let finishDeliver!: () => void;
      const delivering = service.deliverCurrentValue(script, (value) => {
        events.push(value);
        return new Promise<void>((resolve) => (finishDeliver = resolve));
      });
      const after = write({ k: 3 }).then(() => events.push("written"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      release();
      await vi.waitFor(() => expect(events).toEqual([{ k: 2 }]));
      expect(await read()).toEqual({ k: 2 });
      finishDeliver();
      await Promise.all([...before, delivering, after]);

      expect(events).toEqual([{ k: 2 }, "written"]);
      expect(await read()).toEqual({ k: 3 });
    });

    it("删除排在之前的写入之后，不残留值", async () => {
      service.init({} as RuntimeService, {} as PopupService);
      await write(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`key_${i}`, "x".repeat(1000)])));
      const release = holdNextSet();
      const writing = write({ key_1: "new" });
      await vi.waitFor(() => expect(chrome.storage.local.set).toHaveBeenCalled());
      // @ts-expect-error 直接向 service 订阅的队列广播
      service.mq.publish<TDeleteScript[]>("deleteScripts", [{ uuid: script.uuid, storageName, type: 1 }]);
      release();
      await writing;
      await vi.waitFor(async () =>
        expect((await chrome.storage.local.getKeys()).filter((key) => key.includes(storageName))).toEqual([])
      );
    });
  });
});

describe("ValueService —— 普通窗口与隐身窗口的 SW 共用存储", () => {
  let storageName: string;
  let script: Script;
  const data = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`key_${i}`, "x".repeat(1000)]));
  const more = Object.fromEntries(Array.from({ length: 700 }, (_, i) => [`more_${i}`, "x".repeat(1000)]));

  const createPeer = () => {
    const service = createService();
    vi.spyOn(service.scriptDAO, "get").mockImplementation(async () => script);
    service.valueDAO.sharedWithPeer = async () => true;
    return {
      service,
      write: (values: Record<string, unknown>) =>
        service.setValues({
          uuid: script.uuid,
          keyValuePairs: Object.entries(values).map(([key, value]): TKeyValuePair => [key, encodeRValue(value)]),
          isReplace: false,
        }),
    };
  };
  const read = async () => (await new ValueDAO().get(storageName))?.data;
  const shardLayouts = async () =>
    new Set(
      (await chrome.storage.local.getKeys())
        .filter((key) => key.startsWith("valueShard:") && key.endsWith(storageName))
        .map((key) => Number(key.split(":")[1]))
    );

  beforeEach(() => {
    vi.useFakeTimers();
    storageName = randomUUID();
    script = createScript(storageName);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["扩容", more],
    ["缩容", Object.fromEntries(Object.keys(data).map((key) => [key, undefined]))],
  ])("一方%s并清理旧分片后，另一方带着旧缓存写入不会丢失其余数据", async (_name, changes) => {
    const [normal, incognito] = [createPeer(), createPeer()];
    await normal.write({ ...data, keep: 1 });
    await incognito.service.getScriptValue(script);

    await normal.write(changes);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await shardLayouts()).has(8)).toBe(true);
    await vi.runAllTimersAsync();
    expect((await shardLayouts()).has(8)).toBe(false);
    await incognito.write({ mine: 1 });

    const expected = Object.fromEntries(
      Object.entries({ ...data, keep: 1, ...changes, mine: 1 }).filter(([, value]) => value !== undefined)
    );
    expect(await read()).toEqual(expected);
  });

  it.each([
    ["没有记录", {}],
    ["未分片的记录", { keep: 1 }],
  ])("缓存的是%s时，另一方写入后本方再写入，不会用旧缓存覆盖对方的数据", async (_name, initial) => {
    const [normal, incognito] = [createPeer(), createPeer()];
    if (Object.keys(initial).length) await normal.write(initial);
    await incognito.service.getScriptValue(script);

    await normal.write(data);
    await incognito.write({ mine: 1 });

    expect(await read()).toEqual({ ...initial, ...data, mine: 1 });
  });

  it("核对片数之后布局才被另一方改变时，写入前已有的数据仍完整，且不会被延后的清理删掉", async () => {
    // 真实环境里两个 SW 各有自己的写入队列；测试中模块级队列是共用的，因此另一方直接用 DAO 模拟
    const normal = new ValueDAO();
    const incognito = createPeer();
    await incognito.write(data);

    const release = holdNextSet();
    const writing = incognito.write({ mine: 1 });
    await vi.waitFor(() => expect(chrome.storage.local.set).toHaveBeenCalledTimes(1));
    const staleShards = await normal.commit(
      storageName,
      (await normal.open(storageName))!,
      new Map(Object.entries(more))
    );
    release();
    await writing;
    await normal.dropShards(storageName, staleShards!);

    expect(staleShards).toEqual({ shards: 8 });
    expect(await read()).toEqual({ ...data, mine: 1 });
  });
});

describe("ValueService —— 共享 storagename 的回收站感知", () => {
  beforeEach(async () => {
    await chrome.storage.local.clear();
  });

  it("彻底删除某脚本时,若共用同一 storagename 的脚本尚在回收站,则不得删除共享 value", async () => {
    const eventEmitter = new EventEmitter<string, any>();
    const server = new Server("test", new MockMessage(eventEmitter));
    const mq = new MessageQueue();
    const service = new ValueService(server.group("value"), mq);
    service.init({} as RuntimeService, {} as PopupService);

    const trashDAO = new TrashScriptDAO();
    const valueDAO = new ValueDAO();
    const shared = "shared-storage";

    // A、B 都声明 @storagename "shared-storage",两者都已在回收站
    // 注意:metadata 的 key 必须是全小写 storagename,getStorageName 只认这个
    const base: Omit<TrashScript, "uuid" | "name"> = {
      namespace: "ns",
      type: SCRIPT_TYPE_NORMAL,
      status: SCRIPT_STATUS_ENABLE,
      sort: 0,
      runStatus: SCRIPT_RUN_STATUS_COMPLETE,
      createtime: Date.now(),
      checktime: Date.now(),
      metadata: { storagename: [shared] },
      deleteTime: Date.now(),
      deleteBy: "user",
    };
    await trashDAO.save({ ...base, uuid: "A", name: "脚本A" });
    await trashDAO.save({ ...base, uuid: "B", name: "脚本B" });
    const sharedValue: Value = {
      uuid: "A",
      storageName: shared,
      data: { k: "别删我" },
      createtime: Date.now(),
      updatetime: Date.now(),
    };
    await valueDAO.save(shared, sharedValue);

    // 彻底删除 B。必须先把 B 移出回收站再广播,以忠实还原 purgeScripts 的真实顺序
    // (它先 trashScriptDAO.deletes(uuids) 成功后才 publish)。
    // 若留着 B 不删,回收站查询会因 B 自身而非目标 A 命中 → 用例失去分辨力。
    await trashDAO.delete("B");
    mq.publish<TDeleteScript[]>("deleteScripts", [{ uuid: "B", storageName: shared, type: 1 }]);
    await new Promise((r) => setTimeout(r, 0));

    // 此刻回收站里只剩 A。A 还在等着被还原,它的 value 必须活着
    expect(await valueDAO.get(shared)).toBeDefined();
  });

  it("两张表都没有脚本使用该 storagename 时才删除 value", async () => {
    const eventEmitter = new EventEmitter<string, any>();
    const server = new Server("test", new MockMessage(eventEmitter));
    const mq = new MessageQueue();
    const service = new ValueService(server.group("value"), mq);
    service.init({} as RuntimeService, {} as PopupService);

    const valueDAO = new ValueDAO();
    const lonely = "lonely-storage";
    await valueDAO.save(lonely, {
      uuid: "C",
      storageName: lonely,
      data: { k: "v" },
      createtime: Date.now(),
      updatetime: Date.now(),
    });

    mq.publish<TDeleteScript[]>("deleteScripts", [{ uuid: "C", storageName: lonely, type: 1 }]);
    await new Promise((r) => setTimeout(r, 0));

    expect(await valueDAO.get(lonely)).toBeUndefined();
  });
});

describe("ValueService —— UserConfig 默认值", () => {
  it("安装时没有存过默认值的脚本：读取时补上，写入其他 key 不会把它存下来，脚本更新默认值后立即生效", async () => {
    const service = new ValueService(
      new Server("test", new MockMessage(new EventEmitter<string, any>())).group("value"),
      new MessageQueue()
    );
    service.pushValueUpdate = vi.fn();
    const storageName = randomUUID();
    const script = {
      uuid: randomUUID(),
      metadata: { storagename: [storageName] },
      config: { tab: { opt: { title: "opt", default: "old" } } },
    } as unknown as Script;
    vi.spyOn(service.scriptDAO, "get").mockResolvedValue(script);
    const write = (key: string, value: unknown) =>
      service.setValues({ uuid: script.uuid, keyValuePairs: [[key, encodeRValue(value)]], isReplace: false });

    await write("a", 1);
    expect(await service.getScriptValue(script)).toEqual({ a: 1, "tab.opt": "old" });
    await write("b", 2);

    expect((await new ValueDAO().get(storageName))?.data).toEqual({ a: 1, b: 2 });
    script.config = { tab: { opt: { title: "opt", default: "new" } } } as unknown as Script["config"];
    expect((await service.getScriptValue(script))["tab.opt"]).toBe("new");
  });

  describe("安装 / 更新脚本时保存默认值", () => {
    const D = encodeRValue("D");
    const configOf = (defaults: Record<string, unknown>) =>
      ({
        tab: Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, { title: key, default: value }])),
      }) as unknown as Script["config"];
    const setup = (defaults: Record<string, unknown>, storageName: string = randomUUID()) => {
      const service = createService();
      const script = { ...createScript(storageName), config: configOf(defaults) };
      vi.spyOn(service.scriptDAO, "get").mockResolvedValue(script);
      const write = async (values: Record<string, unknown>) =>
        (
          await service.setValues({
            uuid: script.uuid,
            keyValuePairs: Object.entries(values).map(([key, value]): TKeyValuePair => [key, encodeRValue(value)]),
            isReplace: false,
          })
        ).entries;
      const read = async () => (await new ValueDAO().get(storageName))?.data;
      return { service, script, write, read };
    };

    it("只保存存储里没有的项，不覆盖已有的值，没有默认值的项不保存", async () => {
      const { service, script, write, read } = setup({
        text: "D",
        off: true,
        empty: "D",
        list: ["a"],
        plain: undefined,
      });
      await write({ "tab.off": false, "tab.empty": "" });

      await service.saveConfigDefaults(script);

      expect(await read()).toEqual({ "tab.text": "D", "tab.off": false, "tab.empty": "", "tab.list": ["a"] });
    });

    it("脚本更新时保留已存的值，只补上新增的项", async () => {
      const { service, script, read } = setup({ opt: "D" });
      await service.saveConfigDefaults(script);

      await service.saveConfigDefaults({ ...script, config: configOf({ opt: "new", added: 1 }) });

      expect(await read()).toEqual({ "tab.opt": "D", "tab.added": 1 });
    });

    it("首次修改时旧值是默认值，没有改动的项不通知", async () => {
      const { service, script, write } = setup({ opt: "D", other: "keep" });
      await service.saveConfigDefaults(script);

      expect(await write({ "tab.opt": "E", "tab.other": "keep" })).toEqual([["tab.opt", encodeRValue("E"), D]]);
    });

    it("删除后再写回默认值，两次都通知", async () => {
      const { service, script, write } = setup({ opt: "D" });
      await service.saveConfigDefaults(script);

      expect(await write({ "tab.opt": undefined })).toEqual([["tab.opt", R_UNDEFINED, D]]);
      expect(await write({ "tab.opt": "D" })).toEqual([["tab.opt", D, R_UNDEFINED]]);
    });

    it("共用 storageName 时以先保存的默认值为准", async () => {
      const first = setup({ opt: "D1" });
      const second = { ...createScript(getStorageName(first.script)), config: configOf({ opt: "D2" }) };
      await first.service.saveConfigDefaults(first.script);
      await first.service.saveConfigDefaults(second);

      expect(await first.service.getScriptValue(second)).toEqual({ "tab.opt": "D1" });
    });

    // 已打开的页面可能持有读取时补上的默认值，也可能在删除后持有 undefined，由页面与自己的值比较
    it("只把新存的项推送给已打开的页面，由页面自行判断有没有变化；没有新存的项时不推送", async () => {
      const { service, script, write } = setup({ opt: "D", saved: "D" });
      await write({ "tab.saved": "E" });
      vi.mocked(service.pushValueUpdate).mockClear();

      await service.saveConfigDefaults(script);
      await service.saveConfigDefaults(script);

      expect(vi.mocked(service.pushValueUpdate).mock.calls.map(([, data]) => data)).toEqual([
        expect.objectContaining({
          uuid: script.uuid,
          storageName: getStorageName(script),
          entries: [["tab.opt", D, R_UNDEFINED]],
          valueUpdated: true,
          resync: true,
        }),
      ]);
    });
  });
});
