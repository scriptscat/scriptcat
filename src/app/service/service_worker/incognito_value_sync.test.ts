import { beforeEach, afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { randomUUID } from "crypto";
import { initTestEnv } from "@Tests/utils";
import { MockMessage } from "@Packages/message/mock_message";
import { MessageQueue } from "@Packages/message/message_queue";
import { Server } from "@Packages/message/server";
import EventEmitter from "eventemitter3";
import { decodeRValue, encodeRValue, R_UNDEFINED } from "@App/pkg/utils/message_value";
import { deferred } from "@App/pkg/utils/utils";
import type { ValueUpdateDataEncoded } from "../content/types";
import { IncognitoValueSync } from "./incognito_value_sync";
import { ValueDAO } from "@App/app/repo/value";
import { ValueService } from "./value";

initTestEnv();

const RELAY_KEY = "valueUpdateRelay";
const sender = { runFlag: "peer-flag", tabId: 7 };

describe("普通窗口与隐身窗口的 SW 之间同步值", () => {
  let value: ValueService;
  let push: ReturnType<typeof vi.fn<(data: ValueUpdateDataEncoded) => Promise<void>>>;
  let sync: IncognitoValueSync;
  let storageName: string;
  let incognitoMode: string;
  let addListener: MockInstance<typeof chrome.storage.local.onChanged.addListener>;
  const removeListeners = () =>
    addListener.mock.calls.forEach(([listener]) => chrome.storage.local.onChanged.removeListener(listener));

  const save = (data: Record<string, unknown>) =>
    value.valueDAO.save(storageName, { uuid: "u", storageName, data, createtime: 1, updatetime: 1 });
  // 另一个 SW 的写入：只落到存储，本 SW 的缓存不知情
  const peerWrite = async (data: Record<string, unknown>, keys: string[], incognito = true) => {
    await chrome.storage.local.set({
      [`value:${storageName}`]: { uuid: "u", storageName, data, createtime: 1, updatetime: 2 },
    });
    await chrome.storage.local.set({
      [RELAY_KEY]: { id: randomUUID(), incognito, uuid: "u", storageName, keys, sender },
    });
  };
  // 等该 storageName 的队列处理完已排入的任务
  const settled = () =>
    value.deliverCurrentValue({ uuid: "u", metadata: { storagename: [storageName] } } as any, async () => {});
  // 本 SW 的写入：与 RuntimeService 一样，先推给自己的页面，再通知另一个 SW
  const write = (data: Record<string, unknown>) =>
    value.setValues({
      uuid: "u",
      keyValuePairs: Object.entries(data).map(([key, v]) => [key, encodeRValue(v)]),
      isReplace: false,
    });
  const update = (): ValueUpdateDataEncoded => ({
    id: "id-1",
    uuid: "u",
    storageName,
    entries: [["k", encodeRValue("secret"), R_UNDEFINED]],
    sender: { runFlag: "own-flag", tabId: 3, frameId: 0, documentId: "doc" },
    valueUpdated: true,
  });

  beforeEach(() => {
    storageName = randomUUID();
    incognitoMode = "split";
    addListener = vi.spyOn(chrome.storage.local.onChanged, "addListener");
    vi.spyOn(chrome.runtime, "getManifest").mockImplementation(
      () => ({ incognito: incognitoMode }) as unknown as chrome.runtime.Manifest
    );
    vi.spyOn(chrome.extension, "isAllowedIncognitoAccess").mockImplementation(async () => true);
    value = new ValueService(
      new Server("test", new MockMessage(new EventEmitter<string, any>())).group("value"),
      new MessageQueue()
    );
    push = vi.fn(async (_data: ValueUpdateDataEncoded) => {});
    sync = new IncognitoValueSync(value, { push });
    sync.init();
    vi.spyOn(value.scriptDAO, "get").mockResolvedValue({ uuid: "u", metadata: { storagename: [storageName] } } as any);
    vi.spyOn(value, "pushValueUpdate").mockImplementation(async (_script, data) => sync.announce(data));
  });

  afterEach(async () => {
    removeListeners();
    await chrome.storage.local.remove([RELAY_KEY]);
    vi.restoreAllMocks();
  });

  it("另一个 SW 写入后，把存储里的当前值推给本 SW 的页面，之后的读取也是新值", async () => {
    await save({ k: "old" });

    await peerWrite({ k: "new" }, ["k"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push).toHaveBeenCalledWith({
      uuid: "u",
      storageName,
      entries: [["k", encodeRValue("new"), R_UNDEFINED]],
      sender,
      valueUpdated: true,
      resync: true,
    });
    expect((await value.valueDAO.get(storageName))?.data).toEqual({ k: "new" });
  });

  it("另一个 SW 删除的 key 也会同步", async () => {
    await save({ k: "old", other: 1 });

    await peerWrite({ other: 1 }, ["k"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries).toEqual([["k", R_UNDEFINED, R_UNDEFINED]]);
  });

  // SW 刚被这次通知唤醒时，缓存就是从已经写入新值的存储里读的，看不出变化，但页面仍是旧值
  it("缓存已经是新值时，通知里的 key 仍会推送", async () => {
    await save({ k: "new" });

    await peerWrite({ k: "new" }, ["k"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries).toEqual([["k", encodeRValue("new"), R_UNDEFINED]]);
  });

  // 值按 storageName 整包保存：两边同时写不同的 key，后写入的一方会把另一方刚写的 key 盖回旧值
  it("本 SW 写过的 key 被另一个 SW 整包盖掉时，页面对齐到存储；内容相同仅键序不同的 key 不算变化", async () => {
    const mine = { mine: "mine-new", added: 1, obj: { b: 1, a: [{ d: 1, c: 2 }] } };
    await write(mine);

    await peerWrite({ mine: "mine-old", obj: { a: [{ c: 2, d: 1 }], b: 1 }, theirs: 1 }, ["theirs"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries).toEqual([
      ["theirs", encodeRValue(1), R_UNDEFINED],
      ["mine", encodeRValue("mine-old"), R_UNDEFINED],
      ["added", R_UNDEFINED, R_UNDEFINED],
    ]);
  });

  // 写入前会重新读取存储并换掉缓存：排队中的写入先于通知执行时，收到通知后已比较不出哪些 key 被盖掉
  it("本 SW 的改动被盖掉后又写入了别的 key，再收到通知时页面仍对齐到存储", async () => {
    const overwritten = { removed: "old", theirs: 1 };
    await save({ removed: "old" });
    await write({ mine: 1 });
    await write({ removed: undefined });

    await chrome.storage.local.set({
      [`value:${storageName}`]: { uuid: "u", storageName, data: overwritten, createtime: 1, updatetime: 2 },
    });
    await write({ next: 1 });
    await peerWrite({ ...overwritten, next: 1 }, ["theirs"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(new Map(push.mock.calls[0][0].entries.map(([key, current]) => [key, current]))).toEqual(
      new Map([
        ["theirs", encodeRValue(1)],
        ["mine", R_UNDEFINED],
        ["removed", encodeRValue("old")],
      ])
    );

    // 已经对齐过的 key 不再重复推送
    await peerWrite({ ...overwritten, next: 1, theirs: 2 }, ["theirs"]);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    expect(push.mock.calls[1][0].entries.map(([key]) => key)).toEqual(["theirs"]);
  });

  // 缓存只保留最近用到的 storageName：旧值已被挤出时无从比较，要把写过的 key 都交给页面自行对齐
  it("本 SW 的旧值已不在缓存时，写过的 key 仍会推送", async () => {
    await write({ mine: "mine-new" });
    for (let i = 0; i < 100; i++) await value.valueDAO.get(`${storageName}-${i}`);

    await peerWrite({ mine: "mine-old", theirs: 1 }, ["theirs"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries.map(([key, current]) => [key, current])).toEqual([
      ["theirs", encodeRValue(1)],
      ["mine", encodeRValue("mine-old")],
    ]);
  });

  // 挤出后又被页面载入重新读回：缓存里已是被盖掉之后的值，与存储相同，但早先打开的页面仍是旧值（#1920）
  it("旧值被挤出缓存、又在通知到达前重新读入时，写过的 key 仍会推送一次", async () => {
    await write({ mine: "mine-new" });
    for (let i = 0; i < 100; i++) await value.valueDAO.get(`${storageName}-${i}`);
    const overwritten = { mine: "mine-old", theirs: 1 };
    await chrome.storage.local.set({
      [`value:${storageName}`]: { uuid: "u", storageName, data: overwritten, createtime: 1, updatetime: 2 },
    });
    expect((await value.valueDAO.get(storageName))?.data).toEqual(overwritten);

    await peerWrite(overwritten, ["theirs"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries.map(([key, current]) => [key, current])).toEqual([
      ["theirs", encodeRValue(1)],
      ["mine", encodeRValue("mine-old")],
    ]);

    // 已经对齐过，之后的通知不再重复推送
    await peerWrite({ ...overwritten, theirs: 2 }, ["theirs"]);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    expect(push.mock.calls[1][0].entries.map(([key]) => key)).toEqual(["theirs"]);
  });

  // SW 刚启动时，本地写入要等投递表恢复才推给页面。期间收到的通知也要核对刚写过的 key，否则页面停在旧值
  describe("本 SW 的写入落盘后、推给页面之前收到通知", () => {
    const filler = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`key_${i}`, "x".repeat(1024)]));

    /** 按分片取一个与 mine 同片 / 不同片的 key */
    const keyInShard = async (same: boolean) => {
      const stored = await chrome.storage.local.get(null);
      const shards = Object.entries(stored)
        .filter(([key]) => key.startsWith("valueShard:") && key.endsWith(storageName))
        .map(([, shard]) => Object.keys(shard as object));
      expect(shards.length).toBeGreaterThan(1);
      return shards.find((keys) => keys.includes("mine") === same)!.find((key) => key !== "mine")!;
    };

    it.each([
      ["未分片", "提交后", "保留", 2],
      ["未分片", "提交前", "保留", 1],
      ["未分片", "提交前", "被挤出后读回", 1],
      // 片数没变时，对方沿用缓存里的旧分片，不需要读写交错也会盖掉同一片里的 key
      ["同一分片", "提交后", "保留", 1],
      ["同一分片", "提交前", "保留", 1],
      ["同一分片", "提交前", "被挤出后读回", 1],
      ["不同分片", "提交后", "保留", 2],
      ["不同分片", "提交前", "保留", 2],
    ] as const)("%s，另一方在本地%s读取，本地缓存%s，页面与存储一致", async (layout, peerReads, localCache, stored) => {
      await save({ mine: 1, ...(layout === "未分片" ? {} : filler) });
      const theirs = layout === "未分片" ? "theirs" : await keyInShard(layout === "同一分片");
      const peer = new ValueDAO();
      peer.enableEntryCache(32);
      peer.sharedWithPeer = async () => true;
      await peer.get(storageName);
      const restored = deferred<void>();
      vi.mocked(value.pushValueUpdate).mockImplementation(async (_script, data) => {
        await push(data);
        await sync.announce(data);
      });
      push.mockImplementation(() => restored.promise);

      const early = peerReads === "提交前" ? await peer.open(storageName) : undefined;
      await write({ mine: 2 });
      const record = early ?? (await peer.open(storageName));
      await peer.commit(storageName, record!, new Map([[theirs, "peer"]]));
      if (localCache === "被挤出后读回") {
        for (let i = 0; i < 32; i++) await value.valueDAO.get(`${storageName}-${i}`);
        await value.valueDAO.get(storageName);
      }
      const relay = (id: string) => ({ id, incognito: true, uuid: "u", storageName, keys: [theirs], sender });
      await chrome.storage.local.set({ [RELAY_KEY]: relay("first") });
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));

      const page: Record<string, unknown> = { mine: 1 };
      push.mock.calls.forEach(([{ entries }]) => entries.forEach(([key, v]) => (page[key] = decodeRValue(v))));
      expect((await new ValueDAO().get(storageName))?.data.mine).toBe(stored);
      expect(page).toEqual({ mine: stored, [theirs]: "peer" });

      // 已经对齐过，之后无关的通知不再重复推送
      restored.resolve();
      await chrome.storage.local.set({ [RELAY_KEY]: relay("second") });
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(3));
      expect(push.mock.calls[2][0].entries.map(([key]) => key)).toEqual([theirs]);
    });
  });

  it("处理前连续到达的多次通知合并成一次推送", async () => {
    await save({ a: 0, b: 0 });

    await Promise.all([peerWrite({ a: 1, b: 0 }, ["a"]), peerWrite({ a: 1, b: 2 }, ["b"])]);

    await vi.waitFor(() => expect(push).toHaveBeenCalled());
    await settled();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].entries).toEqual([
      ["a", encodeRValue(1), R_UNDEFINED],
      ["b", encodeRValue(2), R_UNDEFINED],
    ]);
  });

  // 读取已取到旧数据、结果还没返回时又来了新通知：这次读到的不含新值，必须再读一次
  it("读取存储期间到达的通知会再读一次，页面与缓存都得到最新值", async () => {
    await save({ a: 0, b: 0 });
    const reload = value.valueDAO.reload.bind(value.valueDAO);
    let releaseRead!: () => void;
    const held = new Promise<void>((resolve) => (releaseRead = resolve));
    const reloadSpy = vi.spyOn(value.valueDAO, "reload").mockImplementationOnce(async (key) => {
      const stored = await reload(key);
      await held;
      return stored;
    });

    await peerWrite({ a: 1, b: 0 }, ["a"]);
    await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect((await value.valueDAO.peek(storageName))?.data).toEqual({ a: 1, b: 0 }));
    const notified = new Promise<void>((resolve) => {
      const listener = (changes: Record<string, chrome.storage.StorageChange>) => {
        if (!changes[RELAY_KEY]) return;
        chrome.storage.local.onChanged.removeListener(listener);
        resolve();
      };
      chrome.storage.local.onChanged.addListener(listener);
    });
    await peerWrite({ a: 1, b: 2 }, ["b"]);
    await notified;
    releaseRead();
    await settled();

    expect(push.mock.calls.map(([data]) => data.entries.map(([key, current]) => [key, current]))).toEqual([
      [["a", encodeRValue(1)]],
      [["b", encodeRValue(2)]],
    ]);
    expect((await value.valueDAO.get(storageName))?.data).toEqual({ a: 1, b: 2 });
  });

  it("前一次读取失败时，读取期间到达的通知仍会推送", async () => {
    await save({ a: 0, b: 0 });
    const started = deferred<void>();
    const failed = deferred<undefined>();
    vi.spyOn(value.valueDAO, "reload").mockImplementationOnce(() => {
      started.resolve();
      return failed.promise;
    });
    await peerWrite({ a: 1, b: 0 }, ["a"]);
    await started.promise;

    await peerWrite({ a: 1, b: 2 }, ["b"]);
    failed.reject(new Error("read failed"));

    await settled();
    expect(push.mock.calls.map(([data]) => data.entries)).toEqual([[["b", encodeRValue(2), R_UNDEFINED]]]);
  });

  it("开始读取之前就失败时，不影响之后的通知", async () => {
    await save({ a: 0, b: 0 });
    vi.spyOn(value.valueDAO, "peek").mockRejectedValueOnce(new Error("cached read failed"));
    await peerWrite({ a: 1, b: 0 }, ["a"]);
    await settled();

    await peerWrite({ a: 1, b: 2 }, ["b"]);

    await settled();
    expect(push.mock.calls.map(([data]) => data.entries.map(([key]) => key))).toEqual([["b"]]);
  });

  it("本 SW 写入后发出通知：只带 key 不带值，自己不处理自己的通知", async () => {
    await sync.announce(update());

    const { [RELAY_KEY]: relay } = await chrome.storage.local.get(RELAY_KEY);
    expect(relay).toMatchObject({ incognito: false, uuid: "u", storageName, keys: ["k"] });
    expect((relay as { sender: unknown }).sender).toEqual({ runFlag: "own-flag", tabId: 3 });
    expect(JSON.stringify(relay)).not.toContain("secret");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push).not.toHaveBeenCalled();
  });

  it("值没有变化的写入不发通知", async () => {
    await sync.announce({ ...update(), entries: [], valueUpdated: false });

    expect((await chrome.storage.local.get(RELAY_KEY))[RELAY_KEY]).toBeUndefined();
  });

  it.each([
    ["未允许在隐身模式运行", "split", false],
    ["只有一个后台实例（Firefox spanning）", "spanning", true],
  ])("%s：不写存储，也不留下存储监听", async (_name, mode, allowed) => {
    removeListeners();
    incognitoMode = mode;
    vi.mocked(chrome.extension.isAllowedIncognitoAccess).mockImplementation(async () => allowed);
    const single = new IncognitoValueSync(value, { push });
    single.init();

    await single.announce(update());
    expect((await chrome.storage.local.get(RELAY_KEY))[RELAY_KEY]).toBeUndefined();

    await peerWrite({ k: "new" }, ["k"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push).not.toHaveBeenCalled();
  });
});
