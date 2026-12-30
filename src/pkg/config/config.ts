import ChromeStorage from "./chrome_storage";
import { defaultConfig } from "../../../packages/eslint/linter-config";
import { defaultConfig as editorDefaultConfig } from "@App/pkg/utils/monaco-editor/config";
import type { FileSystemType } from "@Packages/filesystem/factory";
import type { IMessageQueue, TKeyValue } from "@Packages/message/message_queue";
import { matchLanguage } from "@App/locales/locales";
import { ExtVersion } from "@App/app/const";
import defaultTypeDefinition from "@App/template/scriptcat.d.tpl";
import type { ScriptTemplateOverrides } from "@App/pkg/utils/script_template";
import { BrowserType, getBrowserType, getBrowserVersion, toCamelCase } from "../utils/utils";
import EventEmitter from "eventemitter3";
import { STORAGE_LOCAL_KEYS } from "./consts";

export const SystemConfigChange = "systemConfigChange";

export type CloudSyncConfig = {
  enable: boolean;
  syncDelete: boolean;
  syncStatus: boolean;
  filesystem: FileSystemType;
  params: { [key: string]: any };
};

// 云同步运行状态（设备本地，非用户配置）：供设置页「脚本同步」卡片顶部状态条展示。
// 由 SynchronizeService 每轮同步写入本地存储（ChromeStorage "sync" 命名空间），页面读取并订阅 chrome.storage 变更。
export type CloudSyncState = {
  syncing: boolean;
  lastSyncAt: number; // ms，从未同步为 0
  error?: string; // 最近一次同步失败原因（如账号验证失败）
  counts: { total: number; overwrite: number; conflict: number; failed: number };
};

export const CLOUD_SYNC_STATE_KEY = "cloud_sync_state";

export const DEFAULT_CLOUD_SYNC_STATE: CloudSyncState = {
  syncing: false,
  lastSyncAt: 0,
  counts: { total: 0, overwrite: 0, conflict: 0, failed: 0 },
};

// "none" 表示彻底关闭网站图标获取：不向任何图标服务或目标站点发起请求
export type FaviconService = "none" | "scriptcat" | "google" | "duckduckgo" | "icon-horse" | "local";

// 外部接入 · 每类操作的人机闸门策略：需人工审批（默认）/ 直接允许。写操作与源码读取各持一份，
// 对 CLI 与 MCP 一视同仁（源码读取不再对 CLI 豁免）。
export type ExternalAccessWritePolicy = "approval" | "allow";
export type ExternalAccessSourceReadPolicy = "approval" | "allow";

// key 为空串表示尚未配对。仅存 chrome.storage.local，绝不跨设备同步。
export type ExternalAccessPairing = {
  key: string;
};

export type ExternalAccessIdentity = {
  instanceId: string;
  name: string;
};

// 与 sctl 的实例名称规则一致。scriptcat 是 sctl 为旧版 ScriptCat 保留的名称，daemon 必然拒绝；
// 接入时它会在认证后才被拒，白白消耗一次性配对码，所以在本地就拦下。
export function isValidExternalAccessName(name: unknown): name is string {
  return typeof name === "string" && /^[a-z0-9-]{1,32}$/.test(name) && name !== "scriptcat";
}

export function externalAccessProduct() {
  const browser = getBrowserType();
  if (browser.firefox) return "Firefox";
  if (browser.webkit) return "Safari";
  if (browser.chrome & BrowserType.Edge) return "Edge";
  if (browser.chrome & BrowserType.Chrome) return "Chrome";
  return undefined;
}

// getBrowserVersion() 只认 Chrome/ 标记；Firefox 与 Safari 的 UA 不带它，各自从品牌版本标记读取。
// UA 可被用户改写；sctl 限定自报文本不超过 64 字节，超长会被 daemon 断开，而这里的匹配结果只含 ASCII 数字与点。
export function externalAccessProductVersion(): string | undefined {
  const browser = getBrowserType();
  if (browser.firefox) return navigator.userAgent.match(/Firefox\/(\d[\d.]*)/)?.[1]?.slice(0, 64);
  if (browser.webkit) return navigator.userAgent.match(/Version\/(\d[\d.]*)/)?.[1]?.slice(0, 64);
  if (!browser.chrome) return undefined;
  const version = getBrowserVersion();
  return Number.isFinite(version) && version > 0 ? String(version) : undefined;
}

export type CATFileStorage = {
  filesystem: FileSystemType;
  params: { [key: string]: any };
  status: "unset" | "success" | "error";
};

export type EditorPreferences = {
  version: 1;
  fontSize: number;
  mouseWheelScrollSensitivity: number;
  smoothScrolling: boolean;
  wordWrap: boolean;
};

export const DEFAULT_EDITOR_PREFERENCES: EditorPreferences = {
  version: 1,
  fontSize: 14,
  mouseWheelScrollSensitivity: 1,
  smoothScrolling: true,
  wordWrap: false,
};

type WithAsyncValue<T> = T | { asyncValue?: () => Promise<T> };

// typeof获取 SystemConfig 的所有方法，去掉 get/set 前缀，并把方法名的第一个字母改为小写
// 修改为蛇形命名法

// 帮助类型：将驼峰命名转换为蛇形命名
type CamelToSnake<S extends string> = S extends `${infer First}${infer Rest}`
  ? `${Lowercase<First>}${CamelToSnakeRest<Rest>}`
  : S;

// 处理除第一个字符外的其余字符
type CamelToSnakeRest<S extends string> = S extends `${infer T}${infer U}`
  ? `${T extends Capitalize<T> ? "_" : ""}${Lowercase<T>}${CamelToSnakeRest<U>}`
  : S;

// 提取以 get 或 set 开头的方法名，去掉前缀并转换为蛇形命名
type ExtractConfigKey<T> = T extends `get${infer K}` | `set${infer K}`
  ? K extends ""
    ? never
    : CamelToSnake<K>
  : never;

// 从 SystemConfig 的方法名中提取配置键，过滤掉空类型
export type SystemConfigKey = Exclude<ExtractConfigKey<keyof SystemConfig>, never>;

// 帮助类型：将蛇形命名转换为驼峰命名
type SnakeToCamel<S extends string> = S extends `${infer P1}_${infer P2}${infer P3}`
  ? `${P1}${Capitalize<SnakeToCamel<`${P2}${P3}`>>}`
  : S extends `${infer P1}_${infer P2}`
    ? `${P1}${Capitalize<P2>}`
    : S;

// 从配置键构造对应的get方法名
type GetMethodName<K extends SystemConfigKey> = `get${Capitalize<SnakeToCamel<K>>}`;

// 从get方法的返回类型推断值类型
export type SystemConfigValueType<K extends SystemConfigKey> =
  GetMethodName<K> extends keyof SystemConfig
    ? SystemConfig[GetMethodName<K>] extends (...args: any[]) => Promise<infer R>
      ? R
      : SystemConfig[GetMethodName<K>] extends (...args: any[]) => infer R
        ? R
        : never
    : never;

interface ISystemConfigExternalStore<K extends SystemConfigKey> {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => SystemConfigValueType<K> | undefined;
  set: (value: SystemConfigValueType<K>) => void;
}

class SystemConfigExternalStore<K extends SystemConfigKey> implements ISystemConfigExternalStore<K> {
  private value: SystemConfigValueType<K> | undefined;
  private unsubscribeConfig: (() => void) | undefined;

  constructor(
    private readonly config: SystemConfig,
    private readonly key: K,
    private readonly events: EventEmitter<SystemConfigKey>
  ) {}

  readonly getSnapshot = () => this.value;

  readonly subscribe = (listener: () => void) => {
    this.events.on(this.key, listener);
    if (this.events.listenerCount(this.key) === 1) {
      this.unsubscribeConfig = this.config.watch(this.key, this.update);
    }
    return () => {
      this.events.off(this.key, listener);
      if (this.events.listenerCount(this.key) === 0) {
        this.unsubscribeConfig?.();
        this.unsubscribeConfig = undefined;
        this.value = undefined;
      }
    };
  };

  readonly set = (value: SystemConfigValueType<K>) => {
    this.update(value);
    this.config.set(this.key, value);
  };

  private readonly update = (value: SystemConfigValueType<K>) => {
    if (Object.is(this.value, value)) return;
    this.value = value;
    this.events.emit(this.key);
  };
}

interface SystemConfigEntry {
  hasValue: boolean;
  value: unknown;
  version: number;
  pendingWrite?: Promise<void>;
  store?: unknown;
}

type GetterFn<T extends SystemConfigKey> = (
  ...args: any[]
) => Promise<SystemConfigValueType<T>> | SystemConfigValueType<T>;

type SetterFn<T extends SystemConfigKey> = (value: SystemConfigValueType<T>) => unknown;

type TGetterKey<T extends SystemConfigKey = SystemConfigKey> = Extract<
  `get${Capitalize<SnakeToCamel<T>>}`,
  keyof SystemConfig
>;

type TSetterKey<T extends SystemConfigKey = SystemConfigKey> = Extract<
  `set${Capitalize<SnakeToCamel<T>>}`,
  keyof SystemConfig
>;

export class SystemConfig {
  private readonly cache = new Map<string, SystemConfigEntry>();
  private readonly storeEvents = new EventEmitter<SystemConfigKey>();

  // 跨设备同步的配置项，使用 chrome.storage.sync
  private readonly syncStorage = new ChromeStorage("system", true);
  // 设备相关的配置项，使用 chrome.storage.local（不跨设备同步）
  private readonly localStorage = new ChromeStorage("system", false);

  private isLocalKey(key: string): boolean {
    return STORAGE_LOCAL_KEYS.has(key);
  }

  // 获取 key 对应的主 storage
  private getStorage(key: string): ChromeStorage {
    return this.isLocalKey(key) ? this.localStorage : this.syncStorage;
  }

  private readonly EE: EventEmitter<SystemConfigKey> = new EventEmitter<SystemConfigKey>();

  constructor(private mq: IMessageQueue) {
    this.mq.subscribe<TKeyValue<SystemConfigKey>>(SystemConfigChange, ({ key, value, prev }) => {
      // 更新缓存
      const entry = this.cacheEntry(key);
      entry.hasValue = true;
      entry.value = value;
      entry.version += 1;
      // 触发事件
      this.EE.emit(key, value, prev);
    });
  }

  private cacheEntry(key: string) {
    let entry = this.cache.get(key);
    if (!entry) {
      entry = { hasValue: false, value: undefined, version: 0 };
      this.cache.set(key, entry);
    }
    return entry;
  }

  public externalStore<T extends SystemConfigKey>(key: T): ISystemConfigExternalStore<T> {
    const entry = this.cacheEntry(key);
    const existing = entry.store as ISystemConfigExternalStore<T> | undefined;
    if (existing) return existing;
    const store = new SystemConfigExternalStore(this, key, this.storeEvents);
    entry.store = store;
    return store;
  }

  // 添加配置变更监听
  addListener<T extends SystemConfigKey>(
    key: T,
    callback: (value: SystemConfigValueType<T>, prev: SystemConfigValueType<T> | undefined) => void
  ) {
    this.EE.on(key, callback);
    return this.EE.off.bind(this.EE, key, callback) as () => void;
  }

  // 监听配置变更，会使用设置值立即执行一次回调
  watch<T extends SystemConfigKey>(
    key: T,
    callback: (value: SystemConfigValueType<T>, prev: SystemConfigValueType<T> | undefined) => void
  ) {
    // 立即执行一次
    Promise.resolve(this.get(key)).then((val) => {
      callback(val, undefined);
    });
    // 监听变更
    return this.addListener(key, callback);
  }

  private resolveDefault<T>(defaultValue: WithAsyncValue<Exclude<T, undefined>>): T | Promise<T> {
    const asyncFactory =
      typeof defaultValue === "object" && defaultValue !== null
        ? (defaultValue as { asyncValue?: () => Promise<T> }).asyncValue
        : undefined;
    return (asyncFactory?.() ?? defaultValue) as T | Promise<T>;
  }

  private async transferSyncToLocal<T>(
    key: SystemConfigKey,
    defaultValue: WithAsyncValue<Exclude<T, undefined>>
  ): Promise<T> {
    const syncVal = await this.syncStorage.get(key);
    if (syncVal === undefined) {
      const entry = this.cacheEntry(key);
      entry.hasValue = true;
      entry.value = undefined;
      return this.resolveDefault<T>(defaultValue);
    }
    // 迁移到 local storage 并从 sync 中删除
    await this.syncStorage.remove(key); // 先删除
    await this.localStorage.set(key, syncVal); // 删除成功后储回本地
    const entry = this.cacheEntry(key);
    entry.hasValue = true;
    entry.value = syncVal;
    return syncVal as T;
  }

  private _get<T extends string | number | boolean | object>(
    key: SystemConfigKey,
    defaultValue: WithAsyncValue<Exclude<T, undefined>>
  ): Promise<T> {
    const entry = this.cacheEntry(key);
    if (entry.hasValue) {
      const val = entry.value;
      return Promise.resolve(val === undefined ? this.resolveDefault<T>(defaultValue) : (val as T));
    }
    const version = entry.version;
    const storage = this.getStorage(key);
    return storage.get(key).then((val) => {
      if (version !== entry.version) {
        return entry.hasValue && entry.value !== undefined ? (entry.value as T) : this.resolveDefault<T>(defaultValue);
      }
      if (val !== undefined) {
        entry.hasValue = true;
        entry.value = val;
        return val as T;
      }
      // 对 local key，回退读取 sync storage（兼容旧版本数据迁移）
      if (this.isLocalKey(key)) {
        return this.transferSyncToLocal<T>(key, defaultValue);
      }
      entry.hasValue = true;
      entry.value = val;
      return this.resolveDefault<T>(defaultValue);
    });
  }

  public get<T extends SystemConfigKey>(key: T): Promise<SystemConfigValueType<T>> | SystemConfigValueType<T> {
    const funcName = `get${toCamelCase(key)}` as TGetterKey<T>;
    if (typeof this[funcName] !== "function") throw new Error(`Method ${funcName} does not exist on SystemConfig`);
    return (this[funcName] as GetterFn<T>)();
  }

  public set<T extends SystemConfigKey>(key: T, value: SystemConfigValueType<T>): void {
    const funcName = `set${toCamelCase(key)}` as TSetterKey<T>;
    if (typeof this[funcName] !== "function") throw new Error(`Method ${funcName} does not exist on SystemConfig`);
    (this[funcName] as SetterFn<T>)(value);
  }

  private _set<T extends SystemConfigKey>(key: T, value: SystemConfigValueType<T> | undefined) {
    const entry = this.cacheEntry(key);
    const prev = entry.value as SystemConfigValueType<T> | undefined;
    entry.version += 1;
    const writeVersion = entry.version;
    const storage = this.getStorage(key);
    const persist = () => (value === undefined ? storage.remove(key) : storage.set(key, value));
    if (value === undefined) {
      entry.hasValue = true;
      entry.value = undefined;
    } else {
      entry.hasValue = true;
      entry.value = value;
    }
    // 同一配置键可能在输入框逐字编辑时被高频写入。chrome.storage 的异步回调
    // 不保证多次并发写入按调用顺序完成，旧写入后完成会把新值覆盖掉；按键串行化
    // 持久化可确保最终落盘值与内存中的最新快照一致，不影响不同配置键并行保存。
    const asyncOp = entry.pendingWrite ? entry.pendingWrite.then(persist, persist) : persist();
    entry.pendingWrite = asyncOp;
    asyncOp.then(() => {
      if (entry.pendingWrite === asyncOp) entry.pendingWrite = undefined;
      // 后续写入已更新了内存快照时，不再广播这个中间值，避免旧通知把最新输入覆盖。
      if (entry.version !== writeVersion) return;
      // 发送消息通知更新
      this.mq.publish<TKeyValue<T>>(SystemConfigChange, {
        key,
        value,
        prev,
      });
    });
  }

  defaultCheckScriptUpdateCycle() {
    return 86400;
  }

  // 检查更新周期,单位为秒
  public getCheckScriptUpdateCycle() {
    return this._get<number>("check_script_update_cycle", this.defaultCheckScriptUpdateCycle());
  }

  public setCheckScriptUpdateCycle(n: number) {
    this._set("check_script_update_cycle", n);
  }

  public getSilenceUpdateScript() {
    return this._get<boolean>("silence_update_script", false);
  }

  public setSilenceUpdateScript(val: boolean) {
    this._set("silence_update_script", val);
  }

  public getEnableAutoSync() {
    return this._get<boolean>("enable_auto_sync", true);
  }

  public setEnableAutoSync(enable: boolean) {
    this._set("enable_auto_sync", enable);
  }

  // 更新已经禁用的脚本
  public getUpdateDisableScript() {
    return this._get<boolean>("update_disable_script", true);
  }

  public setUpdateDisableScript(enable: boolean) {
    this._set("update_disable_script", enable);
  }

  public getVscodeUrl() {
    return this._get<string>("vscode_url", "ws://localhost:8642");
  }

  public setVscodeUrl(val: string) {
    this._set("vscode_url", val);
  }

  public getVscodeReconnect() {
    return this._get<boolean>("vscode_reconnect", false);
  }

  public setVscodeReconnect(val: boolean) {
    this._set("vscode_reconnect", val);
  }

  public getKeepExtBackgroundAlive() {
    return this._get<boolean>("keep_ext_background_alive", false);
  }

  public setKeepExtBackgroundAlive(val: boolean) {
    this._set("keep_ext_background_alive", val);
  }

  defaultBackup(): Parameters<typeof this.setBackup>[0] {
    return {
      filesystem: "webdav" as FileSystemType,
      params: {},
    };
  }

  public getBackup() {
    return this._get<Parameters<typeof this.setBackup>[0]>("backup", this.defaultBackup());
  }

  public setBackup(data: { filesystem: FileSystemType; params: { [key: string]: any } }) {
    this._set("backup", data);
  }

  defaultCloudSync(): CloudSyncConfig {
    return {
      enable: false,
      syncDelete: false,
      syncStatus: true,
      filesystem: "webdav",
      params: {},
    };
  }

  getCloudSync() {
    return this._get<CloudSyncConfig>("cloud_sync", this.defaultCloudSync());
  }

  setCloudSync(data: CloudSyncConfig) {
    this._set("cloud_sync", data);
  }

  defaultCatFileStorage(): CATFileStorage {
    return {
      status: "unset",
      filesystem: "webdav",
      params: {},
    };
  }

  getCatFileStorage() {
    return this._get<CATFileStorage>("cat_file_storage", this.defaultCatFileStorage());
  }

  setCatFileStorage(data: CATFileStorage) {
    this._set("cat_file_storage", data);
  }

  getEnableEslint() {
    return this._get<boolean>("enable_eslint", true);
  }

  setEnableEslint(val: boolean) {
    this._set("enable_eslint", val);
  }

  getEslintConfig() {
    return this._get<string>("eslint_config", defaultConfig);
  }

  setEslintConfig(v: string) {
    if (v === "") {
      this._set("eslint_config", defaultConfig);
      return;
    }
    JSON.parse(v);
    return this._set("eslint_config", v);
  }

  getEditorConfig() {
    return this._get<string>("editor_config", editorDefaultConfig);
  }

  setEditorConfig(v: string) {
    if (v === "") {
      this._set("editor_config", editorDefaultConfig);
      return;
    }
    JSON.parse(v);
    return this._set("editor_config", v);
  }

  defaultEditorPreferences(): EditorPreferences {
    return { ...DEFAULT_EDITOR_PREFERENCES };
  }

  async getEditorPreferences(): Promise<EditorPreferences> {
    const stored = await this._get<Partial<EditorPreferences>>("editor_preferences", this.defaultEditorPreferences());
    return { ...DEFAULT_EDITOR_PREFERENCES, ...stored };
  }

  setEditorPreferences(v: EditorPreferences | undefined) {
    this._set("editor_preferences", v ? { ...DEFAULT_EDITOR_PREFERENCES, ...v } : undefined);
  }

  // 新建脚本模板：只存用户覆写过的类型，未覆写的由 resolveScriptTemplate 回落到内置默认模板（存 local，理由见 consts.ts）
  getScriptTemplates() {
    return this._get<ScriptTemplateOverrides>("script_templates", {});
  }

  setScriptTemplates(v: ScriptTemplateOverrides) {
    this._set("script_templates", v);
  }

  // 获取typescript类型定义
  getEditorTypeDefinition(): string {
    return localStorage.getItem("editor_type_definition") || defaultTypeDefinition;
  }

  // 由于内容过大，只能存储到localStorage中
  setEditorTypeDefinition(v: string) {
    if (v === "") {
      delete localStorage["editor_type_definition"];
      return;
    }
    localStorage.setItem("editor_type_definition", v);
  }

  // 日志清理周期
  getLogCleanCycle() {
    return this._get<number>("log_clean_cycle", 7);
  }

  setLogCleanCycle(val: number) {
    this._set("log_clean_cycle", val);
  }

  /** 回收站是否启用。关闭后删除脚本将直接彻底删除 */
  getTrashEnabled() {
    return this._get<boolean>("trash_enabled", true);
  }

  setTrashEnabled(val: boolean) {
    this._set("trash_enabled", val);
  }

  /** 安装新脚本成功后，把安装页换成文档站的安装完成页 */
  getInstallCompletePage() {
    return this._get<boolean>("install_complete_page", true);
  }

  setInstallCompletePage(val: boolean) {
    this._set("install_complete_page", val);
  }

  /** 回收站保留天数。0 表示永不自动清理 */
  getTrashRetentionDays() {
    return this._get<number>("trash_retention_days", 30);
  }

  setTrashRetentionDays(val: number) {
    this._set("trash_retention_days", val);
  }

  defaultMenuExpandNum() {
    return 5;
  }

  // 单个脚本行内展开的菜单项数量，0 表示展开脚本行后才显示菜单
  getMenuExpandNum() {
    return this._get<number>("menu_expand_num", this.defaultMenuExpandNum());
  }

  setMenuExpandNum(val: number) {
    this._set("menu_expand_num", val);
  }

  /** popup 每个分组展开显示的脚本数量，0 表示不折叠 */
  getScriptListExpandNum() {
    return this._get<number>("script_list_expand_num", 5);
  }

  setScriptListExpandNum(val: number) {
    this._set("script_list_expand_num", val);
  }

  getPopupCompactLayout() {
    return this._get<boolean>("popup_compact_layout", false);
  }

  setPopupCompactLayout(val: boolean) {
    this._set("popup_compact_layout", val);
  }

  async getLanguage() {
    if (globalThis.localStorage) {
      const cachedLanguage = localStorage.getItem("language");
      if (cachedLanguage) {
        return cachedLanguage;
      }
    }
    return this._get<string>("language", {
      // 取预设值时呼叫 asyncValue 进行异步取值
      asyncValue() {
        return matchLanguage().then((matchLanguageRes) => {
          return matchLanguageRes || chrome.i18n.getUILanguage();
        });
      },
    }).then((lng) => {
      // 设置进入缓存
      if (globalThis.localStorage) {
        localStorage.setItem("language", `${lng}`);
      }
      return lng;
    });
  }

  setLanguage(value: string) {
    this._set("language", value);
    if (globalThis.localStorage) {
      localStorage.setItem("language", value);
    }
  }

  setCheckUpdate(data: { notice: string; version: string; isRead: boolean }) {
    this._set("check_update", {
      notice: data.notice,
      version: data.version,
      isRead: data.isRead,
    });
  }

  // 存储里的 notice 必须是服务端原文：后台检查更新按原文比较判定是否为新通知，清洗只在展示时做
  getCheckUpdate() {
    return this._get<Parameters<typeof this.setCheckUpdate>[0]>("check_update", {
      notice: "",
      isRead: false,
      version: ExtVersion,
    });
  }

  setEnableScript(enable: boolean) {
    if (chrome.extension.inIncognitoContext) {
      this._set("enable_script_incognito", enable);
    } else {
      this._set("enable_script", enable);
    }
  }

  async getEnableScript() {
    if (chrome.extension.inIncognitoContext) {
      // 如果是隐身窗口，主窗口设置为false，直接返回false
      // 主窗口和隐身窗口都是true的情况下才会返回true
      const [enableNormal, enableIncognito] = await Promise.all([
        this.readEnableFlag("enable_script"),
        this.readEnableFlag("enable_script_incognito"),
      ]);
      return enableNormal && enableIncognito;
    } else {
      return this._get<boolean>("enable_script", true);
    }
  }

  async getEnableScriptNormal() {
    return this._get<boolean>("enable_script", true);
  }

  async getEnableScriptIncognito() {
    // split 模式下 storage 在普通/隐身进程间共享，但 runtime 消息只在本进程内可见。
    // 页面加载必须看到 popup 刚写入的隐身总开关，不能沿用 SW 里可能过期的缓存。
    return this.readEnableFlag("enable_script_incognito");
  }

  private async readEnableFlag(key: "enable_script" | "enable_script_incognito"): Promise<boolean> {
    const entry = this.cacheEntry(key);
    // 首次读取时沿用 _get 的旧版配置迁移逻辑，写入期间优先使用内存中的最新值。
    if (!entry.hasValue || entry.pendingWrite) {
      return this._get<boolean>(key, true);
    }

    const version = entry.version;
    const stored = await this.localStorage.get(key);
    // 等待期间写入可能已经完成，也可能收到其他上下文的配置变更通知。
    if (entry.version !== version) {
      return this._get<boolean>(key, true);
    }
    entry.value = stored;
    return stored === undefined ? true : Boolean(stored);
  }

  setExternalAccessEnabled(enable: boolean) {
    this._set("external_access_enabled", enable);
  }

  getExternalAccessEnabled() {
    return this._get<boolean>("external_access_enabled", false);
  }

  setExternalAccessUrl(url: string) {
    this._set("external_access_url", url);
  }

  getExternalAccessUrl() {
    return this._get<string>("external_access_url", "ws://localhost:8643");
  }

  setExternalAccessWritePolicy(policy: ExternalAccessWritePolicy) {
    this._set("external_access_write_policy", policy);
  }

  getExternalAccessWritePolicy() {
    return this._get<ExternalAccessWritePolicy>("external_access_write_policy", "approval");
  }

  setExternalAccessSourceReadPolicy(policy: ExternalAccessSourceReadPolicy) {
    this._set("external_access_source_read_policy", policy);
  }

  getExternalAccessSourceReadPolicy() {
    return this._get<ExternalAccessSourceReadPolicy>("external_access_source_read_policy", "approval");
  }

  setExternalAccessPairing(pairing: ExternalAccessPairing | undefined) {
    this._set("external_access_pairing", pairing);
  }

  getExternalAccessPairing() {
    return this._get<ExternalAccessPairing>("external_access_pairing", { key: "" });
  }

  getExternalAccessIdentity(): Promise<ExternalAccessIdentity> {
    return this.externalAccessIdentity();
  }

  setExternalAccessName(name: string): Promise<ExternalAccessIdentity> {
    return this.externalAccessIdentity(name);
  }

  private async externalAccessIdentity(name?: string): Promise<ExternalAccessIdentity> {
    // 扩展页面与后台可能同时首次读取；用 Web Locks 串行化读-生成-写，保证只生成一份身份。
    // 身份没有历史同步数据，不能走普通配置的 sync → local 迁移路径。
    return navigator.locks.request("scriptcat-external-access-identity", async () => {
      const key = "system_external_access_identity";
      const stored = await chrome.storage.local.get(key);
      if (stored[key]) {
        const identity = stored[key] as ExternalAccessIdentity;
        if (name === undefined || identity.name === name) return identity;
        const renamed = { ...identity, name };
        await chrome.storage.local.set({ [key]: renamed });
        return renamed;
      }
      const instanceId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
      const slug = externalAccessProduct()?.toLowerCase() ?? "scriptcat";
      const identity = { instanceId, name: name ?? `${slug}-${instanceId.slice(0, 4)}` };
      await chrome.storage.local.set({ [key]: identity });
      return identity;
    });
  }

  setBlacklist(blacklist: string) {
    this._set("blacklist", blacklist);
  }

  getBlacklist() {
    return this._get<string>("blacklist", "");
  }

  // 设置徽标数字类型，不显示，运行次数，脚本个数
  setBadgeNumberType(type: "none" | "run_count" | "script_count") {
    this._set("badge_number_type", type);
  }

  getBadgeNumberType() {
    return this._get<"none" | "run_count" | "script_count">("badge_number_type", "script_count");
  }

  setBadgeBackgroundColor(color: string) {
    this._set("badge_background_color", color);
  }

  getBadgeBackgroundColor() {
    return this._get<string>("badge_background_color", "#4e5969");
  }

  setBadgeTextColor(color: string) {
    this._set("badge_text_color", color);
  }

  getBadgeTextColor() {
    return this._get<string>("badge_text_color", "#ffffff");
  }

  // 设置显示脚本注册的菜单，不在浏览器中显示，全部显示
  setScriptMenuDisplayType(type: "no_browser" | "all") {
    this._set("script_menu_display_type", type);
  }

  getScriptMenuDisplayType(): Promise<"no_browser" | "all"> {
    return this._get("script_menu_display_type", "all");
  }

  getFaviconService() {
    return this._get<FaviconService>("favicon_service", "scriptcat");
  }

  setFaviconService(val: FaviconService) {
    return this._set("favicon_service", val);
  }
}

let lazyScriptNamePrefix: string = "";
let lazyScriptIndex = 0;

// 新腳本自動改名
export const nextScriptName = () => {
  if (!lazyScriptNamePrefix) {
    // 使用執行時的亂數種子
    // prefix 為 A000 ~ ZZZZ
    lazyScriptNamePrefix = (((Math.random() * (1679615 - 466560 + 1)) | 0) + 466560).toString(36).toUpperCase();
  }
  return `New Userscript ${lazyScriptNamePrefix}-${++lazyScriptIndex}`;
};

// 模板里写死 "New Userscript" 时（{{name}} 之前的写法）同样自动编号
export const lazyScriptName = (code: string, name: string) => {
  return code.replace(/@name\s+(New Userscript)[\r\n]/g, (s, matched) => s.replace(matched, name));
};
