import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ValueDAO, ValueRecord, type Value } from "./value";

const NAME = "store";
const HEAD = `value:${NAME}`;

const makeData = (count: number, length: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`key_${i}`, `${i}_`.padEnd(length, "x")]));
const makeValue = (data: Value["data"]): Value => ({
  uuid: "u",
  storageName: NAME,
  data,
  createtime: 1,
  updatetime: 2,
});
const stored = () => chrome.storage.local.get() as Promise<Record<string, any>>;
const shardCount = async () => (await stored())[HEAD]?.shards ?? 1;
const shardKeys = async () => (await chrome.storage.local.getKeys()).filter((key) => key.startsWith("valueShard:"));

const setLastError = (message?: string) => {
  (chrome.runtime as { lastError?: chrome.runtime.LastError }).lastError = message ? { message } : undefined;
};

describe("ValueDAO", () => {
  let dao: ValueDAO;
  const write = async (changes: Record<string, unknown>) => {
    const record = (await dao.open(NAME)) ?? new ValueRecord(makeValue({}), [{}]);
    const stale = await dao.commit(NAME, record, new Map(Object.entries(changes)));
    if (stale) await dao.dropShards(NAME, stale);
  };
  const read = async () => (await new ValueDAO().get(NAME))?.data;

  beforeEach(async () => {
    await chrome.storage.local.clear();
    dao = new ValueDAO();
    dao.enableEntryCache(2);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("存储布局", () => {
    it("小数据保持原有的整条格式", async () => {
      await write({ a: 1, b: { c: [null, "x"] } });
      expect(await stored()).toEqual({ [HEAD]: makeValue({ a: 1, b: { c: [null, "x"] } }) });
    });

    it.each([
      ["约 1 MB", 1000, 1000, 32],
      ["大量小 key：按 key 数量而不只按字节分片", 5000, 20, 16],
      ["单个大值拆不开，不分片", 1, 1_000_000, 1],
      ["超过上限时固定为 64 片", 5000, 1000, 64],
    ])("%s", async (_name, count, length, shards) => {
      const data = makeData(count, length);
      await write(data);
      expect(await shardCount()).toBe(shards);
      expect(await shardKeys()).toHaveLength(shards === 1 ? 0 : shards);
      expect(await read()).toEqual(data);
    });

    it("升级前的整条大数据可直接读取，首次写入时转换且内容不变", async () => {
      const data = makeData(300, 1000);
      await chrome.storage.local.set({ [HEAD]: makeValue(data) });
      expect(await dao.get(NAME)).toEqual(makeValue(data));
      expect(await shardCount()).toBe(1);

      await write({ key_0: "new" });
      expect(await shardCount()).toBe(8);
      expect((await stored())[HEAD]).not.toHaveProperty("data");
      expect(await new ValueDAO().get(NAME)).toEqual(makeValue({ ...data, key_0: "new" }));
    });
  });

  // Firefox 的消息与存储使用结构化克隆，BigInt 能一路传到这里，而 JSON.stringify 会对它抛错
  it("可以写入各种基本类型", async () => {
    const data = { bigint: 1n, nan: NaN, zero: 0, no: false, nil: null, empty: "" };
    await write(data);
    await write({ zero: 1 });
    expect(await read()).toEqual({ ...data, zero: 1 });
  });

  it("分片后修改一个 key 只写头记录和它所在的分片", async () => {
    await write(makeData(1000, 1000));
    const set = vi.spyOn(chrome.storage.local, "set");
    await write({ key_1: "new" });
    expect(set).toHaveBeenCalledTimes(1);
    const keys = Object.keys(set.mock.calls[0][0]);
    expect(keys).toHaveLength(2);
    expect(keys).toContain(HEAD);
  });

  // 期望值由独立实现算出。哈希或分片 key 的格式一旦改变，已落盘的数据就读不到了
  it("key 所在的分片是持久化格式，不能改变", async () => {
    const expected = { "": 1, key_0: 6, token: 3, 设置: 7, "😀": 1, "a.b:c": 4 };
    await write({ ...makeData(300, 1000), ...Object.fromEntries(Object.keys(expected).map((key) => [key, "golden"])) });
    const all = await stored();
    for (const [key, index] of Object.entries(expected)) {
      expect(all[`valueShard:8:${index}:${NAME}`]).toHaveProperty([key], "golden");
    }
  });

  describe("扩容与缩容", () => {
    it("片数随数据增长，内容不变且不留旧分片", async () => {
      const data = makeData(1000, 1000);
      const entries = Object.entries(data);
      const counts: number[] = [];
      for (let i = 0; i < entries.length; i += 100) {
        await write(Object.fromEntries(entries.slice(i, i + 100)));
        counts.push(await shardCount());
      }
      expect(counts[0]).toBe(1);
      expect(counts).toEqual([...counts].sort((a, b) => a - b));
      expect(counts.at(-1)).toBe(32);
      expect(await shardKeys()).toHaveLength(32);
      expect(await read()).toEqual(data);
    });

    it("降到所需片数的 1/4 才缩容，删掉的值不再留在存储里", async () => {
      const data = makeData(1000, 1000);
      await write(data);
      const remove = (from: number, to: number) =>
        write(
          Object.fromEntries(
            Object.keys(data)
              .slice(from, to)
              .map((key) => [key, undefined])
          )
        );

      await remove(0, 500);
      expect(await shardCount()).toBe(32);
      expect(JSON.stringify(await stored())).not.toContain('"key_0"');

      await remove(500, 800);
      expect(await shardCount()).toBe(4);
      expect(await shardKeys()).toHaveLength(4);
      expect(await read()).toEqual(Object.fromEntries(Object.entries(data).slice(800)));

      await remove(800, 999);
      expect(await stored()).toEqual({ [HEAD]: { ...makeValue({ key_999: data.key_999 }), generation: 2 } });
      expect(await new ValueDAO().get(NAME)).toEqual(makeValue({ key_999: data.key_999 }));
    });

    it("缩容时只提交头记录和新布局的分片", async () => {
      const data = makeData(1000, 1000);
      await write(data);
      const set = vi.spyOn(chrome.storage.local, "set");
      await write(
        Object.fromEntries(
          Object.keys(data)
            .slice(0, 800)
            .map((key) => [key, undefined])
        )
      );
      expect(set).toHaveBeenCalledTimes(1);
      expect(Object.keys(set.mock.calls[0][0]).sort()).toEqual(
        [HEAD, ...[0, 1, 2, 3].map((index) => `valueShard:4.1:${index}:${NAME}`)].sort()
      );
    });

    it("在分片边界附近反复增删不会反复重排", async () => {
      await write(makeData(150, 1000));
      const shards = await shardCount();
      expect(shards).toBeGreaterThan(1);
      for (let i = 0; i < 3; i++) {
        await write(Object.fromEntries(Array.from({ length: 80 }, (_, n) => [`key_${n}`, undefined])));
        expect(await shardCount()).toBe(shards);
        await write(makeData(80, 1000));
        expect(await shardCount()).toBe(shards);
      }
    });

    it("旧分片还没删除时读到的是新布局；清理不会删掉正在使用的分片", async () => {
      const data = makeData(300, 1000);
      await write(data);
      const more = Object.fromEntries(Object.entries(makeData(1000, 1000)).slice(300));
      const stale = await dao.commit(NAME, (await dao.open(NAME))!, new Map(Object.entries(more)));

      expect(stale).toEqual({ shards: 8 });
      expect(await shardKeys()).toHaveLength(8 + 32);
      expect(await read()).toEqual({ ...data, ...more });

      await dao.dropShards(NAME, (await dao.open(NAME))!.layout);
      expect(await read()).toEqual({ ...data, ...more });
      await dao.dropShards(NAME, stale!);
      expect(await shardKeys()).toHaveLength(32);
      expect(await read()).toEqual({ ...data, ...more });
    });
  });

  it("另一方重排回相同片数后，带着旧缓存的一方写入时改用新布局，不丢失数据", async () => {
    const data = makeData(300, 1000);
    await write(data);
    dao.sharedWithPeer = async () => true;
    const peer = new ValueDAO();
    await peer.save(NAME, makeValue({ ...data, key_0: "peer" }));
    expect(await shardCount()).toBe(8);

    await write({ mine: 1 });
    expect(await read()).toEqual({ ...data, key_0: "peer", mine: 1 });
  });

  it("反复重排后删除，不残留任何分片", async () => {
    for (let i = 0; i < 6; i++) {
      const stale = (await dao.open(NAME)) ?? new ValueRecord(makeValue({}), [{}]);
      const changes = i % 2 ? Object.keys(makeData(1000, 1000)).map((key) => [key, undefined] as const) : [];
      // 不清理旧分片，模拟每次都在清理前中断
      await dao.commit(NAME, stale, new Map(i % 2 ? changes : Object.entries(makeData(1000, 1000))));
    }
    expect((await shardKeys()).length).toBeGreaterThan(32);
    await dao.delete(NAME);
    expect(await stored()).toEqual({});
  });

  // 普通窗口与隐身窗口的 SW 没有共用的锁，核对头记录与删除之间另一方可能又重排过
  it.each([
    ["直接缩回", false],
    ["先合并成整条再扩容", true],
  ])("核对头记录之后另一方重排回相同片数（%s），清理不会删掉它的分片", async (_name, merge) => {
    const data = makeData(300, 1000);
    const more = Object.fromEntries(Object.entries(makeData(1000, 1000)).slice(300));
    const cleared = (values: object) => Object.fromEntries(Object.keys(values).map((key) => [key, undefined]));
    await write(data);
    const stale = (await dao.commit(NAME, (await dao.open(NAME))!, new Map(Object.entries(more))))!;

    const peer = new ValueDAO();
    const peerWrite = async (changes: Record<string, unknown>) =>
      peer.commit(NAME, (await peer.open(NAME))!, new Map(Object.entries(changes)));
    const get = chrome.storage.local.get.bind(chrome.storage.local) as (...args: any[]) => any;
    vi.spyOn(chrome.storage.local, "get").mockImplementationOnce(((key: string, callback: (r: unknown) => void) =>
      get(key, async (result: unknown) => {
        if (merge) {
          await peerWrite(cleared({ ...data, ...more }));
          await peerWrite(data);
        } else {
          await peerWrite(cleared(more));
        }
        callback(result);
      })) as any);
    await dao.dropShards(NAME, stale);

    expect(await shardCount()).toBe(8);
    expect(await read()).toEqual(data);
  });

  it("删除后不残留任何分片，包括中断留下的旧分片", async () => {
    await write(makeData(300, 1000));
    await dao.commit(NAME, (await dao.open(NAME))!, new Map(Object.entries(makeData(1000, 1000))));
    await dao.delete(NAME);
    expect(await stored()).toEqual({});
    expect(await dao.get(NAME)).toBeUndefined();
  });

  it("整体保存会替换原有内容并清掉旧分片", async () => {
    await dao.save(NAME, makeValue(makeData(1000, 1000)));
    await dao.save(NAME, makeValue({ a: 1 }));
    expect(await stored()).toEqual({ [HEAD]: { ...makeValue({ a: 1 }), generation: 1 } });
    expect(await dao.get(NAME)).toEqual(makeValue({ a: 1 }));
  });

  it.each([
    ["整条", makeData(2, 10)],
    ["已分片", makeData(300, 1000)],
  ])("%s：写入失败时报错，缓存与存储都保持原值", async (_name, data) => {
    await write(data);
    vi.spyOn(chrome.storage.local, "set").mockImplementationOnce(((_items: unknown, callback: () => void) => {
      setLastError("disk full");
      callback();
      setLastError();
    }) as typeof chrome.storage.local.set);
    await expect(write({ key_0: "new" })).rejects.toThrow("disk full");
    expect((await dao.get(NAME))?.data).toEqual(data);
    expect(await read()).toEqual(data);
  });

  it("分片缺失时报错，不返回残缺数据", async () => {
    await write(makeData(300, 1000));
    await chrome.storage.local.remove([(await shardKeys())[0]]);
    await expect(read()).rejects.toThrow(NAME);
  });

  it("读取头记录后布局被改变时，按新布局重新读取", async () => {
    const data = makeData(300, 1000);
    await write(data);
    const get = chrome.storage.local.get.bind(chrome.storage.local) as (...args: any[]) => any;
    vi.spyOn(chrome.storage.local, "get").mockImplementationOnce(((key: string, callback: (r: unknown) => void) =>
      get(key, async (result: unknown) => {
        await dao.save(NAME, makeValue({ a: 1 }));
        callback(result);
      })) as any);
    expect(await read()).toEqual({ a: 1 });
  });

  it.each([
    ["片数不变", { added: 1 }],
    ["片数改变但旧分片尚未清理", Object.fromEntries(Object.entries(makeData(1000, 1000)).slice(300))],
  ])("读取头记录后另一方写入（%s），读到的统计与内容仍来自同一版本", async (_name, changes) => {
    const data = makeData(300, 1000);
    await write(data);
    const get = chrome.storage.local.get.bind(chrome.storage.local) as (...args: any[]) => any;
    vi.spyOn(chrome.storage.local, "get").mockImplementationOnce(((key: string, callback: (r: unknown) => void) =>
      get(key, async (result: unknown) => {
        await dao.commit(NAME, (await dao.open(NAME))!, new Map(Object.entries(changes)));
        callback(result);
      })) as any);
    const record = (await new ValueDAO().open(NAME))!;
    expect(record.toValue().data).toEqual({ ...data, ...changes });
    expect(record.stats.count).toBe(record.keys().length);
  });

  describe("缓存", () => {
    it("命中缓存时不读存储，返回的数据可随意修改", async () => {
      await write({ a: 1 });
      const get = vi.spyOn(chrome.storage.local, "get");
      (await dao.get(NAME))!.data.a = 2;
      expect((await dao.get(NAME))!.data).toEqual({ a: 1 });
      expect(get).not.toHaveBeenCalled();
    });

    it("超出上限时丢弃最久未用的条目，再读取仍得到存储中的值", async () => {
      await write({ a: 1 });
      await dao.get("other-1");
      await dao.get("other-2");
      expect(await dao.peek(NAME)).toBeUndefined();
      expect((await dao.get(NAME))?.data).toEqual({ a: 1 });
    });

    // 同页脚本数超过上限时，若读取一开始就占用位置，后面的条目会在用到之前逐个被挤出，命中率变为 0（#1920）
    it("同时读取的条目数超过上限时，已缓存的条目仍能命中", async () => {
      const names = ["n-0", "n-1", "n-2"];
      const loadAll = () => Promise.all(names.map((name) => dao.get(name)));
      await chrome.storage.local.set(Object.fromEntries(names.map((name) => [`value:${name}`, makeValue({ name })])));
      await loadAll();
      const get = vi.spyOn(chrome.storage.local, "get");

      expect((await loadAll()).map((value) => value?.data.name)).toEqual(names);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it("同时读取同一个条目只访问一次存储", async () => {
      await chrome.storage.local.set({ [HEAD]: makeValue({ a: 1 }) });
      const get = vi.spyOn(chrome.storage.local, "get");
      await Promise.all([dao.get(NAME), dao.get(NAME)]);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it("读取未返回时发生的写入不会被旧的读取结果覆盖", async () => {
      let finishRead!: () => void;
      vi.spyOn(chrome.storage.local, "get").mockImplementationOnce(((_: string, callback: (r: unknown) => void) => {
        finishRead = () => callback({ [HEAD]: makeValue({ a: "old" }) });
      }) as any);
      const reading = dao.get(NAME);
      await dao.commit(NAME, new ValueRecord(makeValue({}), [{}]), new Map([["a", "new"]]));
      finishRead();
      await reading;
      expect((await dao.get(NAME))?.data).toEqual({ a: "new" });
    });

    it("peek 不访问存储；reload 能识别布局变化", async () => {
      await write({ a: 1 });
      const data = makeData(300, 1000);
      await new ValueDAO().save(NAME, makeValue(data));
      expect((await dao.peek(NAME))?.data).toEqual({ a: 1 });
      expect((await dao.reload(NAME))?.data).toEqual(data);
      expect((await dao.peek(NAME))?.data).toEqual(data);
    });

    it("读取失败时报错，下一次读取会重试", async () => {
      await chrome.storage.local.set({ [HEAD]: makeValue({ a: 1 }) });
      vi.spyOn(chrome.storage.local, "get").mockImplementationOnce(((_: string, callback: (r: unknown) => void) => {
        setLastError("read failed");
        callback({});
        setLastError();
      }) as any);
      await expect(dao.get(NAME)).rejects.toThrow("read failed");
      expect((await dao.get(NAME))?.data).toEqual({ a: 1 });
    });
  });
});
