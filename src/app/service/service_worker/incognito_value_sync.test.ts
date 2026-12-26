import { beforeEach, afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { randomUUID } from "crypto";
import { initTestEnv } from "@Tests/utils";
import { MockMessage } from "@Packages/message/mock_message";
import { MessageQueue } from "@Packages/message/message_queue";
import { Server } from "@Packages/message/server";
import EventEmitter from "@Packages/message/event_emitter";
import { encodeRValue, R_UNDEFINED } from "@App/pkg/utils/message_value";
import { deferred } from "@App/pkg/utils/utils";
import type { ValueUpdateDataEncoded } from "../content/types";
import { IncognitoValueSync } from "./incognito_value_sync";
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
  const peerWrite = async (data: Record<string, unknown>, keys: string[], relay: { sender?: typeof sender } = {}) => {
    await chrome.storage.local.set({
      [`value:${storageName}`]: { uuid: "u", storageName, data, createtime: 1, updatetime: 2 },
    });
    await chrome.storage.local.set({
      [RELAY_KEY]: { id: randomUUID(), incognito: true, uuid: "u", storageName, keys, sender, ...relay },
    });
  };
  // 等该 storageName 的队列处理完已排入的任务
  const settled = () =>
    value.deliverCurrentValue({ uuid: "u", metadata: { storagename: [storageName] } } as any, async () => {});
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
      new Server("test", new MockMessage(new EventEmitter())).group("value"),
      new MessageQueue()
    );
    push = vi.fn(async (_data: ValueUpdateDataEncoded) => {});
    sync = new IncognitoValueSync(value, { push });
    sync.init();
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
      entries: [["k", encodeRValue("new"), encodeRValue("old")]],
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
    expect(push.mock.calls[0][0].entries).toEqual([["k", R_UNDEFINED, encodeRValue("old")]]);
  });

  // SW 刚被这次通知唤醒时，缓存就是从已经写入新值的存储里读的，看不出变化，但页面仍是旧值
  it("缓存已经是新值时，通知里的 key 仍会推送", async () => {
    await save({ k: "new" });

    await peerWrite({ k: "new" }, ["k"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries).toEqual([["k", encodeRValue("new"), encodeRValue("new")]]);
  });

  // 值按 storageName 整包保存：两边同时写不同的 key，后写入的一方会把另一方刚写的 key 盖回旧值
  it("本 SW 写过的 key 被另一个 SW 整包盖掉时，页面对齐到存储；内容相同仅键序不同的 key 不算变化", async () => {
    const mine = { mine: "mine-new", added: 1, obj: { b: 1, a: [{ d: 1, c: 2 }] } };
    await save(mine);
    await sync.announce({
      ...update(),
      entries: Object.entries(mine).map(([key, v]) => [key, encodeRValue(v), R_UNDEFINED]),
    });

    await peerWrite({ mine: "mine-old", obj: { a: [{ c: 2, d: 1 }], b: 1 }, theirs: 1 }, ["theirs"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries).toEqual([
      ["theirs", encodeRValue(1), R_UNDEFINED],
      ["mine", encodeRValue("mine-old"), encodeRValue("mine-new")],
      ["added", R_UNDEFINED, encodeRValue(1)],
    ]);
  });

  // 缓存只保留最近用到的 storageName：旧值已被挤出时无从比较，要把写过的 key 都交给页面自行对齐
  it("本 SW 的旧值已不在缓存时，写过的 key 仍会推送", async () => {
    await save({ mine: "mine-new" });
    await sync.announce({ ...update(), entries: [["mine", encodeRValue("mine-new"), R_UNDEFINED]] });
    for (let i = 0; i < 100; i++) await value.valueDAO.get(`${storageName}-${i}`);

    await peerWrite({ mine: "mine-old", theirs: 1 }, ["theirs"]);

    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push.mock.calls[0][0].entries.map(([key, current]) => [key, current])).toEqual([
      ["theirs", encodeRValue(1)],
      ["mine", encodeRValue("mine-old")],
    ]);
  });

  it("处理前连续到达的多次通知合并成一次推送", async () => {
    await save({ a: 0, b: 0 });

    await Promise.all([peerWrite({ a: 1, b: 0 }, ["a"]), peerWrite({ a: 1, b: 2 }, ["b"])]);

    await vi.waitFor(() => expect(push).toHaveBeenCalled());
    await settled();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0].entries).toEqual([
      ["a", encodeRValue(1), encodeRValue(0)],
      ["b", encodeRValue(2), encodeRValue(0)],
    ]);
  });

  describe("读取存储期间又收到通知", () => {
    // 让下一次读取停在「已取得存储快照、尚未返回」的状态，之后的写入不在这份快照里
    const holdNextRead = () => {
      const started = deferred<void>();
      const released = deferred<void>();
      const get = chrome.storage.local.get.bind(chrome.storage.local) as (
        keys: string,
        callback: (items: Record<string, unknown>) => void
      ) => void;
      vi.spyOn(chrome.storage.local, "get").mockImplementationOnce(((
        keys: string,
        callback: (items: Record<string, unknown>) => void
      ) =>
        get(keys, (items) => {
          started.resolve();
          released.promise.then(() => callback(items));
        })) as typeof chrome.storage.local.get);
      return { started: started.promise, release: () => released.resolve() };
    };

    it("后到的 key 另行读取后推送新值，两次推送各自带上写入方的 sender，缓存也是新值", async () => {
      await save({ a: 0, b: 0 });
      const read = holdNextRead();
      await peerWrite({ a: 1, b: 0 }, ["a"]);
      await read.started;

      const laterSender = { runFlag: "later-flag", tabId: 8 };
      await peerWrite({ a: 1, b: 2 }, ["b"], { sender: laterSender });
      read.release();

      await vi.waitFor(() => expect(push).toHaveBeenCalled());
      await settled();
      expect(push.mock.calls.map(([data]) => [data.sender, data.entries])).toEqual([
        [sender, [["a", encodeRValue(1), encodeRValue(0)]]],
        [laterSender, [["b", encodeRValue(2), encodeRValue(0)]]],
      ]);
      expect((await value.valueDAO.get(storageName))?.data).toEqual({ a: 1, b: 2 });
    });

    it("前一次读取失败时，后到的 key 仍会推送", async () => {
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
      expect(push.mock.calls.map(([data]) => data.entries)).toEqual([[["b", encodeRValue(2), encodeRValue(0)]]]);
    });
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
