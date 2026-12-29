import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import { cacheInstance } from "@App/app/cache";
import { CACHE_KEY_VALUE_UPDATE_TARGETS } from "@App/app/cache_key";
import { ExtensionContentMessageSend } from "@Packages/message/extension_message";
import type { MessageConnect, TMessage } from "@Packages/message/types";
import type { ValueSnapshot, ValueUpdateDataEncoded } from "../content/types";

export type ValueUpdateTarget = { tabId: number; frameId: number; documentId?: string };

// storageNames 为 null：pageLoad 已到达但还没查出运行哪些脚本（early-start 脚本此时已在运行），所有更新都投递，
// 与 scripting 在 pageLoad 返回前两侧都转发的语义一致
type FrameRecord = { documentId?: string; storageNames: string[] | null };
const runs = (frame: FrameRecord, storageName: string) =>
  frame.storageNames === null || frame.storageNames.includes(storageName);
// 持久化形状：frameId → 该 frame 当前 document 运行的 storageName
type PersistedTab = Record<string, FrameRecord>;

// SW 打开 Port 时的首条消息，按 action 路由到 scripting 的处理器；之后每条消息带一个值更新或一份值快照
const CONNECT_ACTION = "scripting/runtime/valueUpdates";
const UPDATE_ACTION = "runtime/valueUpdate";
const SNAPSHOT_ACTION = "runtime/valueSnapshot";

const portKey = (target: ValueUpdateTarget) => `${target.tabId}:${target.documentId ?? `frame:${target.frameId}`}`;

/**
 * 把值更新推送给页面里运行该 storageName 的 document。
 *
 * 投递表的真相在 storage.session，内存里只是副本：SW 被回收后首次使用时恢复。
 * 通道是 SW 有更新要推时才向目标 document 打开的 Port，打开后复用：tabs.sendMessage 每条消息都要新建并拆掉一条通道，
 * 脚本运行在所有标签页时比 storage 广播还贵。由 SW 发起连接，SW 被回收时 Port 随之关闭，页面不需要重连——
 * 值的写入都经过 SW，SW 不在时没有更新可漏；同一 document 只有一个 Port，更新按写入顺序到达。
 */
export class ValueUpdateDelivery {
  private readonly logger = LoggerCore.logger({ component: "valueUpdateDelivery" });
  private readonly tabs = new Map<number, Map<number, FrameRecord>>();
  private readonly persistedTabs = new Set<number>();
  // 已安排、还没执行落盘的标签页：执行时写入的是当时的最新登记，不必重复安排
  private readonly persisting = new Set<number>();
  // 恢复完成前就重新载入或关闭的标签页，持久化里的旧记录不能再合并回来
  private readonly droppedBeforeRestore = new Set<number>();
  private restoring: Promise<void> | null = null;
  private restored = false;
  private readonly ports = new Map<string, Promise<MessageConnect>>();

  init() {
    chrome.tabs.onRemoved.addListener((tabId) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.tabs.onRemoved:", lastError);
        return;
      }
      this.dropTab(tabId);
    });
    // 标签页被丢弃等情况下浏览器会用新 tabId 替换原标签页，旧 tabId 不会再触发 onRemoved
    chrome.tabs.onReplaced.addListener((_addedTabId, removedTabId) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.tabs.onReplaced:", lastError);
        return;
      }
      this.dropTab(removedTabId);
    });
  }

  register(target: ValueUpdateTarget, storageNames: string[] | null) {
    let frames = this.tabs.get(target.tabId);
    if (!frames) {
      frames = new Map();
      this.tabs.set(target.tabId, frames);
    }
    const previous = frames.get(target.frameId);
    frames.set(target.frameId, { documentId: target.documentId, storageNames });
    if (storageNames?.length || previous?.storageNames?.length) this.persist(target.tabId);
  }

  /**
   * pageLoad 到达：查询脚本期间先接收所有更新，返回的函数在查完后登记实际运行的 storageName。
   * 期间该 frame 可能已跳到新页面并完成登记，迟到的旧结果不能覆盖它，否则新页面再也收不到更新；
   * 登记也可能已随标签页关闭或 document 销毁被移除，不能再加回来，否则之后每次写入都会向不存在的页面打开 Port。
   * 缺少 documentId 时例外：移除登记的可能是同一 frame 旧页面迟到的断开，当前页面仍在，照常登记。
   */
  beginLoad(target: ValueUpdateTarget) {
    this.register(target, null);
    const pending = this.tabs.get(target.tabId)!.get(target.frameId);
    return (storageNames: string[]) => {
      const current = this.tabs.get(target.tabId)?.get(target.frameId);
      if (current !== pending && (current || target.documentId)) return;
      this.register(target, storageNames);
    };
  }

  /**
   * bfcache 还原：重新登记，并弃用离开前的 Port。它已随页面进入 bfcache 失效，
   * 但断开事件可能晚于还原到达，届时不能再移除这次登记（见 open 里的 onDisconnect）。
   */
  restoreDocument(target: ValueUpdateTarget, storageNames: string[]) {
    const key = portKey(target);
    const stale = this.ports.get(key);
    this.ports.delete(key);
    stale?.then(
      (con) => con.disconnect(true),
      // 打开失败已在 open 里记录
      () => undefined
    );
    this.register(target, storageNames);
  }

  sendSnapshot(target: ValueUpdateTarget, data: ValueSnapshot) {
    return this.send(target, { action: SNAPSHOT_ACTION, data }, data.storageName);
  }

  /**
   * 标签页关闭，或顶层 frame 开始载入新页面：原有的 document 都已不在。
   * 后一种情况必须在 pageLoad 到达时同步调用，之后才到达的子 frame 登记才不会被一并清掉。
   */
  dropTab(tabId: number) {
    this.tabs.delete(tabId);
    if (!this.restored) this.droppedBeforeRestore.add(tabId);
    this.persist(tabId);
  }

  async push(data: ValueUpdateDataEncoded) {
    await this.restore();
    const targets = new Map<string, ValueUpdateTarget>();
    // 值没有变化时，其他 document 无事可做，只需给发起方回执
    if (data.valueUpdated) {
      for (const [tabId, frames] of this.tabs) {
        for (const [frameId, frame] of frames) {
          if (runs(frame, data.storageName)) {
            const target = { tabId, frameId, documentId: frame.documentId };
            targets.set(portKey(target), target);
          }
        }
      }
    }
    // 发起写入的 document 的登记可能已丢失（如 SW 在登记落盘前被回收），GM.setValue 的回执仍要送到
    const { sender } = data;
    if (sender.tabId !== undefined && sender.tabId > 0 && sender.frameId !== undefined) {
      const target = { tabId: sender.tabId, frameId: sender.frameId, documentId: sender.documentId };
      const key = portKey(target);
      if (!targets.has(key)) targets.set(key, target);
    }
    await Promise.all(
      [...targets.values()].map((target) => this.send(target, { action: UPDATE_ACTION, data }, data.storageName))
    );
  }

  private send(target: ValueUpdateTarget, message: TMessage, storageName: string) {
    const port = this.ports.get(portKey(target)) ?? this.open(target);
    return port.then(
      (con) => {
        try {
          con.sendMessage(message);
        } catch (e) {
          // 实测为消息超过 64 MiB 上限（每条更新都带新旧值）。Port 本身仍可用，只能放弃这一条
          this.logger.error(
            "value update rejected by port",
            { tabId: target.tabId, frameId: target.frameId, storageName, action: message.action },
            Logger.E(e)
          );
        }
      },
      // 打开失败已在 open 里记录
      () => undefined
    );
  }

  private open(target: ValueUpdateTarget) {
    const key = portKey(target);
    const { tabId, frameId, documentId } = target;
    const port = new ExtensionContentMessageSend(tabId, { frameId, documentId }).connect({ action: CONNECT_ACTION });
    this.ports.set(key, port);
    port.then(
      (con) =>
        con.onDisconnect(() => {
          // document 已销毁或进入 bfcache；SW 被回收时连同这里的状态一起消失。
          // 已被弃用的 Port（bfcache 已还原）迟到的断开与当前登记无关
          if (this.ports.get(key) !== port) return;
          this.ports.delete(key);
          this.dropDocument(target);
        }),
      (e) => {
        if (this.ports.get(key) === port) this.ports.delete(key);
        this.logger.error("open value update port failed", { tabId, frameId }, Logger.E(e));
      }
    );
    return port;
  }

  // 只移除仍属于这个 document 的登记：同一 frame 已载入新页面并重新登记时，新记录保留
  private dropDocument(target: ValueUpdateTarget) {
    const frames = this.tabs.get(target.tabId);
    const record = frames?.get(target.frameId);
    if (!frames || !record || record.documentId !== target.documentId) return;
    frames.delete(target.frameId);
    if (frames.size === 0) this.tabs.delete(target.tabId);
    this.persist(target.tabId);
  }

  private restore() {
    this.restoring ??= this.load();
    return this.restoring;
  }

  private async load() {
    const keys = (await cacheInstance.list()).filter((key) => key.startsWith(CACHE_KEY_VALUE_UPDATE_TARGETS));
    const records = await Promise.all(keys.map((key) => cacheInstance.get<PersistedTab>(key)));
    keys.forEach((key, i) => {
      const tabId = Number(key.slice(CACHE_KEY_VALUE_UPDATE_TARGETS.length));
      this.persistedTabs.add(tabId);
      const record = records[i];
      if (!record || this.droppedBeforeRestore.has(tabId)) return;
      let frames = this.tabs.get(tabId);
      if (!frames) {
        frames = new Map();
        this.tabs.set(tabId, frames);
      }
      for (const [frameId, frame] of Object.entries(record)) {
        // 恢复前已到达的登记更新
        if (!frames.has(Number(frameId))) frames.set(Number(frameId), frame);
      }
    });
    this.droppedBeforeRestore.clear();
    this.restored = true;
  }

  // 在恢复之后写入：恢复前写会用不完整的内存副本覆盖持久化记录。
  // 只落盘运行脚本的 frame：没有脚本的 frame（如反复载入的广告 iframe）不值得每次都重写一遍持久化记录
  private persist(tabId: number) {
    if (this.persisting.has(tabId)) return;
    this.persisting.add(tabId);
    this.restore().then(() => {
      this.persisting.delete(tabId);
      const running = [...(this.tabs.get(tabId) ?? [])].filter(([, frame]) => !!frame.storageNames?.length);
      const key = `${CACHE_KEY_VALUE_UPDATE_TARGETS}${tabId}`;
      if (running.length) {
        this.persistedTabs.add(tabId);
        return cacheInstance.set<PersistedTab>(key, Object.fromEntries(running));
      }
      if (this.persistedTabs.delete(tabId)) return cacheInstance.del(key);
    });
  }
}
