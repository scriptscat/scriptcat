import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheInstance } from "@App/app/cache";
import type { ValueUpdateDataEncoded, ValueUpdateSender } from "../content/types";
import { ValueUpdateDelivery } from "./value_delivery";

const update = (storageName: string, sender: ValueUpdateSender = { runFlag: "", tabId: -1 }, id = storageName) =>
  ({
    id,
    entries: [],
    uuid: `uuid-${storageName}`,
    storageName,
    sender,
    valueUpdated: true,
  }) as ValueUpdateDataEncoded;

const doc = (frameId: number) => `doc-${frameId}`;
const target = (tabId: number, frameId: number) => ({ tabId, frameId, documentId: doc(frameId) });

// 浏览器一侧的 Port：记录 SW 发出的消息，并能模拟页面一侧断开（document 销毁、进入 bfcache）
type FakePort = {
  tabId: number;
  options: chrome.tabs.ConnectInfo | undefined;
  sent: { action?: string; data?: ValueUpdateDataEncoded }[];
  rejectPost?: Error;
  closeFromPage: () => void;
};

let ports: FakePort[];
let originalConnect: typeof chrome.tabs.connect;

const makePort = (tabId: number, options?: chrome.tabs.ConnectInfo) => {
  const disconnectListeners = new Set<(port: chrome.runtime.Port) => void>();
  const fake: FakePort = {
    tabId,
    options,
    sent: [],
    closeFromPage: () => {
      for (const fn of [...disconnectListeners]) fn(port);
    },
  };
  const port = {
    name: options?.name ?? "",
    postMessage: (msg: FakePort["sent"][number]) => {
      if (fake.rejectPost) {
        const error = fake.rejectPost;
        fake.rejectPost = undefined;
        throw error;
      }
      fake.sent.push(msg);
    },
    onMessage: { addListener: () => {}, removeListener: () => {} },
    onDisconnect: {
      addListener: (fn: (port: chrome.runtime.Port) => void) => disconnectListeners.add(fn),
      removeListener: (fn: (port: chrome.runtime.Port) => void) => disconnectListeners.delete(fn),
    },
    disconnect: () => {},
  } as unknown as chrome.runtime.Port;
  ports.push(fake);
  return port;
};

// 按 Port 分组列出收到的值更新：[tabId, 打开 Port 时指定的 document（缺失时为 frame:<frameId>）, 更新 id]
const delivered = () =>
  ports.flatMap((p) =>
    p.sent
      .filter((msg) => msg.data)
      .map((msg) => [p.tabId, p.options?.documentId ?? `frame:${p.options?.frameId}`, msg.data!.id])
  );
const opened = () => ports.map((p) => [p.tabId, p.options?.documentId ?? `frame:${p.options?.frameId}`]);
const portOf = (documentId: string) => ports.find((p) => p.options?.documentId === documentId)!;

beforeEach(async () => {
  await cacheInstance.clear();
  ports = [];
  originalConnect = chrome.tabs.connect;
  chrome.tabs.connect = vi.fn(makePort) as typeof chrome.tabs.connect;
});

afterEach(() => {
  chrome.tabs.connect = originalConnect;
  vi.restoreAllMocks();
});

describe("ValueUpdateDelivery 投递目标", () => {
  it("只给运行了该 storageName 的 document 打开 Port 并投递", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);
    delivery.register(target(1, 5), []);
    delivery.register(target(2, 0), ["s2"]);

    await delivery.push(update("s1"));

    expect(ports.map((p) => [p.tabId, p.options])).toEqual([[1, { frameId: 0, documentId: "doc-0" }]]);
    expect(delivered()).toEqual([[1, "doc-0", "s1"]]);
  });

  it("同一 document 的后续更新复用同一个 Port，按写入顺序送达", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);

    await delivery.push(update("s1", undefined, "a"));
    await delivery.push(update("s1", undefined, "b"));
    await delivery.push(update("s1", undefined, "c"));

    expect(opened()).toEqual([[1, "doc-0"]]);
    expect(delivered().map(([, , id]) => id)).toEqual(["a", "b", "c"]);
  });

  it("发起写入的 document 尚未登记时也会收到，保证 GM.setValue 的回执", async () => {
    const delivery = new ValueUpdateDelivery();

    await delivery.push(update("s1", { runFlag: "f", tabId: 3, frameId: 2, documentId: "early-doc" }));

    expect(delivered()).toEqual([[3, "early-doc", "s1"]]);
  });

  it("发起写入的 document 已登记时只收到一次", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);

    await delivery.push(update("s1", { runFlag: "f", tabId: 1, frameId: 0, documentId: doc(0) }));

    expect(delivered()).toEqual([[1, "doc-0", "s1"]]);
  });

  // 没有变化的写入只剩回执的作用，其他页面收到后什么都不做
  it("值没有变化的写入只回执发起写入的 document，不投递给其他运行该 storageName 的 document", async () => {
    const delivery = new ValueUpdateDelivery();
    for (let tabId = 1; tabId <= 3; tabId++) delivery.register(target(tabId, 0), ["s1"]);
    const sender = { runFlag: "f", tabId: 2, frameId: 0, documentId: doc(0) };

    await delivery.push({ ...update("s1", sender, "unchanged"), valueUpdated: false });
    expect(delivered()).toEqual([[2, "doc-0", "unchanged"]]);

    await delivery.push(update("s1", sender, "changed"));
    expect(delivered().filter(([, , id]) => id === "changed")).toHaveLength(3);
  });

  // 子 frame 跳到新页面后、新页面 pageLoad 登记完成前，旧页面的登记还在；
  // early-start 脚本此时写值，回执必须发给新页面的 document，而不是被并进同一 frameId 的旧 document
  it("发起方与同一 frame 里尚未清掉的旧 document 不同时，两个 document 各自收到", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register({ tabId: 1, frameId: 5, documentId: "old-doc" }, ["s1"]);

    await delivery.push(update("s1", { runFlag: "f", tabId: 1, frameId: 5, documentId: "new-doc" }));

    expect(delivered()).toEqual([
      [1, "old-doc", "s1"],
      [1, "new-doc", "s1"],
    ]);
  });

  it("缺少 documentId 时按 frameId 打开 Port", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register({ tabId: 1, frameId: 4 }, ["s1"]);

    await delivery.push(update("s1"));

    expect(ports.map((p) => p.options)).toEqual([{ frameId: 4 }]);
    expect(delivered()).toEqual([[1, "frame:4", "s1"]]);
  });
});

describe("ValueUpdateDelivery Port 断开", () => {
  it("页面一侧断开（document 已销毁）后移出投递表，不再为它打开 Port", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);
    delivery.register(target(1, 1), ["s1"]);
    await delivery.push(update("s1", undefined, "a"));

    portOf("doc-1").closeFromPage();
    await delivery.push(update("s1", undefined, "b"));

    expect(opened()).toEqual([
      [1, "doc-0"],
      [1, "doc-1"],
    ]);
    expect(delivered()).toEqual([
      [1, "doc-0", "a"],
      [1, "doc-0", "b"],
      [1, "doc-1", "a"],
    ]);
  });

  it("旧 document 的 Port 断开不会移除同一 frameId 下新 document 的登记", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register({ tabId: 1, frameId: 5, documentId: "old-doc" }, ["s1"]);
    await delivery.push(update("s1", undefined, "a"));
    // 子 frame 跳转：新页面登记后，旧页面的 Port 才被浏览器断开
    delivery.register({ tabId: 1, frameId: 5, documentId: "new-doc" }, ["s1"]);

    portOf("old-doc").closeFromPage();
    await delivery.push(update("s1", undefined, "b"));

    expect(delivered()).toEqual([
      [1, "old-doc", "a"],
      [1, "new-doc", "b"],
    ]);
  });

  it("断开后重新登记的 document（bfcache 还原）会重新打开 Port", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);
    await delivery.push(update("s1", undefined, "a"));
    // 进入 bfcache：浏览器断开 Port；还原时 pageShow 带上仍在运行的 storageName 重新登记
    portOf("doc-0").closeFromPage();
    delivery.register(target(1, 0), ["s1"]);

    await delivery.push(update("s1", undefined, "b"));

    expect(opened()).toEqual([
      [1, "doc-0"],
      [1, "doc-0"],
    ]);
    expect(delivered().map(([, , id]) => id)).toEqual(["a", "b"]);
  });
});

describe("ValueUpdateDelivery 登记收敛到仍在显示的 document", () => {
  it("快速跳转时，旧 document 迟到的查询结果不覆盖新 document 的登记", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.dropTab(1);
    const finishOld = delivery.beginLoad({ tabId: 1, frameId: 0, documentId: "old-doc" });
    delivery.dropTab(1);
    const finishNew = delivery.beginLoad({ tabId: 1, frameId: 0, documentId: "new-doc" });
    finishNew(["s1"]);
    finishOld(["s2"]);

    await delivery.push(update("s1"));

    expect(delivered()).toEqual([[1, "new-doc", "s1"]]);
  });

  // 标签页关闭后不会再有 onRemoved，此时登记回来的记录会一直留着，之后每次写入都要白连一次
  it("查询期间标签页已关闭时，迟到的查询结果不会重新登记", async () => {
    const delivery = new ValueUpdateDelivery();
    const finish = delivery.beginLoad(target(1, 0));
    delivery.dropTab(1);
    finish(["s1"]);

    await delivery.push(update("s1"));

    expect(opened()).toEqual([]);
  });

  // 缺少 documentId 时分不清断开的是旧页面还是新页面，不能因此让新页面收不到更新
  it("缺少 documentId 时，旧页面的 Port 在新页面查询期间断开，新页面查完后仍会登记", async () => {
    const delivery = new ValueUpdateDelivery();
    const frame = { tabId: 1, frameId: 4 };
    delivery.register(frame, ["s1"]);
    await delivery.push(update("s1", undefined, "a"));
    const finish = delivery.beginLoad(frame);
    ports[0].closeFromPage();
    finish(["s1"]);

    await delivery.push(update("s1", undefined, "b"));

    expect(delivered().map(([, , id]) => id)).toEqual(["a", "b"]);
  });

  it("bfcache 还原先于旧 Port 的断开到达时，迟到的断开不移除还原后的登记", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);
    await delivery.push(update("s1", undefined, "a"));
    const stale = portOf("doc-0");
    delivery.restoreDocument(target(1, 0), ["s1"]);

    await delivery.push(update("s1", undefined, "b"));
    stale.closeFromPage();
    await delivery.push(update("s1", undefined, "c"));

    expect(ports.map((p) => p.sent.filter((m) => m.data).map((m) => m.data!.id))).toEqual([["a"], ["b", "c"]]);
  });

  it("快照与值更新走同一个 Port，按发出顺序到达", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.restoreDocument(target(1, 0), ["s1"]);

    await delivery.sendSnapshot(target(1, 0), { uuid: "u", storageName: "s1", value: { k: 1 } });
    await delivery.push(update("s1"));

    expect(ports).toHaveLength(1);
    expect(ports[0].sent.slice(1).map((m) => m.action)).toEqual(["runtime/valueSnapshot", "runtime/valueUpdate"]);
  });
});

// 扩展消息上限 64 MiB：每条更新都带新旧值，单条也可能超限，此时 postMessage 同步抛出，Port 本身仍然可用
describe("ValueUpdateDelivery 消息被拒", () => {
  it("单条更新超过上限被拒时只跳过这一条，后续更新照常从同一个 Port 送达", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);
    await delivery.push(update("s1", undefined, "a"));

    portOf("doc-0").rejectPost = new Error("Message exceeded maximum allowed size of 64MiB.");
    await delivery.push(update("s1", undefined, "huge"));
    await delivery.push(update("s1", undefined, "b"));

    expect(opened()).toEqual([[1, "doc-0"]]);
    expect(delivered().map(([, , id]) => id)).toEqual(["a", "b"]);
  });
});

describe("ValueUpdateDelivery 页面生命周期", () => {
  it.each([
    ["关闭", () => chrome.tabs.remove(1)],
    // 标签页被丢弃后重新激活等情况下，浏览器用新 tabId 替换旧的，旧 tabId 不会再触发 onRemoved
    [
      "被替换",
      () => (chrome.tabs as unknown as { hook: { emit: (...a: unknown[]) => void } }).hook.emit("replace", 9, 1),
    ],
  ])("浏览器通知标签页%s后不再向它投递", async (_label, trigger) => {
    const delivery = new ValueUpdateDelivery();
    delivery.init();
    delivery.register(target(1, 0), ["s1"]);
    delivery.register(target(2, 0), ["s1"]);

    trigger();

    await delivery.push(update("s1"));
    expect(opened().map(([tabId]) => tabId)).toEqual([2]);
  });
});

describe("ValueUpdateDelivery Service Worker 重启", () => {
  it("新实例从 storage.session 恢复投递目标", async () => {
    const before = new ValueUpdateDelivery();
    before.register(target(1, 0), ["s1"]);
    before.register(target(1, 4), []);
    await before.push(update("warm-up"));

    const after = new ValueUpdateDelivery();
    await after.push(update("s1"));

    expect(delivered()).toEqual([[1, "doc-0", "s1"]]);
  });

  it("恢复前已重新载入的标签页不会混入旧页面的 document，其他 frame 的登记会合并", async () => {
    const before = new ValueUpdateDelivery();
    before.register(target(1, 0), ["s1"]);
    before.register(target(2, 0), ["s1"]);
    await before.push(update("warm-up"));

    const after = new ValueUpdateDelivery();
    after.dropTab(1);
    after.register(target(2, 7), ["s1"]);
    await after.push(update("s1"));

    expect(delivered()).toEqual([
      [2, "doc-7", "s1"],
      [2, "doc-0", "s1"],
    ]);
  });

  // 广告等 iframe 反复载入时，没有脚本的 frame 不值得每次都重写一遍持久化记录
  it("只持久化运行脚本的 frame，没有脚本的 frame 登记不写 storage.session", async () => {
    const delivery = new ValueUpdateDelivery();
    delivery.register(target(1, 0), ["s1"]);
    await delivery.push(update("warm-up"));
    const setSpy = vi.spyOn(chrome.storage.session, "set");

    for (let frameId = 1; frameId <= 3; frameId++) delivery.register(target(1, frameId), []);
    await delivery.push(update("warm-up"));

    expect(setSpy).not.toHaveBeenCalled();
    expect(await chrome.storage.session.get(null)).toEqual({
      "valueUpdateTargets:1": { 0: { documentId: "doc-0", storageNames: ["s1"] } },
    });
  });

  // SW 冷启动时读 storage.session 需要时间，期间同一标签页的各个 frame 会陆续登记
  it("恢复期间同一标签页的多次登记只写一次 storage.session，内容包含全部 frame", async () => {
    let finishList!: (keys: string[]) => void;
    vi.spyOn(cacheInstance, "list").mockReturnValue(new Promise((resolve) => (finishList = resolve)));
    const setSpy = vi.spyOn(chrome.storage.session, "set");
    const delivery = new ValueUpdateDelivery();
    for (let frameId = 0; frameId < 40; frameId++) {
      delivery.register(target(1, frameId), ["s1"]);
      await Promise.resolve();
    }
    finishList([]);
    await delivery.push(update("warm-up"));

    expect(setSpy).toHaveBeenCalledTimes(1);
    const persisted = async () =>
      Object.keys((await chrome.storage.session.get(null))["valueUpdateTargets:1"] as object).length;
    expect(await persisted()).toBe(40);

    // 之后的登记仍会写入
    delivery.register(target(1, 40), ["s1"]);
    await delivery.push(update("warm-up"));
    expect(await persisted()).toBe(41);
  });

  it("关闭的标签页也从 storage.session 移除", async () => {
    const before = new ValueUpdateDelivery();
    before.register(target(1, 0), ["s1"]);
    before.dropTab(1);
    await before.push(update("warm-up"));

    const after = new ValueUpdateDelivery();
    await after.push(update("s1"));

    expect(ports).toEqual([]);
  });
});
