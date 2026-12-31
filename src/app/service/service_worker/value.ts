import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import { type ConfigGroup, type Script, ScriptDAO, type ValueStore } from "@App/app/repo/scripts";
import { type ShardLayout, ValueDAO, ValueRecord } from "@App/app/repo/value";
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

// 存储与另一个 SW 共用时，重排后延后清理旧分片：对方可能刚核对完布局，正要按旧布局写入
const SHARED_SHARD_CLEANUP_DELAY = 5_000;

type PendingWrite = {
  params: TSetValuesParams;
  onlyMissing: boolean;
  resolve: (entries: ValueUpdateDataREntry[]) => void;
  reject: (e: unknown) => void;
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
    onlyMissing: boolean = false
  ): Promise<ValueUpdateDataREntry[]> {
    return new Promise((resolve, reject) => {
      const pending: PendingWrite = { params, onlyMissing, resolve, reject };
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
      const results = batch.map((pending) => this.applyWrite(record, changes, pending));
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
    { params: { keyValuePairs, isReplace }, onlyMissing }: PendingWrite
  ): ValueUpdateDataREntry[] {
    const entries: ValueUpdateDataREntry[] = [];
    const current = (key: string) => (changes.has(key) ? changes.get(key) : record.get(key));
    const containedKeys = new Set<string>();
    for (const [key, rTyped1] of keyValuePairs) {
      containedKeys.add(key);
      const value = decodeRValue(rTyped1);
      const oldValue = current(key);
      if (oldValue === value || (onlyMissing && oldValue !== undefined)) continue;
      changes.set(key, value);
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
  private async cleanupShards(storageName: string, layout: ShardLayout) {
    try {
      if (await this.valueDAO.sharedWithPeer()) {
        await new Promise((resolve) => setTimeout(resolve, SHARED_SHARD_CLEANUP_DELAY));
      }
      await this.enqueue(storageName, () => this.valueDAO.dropShards(storageName, layout));
    } catch (e) {
      this.logger.error("cleanup stale value shards failed", { storageName, ...layout }, Logger.E(e));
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
    const entries = await this.write(storageName, params);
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

  /**
   * 安装 / 更新脚本时把 UserConfig 的默认值存成普通的值，已有的值不覆盖。
   * 之后的读写与其他 GM 值相同：存储里没有就是被删除了，不必再猜页面持有的是默认值还是 undefined。
   */
  async saveConfigDefaults(script: Script) {
    const keyValuePairs: TKeyValuePair[] = [];
    for (const [tabKey, tab] of Object.entries(script.config ?? {})) {
      if (!(tab instanceof Object)) continue;
      for (const [key, item] of Object.entries(tab as ConfigGroup)) {
        if (item?.default !== undefined) keyValuePairs.push([`${tabKey}.${key}`, encodeRValue(item.default)]);
      }
    }
    if (!keyValuePairs.length) return;
    const { uuid } = script;
    const storageName = getStorageName(script);
    const entries = await this.write(storageName, { uuid, keyValuePairs, isReplace: false }, true);
    if (!entries.length) return;
    // 已打开的页面可能已持有读取时补上的默认值，由页面与自己的值比较，没有变化就不触发监听
    this.pushValueUpdate(script, {
      entries,
      uuid,
      storageName,
      sender: { runFlag: "user", tabId: -2 },
      valueUpdated: true,
      resync: true,
    });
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
