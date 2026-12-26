import LoggerCore from "@App/app/logger/core";
import type Logger from "@App/app/logger/logger";
import { type Script, ScriptDAO, type ValueStore } from "@App/app/repo/scripts";
import { type Value, ValueDAO } from "@App/app/repo/value";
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

export class ValueService {
  logger: Logger;
  scriptDAO: ScriptDAO = new ScriptDAO();
  valueDAO: ValueDAO = new ValueDAO();
  trashScriptDAO: TrashScriptDAO = new TrashScriptDAO();
  private popup: PopupService | undefined;
  private runtime: RuntimeService | undefined;

  constructor(
    private group: Group,
    private mq: IMessageQueue
  ) {
    this.logger = LoggerCore.logger().with({ service: "value" });
    this.valueDAO.enableEntryCache(VALUE_CACHE_LIMIT);
  }

  async getScriptValueDetails(script: Script) {
    let data: { [key: string]: any } = {};
    const ret = await this.valueDAO.get(getStorageName(script));
    if (ret) {
      data = ret.data;
    }
    const newValues = data;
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
            newValues[bindKey] = data[bindKey] === undefined ? undefined : data[bindKey];
          }
          newValues[`${tabKey}.${key}`] =
            data[`${tabKey}.${key}`] === undefined ? tab[key].default : data[`${tabKey}.${key}`];
        }
      }
    }
    return [newValues, ret] as const;
  }

  getScriptValue(script: Script): Promise<Record<string, any>> {
    return this.getScriptValueDetails(script).then((res) => res[0]);
  }

  /**
   * 在该 storageName 的写入队列里取当前值并交付，交付完成前不处理后续写入：
   * 之后的写入一定晚于这份快照推送，页面不会被快照覆盖回旧值。
   */
  deliverCurrentValue(script: Script, deliver: (value: Record<string, any>) => Promise<void>): Promise<void> {
    return stackAsyncTask(`${CACHE_KEY_SET_VALUE}${getStorageName(script)}`, async () =>
      deliver(await this.getScriptValue(script))
    );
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
    return stackAsyncTask(`${CACHE_KEY_SET_VALUE}${storageName}`, async () => {
      const before = (await this.valueDAO.peek(storageName))?.data;
      beforeRead();
      const after = (await this.valueDAO.reload(storageName))?.data ?? {};
      await deliver(before, after);
    });
  }

  async pushValueUpdate<T extends ValueUpdateDataEncoded>(script: Script, sendData: T) {
    return this.runtime!.pushValueUpdate(script, sendData);
  }

  // 批量设置
  async setValues(params: TSetValuesParams) {
    const { uuid, keyValuePairs, isReplace } = params;
    const id = params.id || "";
    const ts = params.ts || 0;
    const valueSender = params.valueSender || {
      runFlag: "user",
      tabId: -2,
    };
    // 查询出脚本
    const script = await this.scriptDAO.get(uuid);
    if (!script) {
      throw new Error("script not found");
    }
    // 查询老的值
    const storageName = getStorageName(script);
    let oldValueRecord: ValueStore = {};
    const cacheKey = `${CACHE_KEY_SET_VALUE}${storageName}`;
    const entries = [] as ValueUpdateDataREntry[];
    const _flag = await stackAsyncTask<boolean>(cacheKey, async () => {
      let valueModel: Value | undefined = await this.valueDAO.get(storageName);
      if (!valueModel) {
        const now = Date.now();
        const dataModel: ValueStore = {};
        for (const [key, rTyped1] of keyValuePairs) {
          const value = decodeRValue(rTyped1);
          if (value !== undefined) {
            dataModel[key] = value;
            entries.push([key, rTyped1, R_UNDEFINED]);
          }
        }
        // 即使是空 dataModel 也进行更新
        // 由于没entries, valueUpdated 是 false, 但 valueDAO 会有一个空的 valueModel 记录 updatetime
        valueModel = {
          uuid: uuid,
          storageName: storageName,
          data: dataModel,
          createtime: ts ? Math.min(ts, now) : now,
          updatetime: ts ? Math.min(ts, now) : now,
        };
      } else {
        let changed = false;
        let dataModel = (oldValueRecord = valueModel.data);
        dataModel = { ...dataModel }; // 每次储存使用新参考
        const containedKeys = new Set<string>();
        for (const [key, rTyped1] of keyValuePairs) {
          containedKeys.add(key);
          const value = decodeRValue(rTyped1);
          const oldValue = dataModel[key];
          if (oldValue === value) continue;
          changed = true;
          if (value === undefined) {
            delete dataModel[key];
          } else {
            dataModel[key] = value;
          }
          const rTyped2 = encodeRValue(oldValue);
          entries.push([key, rTyped1, rTyped2]);
        }
        if (isReplace) {
          // 处理oldValue有但是没有在data.values中的情况
          for (const key of Object.keys(oldValueRecord)) {
            if (!containedKeys.has(key)) {
              changed = true;
              const oldValue = oldValueRecord[key];
              delete dataModel[key]; // 这里使用delete是因为保存不需要这个字段了
              const rTyped2 = encodeRValue(oldValue);
              entries.push([key, R_UNDEFINED, rTyped2]);
            }
          }
        }
        if (!changed) return false;
        valueModel.data = dataModel; // 每次储存使用新参考
      }
      await this.valueDAO.save(storageName, valueModel);
      return true;
    });
    // 推送到所有加载了本脚本的tab中
    const valueUpdated = entries.length > 0;
    const sendData = {
      id,
      entries: entries,
      uuid,
      storageName,
      sender: valueSender,
      valueUpdated,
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
          this.valueDAO.delete(storageName).then(() => {
            this.logger.trace("delete value", { storageName });
          });
        }
      }
    });
  }
}
