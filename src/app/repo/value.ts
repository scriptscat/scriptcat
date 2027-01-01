import { deletesStorage, getStorage, getStorageRecord, saveStorageRecord } from "./repo";

export interface Value {
  uuid: string;
  storageName?: string;
  data: { [key: string]: any };
  createtime: number;
  updatetime: number;
}

export type TGMKeyValue = Record<string, any>;

type ValueMeta = Omit<Value, "data">;
type Shard = Record<string, any>;
type Stats = { weight: number; count: number };
// 分片后存放在 value:<storageName> 的头记录，值在各分片里
type ShardHeader = ValueMeta & Stats & ShardLayout;
// 整条记录也保留 generation，再次分片时才不会用回刚弃用的分片 key
type StoredValue = Value & { generation?: number };
type Stored = ShardHeader | StoredValue | undefined;

/** 一套分片的标识。generation 为 0 时不写入存储，也不出现在分片 key 里 */
export type ShardLayout = { shards: number; generation?: number };

const VALUE_PREFIX = "value:";
// 不能以 value: 开头，否则会被当成值记录
const SHARD_PREFIX = "valueShard:";
const MAX_SHARDS = 64;
// 每片的目标权重。权重只用来决定片数，不等于实际占用的字节数
const SHARD_WEIGHT = 64 * 1024;
const SPLIT_WEIGHT = 128 * 1024;
const MERGE_WEIGHT = 32 * 1024;
// 写入耗时同时取决于字节数和 key 数量：约 600 个小 key 的开销相当于 64 KB 内容
const KEY_WEIGHT = 128;
// 循环使用，使删除时能列出所有可能的分片 key。只需大于「核对头记录到删除旧分片」期间可能发生的重排次数
const GENERATIONS = 4;

const valueKey = (storageName: string) => VALUE_PREFIX + storageName;

// 片数与 generation 写进 key，不同布局的分片互不覆盖
const shardKey = (storageName: string, { shards, generation }: ShardLayout, index: number) =>
  `${SHARD_PREFIX}${shards}${generation ? `.${generation}` : ""}:${index}:${storageName}`;
const shardKeys = (storageName: string, layout: ShardLayout) =>
  Array.from({ length: layout.shards }, (_, i) => shardKey(storageName, layout, i));

// 未分片时没有分片需要区分，片数记为 1
const layoutOf = (stored: Stored): ShardLayout => ({
  shards: stored && "shards" in stored ? stored.shards : 1,
  generation: stored?.generation,
});
const isSameLayout = (a: ShardLayout, b: ShardLayout) =>
  a.shards === b.shards && (a.generation ?? 0) === (b.generation ?? 0);
// 弃用一套分片时换新的 generation：两个 SW 没有共用的锁，即使另一方随即重排回相同片数，也不会用到正在删除的 key
const nextGeneration = ({ shards, generation = 0 }: ShardLayout) =>
  (shards > 1 ? (generation + 1) % GENERATIONS : generation) || undefined;

// FNV-1a，末尾混合高位使低位分布均匀。结果决定 key 存放在哪一片，属于持久化格式，不能更改
function shardIndex(key: string, shards: number): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  return (hash >>> 0) & (shards - 1);
}

function weightOf(key: string, value: unknown): number {
  let length = 0;
  if (typeof value === "string") length = value.length;
  // 数字等基本类型的大小已包含在 KEY_WEIGHT 里
  else if (typeof value === "object") length = JSON.stringify(value).length;
  return KEY_WEIGHT + key.length + length;
}

function measure(shards: readonly Shard[]): Stats {
  let weight = 0;
  let count = 0;
  for (const shard of shards) {
    for (const key of Object.keys(shard)) {
      weight += weightOf(key, shard[key]);
      count++;
    }
  }
  return { weight, count };
}

function nextShardCount(current: number, { weight, count }: Stats): number {
  let needed = 1;
  // 片数不超过 key 数量：少数几个大值再拆也不会变小
  while (needed < MAX_SHARDS && needed < count && needed * SHARD_WEIGHT < weight) needed *= 2;
  if (current === 1) return weight > SPLIT_WEIGHT ? needed : 1;
  if (needed > current) return needed;
  if (weight <= MERGE_WEIGHT) return 1;
  // 缩容条件远严于扩容，避免在边界附近增删时反复重排
  return needed <= current / 4 ? Math.max(needed, 2) : current;
}

function redistribute(shards: readonly Shard[], count: number): Shard[] {
  const result: Shard[] = Array.from({ length: count }, () => ({}));
  for (const shard of shards) {
    for (const key of Object.keys(shard)) result[shardIndex(key, count)][key] = shard[key];
  }
  return result;
}

/** key 是否存放着该储存空间的值，供页面订阅变更。改动分片内的值不一定改变头记录，所以分片的 key 也算 */
export function isValueStorageKey(storageName: string, key: string): boolean {
  if (key === valueKey(storageName)) return true;
  if (!key.startsWith(SHARD_PREFIX)) return false;
  // storageName 可以含冒号，按 shardKey 的格式还原后再比较
  const [layout, index] = key.slice(SHARD_PREFIX.length).split(":", 2);
  const [shards, generation] = layout.split(".").map(Number);
  return key === shardKey(storageName, { shards, generation }, Number(index));
}

/** 某个 storageName 的一份只读快照。未分片时只有一片 */
export class ValueRecord {
  constructor(
    readonly meta: ValueMeta,
    readonly shards: readonly Shard[],
    private knownStats?: Stats,
    readonly generation?: number
  ) {}

  get layout(): ShardLayout {
    return { shards: this.shards.length, generation: this.generation };
  }

  // 未分片的记录不保存权重，用到时才计算
  get stats(): Stats {
    this.knownStats ??= measure(this.shards);
    return this.knownStats;
  }

  get(key: string): unknown {
    const shard = this.shards[shardIndex(key, this.shards.length)];
    return Object.hasOwn(shard, key) ? shard[key] : undefined;
  }

  keys(): string[] {
    return this.shards.flatMap((shard) => Object.keys(shard));
  }

  /** 每次都合并出新的 data，调用方可以修改 */
  toValue(): Value {
    return { ...this.meta, data: Object.assign({}, ...this.shards) };
  }
}

// 只保留最近用到的条目：单条记录可能有几 MB，不能让所有脚本的值常驻内存
class RecordCache {
  private readonly entries = new Map<string, Promise<ValueRecord | undefined>>();
  // 读取中的条目，读完才占用 entries 的位置。页面载入会同时读取所有脚本的值，若一开始就占用，
  // 脚本数超过上限时，排在后面的条目会在用到之前逐个被挤出，全部不命中
  private readonly reading = new Map<string, Promise<ValueRecord | undefined>>();

  constructor(private readonly limit: number) {}

  peek(storageName: string) {
    return this.entries.get(storageName) ?? this.reading.get(storageName);
  }

  // 读取期间发生的写入会移除 reading 里的 Promise，迟到的旧结果不会再写回缓存
  read(storageName: string, load: () => Promise<ValueRecord | undefined>) {
    const cached = this.entries.get(storageName);
    if (cached) {
      this.set(storageName, cached);
      return cached;
    }
    const pending = this.reading.get(storageName);
    if (pending) return pending;
    const record = load();
    this.reading.set(storageName, record);
    record.then(
      () => {
        if (this.reading.get(storageName) === record) this.set(storageName, record);
      },
      () => {
        if (this.reading.get(storageName) === record) this.reading.delete(storageName);
      }
    );
    return record;
  }

  set(storageName: string, record: Promise<ValueRecord | undefined>) {
    this.delete(storageName);
    this.entries.set(storageName, record);
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
  }

  delete(storageName: string) {
    this.entries.delete(storageName);
    this.reading.delete(storageName);
  }
}

/**
 * GM 值存储。小数据整条存放在 value:<storageName>；数据变大后该 key 只存头记录，值按 key 的哈希分到多个分片，
 * 修改一个 key 只重写它所在的分片。片数随数据量按 2 的幂伸缩。
 */
export class ValueDAO {
  private cache?: RecordCache;

  /** 存储是否还会被另一个 SW（普通 / 隐身窗口各一个）修改 */
  sharedWithPeer: () => Promise<boolean> = async () => false;

  /** 写入前重新读取存储、换掉缓存里的旧值时调用。之后再比较缓存，已看不出另一个 SW 改过什么 */
  onRefreshed: (storageName: string, before: Value["data"], after: Value["data"]) => void = () => {};

  /** 缓存里没有、改从存储读取时调用。此后缓存的内容不能代表页面持有的旧值：被挤出期间另一个 SW 可能改过 */
  onCacheMiss: (storageName: string) => void = () => {};

  /** 只缓存最近用到的 limit 个 storageName */
  enableEntryCache(limit: number) {
    this.cache = new RecordCache(limit);
  }

  async get(storageName: string): Promise<Value | undefined> {
    return (await this.load(storageName))?.toValue();
  }

  /** 只返回已在缓存中的数据，不读取存储 */
  async peek(storageName: string): Promise<Value | undefined> {
    return (await this.cache?.peek(storageName))?.toValue();
  }

  /** 重新读取存储并更新缓存：存储可能被另一个 SW 修改，本 SW 的缓存不知情 */
  async reload(storageName: string): Promise<Value | undefined> {
    return (await this.refresh(storageName))?.toValue();
  }

  /**
   * 取得用于写入的快照。另一个 SW 可能已经改变布局并删掉旧分片，此时按缓存里的旧布局写回头记录会丢失其余数据，
   * 所以先核对存储里的布局。没有记录或未分片时写入会替换整条记录，核对与重读的开销相同，直接重读。
   */
  async open(storageName: string): Promise<ValueRecord | undefined> {
    const record = await this.load(storageName);
    if (!(await this.sharedWithPeer())) return record;
    if (record && record.shards.length > 1) {
      const stored: Stored = await getStorage(valueKey(storageName));
      if (isSameLayout(layoutOf(stored), record.layout)) return record;
    }
    const refreshed = await this.refresh(storageName);
    if (record) this.onRefreshed(storageName, record.toValue().data, refreshed?.toValue().data ?? {});
    return refreshed;
  }

  /**
   * 在 record 的基础上写入 changes（值为 undefined 表示删除），只写受影响的分片；片数需要变化时重排全部数据。
   * 一次 storage.set 是原子的，中途退出时存储里仍是完整的旧数据或新数据。
   * 重排后返回旧布局，由调用方用 dropShards 清理。
   */
  async commit(
    storageName: string,
    record: ValueRecord,
    changes: ReadonlyMap<string, unknown>
  ): Promise<ShardLayout | undefined> {
    const { meta } = record;
    const current = record.shards.length;
    let shards = [...record.shards];
    let stats = { ...record.stats };
    const touched = new Set<number>();
    for (const [key, value] of changes) {
      const index = shardIndex(key, current);
      if (!touched.has(index)) {
        touched.add(index);
        // 缓存与读取方仍持有原来的分片，写入成功前不能修改
        shards[index] = { ...shards[index] };
      }
      const shard = shards[index];
      if (Object.hasOwn(shard, key)) {
        stats.weight -= weightOf(key, shard[key]);
        stats.count--;
        delete shard[key];
      }
      if (value !== undefined) {
        shard[key] = value;
        stats.weight += weightOf(key, value);
        stats.count++;
      }
    }

    const next = nextShardCount(current, stats);
    let { generation } = record;
    if (next !== current) {
      generation = nextGeneration(record.layout);
      shards = redistribute(shards, next);
      stats = measure(shards);
      // 之前记录的是旧布局的下标，缩容后可能越界
      touched.clear();
      shards.forEach((_, index) => touched.add(index));
    }

    const items: Record<string, unknown> = {};
    const kept = generation ? { generation } : {};
    if (next === 1) {
      items[valueKey(storageName)] = { ...meta, ...kept, data: shards[0] } satisfies StoredValue;
    } else {
      items[valueKey(storageName)] = { ...meta, ...kept, ...stats, shards: next } satisfies ShardHeader;
      for (const index of touched) {
        items[shardKey(storageName, { shards: next, generation }, index)] = shards[index];
      }
    }
    await saveStorageRecord(items);
    this.cache?.set(storageName, Promise.resolve(new ValueRecord(meta, shards, stats, generation)));
    return next !== current && current > 1 ? record.layout : undefined;
  }

  /** 清理重排后不再使用的分片。头记录仍指向该布局时不删除 */
  async dropShards(storageName: string, layout: ShardLayout): Promise<void> {
    const stored: Stored = await getStorage(valueKey(storageName));
    if (stored && isSameLayout(layoutOf(stored), layout)) return;
    await deletesStorage(shardKeys(storageName, layout));
  }

  /** 整体替换 */
  async save(storageName: string, value: Value): Promise<void> {
    const previous = (await this.load(storageName))?.layout ?? { shards: 1 };
    const { data, ...meta } = value;
    await this.commit(
      storageName,
      new ValueRecord(meta, [{}], undefined, nextGeneration(previous)),
      new Map(Object.entries(data))
    );
    if (previous.shards > 1) await this.dropShards(storageName, previous);
  }

  async delete(storageName: string): Promise<void> {
    const keys = [valueKey(storageName)];
    // 重排中断时可能留下其他布局的分片，一并删除
    for (let shards = 2; shards <= MAX_SHARDS; shards *= 2) {
      for (let generation = 0; generation < GENERATIONS; generation++) {
        keys.push(...shardKeys(storageName, { shards, generation }));
      }
    }
    await deletesStorage(keys);
    this.cache?.delete(storageName);
  }

  private load(storageName: string): Promise<ValueRecord | undefined> {
    if (!this.cache) return this.fetch(storageName);
    return this.cache.read(storageName, () => {
      this.onCacheMiss(storageName);
      return this.fetch(storageName);
    });
  }

  private refresh(storageName: string): Promise<ValueRecord | undefined> {
    if (!this.cache) return this.fetch(storageName);
    this.cache.delete(storageName);
    return this.cache.read(storageName, () => this.fetch(storageName));
  }

  private async fetch(storageName: string): Promise<ValueRecord | undefined> {
    // 读到头记录之后布局可能被改变、旧分片被删除，此时按新的头记录重读
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored: Stored = await getStorage(valueKey(storageName));
      if (!stored) return undefined;
      if (!("shards" in stored)) {
        const { data, generation, ...meta } = stored;
        return new ValueRecord(meta, [data], undefined, generation);
      }
      const keys = shardKeys(storageName, layoutOf(stored));
      // 连同头记录一起读：两次读取之间另一个 SW 可能写入过，头记录与分片必须来自同一版本
      const record = await getStorageRecord([valueKey(storageName), ...keys]);
      const header = record[valueKey(storageName)] as Stored;
      if (!header || !("shards" in header) || !isSameLayout(header, stored)) continue;
      const { shards: _shards, generation, weight, count: keyCount, ...meta } = header;
      const shards = keys.map((key) => record[key] as Shard | undefined);
      // 空分片也会写入，读不到就是缺失
      if (shards.every((shard) => shard !== undefined)) {
        return new ValueRecord(meta, shards, { weight, count: keyCount }, generation);
      }
    }
    throw new Error(`value shards missing: ${storageName}`);
  }
}
