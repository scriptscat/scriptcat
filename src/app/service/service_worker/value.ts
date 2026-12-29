import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import { type Script, ScriptDAO, type ValueStore } from "@App/app/repo/scripts";
import { ValueDAO, ValueRecord } from "@App/app/repo/value";
import { TrashScriptDAO } from "@App/app/repo/trash_script";
import type { IGetSender, Group } from "@Packages/message/server";
import { type RuntimeService } from "./runtime";
import { type PopupService } from "./popup";
import { getStorageName } from "@App/pkg/utils/utils";
import type { ValueUpdateDataEncoded, ValueUpdateDataREntry, ValueUpdateSender } from "../content/types";
import { type TDeleteScript } from "../queue";
import { type IMessageQueue } from "@Packages/message/message_queue";
import { CACHE_KEY_SET_VALUE } from "@App/app/cache_key";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import type { TKeyValuePair } from "@App/pkg/utils/message_value";
import { decodeRValue, R_UNDEFINED, encodeRValue } from "@App/pkg/utils/message_value";

export type TSetValuesParams = {
  uuid: string;
  id?: string;
  keyValuePairs: TKeyValuePair[];
  isReplace: boolean;
  ts?: number;
  valueSender?: ValueUpdateSender;
};

// 缓存最近用到的 storageName 数量：够覆盖当前页面与后台脚本的反复读写，又不会让所有脚本的值常驻内存
const VALUE_CACHE_LIMIT = 32;

// 存储与另一个 SW 共用时，重排后延后清理旧分片：对方可能刚核对完片数，正要按旧布局写入
const SHARED_SHARD_CLEANUP_DELAY = 5_000;

type PendingWrite = {
  params: TSetValuesParams;
  config: Script["config"];
  resolve: (entries: ValueUpdateDataREntry[]) => void;
  reject: (e: unknown) => void;
};

// 未保存过的配置项，脚本读到的是默认值。与 getScriptValueDetails 的组装规则一致
const configDefault = (config: Script["config"], key: string): unknown => {
  for (const tabKey of Object.keys(config ?? {})) {
    const tab = config![tabKey];
    if (!(tab instanceof Object) || !key.startsWith(`${tabKey}.`)) continue;
    const value = tab[key.slice(tabKey.length + 1)]?.default;
    if (value !== undefined) return value;
  }
  return undefined;
};

export class ValueService {
  logger: Logger;
  scriptDAO: ScriptDAO = new ScriptDAO();
  valueDAO: ValueDAO = new ValueDAO();
  trashScriptDAO: TrashScriptDAO = new TrashScriptDAO();
  private popup: PopupService | undefined;
  private runtime: RuntimeService | undefined;
  /** 写入落盘后、处理该 storageName 的后续任务之前同步调用，keys 为本次改动的 key */
  onCommitted: (storageName: string, keys: Iterable<string>) => void = () => {};
  // 每个 storageName 正在接收写入的批次
  private readonly openBatches = new Map<string, PendingWrite[]>();

  constructor(
    private group: Group,
    private mq: IMessageQueue
  ) {
    this.logger = LoggerCore.logger().with({ service: "value" });
    this.valueDAO.enableEntryCache(VALUE_CACHE_LIMIT);
  }

  async getScriptValueDetails(script: Script) {
    const ret = await this.valueDAO.get(getStorageName(script));
    const data: { [key: string]: any } = ret?.data ?? {};
    // 和userconfig组装
    const { config } = script;
    if (config) {
      for (const tabKey of Object.keys(config)) {
        const tab = config![tabKey];
        if (!(tab instanceof Object)) {
          continue;
        }
        for (const key of Object.keys(tab)) {
          if (!tab[key]) {
            continue;
          }
          // 动态变量
          if (tab[key].bind) {
            const bindKey = tab[key].bind!.substring(1);
            if (!(bindKey in data)) data[bindKey] = undefined;
          }
          data[`${tabKey}.${key}`] =
            data[`${tabKey}.${key}`] === undefined ? tab[key].default : data[`${tabKey}.${key}`];
        }
      }
    }
    return [data, ret] as const;
  }

  getScriptValue(script: Script): Promise<Record<string, any>> {
    return this.getScriptValueDetails(script).then((res) => res[0]);
  }

  /**
   * 在该 storageName 的写入队列里取当前值并交付，交付完成前不处理后续写入：
   * 之后的写入一定晚于这份快照推送，页面不会被快照覆盖回旧值。
   */
  deliverCurrentValue(script: Script, deliver: (value: Record<string, any>) => Promise<void>): Promise<void> {
    return this.enqueue(getStorageName(script), async () => deliver(await this.getScriptValue(script)));
  }

  /**
   * 存储被另一个 SW 修改后，在写入队列里重新读取并更新缓存，再把前后的值交付出去：
   * 排在前面的写入已经落盘，之后的写入以新值为基础，且晚于这次交付。
   * 旧值只在仍被缓存时才知道，否则 before 为 undefined。
   * beforeRead 在开始读取前同步调用：此后存储再有变化，这次读取不保证包含，须另行重新读取。
   */
  reloadValues(
    storageName: string,
    beforeRead: () => void,
    deliver: (before: ValueStore | undefined, after: ValueStore) => Promise<void>
  ): Promise<void> {
    return this.enqueue(storageName, async () => {
      const before = (await this.valueDAO.peek(storageName))?.data;
      beforeRead();
      const after = (await this.valueDAO.reload(storageName))?.data ?? {};
      await deliver(before, after);
    });
  }

  async pushValueUpdate<T extends ValueUpdateDataEncoded>(script: Script, sendData: T) {
    return this.runtime!.pushValueUpdate(script, sendData);
  }

  // 同一 storageName 的任务按到达顺序逐个执行。之后到达的写入不能并入排在 task 之前的批次
  private enqueue<T>(storageName: string, task: () => Promise<T>): Promise<T> {
    this.openBatches.delete(storageName);
    return stackAsyncTask(`${CACHE_KEY_SET_VALUE}${storageName}`, task);
  }

  // 该 storageName 的队列为空时立即开始，没有防抖延迟。批次在读完当前记录、开始落盘前停止接收请求，
  // 之后到达的请求合并成下一批，每批只落盘一次
  private write(
    storageName: string,
    params: TSetValuesParams,
    config: Script["config"]
  ): Promise<ValueUpdateDataREntry[]> {
    return new Promise((resolve, reject) => {
      const pending: PendingWrite = { params, config, resolve, reject };
      const open = this.openBatches.get(storageName);
      if (open) {
        open.push(pending);
        return;
      }
      const batch = [pending];
      void this.enqueue(storageName, () => this.commitBatch(storageName, batch));
      this.openBatches.set(storageName, batch);
    });
  }

  private async commitBatch(storageName: string, batch: PendingWrite[]) {
    try {
      const stored = await this.valueDAO.open(storageName).finally(() => {
        if (this.openBatches.get(storageName) === batch) this.openBatches.delete(storageName);
      });
      const record = stored ?? this.createRecord(storageName, batch[0].params);
      // 尚未落盘的改动，值为 undefined 表示删除
      const changes = new Map<string, unknown>();
      const results = batch.map(({ params, config }) => this.applyWrite(record, changes, params, config));
      // 首次写入即使没有内容也建立记录，保留 updatetime
      if (!stored || changes.size) {
        const staleShards = await this.valueDAO.commit(storageName, record, changes);
        this.onCommitted(storageName, changes.keys());
        if (staleShards) void this.cleanupShards(storageName, staleShards);
      }
      batch.forEach(({ resolve }, i) => resolve(results[i]));
    } catch (e) {
      batch.forEach(({ reject }) => reject(e));
    }
  }

  private createRecord(storageName: string, { uuid, ts }: TSetValuesParams) {
    const now = Date.now();
    const time = ts ? Math.min(ts, now) : now;
    return new ValueRecord({ uuid, storageName, createtime: time, updatetime: time }, [{}]);
  }

  // 把一个请求的改动并入 changes，返回相对于之前状态的变化
  private applyWrite(
    record: ValueRecord,
    changes: Map<string, unknown>,
    { keyValuePairs, isReplace }: TSetValuesParams,
    config: Script["config"]
  ): ValueUpdateDataREntry[] {
    const entries: ValueUpdateDataREntry[] = [];
    const current = (key: string) => (changes.has(key) ? changes.get(key) : record.get(key));
    const containedKeys = new Set<string>();
    for (const [key, rTyped1] of keyValuePairs) {
      containedKeys.add(key);
      const value = decodeRValue(rTyped1);
      const storedValue = current(key);
      // 默认值不落库，页面却持有它：以它为旧值，否则保存未改动的配置也会触发值变更监听
      const oldValue = storedValue === undefined && !changes.has(key) ? configDefault(config, key) : storedValue;
      // 与默认值相同时仍要保存，脚本以后更新默认值不应改变用户保存过的值
      if (storedValue !== value || oldValue !== value) changes.set(key, value);
      if (oldValue === value) continue;
      entries.push([key, rTyped1, encodeRValue(oldValue)]);
    }
    if (isReplace) {
      // 处理原来有但没有在 keyValuePairs 中的情况
      for (const key of new Set([...record.keys(), ...changes.keys()])) {
        const oldValue = current(key);
        if (containedKeys.has(key) || oldValue === undefined) continue;
        changes.set(key, undefined);
        entries.push([key, R_UNDEFINED, encodeRValue(oldValue)]);
      }
    }
    return entries;
  }

  // 清理失败只会留下不再读取的旧分片，不影响已完成的写入
  private async cleanupShards(storageName: string, shards: number) {
    try {
      if (await this.valueDAO.sharedWithPeer()) {
        await new Promise((resolve) => setTimeout(resolve, SHARED_SHARD_CLEANUP_DELAY));
      }
      await this.enqueue(storageName, () => this.valueDAO.dropShards(storageName, shards));
    } catch (e) {
      this.logger.error("cleanup stale value shards failed", { storageName, shards }, Logger.E(e));
    }
  }

  // 批量设置
  async setValues(params: TSetValuesParams) {
    const { uuid } = params;
    const id = params.id || "";
    const valueSender = params.valueSender || {
      runFlag: "user",
      tabId: -2,
    };
    // 查询出脚本
    const script = await this.scriptDAO.get(uuid);
    if (!script) {
      throw new Error("script not found");
    }
    const storageName = getStorageName(script);
    const entries = await this.write(storageName, params, script.config);
    // 推送到所有加载了本脚本的tab中
    const sendData = {
      id,
      entries,
      uuid,
      storageName,
      sender: valueSender,
      valueUpdated: entries.length > 0,
    } as ValueUpdateDataEncoded;
    this.pushValueUpdate(script, sendData);
    return sendData;
  }

  async setScriptValues(
    params: Pick<TSetValuesParams, "uuid" | "keyValuePairs" | "isReplace" | "ts">,
    _sender: IGetSender
  ) {
    await this.setValues(params);
  }

  init(runtime: RuntimeService, popup: PopupService) {
    this.popup = popup;
    this.runtime = runtime;
    this.group.on("getScriptValue", this.getScriptValue.bind(this));
    this.group.on("setScriptValues", this.setScriptValues.bind(this));

    this.mq.subscribe<TDeleteScript[]>("deleteScripts", async (data) => {
      for (const { storageName } of data) {
        // 判断还有没有其他同名storageName —— 必须同时查回收站,
        // 否则共用 @storagename 的脚本还在回收站等还原时,其 value 会被误删
        const matcher = (_: string, script: Script) => getStorageName(script) === storageName;
        const [alive, trashed] = await Promise.all([this.scriptDAO.find(matcher), this.trashScriptDAO.find(matcher)]);
        if (alive.length === 0 && trashed.length === 0) {
          this.enqueue(storageName, () => this.valueDAO.delete(storageName)).then(() => {
            this.logger.trace("delete value", { storageName });
          });
        }
      }
    });
  }
}
