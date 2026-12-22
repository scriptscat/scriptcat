type StorageRecord = Partial<Record<string, any>>;

function getAllStorage(): Promise<StorageRecord> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get((result: StorageRecord | undefined) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message || "chrome.storage.local.get failed"));
        return;
      }
      resolve(result || {});
    });
  });
}

// 按前缀读取一个或多个类型。整库读取会把脚本代码、资源和 GM 值一并反序列化进内存，因此先列出 key 再读取需要的部分
async function readByPrefixes(prefixes: string[]): Promise<Map<string, StorageRecord>> {
  const records = new Map<string, StorageRecord>(prefixes.map((prefix) => [prefix, {}]));
  // getKeys 需要 Chrome 130 / Firefox 143，更低版本只能整库读取后丢弃不需要的部分
  const all = typeof chrome.storage.local.getKeys === "function" ? undefined : await getAllStorage();
  const prefixByKey = new Map<string, string>();
  for (const key of all ? Object.keys(all) : await chrome.storage.local.getKeys()) {
    const prefix = prefixes.find((prefix) => key.startsWith(prefix));
    if (prefix !== undefined) prefixByKey.set(key, prefix);
  }
  const data = all ?? (await getStorageRecord([...prefixByKey.keys()]));
  for (const [key, prefix] of prefixByKey) {
    if (key in data) records.get(prefix)![key] = data[key];
  }
  return records;
}

// ---- 整类缓存：数据小、读取频繁的类型（脚本元数据、权限等），整类常驻内存 ----

const typeCaches = new Map<string, Promise<StorageRecord>>();
// 已开启缓存、尚未加载的类型
const unloadedPrefixes = new Set<string>();
let nextScan: { prefixes: Set<string>; result: Promise<Map<string, StorageRecord>> } | undefined;

// 列出 key 的耗时随整个库的大小增长，所以同一轮里发起的整类读取合并成一次扫描，并顺带装入所有待加载的缓存。
// 扫描在调用之后才开始，调用方在此之前完成的写入一定能读到
function readType(prefix: string): Promise<StorageRecord> {
  if (!nextScan) {
    const prefixes = new Set<string>();
    const result = Promise.resolve().then(() => {
      nextScan = undefined;
      const cachePrefixes = [...unloadedPrefixes];
      unloadedPrefixes.clear();
      const reading = readByPrefixes([...new Set([...prefixes, ...cachePrefixes])]);
      for (const prefix of cachePrefixes) {
        const record = reading.then((records) => records.get(prefix)!);
        typeCaches.set(prefix, record);
        // 错误由 result 抛给调用方，这里只负责让下一次读取重试
        record.catch(() => typeCaches.delete(prefix));
      }
      return reading;
    });
    nextScan = { prefixes, result };
  }
  nextScan.prefixes.add(prefix);
  return nextScan.result.then((records) => records.get(prefix)!);
}

function loadTypeCache(prefix: string): Promise<StorageRecord> {
  const loaded = typeCaches.get(prefix);
  if (loaded) return loaded;
  unloadedPrefixes.add(prefix);
  return readType(prefix);
}

// ---- 条目缓存：单条数据可能很大、但会被反复读写的类型（GM 值），只保留最近用到的条目 ----

class EntryCache {
  private readonly entries = new Map<string, Promise<any>>();

  constructor(private readonly limit: number) {}

  peek(key: string): Promise<any> | undefined {
    return this.entries.get(key);
  }

  // 缓存的是读取的 Promise：读取期间发生的写入会替换它，迟到的旧结果不会再写回缓存
  read(key: string): Promise<any> {
    const cached = this.entries.get(key);
    const value = cached ?? getStorage(key);
    this.set(key, value);
    if (!cached) {
      value.catch(() => {
        if (this.entries.get(key) === value) this.entries.delete(key);
      });
    }
    return value;
  }

  set(key: string, value: Promise<any>) {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.limit) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  delete(key: string) {
    this.entries.delete(key);
  }
}

// 同一类型的多个 DAO 实例共用一份
const entryCaches = new Map<string, EntryCache>();

const cloneItem = <T>(item: T): T => (item ? Object.assign({}, item) : item);

function saveStorageRecord(record: Partial<Record<string, any>>): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(record, () => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message || "chrome.storage.local.set failed"));
        return;
      }
      resolve();
    });
  });
}

function getStorage(key: string): Promise<any> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(key, (result) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message || "chrome.storage.local.get failed"));
        return;
      }
      resolve(result[key]);
    });
  });
}

function getStorageRecord(keys: string[]): Promise<Partial<Record<string, any>>> {
  if (!keys.length) return Promise.resolve({});
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message || "chrome.storage.local.get failed"));
        return;
      }
      resolve(result);
    });
  });
}

export function deletesStorage(keys: string[]) {
  return new Promise<void>((resolve, reject) => {
    chrome.storage.local.remove(keys, () => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message || "chrome.storage.local.remove failed"));
        return;
      }
      resolve();
    });
  });
}

export abstract class Repo<T> {
  // 开启整类缓存，不重复加载数据
  useCache: boolean = false;

  private entryCache?: EntryCache;

  constructor(protected prefix: string) {
    if (!prefix.endsWith(":")) {
      this.prefix += ":";
    }
  }

  /** 整类数据常驻内存。只用于数据小且读取频繁的类型，代码、资源等大对象不要开启 */
  enableCache() {
    this.useCache = true;
    if (!typeCaches.has(this.prefix)) unloadedPrefixes.add(this.prefix);
  }

  /** 只缓存最近用到的 limit 条，find 仍读取存储 */
  enableEntryCache(limit: number) {
    let entryCache = entryCaches.get(this.prefix);
    if (!entryCache) {
      entryCache = new EntryCache(limit);
      entryCaches.set(this.prefix, entryCache);
    }
    this.entryCache = entryCache;
  }

  protected joinKey(key: string) {
    return this.prefix + key;
  }

  protected loadCache(): Promise<StorageRecord> {
    return loadTypeCache(this.prefix);
  }

  // 返回的条目可能就是缓存里的对象，交给调用方前需要复制
  private async readRecord(joinedKeys: string[]): Promise<StorageRecord> {
    if (this.useCache) return this.loadCache();
    const { entryCache } = this;
    if (entryCache) {
      return Object.fromEntries(
        await Promise.all(joinedKeys.map(async (key) => [key, await entryCache.read(key)] as const))
      );
    }
    return getStorageRecord(joinedKeys);
  }

  private async writeRecord(record: Record<string, T>): Promise<void> {
    await saveStorageRecord(record);
    if (this.useCache) {
      Object.assign(await this.loadCache(), record);
    } else if (this.entryCache) {
      for (const key of Object.keys(record)) this.entryCache.set(key, Promise.resolve(record[key]));
    }
  }

  private async removeKeys(joinedKeys: string[]): Promise<void> {
    await deletesStorage(joinedKeys);
    if (this.useCache) {
      const cache = await this.loadCache();
      for (const key of joinedKeys) delete cache[key];
    } else if (this.entryCache) {
      for (const key of joinedKeys) this.entryCache.delete(key);
    }
  }

  protected async _save(key: string, val: T): Promise<T> {
    await this.writeRecord({ [this.joinKey(key)]: val });
    return val;
  }

  public async get(key: string): Promise<T | undefined> {
    key = this.joinKey(key);
    return cloneItem((await this.readRecord([key]))[key]);
  }

  /** 只返回已在条目缓存中的数据，不读取存储 */
  public async peek(key: string): Promise<T | undefined> {
    return cloneItem(await this.entryCache?.peek(this.joinKey(key)));
  }

  /** 重新读取存储并更新缓存：存储可能被另一个 SW（普通 / 隐身窗口各一个）修改，本 SW 的缓存不知情 */
  public async reload(key: string): Promise<T | undefined> {
    key = this.joinKey(key);
    if (this.entryCache) {
      this.entryCache.delete(key);
      return cloneItem(await this.entryCache.read(key));
    }
    const cache = this.useCache ? await this.loadCache() : undefined;
    const value = await getStorage(key);
    if (cache) {
      if (value === undefined) delete cache[key];
      else cache[key] = value;
    }
    return value;
  }

  public async gets(keys: string[]): Promise<(T | undefined)[]> {
    const joinedKeys = keys.map((key) => this.joinKey(key));
    const record = await this.readRecord(joinedKeys);
    return joinedKeys.map((key) => cloneItem(record[key]));
  }

  public async getRecord(keys: string[]): Promise<Partial<Record<string, T>>> {
    const joinedKeys = keys.map((key) => this.joinKey(key));
    const record = await this.readRecord(joinedKeys);
    return Object.fromEntries(joinedKeys.map((key) => [key, cloneItem(record[key])]));
  }

  /** 未开启整类缓存时每次都要列出全部 key 并读取该类型的所有数据，不要用在高频路径上 */
  public async find(filters?: (key: string, value: T) => boolean): Promise<T[]> {
    const record = await (this.useCache ? this.loadCache() : readType(this.prefix));
    const ret: T[] = [];
    for (const key of Object.keys(record)) {
      if (!filters || filters(key, record[key])) ret.push(cloneItem(record[key]));
    }
    return ret;
  }

  async findOne(filters?: (key: string, value: T) => boolean): Promise<T | undefined> {
    return (await this.find(filters))[0];
  }

  public delete(key: string): Promise<void> {
    return this.removeKeys([this.joinKey(key)]);
  }

  public deletes(keys: string[]): Promise<void> {
    return this.removeKeys(keys.map((key) => this.joinKey(key)));
  }

  // 資料不存在時無法更新, 回傳 false
  // 資料存在時進行Object.assign更新，回傳更新後的資料項目
  async update(key: string, val: Partial<T>): Promise<T | false> {
    return (await this._doUpdates({ [key]: val }))[key];
  }

  updates(keys: string[], val: Partial<T>): Promise<(T | false)[]>;
  updates(items: Record<string, Partial<T>>): Promise<Record<string, T | false>>;
  updates(
    keysOrItems: string[] | Record<string, Partial<T>>,
    val?: Partial<T>
  ): Promise<(T | false)[] | Record<string, T | false>> {
    // 1. 输入归一化：统一转为 Record<string, Partial<T>>
    let items: Record<string, Partial<T>>;
    if (Array.isArray(keysOrItems)) {
      items = {};
      for (const key of keysOrItems) {
        items[key] = val!;
      }
    } else {
      items = keysOrItems;
    }

    // 2. 核心逻辑
    return this._doUpdates(items).then((resultRecord) => {
      // 3. 结果转换：恢复为调用者期望的类型
      if (Array.isArray(keysOrItems)) {
        return keysOrItems.map((key) => resultRecord[key]);
      }
      return resultRecord;
    });
  }

  private async _doUpdates(items: Record<string, Partial<T>>): Promise<Record<string, T | false>> {
    const keys = Object.keys(items);
    const joinedKeys = keys.map((key) => this.joinKey(key));

    // 1. 获取数据源
    const dataSource = await this.readRecord(joinedKeys);

    // 2. 遍历 items，合并数据，收集结果和已修改条目
    const result: Record<string, T | false> = {};
    const saveRecord: Record<string, T> = {};

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const joinedKey = joinedKeys[i];
      const data = dataSource[joinedKey] as T;
      if (data) {
        // 缓存模式下刻意使用Object.assign修改原有对象，以更新缓存中的数据
        Object.assign(data, items[key]);
        saveRecord[joinedKey] = data;
        result[key] = data;
      } else {
        result[key] = false;
      }
    }

    // 3. 批量写入（只包含已修改的条目）
    if (Object.keys(saveRecord).length > 0) {
      await this.writeRecord(saveRecord);
    }

    return result;
  }

  all(): Promise<T[]> {
    return this.find();
  }
}
