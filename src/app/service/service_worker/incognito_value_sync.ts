import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import { encodeRValue, R_UNDEFINED } from "@App/pkg/utils/message_value";
import type { ValueUpdateDataEncoded, ValueUpdateDataREntry, ValueUpdateSender } from "../content/types";
import type { ValueService } from "./value";
import type { ValueUpdateDelivery } from "./value_delivery";

const RELAY_KEY = "valueUpdateRelay";

type ChangedValues = { uuid: string; storageName: string; keys: string[]; sender: ValueUpdateSender };
// id 保证每次写入都不同，否则内容相同的通知不会触发 onChanged
type Relay = ChangedValues & { id: string; incognito: boolean };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// chrome.storage 读回的对象键序与写入时不同，不能直接比较序列化结果
const isSameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => isSameValue(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && isSameValue(a[key], b[key]));
};

/**
 * manifest 的 incognito 为 split 时，普通窗口与隐身窗口各有一个 SW：各自只能连到自己的标签页，值缓存也各有一份，
 * 只有 chrome.storage.local 是共享的。一方写入后经它通知另一方，由另一方更新自己的缓存并推给自己的页面。
 *
 * 只有 SW 监听，页面不监听，因此不会像 #1834 那样把每次写入扇出到所有 frame。通知只带 key，值从存储读取：
 * 两边同时写入时，双方页面都以存储里的结果为准。
 */
export class IncognitoValueSync {
  private readonly logger = LoggerCore.logger({ component: "incognitoValueSync" });
  private enabled: Promise<boolean> | null = null;
  // 已收到通知、还没开始读取存储的 storageName。开始读取后到达的通知另起一批，否则可能随旧数据一起被处理掉
  private readonly pending = new Map<string, ChangedValues>();
  // 本 SW 写过的 key。值按 storageName 整包保存，另一方可能用不含这些写入的旧数据把它们盖掉
  private readonly ownKeys = new Map<string, Set<string>>();
  // 写过的 key 曾被挤出缓存、之后又从存储读回的 storageName：读回的可能已是被盖掉后的值，不能当作页面持有的旧值
  private readonly rereadNames = new Set<string>();
  // 本 SW 写入前重新读取存储时发现已变化、还没推给页面的 key。改动它们的一方随后会发来通知，届时一并推送
  private readonly refreshedKeys = new Map<string, Set<string>>();

  constructor(
    private readonly value: ValueService,
    private readonly delivery: Pick<ValueUpdateDelivery, "push">
  ) {}

  init() {
    if (!this.isSplit()) return;
    this.value.valueDAO.sharedWithPeer = () => this.isEnabled();
    this.value.valueDAO.onRefreshed = this.onRefreshed;
    this.value.onCommitted = this.onCommitted;
    this.value.valueDAO.onCacheMiss = (storageName) => {
      if (this.ownKeys.has(storageName)) this.rereadNames.add(storageName);
    };
    // 必须同步注册，SW 才能被另一方的通知唤醒；查出未允许隐身模式后再移除，避免每次存储变化都投递到 SW
    chrome.storage.local.onChanged.addListener(this.onStorageChanged);
    this.isEnabled().then((enabled) => {
      if (enabled) return;
      chrome.storage.local.onChanged.removeListener(this.onStorageChanged);
      this.value.onCommitted = () => {};
    });
  }

  /** 本 SW 写入并推送给自己的页面之后，通知另一个 SW */
  async announce({ uuid, storageName, entries, sender, valueUpdated }: ValueUpdateDataEncoded) {
    if (!valueUpdated || !(await this.isEnabled())) return;
    const relay: Relay = {
      id: crypto.randomUUID(),
      incognito: chrome.extension.inIncognitoContext,
      uuid,
      storageName,
      keys: entries.map(([key]) => key),
      // 不带 frameId / documentId：另一个 SW 连不到发起写入的页面
      sender: { runFlag: sender.runFlag, tabId: sender.tabId },
    };
    try {
      await chrome.storage.local.set({ [RELAY_KEY]: relay });
    } catch (e) {
      this.logger.error("announce value update failed", { uuid, storageName }, Logger.E(e));
    }
  }

  private isSplit() {
    return chrome.runtime.getManifest().incognito === "split";
  }

  // 切换「在隐身模式下启用」会重新加载扩展，SW 存续期间不会变化
  private isEnabled() {
    this.enabled ??= this.isSplit() ? chrome.extension.isAllowedIncognitoAccess() : Promise.resolve(false);
    return this.enabled;
  }

  // 不能等推给页面之后再登记：SW 刚启动时推送要等投递表恢复，期间收到的通知会漏掉刚写过、又被另一方盖掉的 key
  private readonly onCommitted = (storageName: string, keys: Iterable<string>) => {
    const ownKeys = this.ownKeys.get(storageName) ?? new Set();
    for (const key of keys) ownKeys.add(key);
    this.ownKeys.set(storageName, ownKeys);
  };

  private readonly onRefreshed = (
    storageName: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>
  ) => {
    const changed = Object.keys({ ...before, ...after }).filter((key) => !isSameValue(before[key], after[key]));
    if (!changed.length) return;
    const refreshedKeys = this.refreshedKeys.get(storageName) ?? new Set();
    changed.forEach((key) => refreshedKeys.add(key));
    this.refreshedKeys.set(storageName, refreshedKeys);
  };

  private readonly onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>) => {
    const relay = changes[RELAY_KEY]?.newValue as Relay | undefined;
    if (!relay || relay.incognito === chrome.extension.inIncognitoContext) return;
    const { uuid, storageName, keys, sender } = relay;
    const queued = this.pending.get(storageName);
    if (queued) {
      Object.assign(queued, { uuid, keys: [...queued.keys, ...keys], sender });
      return;
    }
    const changed: ChangedValues = { uuid, storageName, keys, sender };
    this.pending.set(storageName, changed);
    // 只关闭自己这一批：读取失败时，后面可能已有新的一批在排队
    const close = () => {
      if (this.pending.get(storageName) === changed) this.pending.delete(storageName);
    };
    this.value
      .reloadValues(storageName, close, (before, after) => this.pushChanges(changed, before, after))
      .catch((e) => {
        close();
        this.logger.error("sync value update failed", { uuid, storageName }, Logger.E(e));
      });
  };

  private pushChanges(
    { uuid, storageName, keys, sender }: ChangedValues,
    before: Record<string, unknown> | undefined,
    after: Record<string, unknown>
  ) {
    // 不知道旧值时无从判断写过的 key 有没有被盖掉，全部推送。
    // 通知里的 key 不论缓存是否变化都推送：SW 刚被唤醒时缓存已是新值，而页面还是旧值，由页面自行忽略没有变化的
    const previous = this.rereadNames.delete(storageName) ? undefined : before;
    const overwritten = [...(this.ownKeys.get(storageName) ?? [])].filter(
      (key) => !previous || !isSameValue(previous[key], after[key])
    );
    const refreshed = this.refreshedKeys.get(storageName) ?? [];
    this.refreshedKeys.delete(storageName);
    // resync 时页面以自己持有的值为旧值，这里不带旧值，免得消息体积翻倍
    const entries = [...new Set([...keys, ...refreshed, ...overwritten])].map(
      (key): ValueUpdateDataREntry => [key, encodeRValue(after[key]), R_UNDEFINED]
    );
    return this.delivery.push({ uuid, storageName, entries, sender, valueUpdated: true, resync: true });
  }
}
