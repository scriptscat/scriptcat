import type { EmitEventRequest, ScriptLoadInfo, ScriptMatchInfo, ScriptMenu } from "./types";
import type { IMessageQueue } from "@Packages/message/message_queue";
import type { Group, IGetSender } from "@Packages/message/server";
import type { ExtMessageSender, MessageSend } from "@Packages/message/types";
import type { TClientPageLoadInfo } from "@App/app/repo/scripts";
import type { Script, ScriptDAO, ScriptRunResource, ScriptSite, TScriptInfo, UserConfig } from "@App/app/repo/scripts";
import { SCRIPT_STATUS_DISABLE, SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";
import { type ValueService } from "./value";
import GMApi, { GMExternalDependencies } from "./gm_api/gm_api";
import type { TDeleteScript, TEnableScript, TInstallScript, TSortedScript } from "../queue";
import { type ScriptService } from "./script";
import { runScript, stopScript } from "../offscreen/client";
import { compilePageRuntime } from "../content/page/page_startup";
import {
  buildScriptRunResourceBasic,
  compileInjectionCode,
  getCombinedMeta,
  getStartRegistration,
  getUserScriptRegister,
  getScriptRegistration,
  toRegisteredCode,
  parseUrlSRI,
  scriptURLPatternResults,
  startRegistrationId,
  type RegisteredUserScriptWithJsCode,
} from "./utils";
import {
  checkUserScriptsAvailable,
  getMetadataStr,
  getStorageName,
  getUserConfigStr,
  isFirefox,
  obtainBlackList,
  sourceMapTo,
} from "@App/pkg/utils/utils";
import { BrowserType, getBrowserInstalledVersion, getBrowserType, isPermissionOk } from "@App/pkg/utils/utils";
import { cacheInstance } from "@App/app/cache";
import { UrlMatch } from "@App/pkg/utils/match";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import { ExtensionContentMessageSend } from "@Packages/message/extension_message";
import { ValueUpdateDelivery, type ValueUpdateTarget } from "./value_delivery";
import { IncognitoValueSync } from "./incognito_value_sync";
import { sendMessage } from "@Packages/message/client";
import type { CompileScriptCodeResource } from "../content/utils";
import {
  compileDelivery,
  compileInjectScriptByFlag,
  compileScriptCodeByResource,
  compileScriptletCode,
  isContextMenuScript,
  isEarlyStartScript,
  isInjectIntoContent,
  isScriptletUnwrap,
  canReadValues,
  trimScriptInfo,
} from "../content/utils";
import LoggerCore from "@App/app/logger/core";
import PermissionVerify from "./permission_verify";
import { type SystemConfig } from "@App/pkg/config/config";
import { type ResourceService } from "./resource";
import { type LocalStorageDAO } from "@App/app/repo/localStorage";
import Logger from "@App/app/logger/logger";
import type { PageEnvInfo, ValueUpdateDataEncoded } from "../content/types";
import { initLocalesPromise, localePath } from "@App/locales/locales";
import { DocumentationSite } from "@App/app/const";
import {
  extractUrlPatterns,
  isApiSupportedMatchPattern,
  RuleType,
  RuleTypeBit,
  type URLRuleEntry,
} from "@App/pkg/utils/url_matcher";
import { parseUserConfig } from "@App/pkg/utils/yaml";
import { parseResourceDeclaration } from "@App/pkg/utils/resource";
import type { CompiledResource, Resource, ResourceType } from "@App/app/repo/resource";
import { CompiledResourceDAO, CompiledResourceNamespace } from "@App/app/repo/resource";
import { setOnTabURLChanged } from "./url_monitor";
import { scriptToMenu, type TPopupPageLoadInfo, type TPopupPageRestoreInfo } from "./popup_scriptmenu";
import { getExtensionUserAgentData } from "../extension/extension_env";
import { type BridgeKeys, ensureBridgeKeys } from "@Packages/message/bridge_key";

const ORIGINAL_URLMATCH_SUFFIX = "{ORIGINAL}"; // 用于标记原始URLPatterns的后缀

const RuntimeRegisterCode = {
  UNSET: 0,
  REGISTER_DONE: 1,
  UNREGISTER_DONE: 2,
} as const;

type RuntimeRegisterCode = ValueOf<typeof RuntimeRegisterCode>;

type TCodeCache = {
  cacheKey: string;
  code: string;
  metadataStr: string;
  userConfigStr: string;
  userConfig: UserConfig | undefined;
};

type TRuntimeResource = { base64?: string } & Omit<Resource, "base64">;
type TRuntimeResourceByType = Record<ResourceType, Record<string, TRuntimeResource>>;

type TLocalResourceCache = {
  resourceKey: string;
  url: string;
  type: ResourceType;
  sha512: string | undefined;
};

type TPageLoadScriptCache = {
  scriptCacheKey: string;
  scriptUrlPatterns: URLRuleEntry[];
  originalUrlPatterns: URLRuleEntry[] | null;
  code: string;
  metadataStr: string;
  userConfigStr: string;
  userConfig: UserConfig | undefined;
  resourceByType: TRuntimeResourceByType;
  localResources: TLocalResourceCache[];
  deliverOnPageLoad: boolean;
};

const runtimeGlobal = {
  registerState: RuntimeRegisterCode.UNSET,
  messageFlag: "PENDING",
} as {
  registerState: RuntimeRegisterCode;
  messageFlag: string;
};

export type TTabInfo = {
  url: string;
  tabId: number | undefined;
  frameId: number | undefined;
  incognito?: boolean;
};

export type TScriptsForTab = {
  injectScriptList: TScriptInfo[];
  contentScriptList: TScriptInfo[];
  envInfo: PageEnvInfo;
  scriptmenus: ScriptMenu[];
} | null;

const bgScriptStorageNames = new Set<string>();

// 编译出注册给浏览器的代码
const compileRegisteredCode = (
  scriptRes: ScriptRunResource,
  scriptCode: string,
  scriptUrlPatterns: URLRuleEntry[],
  keys: BridgeKeys
) => {
  const code = compileInjectionCode(scriptRes, scriptCode, scriptUrlPatterns, keys);
  return toRegisteredCode(scriptRes.metadata, code, keys);
};

const MAX_SITES_PER_SCRIPT = 50;

const mergeRecentSites = (recent: string[], older: string[] = []) =>
  [...new Set([...recent, ...older])].slice(0, MAX_SITES_PER_SCRIPT);

export class RuntimeService {
  scriptMatchEnable: UrlMatch<string> = new UrlMatch<string>();
  blackMatch: UrlMatch<string> = new UrlMatch<string>();
  private gmApi?: GMApi;

  getGMApi(): GMApi | undefined {
    return this.gmApi;
  }

  private readonly disabledMatcherTaskKey = `runtime_disabled_matcher:${Math.random()}`;
  private disabledMatcher: UrlMatch<string> | null = null;
  private disabledMatcherVersion = 0;
  private sorter: Record<string, number> = {};
  private readonly codeCacheMap = new Map<string, TCodeCache>();
  private readonly pageLoadCaches = new Map<string, TPageLoadScriptCache>();
  private readonly valueDelivery = new ValueUpdateDelivery();
  private readonly incognitoValueSync: IncognitoValueSync;
  // 同一脚本的注册按顺序进行，后完成的不会是更旧的内容
  private readonly registrationTaskKey = `runtime_registration:${Math.random()}:`;
  // 已排队、还没开始的值刷新：开始时才取值，之前到达的写入都由它包含
  private readonly queuedValueRefreshes = new Map<string, Promise<void>>();
  private sandboxInitializationReplayed = false;
  private readonly cachedPatterns = new Map<
    string,
    { scriptUrlPatterns: URLRuleEntry[]; originalUrlPatterns: URLRuleEntry[] }
  >();

  logger: Logger;

  // 当前扩充是否允许执行 UserScripts API (例如是否已打开开发者模式，或已给予 userScripts 权限)
  // 在未初始化前，预设 false。一般情况初始化值会很快被替换
  isUserScriptsAvailable = false;

  // 当前扩充是否开启了启用脚本
  // 在未初始化前，预设 true。一般情况初始化值会很快被替换
  isLoadScripts = true;

  // 当前扩充的userAgentData
  // 在未初始化前，预设 {}。一般情况初始化值会很快被替换
  // 注意：即使没有使用 Object.freeze, 也不应该直接修改物件内容 (immutable)
  userAgentData: typeof GM_info.userAgentData = {};

  // 当前扩充的blacklist
  // 在未初始化前，预设 []。一般情况初始化值会很快被替换
  // 注意：即使没有使用 Object.freeze, 也不应该直接修改阵列内容 (immutable)
  blacklist: string[] = [];
  blacklistExcludeMatches: string[] = [];
  blacklistExcludeGlobs: string[] = [];

  injectJsCodePromise: Promise<string | undefined> | null = null;
  contentJsCodePromise: Promise<string | undefined> | null = null;

  // initReady
  initReady: Promise<boolean> | boolean = false;

  mq: IMessageQueue;

  // 尚未写入的网站记录（uuid -> 最近的在前）。写入持续失败时也不超过最终会保留的数量
  pendingSites: Map<string, string[]> = new Map();
  updateSitesBusy: boolean = false;
  updateSitesFailing: boolean = false;

  loadingInitProcessPromise: Promise<any> | undefined;
  initialCompiledResourcePromise: Promise<any> | undefined;

  compiledResourceDAO: CompiledResourceDAO = new CompiledResourceDAO();

  constructor(
    private systemConfig: SystemConfig,
    private group: Group,
    private msgSender: MessageSend,
    mq: IMessageQueue,
    private value: ValueService,
    public script: ScriptService,
    private resource: ResourceService,
    private scriptDAO: ScriptDAO,
    private localStorageDAO: LocalStorageDAO
  ) {
    this.logger = LoggerCore.logger({ component: "runtime" });
    this.incognitoValueSync = new IncognitoValueSync(value, this.valueDelivery);

    // 使用中间件
    this.group = this.group.use(async (_, __, next) => {
      if (typeof this.initReady !== "boolean") await this.initReady;
      return next();
    });
    this.mq = mq.group("", async (_, __, next) => {
      if (typeof this.initReady !== "boolean") await this.initReady;
      return next();
    });
  }

  async initUserAgentData() {
    this.userAgentData = (await getExtensionUserAgentData()) || {};
  }

  async showUserscriptActivationGuide() {
    const storageKey = "firstShowDeveloperMode";
    chrome.action.setBadgeBackgroundColor({
      color: "#ff8c00",
    });
    chrome.action.setBadgeTextColor({
      color: "#ffffff",
    });
    chrome.action.setBadgeText({
      text: "!",
    });

    chrome.permissions.onAdded.addListener((permissions: chrome.permissions.Permissions) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.permissions.onAdded:", lastError);
        return;
      }
      if (permissions.permissions?.includes("userScripts")) {
        chrome.action.setBadgeBackgroundColor({
          color: [0, 0, 0, 0], // transparent (RGBA)
        });
        chrome.action.setBadgeTextColor({
          color: "#ffffff", // default is white
        });
        chrome.action.setBadgeText({
          text: "", // clears badge
        });
      }
    });

    const currentInstalledBrowser = getBrowserInstalledVersion();
    const lastInstalledBrowser = (await this.localStorageDAO.get(storageKey))?.value as string | boolean | undefined;
    // 判断是否安装后的首次，或是浏览器升级后的首次
    if (currentInstalledBrowser === lastInstalledBrowser) return; // 非首次则不弹出页面

    const savePromise = this.localStorageDAO.save({
      key: storageKey,
      value: currentInstalledBrowser,
    });
    await Promise.allSettled([initLocalesPromise, this.initReady, savePromise]); // 等一下语言加载和 isUserScriptsAvailable 检查之类的

    const userscript_enabled: boolean = this.isUserScriptsAvailable;
    const permission = await isPermissionOk("userScripts");
    const browserType = getBrowserType();
    const guard =
      browserType.chrome & BrowserType.guardedByDeveloperMode
        ? "developerMode"
        : browserType.chrome & BrowserType.guardedByAllowScript
          ? "allowScript"
          : "none";

    // 打开页面
    const path = `${DocumentationSite}${localePath}/docs/use/open-dev/`;
    let search = `?userscript_enabled=${userscript_enabled}&userscript_permission=${permission}&userscript_guard=${guard}`;
    if (browserType.chrome & BrowserType.Edge) search += "&browser=edge";
    else if (browserType.chrome & BrowserType.Chrome) search += "&browser=chrome";
    const hash = `${guard === "developerMode" ? "#enable-developer-mode" : guard === "allowScript" ? "#allow-user-scripts" : ""}`;
    chrome.tabs.create({ url: `${path}${search}${hash}` });
  }

  async getInjectJsCode() {
    if (!this.injectJsCodePromise) {
      this.injectJsCodePromise = fetch("/src/inject.js")
        .then((res) => res.text())
        .catch((e) => {
          this.logger.error("load extension runtime script failed", { path: "/src/inject.js" }, Logger.E(e));
          return undefined;
        });
    }
    return this.injectJsCodePromise;
  }

  async getContentJsCode() {
    if (!this.contentJsCodePromise) {
      this.contentJsCodePromise = fetch("/src/content.js")
        .then((res) => res.text())
        .catch((e) => {
          this.logger.error("load extension runtime script failed", { path: "/src/content.js" }, Logger.E(e));
          return undefined;
        });
    }
    return this.contentJsCodePromise;
  }

  private getOriginalMatchUuid(uuid: string) {
    return `${uuid}${ORIGINAL_URLMATCH_SUFFIX}`;
  }

  // 使 Popup 懒构建的 disabled 匹配器失效（递增版本号 + 清空缓存），下次取用时会重新构建。
  private invalidateDisabledMatcher() {
    if (++this.disabledMatcherVersion > 1e9) this.disabledMatcherVersion = 1; // 防止版本号溢出
    this.disabledMatcher = null;
  }

  // 脚本内容/状态变化时，一次性清掉该脚本的三层运行时缓存（页面加载、代码、匹配模式）。
  private deleteScriptRuntimeCache(uuid: string) {
    this.pageLoadCaches.delete(uuid);
    this.codeCacheMap.delete(uuid);
    this.cachedPatterns.delete(uuid);
  }

  private updateSorter(mutate: (next: Record<string, number>) => void) {
    const next = { ...this.sorter };
    mutate(next);
    this.sorter = next;
    // UrlMatch 只在 sorter 对象引用变化时才会清空其 URL 结果缓存。
    // 因此切勿原地修改 this.sorter，必须整个替换，才能让已缓存的 URL 排序失效。
    this.scriptMatchEnable.setupSorter(next);
    this.invalidateDisabledMatcher();
  }

  // 同时维护主 uuid 与自定义排除产生的 {uuid}{Ori} 键的排序权重，两者必须保持一致。
  private setScriptSort(next: Record<string, number>, script: Pick<Script, "uuid" | "sort">) {
    next[script.uuid] = script.sort;
    next[this.getOriginalMatchUuid(script.uuid)] = script.sort;
  }

  private deleteScriptSort(next: Record<string, number>, uuid: string) {
    delete next[uuid];
    delete next[this.getOriginalMatchUuid(uuid)];
  }

  createMatchInfoEntry(
    scriptRes: ScriptRunResource,
    o: { scriptUrlPatterns: URLRuleEntry[]; originalUrlPatterns: URLRuleEntry[] | null }
  ) {
    // 优化性能，将不需要的信息去掉
    // 而且可能会超过缓存的存储限制
    const matchInfo = {
      ...scriptRes,
      scriptUrlPatterns: o.scriptUrlPatterns,
      originalUrlPatterns: o.originalUrlPatterns === null ? o.scriptUrlPatterns : o.originalUrlPatterns,
      code: "",
      value: {},
      resource: {},
    } as ScriptMatchInfo;
    return matchInfo;
  }

  async waitInit() {
    const [cRuntimeStartFlag, storedNamespace, allScripts] = await Promise.all([
      cacheInstance.get<boolean>("runtimeStartFlag"),
      this.localStorageDAO.getValue<string>("compiledResourceNamespace"),
      this.scriptDAO.all(),
    ]);

    // 用轻量的命名空间字符串判断是否需要清理旧缓存（避免启动时全量读取 CompiledResources 进内存）。
    // CompiledResource 结构变更时只需改动 CompiledResourceNamespace 常量，即可在下次启动强制清旧重建。
    const shouldCleanUpPreviousRegister = storedNamespace !== CompiledResourceNamespace;
    const unregisterScriptIds: string[] = [];
    const enabledNormalScripts: Script[] = [];

    // 阶段一：刻意保持全同步——在引入任何 await 之前，先完成脚本分类、排序更新与反注册目标的计算，
    // 避免日后有人不小心往循环里加入 await 而破坏这里的执行时序。
    for (const script of allScripts) {
      const isNormalScript = script.type === SCRIPT_TYPE_NORMAL;
      const enable = script.status === SCRIPT_STATUS_ENABLE;
      if (!isNormalScript || !enable || shouldCleanUpPreviousRegister) {
        unregisterScriptIds.push(script.uuid);
      }
      if (isNormalScript && enable) {
        enabledNormalScripts.push(script);
      }
    }

    this.updateSorter((next) => {
      for (const script of allScripts) {
        this.setScriptSort(next, script);
      }
    });

    // 阶段二：只预热「已启用的普通脚本」。禁用脚本刻意不参与 Service Worker 启动，
    // 改由 Popup 通过 buildDisabledMatcher() 按需懒构建匹配。
    this.initialCompiledResourcePromise = Promise.all(
      enabledNormalScripts.map(async (script) => {
        const uuid = script.uuid;
        let compiledResource = await this.compiledResourceDAO.get(uuid);
        if (!compiledResource) {
          const ret = await this.buildAndSaveCompiledResourceFromScript(script);
          if (!ret) return;
          compiledResource = ret.compiledResource;
        }
        if (!compiledResource?.scriptUrlPatterns) {
          this.logger.error("No compiledResource or scriptUrlPatterns found", { uuid });
          return;
        }

        const { scriptUrlPatterns, originalUrlPatterns } = compiledResource;
        const uuidOri = this.getOriginalMatchUuid(uuid);
        this.cachedPatterns.set(uuid, {
          scriptUrlPatterns,
          originalUrlPatterns: originalUrlPatterns === null ? scriptUrlPatterns : originalUrlPatterns,
        });
        this.scriptMatchEnable.addRules(uuid, scriptUrlPatterns);
        if (originalUrlPatterns !== null && originalUrlPatterns !== scriptUrlPatterns) {
          this.scriptMatchEnable.addRules(uuidOri, originalUrlPatterns);
        }
      })
    );

    if (shouldCleanUpPreviousRegister) {
      unregisterScriptIds.push(
        // 兼容旧的注册ID，过渡期后可移除
        "scriptcat-early-start-flag",
        "scriptcat-inject",
        "scriptcat-content"
      );
    }
    if (unregisterScriptIds.length) {
      // 忽略 UserScripts API 无法执行
      await Promise.allSettled([this.unregistryPageScripts(unregisterScriptIds, true)]); // ignore success or fail
    }
    if (!cRuntimeStartFlag) {
      await cacheInstance.set<boolean>("runtimeStartFlag", true);
    }
    if (shouldCleanUpPreviousRegister) {
      // 清理完成后写回当前命名空间，下次启动命中相同值即可跳过清理。
      await this.localStorageDAO.saveValue("compiledResourceNamespace", CompiledResourceNamespace);
    }

    let count = 0;
    try {
      const res = await chrome.userScripts?.getScripts({ ids: ["scriptcat-content"] });
      count = res?.length;
    } catch {
      // 该错误为预期内情况，无需记录 debug 日志
    } finally {
      // 考虑 UserScripts API 不可使用等情况
      runtimeGlobal.registerState = count === 1 ? RuntimeRegisterCode.REGISTER_DONE : RuntimeRegisterCode.UNSET;
    }
  }

  async updateResourceOnScriptChange(script: Script) {
    if (script.type !== SCRIPT_TYPE_NORMAL || script.status !== SCRIPT_STATUS_ENABLE) {
      throw new Error("Invalid Calling of updateResourceOnScriptChange");
    }
    await stackAsyncTask(this.registrationTaskKey + script.uuid, () => this.buildAndRegisterPageScript(script));
  }

  // 安装或启用脚本时调用
  private async buildAndRegisterPageScript(script: Script) {
    const keysPromise = this.getBridgeKeys();
    const ret = await this.buildAndSaveCompiledResourceFromScript(script, keysPromise);
    if (!ret) {
      // 空匹配覆盖（match 与 include 均为空）时脚本不再匹配任何站点。内存 matcher 里只剩
      // 供 Popup 恢复用的原始规则，这里再清掉持久化的 CompiledResource 并注销浏览器旧注册，
      // 否则 SW 重启后 waitInit 会信任旧资源、让旧范围复活。
      await this.compiledResourceDAO.delete(script.uuid);
      await this.unregistryPageScripts([script.uuid]);
      return;
    }
    const { compiledResource, apiScript } = ret;
    if (compiledResource.deliverOnPageLoad) {
      // 规则改成收不窄的正则后，之前的预注册必须撤掉，否则代码仍挂在所有页面
      await this.unregistryPageScripts([script.uuid]);
    }
    const keys = await keysPromise;
    if (!keys) return;
    const metadata = getCombinedMeta(script.metadata, script.selfMetadata);
    const start = getStartRegistration(metadata, apiScript, compiledResource.deliverOnPageLoad, keys);
    if (!start) await this.unregistryPageScripts([startRegistrationId(script.uuid)]);
    for (const registration of [compiledResource.deliverOnPageLoad ? undefined : apiScript, start]) {
      if (registration) await this.loadPageScript(script, registration);
    }
  }

  // early-start 脚本等不到 pageLoad，启动时的值编在注册代码里，值变化后要更新注册
  private async refreshEarlyStartValues(storageName: string, excludedUuid?: string) {
    const scripts = await this.scriptDAO.find(
      (_, script) =>
        script.uuid !== excludedUuid && getStorageName(script) === storageName && this.hasEmbeddedValues(script)
    );
    await Promise.all(scripts.map(({ uuid }) => this.queueValueRefresh(uuid)));
  }

  private hasEmbeddedValues(script: Script) {
    if (script.type !== SCRIPT_TYPE_NORMAL || script.status !== SCRIPT_STATUS_ENABLE) return false;
    const metadata = getCombinedMeta(script.metadata, script.selfMetadata);
    return isEarlyStartScript(metadata) && canReadValues(metadata);
  }

  // 每次更新注册，浏览器都要重新分发全部已注册的代码，因此执行期间到达的写入合并成一次。
  // 空闲时立即执行，不做延迟：注册代码更新前打开的页面读到的是旧值
  private queueValueRefresh(uuid: string): Promise<void> {
    const queued = this.queuedValueRefreshes.get(uuid);
    if (queued) return queued;
    // 写值可能刚唤醒 SW，初始化完成前还不知道能否注册脚本
    const refresh = Promise.resolve(this.initReady).then(() =>
      stackAsyncTask(this.registrationTaskKey + uuid, () => {
        this.queuedValueRefreshes.delete(uuid);
        return this.updateRegisteredValues(uuid);
      })
    );
    this.queuedValueRefreshes.set(uuid, refresh);
    return refresh;
  }

  // 只替换代码：匹配规则与值无关，且已注册的规则里还有批量注册时加入的黑名单
  private async updateRegisteredValues(uuid: string) {
    if (!this.isUserScriptsAvailable || !this.isLoadScripts) return;
    const [script, compiledResource, bridgeKeys] = await Promise.all([
      this.scriptDAO.get(uuid),
      this.compiledResourceDAO.get(uuid),
      this.getBridgeKeys(),
    ]);
    // 排队期间脚本可能已被禁用、删除或修改
    if (!script || !compiledResource || !bridgeKeys || !this.hasEmbeddedValues(script)) return;
    const code = await this.restoreJSCodeFromCompiledResource(script, compiledResource, bridgeKeys);
    try {
      const [registered] = await chrome.userScripts.getScripts({ ids: [uuid] });
      if (registered) await chrome.userScripts.update([{ ...registered, js: [{ code }] }]);
    } catch (e) {
      this.logger.error("update registered values failed", { uuid, name: script.name }, Logger.E(e));
    }
  }

  public async pushValueUpdate(script: Script, sendData: ValueUpdateDataEncoded) {
    try {
      // 前台脚本：只投递给 pageLoad / pageShow 登记过运行该 storageName 的 document。
      // 不能借 chrome.storage.local 广播：每个 frame 都要为此监听 local.onChanged，
      // 任何一次 local 写入（包括整包的 value:*）的新旧值都会被投递并反序列化到所有 frame（#1834）。
      // 只等待消息发出，不等待页面收到，避免阻塞下面的后台脚本投递
      await this.valueDelivery.push(sendData);
      // 不等待：不阻塞下面的后台脚本投递，失败已在内部记录
      void this.incognitoValueSync.announce(sendData);

      // 後台腳本
      if (bgScriptStorageNames.has(sendData.storageName)) {
        // 推送到offscreen中
        await sendMessage(this.msgSender, "offscreen/runtime/valueUpdate", sendData);
      }

      if (sendData.valueUpdated) {
        // resync 来自安装时保存默认值：正在安装的脚本由随后的安装事件注册，这里只更新共用存储的其他脚本
        await this.refreshEarlyStartValues(sendData.storageName, sendData.resync ? script.uuid : undefined);
      }
    } catch (e) {
      this.logger.error(
        "push value update failed",
        { uuid: script.uuid, storageName: sendData.storageName },
        Logger.E(e)
      );
    }
  }

  init() {
    this.valueDelivery.init();
    this.incognitoValueSync.init();
    // 启动gm api
    const permission = new PermissionVerify(this.group.group("permission"), this.mq);
    this.gmApi = new GMApi(
      this.systemConfig,
      permission,
      this.group,
      this.msgSender,
      this.mq,
      this.value,
      new GMExternalDependencies(this)
    );
    permission.init();
    this.gmApi.start();

    this.group.on("stopScript", this.stopScript.bind(this));
    this.group.on("runScript", this.runScript.bind(this));
    this.group.on("pageLoad", this.pageLoad.bind(this));
    this.group.on("pageShow", this.pageShow.bind(this));

    // 监听脚本开启
    this.mq.subscribe<TEnableScript[]>("enableScripts", async (data) => {
      // 所有脚本集合/匹配器的变更都必须先同步失效运行时缓存。
      // 数据库写入发生在队列事件之前，因此此处之后的任何懒重建都能读到最新状态。
      this.invalidateDisabledMatcher();
      for (const { uuid } of data) {
        this.deleteScriptRuntimeCache(uuid);
      }

      const unregisterUuids = [] as string[];
      for (const { uuid, enable } of data) {
        const script = await this.scriptDAO.get(uuid);
        if (!script) {
          this.logger.error("script enable failed, script not found", {
            uuid: uuid,
          });
          continue;
        }
        if (enable !== (script.status === SCRIPT_STATUS_ENABLE)) {
          // 防止启用停止状态冲突
          this.logger.error("script enable status conflicts", {
            uuid: uuid,
          });
          continue;
        }
        // 如果是普通脚本, 在service worker中进行注册
        // 如果是后台脚本, 在offscreen中进行处理
        // 脚本类别不会更改
        if (script.type === SCRIPT_TYPE_NORMAL) {
          // 加载页面脚本
          if (enable) {
            await this.updateResourceOnScriptChange(script);
          } else {
            this.scriptMatchEnable.clearRules(uuid);
            this.scriptMatchEnable.clearRules(this.getOriginalMatchUuid(uuid));
            unregisterUuids.push(uuid);
          }
        }
      }
      await this.unregistryPageScripts(unregisterUuids);
    });

    // 监听脚本安装
    this.mq.subscribe<TInstallScript>("installScript", async (data) => {
      const uuid = data.script.uuid;
      this.invalidateDisabledMatcher();
      this.deleteScriptRuntimeCache(uuid);

      const script = await this.scriptDAO.get(uuid);
      if (!script) {
        this.logger.error("script install failed, script not found", {
          uuid,
        });
        return;
      }
      this.updateSorter((next) => {
        this.setScriptSort(next, script);
      });
      // 代码更新时脚本类别不会更改
      if (script.type === SCRIPT_TYPE_NORMAL) {
        const enable = script.status === SCRIPT_STATUS_ENABLE;
        if (enable) {
          await this.updateResourceOnScriptChange(script);
        } else {
          // 禁用脚本不再预建 CompiledResource，也不写入 SW 匹配器；
          // Popup 会按需从脚本 metadata 懒构建禁用脚本的 URL 匹配模式。
          this.scriptMatchEnable.clearRules(uuid);
          this.scriptMatchEnable.clearRules(this.getOriginalMatchUuid(uuid));
        }
      } else {
        bgScriptStorageNames.add(getStorageName(script));
      }
    });

    // 监听脚本删除
    this.mq.subscribe<TDeleteScript[]>("trashScripts", async (data) => {
      // 显式提前失效，确保在任何 await 之前就清掉陈旧的 disabled 匹配器。
      // 虽然下方 updateSorter() 内部也会调用 invalidateDisabledMatcher()，但此处与 installScript 保持一致：
      // 由于 updateSorter() 位于 await 之后，必须先在最前面显式失效一次。
      this.invalidateDisabledMatcher();
      const unregisterUuids = [] as string[];
      this.updateSorter((next) => {
        for (const { uuid } of data) {
          unregisterUuids.push(uuid);
          this.deleteScriptRuntimeCache(uuid);
          this.deleteScriptSort(next, uuid);
          this.scriptMatchEnable.clearRules(uuid);
          this.scriptMatchEnable.clearRules(this.getOriginalMatchUuid(uuid));
        }
      });
      await this.unregistryPageScripts(unregisterUuids);
    });

    // 监听脚本排序
    this.mq.subscribe<TSortedScript[]>("sortedScripts", async (scripts) => {
      this.updateSorter((next) => {
        for (const script of scripts) {
          this.setScriptSort(next, script);
        }
      });
    });

    // 只有 sandbox 自己确认通道已就绪后才发送初始化状态；fallback 仅解除父层等待，不能承载消息。
    this.mq.subscribe("preparationOffscreen", this.handlePreparationOffscreen.bind(this));

    if (chrome.extension.inIncognitoContext) {
      this.systemConfig.addListener("enable_script_incognito", async (enable) => {
        // 隐身窗口不对注册了的脚本进行实际操作
        // 在pageLoad时，根据isLoadScripts进行判断
        this.isLoadScripts = enable && (await this.systemConfig.getEnableScriptNormal());
      });
      this.systemConfig.addListener("enable_script", async (enable) => {
        // 隐身窗口不对注册了的脚本进行实际操作
        // 当主窗口的enable改为false时，isLoadScripts也会更改为false
        this.isLoadScripts = enable && (await this.systemConfig.getEnableScriptIncognito());
      });
    } else {
      this.systemConfig.addListener("enable_script", async (enable) => {
        this.isLoadScripts = enable;
        await this.unregisterUserscripts();
        if (enable) {
          await this.registerUserscripts();
        }
        this.updateIcon();
      });
    }

    this.systemConfig.addListener("blacklist", async (blacklist: string) => {
      this.blacklist = obtainBlackList(blacklist);
      this.loadBlacklist();
      await this.unregisterUserscripts();
      if (this.isUserScriptsAvailable && this.isLoadScripts) {
        // 重新注册用户脚本；注册是会用加入 blacklistExcludeMatches 和 blacklistExcludeGlobs
        await this.registerUserscripts();
      }
      this.logger.info("blacklist updated", {
        blacklist,
      });
    });

    const onUserScriptAPIGrantAdded = async () => {
      this.isUserScriptsAvailable = true;
      // 注册脚本
      if (this.isLoadScripts) {
        await this.unregisterUserscripts();
        await this.registerUserscripts();
      }
      this.updateIcon();
    };

    const onUserScriptAPIGrantRemoved = async () => {
      this.isUserScriptsAvailable = false;
      // 取消当前注册 （如有）
      await this.unregisterUserscripts();
      this.updateIcon();
    };

    chrome.permissions.onAdded.addListener((permissions: chrome.permissions.Permissions) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.permissions.onAdded:", lastError);
        return;
      }
      if (permissions.permissions?.includes("userScripts")) {
        // Firefox 或其他浏览器或需要手动启动 optional_permission
        // 启动后注册脚本，不需重启扩充
        onUserScriptAPIGrantAdded();
      }
    });

    chrome.permissions.onRemoved.addListener((permissions: chrome.permissions.Permissions) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.permissions.onRemoved:", lastError);
        return;
      }
      if (permissions.permissions?.includes("userScripts")) {
        // 虽然在目前设计中未有使用 permissions.remove
        // 仅保留作为未来之用
        onUserScriptAPIGrantRemoved();
      }
    });

    // ======== 以下初始化是异步处理，因此扩充载入时可能会优先跑其他同步初始化 ========

    // waitInit 优先处理 （包括处理重启问题）
    this.loadingInitProcessPromise = this.waitInit();

    this.initReady = (async () => {
      // 取得初始值 或 等待各种异步同时进行的初始化 (_1, _2, ...)
      const [isUserScriptsAvailable, isLoadScripts, strBlacklist, _1, _2] = await Promise.all([
        checkUserScriptsAvailable(),
        this.systemConfig.getEnableScript(),
        this.systemConfig.getBlacklist(),
        this.loadingInitProcessPromise, // 初始化程序等待
        this.initUserAgentData(), // 初始化：userAgentData
      ]);

      // 保存初始值
      this.isUserScriptsAvailable = isUserScriptsAvailable;
      this.isLoadScripts = isLoadScripts;
      this.blacklist = obtainBlackList(strBlacklist);

      // 更新 logo
      this.updateIcon();

      // 检查是否开启了开发者模式
      if (!this.isUserScriptsAvailable) {
        // 未开启加上警告引导
        this.showUserscriptActivationGuide();
        let cid: ReturnType<typeof setInterval> | number;
        cid = setInterval(async () => {
          if (!this.isUserScriptsAvailable) {
            // 注：optional permission 的设计会触发 chrome.permissions.onAdded
            //     this.isUserScriptsAvailable 自动转为 true, 不需要检测
            try {
              const scriptId = `undefined-test-${Date.now()}`;
              await chrome.userScripts.register([
                {
                  id: scriptId,
                  js: [{ code: "void 0;" }],
                  matches: ["https://not-found.scriptcat.org/"],
                  world: "USER_SCRIPT",
                },
              ]);
              await chrome.userScripts.unregister({ ids: [scriptId] });
            } catch (_e) {
              // 预期出错，不执行后续
              return;
            }
          }
          clearInterval(cid);
          cid = 0;
          // 主要针对 Allow User Scripts 设计
          chrome.runtime.reload();
        }, 500);
      }

      // 初始化：加载黑名单
      this.loadBlacklist();

      // 或许能加快PageLoad的载入速度。subframe 的 URL 不捕捉。
      setOnTabURLChanged((newUrl: string) => {
        if (!this.isUrlBlacklist(newUrl)) {
          this.scriptMatchEnable.urlMatch(newUrl);
        }
      });

      // 注册脚本
      await this.initialCompiledResourcePromise; // 先等待 CompiledResource 完成避免注册时重复生成
      await this.registerUserscripts();

      this.initReady = true;

      // 初始化完成
      return true;
    })();
  }

  updateIcon() {
    const enableUserscript: boolean = this.isUserScriptsAvailable && this.isLoadScripts;
    const iconUrl = enableUserscript
      ? chrome.runtime.getURL("assets/logo-32.png") // 设置正常logo
      : chrome.runtime.getURL("assets/logo-gray-32.png"); // 如果未启用脚本，设置灰色的logo
    chrome.action.setIcon(
      {
        path: { "32": iconUrl },
      },
      () => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.action.setIcon:", lastError);
        }
      }
    );
  }

  public loadBlacklist() {
    // 设置黑名单match
    const blacklist = this.blacklist; // 重用cache的blacklist阵列 (immutable)

    const rules = extractUrlPatterns([...blacklist.map((e) => `@include ${e}`)]);
    this.blackMatch.clearRules("BK");
    this.blackMatch.addRules("BK", rules);

    // 黑名单排除
    const excludeMatches = [];
    const excludeGlobs = [];
    for (const rule of rules) {
      if (rule.ruleType === RuleType.MATCH_INCLUDE) {
        // matches -> excludeMatches；不支持的 scheme 会让所有脚本注册失败，只留给 blackMatch 判断
        if (isApiSupportedMatchPattern(rule.patternString)) excludeMatches.push(rule.patternString);
      } else if (rule.ruleType === RuleType.GLOB_INCLUDE) {
        // includeGlobs -> excludeGlobs
        excludeGlobs.push(rule.patternString);
      }
    }
    this.blacklistExcludeMatches = excludeMatches;
    this.blacklistExcludeGlobs = excludeGlobs;
  }

  public isUrlBlacklist(url: string) {
    return this.blackMatch.urlMatch(url)[0] === "BK";
  }

  // 取消脚本注册
  async unregisterUserscripts() {
    // 检查 registered 避免重复操作增加系统开支
    // 已成功注册(true)或是未知有无注册(null)的情况下执行
    if (runtimeGlobal.registerState !== RuntimeRegisterCode.UNREGISTER_DONE) {
      runtimeGlobal.registerState = RuntimeRegisterCode.UNREGISTER_DONE;
      // 重置 flag 避免取消注册失败
      // 即使注册失败，通过重置 flag 可避免错误地呼叫已取消注册的Script
      await Promise.allSettled([chrome.userScripts?.unregister(), chrome.scripting.unregisterContentScripts()]);
    }
  }

  // 取不到密钥时返回 undefined，调用方不得注册或更新脚本
  private async getBridgeKeys(): Promise<BridgeKeys | undefined> {
    try {
      // 只有隐身 Service Worker 会读不到密钥：注册表与普通 Service Worker 共用，由后者生成密钥并注册
      return await ensureBridgeKeys();
    } catch (e) {
      this.logger.error("get bridge keys failed, userscripts are not registered", Logger.E(e));
      return undefined;
    }
  }

  // 传入 keys 时才编译脚本代码。密钥到编译时才等待：匹配信息须尽早更新，弹窗会在脚本变更后立即读取
  async buildAndSaveCompiledResourceFromScript(script: Script, keys?: BridgeKeys | Promise<BridgeKeys | undefined>) {
    const scriptRes = keys ? await this.script.buildScriptRunResource(script) : buildScriptRunResourceBasic(script);
    const resources = keys
      ? scriptRes.resourceByType?.require || scriptRes.resource
      : (await this.resource.getScriptResourceValueByType(scriptRes)).require;
    const resourceUrls = (script.metadata["require"] || []).map((res) => resources[res]?.url).filter((res) => res);
    const scriptMatchInfo = await this.applyScriptMatchInfo(scriptRes);
    if (!scriptMatchInfo) return undefined;
    // 生效规则一条 inclusion 都不剩（用户把当前站点从匹配中移除后可能如此）时不能注册：
    // 这种规则集转换不出任何 matches，提前返回，免得后面把它当成「只匹配不支持的 scheme」记警告。
    if (!scriptMatchInfo.scriptUrlPatterns.some((rule) => rule.ruleType & RuleTypeBit.INCLUSION)) return undefined;

    const { registerScript, deliverOnPageLoad } = getUserScriptRegister(scriptMatchInfo);

    let jsCode = "";
    const bridgeKeys = await keys;
    if (bridgeKeys) {
      jsCode = compileRegisteredCode(scriptRes, scriptRes.code, scriptMatchInfo.scriptUrlPatterns, bridgeKeys);
      registerScript.js![0].code = jsCode;
    }

    // 只匹配浏览器不支持的 scheme（如 edge://）的脚本没有可注册的 matches，属预期情况
    if (!registerScript.matches || registerScript.matches.length === 0) {
      this.logger.warn("registerScript has no registrable matches", {
        script: script.name,
        uuid: script.uuid,
      });
      return undefined;
    }

    const scriptUrlPatterns = scriptMatchInfo.scriptUrlPatterns;
    const originalUrlPatterns = scriptMatchInfo.originalUrlPatterns;
    const result = {
      flag: scriptRes.flag,
      name: script.name,
      require: resourceUrls, // 仅储存url
      uuid: script.uuid,
      matches: registerScript.matches || [],
      includeGlobs: registerScript.includeGlobs || [],
      excludeMatches: registerScript.excludeMatches || [],
      excludeGlobs: registerScript.excludeGlobs || [],
      allFrames: registerScript.allFrames || false,
      world: registerScript.world || "",
      runAt: registerScript.runAt || "",
      scriptUrlPatterns: scriptUrlPatterns,
      originalUrlPatterns: scriptUrlPatterns === originalUrlPatterns ? null : originalUrlPatterns,
      deliverOnPageLoad,
    } as CompiledResource;

    this.compiledResourceDAO.save(result);

    return { compiledResource: result, jsCode, apiScript: registerScript };
  }

  // 从CompiledResource中还原脚本代码
  async restoreJSCodeFromCompiledResource(script: Script, result: CompiledResource, bridgeKeys: BridgeKeys) {
    // 用户在设置面板改运行时机只写 selfMetadata，脚本自带 metadata 不变，
    // 所以编译分支必须按合并后的生效 metadata 选，否则重新注册会丢掉覆写（#1649）
    const metadata = getCombinedMeta(script.metadata, script.selfMetadata);

    // 如果是 Scriptlet (unwrap) 脚本，需要另外的处理方式
    if (isScriptletUnwrap(metadata)) {
      const scriptRes = await this.script.buildScriptRunResource(script);
      if (!scriptRes) return "";
      return compileScriptletCode(scriptRes, scriptRes.code, result.scriptUrlPatterns);
    }

    // 如果是预加载脚本，需要另外的处理方式
    if (isEarlyStartScript(metadata)) {
      const scriptRes = await this.script.buildScriptRunResource(script);
      if (!scriptRes) return "";
      return compileRegisteredCode(scriptRes, scriptRes.code, result.scriptUrlPatterns, bridgeKeys);
    }

    const originalCode = await this.script.scriptCodeDAO.get(result.uuid);
    const require: CompileScriptCodeResource["require"] = [];
    for (const requireUrl of result.require) {
      const res = await this.resource.resourceDAO.get(requireUrl);
      if (res) {
        require.push({ url: res.url, content: res.content });
      }
    }

    const code = compileInjectScriptByFlag(
      result.flag,
      compileScriptCodeByResource({
        name: result.name,
        code: originalCode?.code || "",
        require,
        isContextMenu: isContextMenuScript(metadata),
      }),
      getScriptRegistration(metadata, bridgeKeys)
    );
    return toRegisteredCode(metadata, code, bridgeKeys);
  }

  async getParticularScriptList({
    excludeMatches,
    excludeGlobs,
    bridgeKeys,
  }: {
    excludeMatches: string[];
    excludeGlobs: string[];
    bridgeKeys: BridgeKeys;
  }) {
    const list = await this.scriptDAO.all();
    // 按照脚本顺序位置排序
    list.sort((a, b) => a.sort - b.sort);
    const registerScripts = await Promise.all(
      list.map(async (script) => {
        if (script.type !== SCRIPT_TYPE_NORMAL || script.status !== SCRIPT_STATUS_ENABLE) {
          return undefined;
        }
        let resultCode = "";
        let result = await this.compiledResourceDAO.get(script.uuid);
        if (!result || !result.scriptUrlPatterns?.length) {
          // 按常理不会跑这个
          const ret = await this.buildAndSaveCompiledResourceFromScript(script, bridgeKeys);
          if (!ret) return undefined;
          result = ret.compiledResource;
          resultCode = ret.jsCode;
        } else if (!result.deliverOnPageLoad) {
          resultCode = await this.restoreJSCodeFromCompiledResource(script, result, bridgeKeys);
        }
        if (!result.deliverOnPageLoad && !resultCode) return undefined;
        const registerScript = {
          id: result.uuid,
          js: [{ code: resultCode }],
          matches: result.matches,
          includeGlobs: result.includeGlobs,
          excludeMatches: [...result.excludeMatches, ...excludeMatches],
          excludeGlobs: [...result.excludeGlobs, ...excludeGlobs],
          allFrames: result.allFrames,
          world: result.world,
        } as chrome.userScripts.RegisteredUserScript;
        if (result.runAt) {
          registerScript.runAt = result.runAt as chrome.extensionTypes.RunAt;
        }
        const metadata = getCombinedMeta(script.metadata, script.selfMetadata);
        const start = getStartRegistration(metadata, registerScript, result.deliverOnPageLoad, bridgeKeys);
        return [result.deliverOnPageLoad ? undefined : registerScript, start];
      })
    ).then(async (res) => {
      // 过滤掉undefined和未开启的
      return res.flat().filter((item) => item) as chrome.userScripts.RegisteredUserScript[];
    });
    return registerScripts;
  }

  // 获取content.js的脚本注册信息，inject.js 随其代码携带（Firefox 单独注册）
  async getContentAndInjectScript({
    excludeMatches,
    excludeGlobs,
    bridgeKeys,
  }: {
    excludeMatches: string[];
    excludeGlobs: string[];
    bridgeKeys: BridgeKeys;
  }) {
    // 配置脚本运行环境: 注册时前先准备 chrome.runtime 等设定
    // Firefox MV3 只提供 runtime.sendMessage 及 runtime.connect
    // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts/WorldProperties#messaging
    // messaging 必须保留：Firefox 的环境判断（content/script_executor.ts）依赖 runtime.sendMessage 是否存在。SW 端有意不监听用户脚本的消息
    try {
      await chrome.userScripts.configureWorld({
        csp: "script-src 'self' 'unsafe-inline' 'unsafe-eval' *",
        messaging: true,
      });
    } catch (_e) {
      try {
        await chrome.userScripts.configureWorld({
          messaging: true,
        });
      } catch (e) {
        this.logger.error("configure userScripts world failed", Logger.E(e));
      }
    }

    let retContent: chrome.scripting.RegisteredContentScript[] = [];
    const retInject: chrome.userScripts.RegisteredUserScript[] = [];

    // ------ scripting.js ------
    // Note: Chrome does not support file.js?query
    // 注意：Chrome 不支持 file.js?query
    retContent = [
      {
        id: "scriptcat-scripting",
        js: ["/src/scripting.js"],
        matches: ["<all_urls>"],
        allFrames: true,
        runAt: "document_start",
        excludeMatches,
      } satisfies chrome.scripting.RegisteredContentScript,
    ];

    // ------ inject.js & content.js ------
    const jsonUAD = JSON.stringify(this.userAgentData);
    const mainKey = JSON.stringify(bridgeKeys.main);
    const userKey = JSON.stringify(bridgeKeys.user);
    const notice = JSON.stringify(bridgeKeys.notice);
    let pageRuntimeCode = "";
    const injectJs = await this.getInjectJsCode();
    if (injectJs) {
      pageRuntimeCode = compilePageRuntime(`${injectJs}${sourceMapTo("scriptcat-inject.js")}`);
    }
    const contentJs = await this.getContentJsCode();
    if (contentJs) {
      // 构建 content.js 的脚本注册信息
      const args = `${jsonUAD}, ${notice}, ${mainKey}, ${userKey}, ${JSON.stringify(pageRuntimeCode)}`;
      const codeBody = `(function (UserAgentData, NoticeName, MainBridgeKey, UserBridgeKey, PageRuntimeCode) {\n${contentJs}\n})(${args})`;
      const code = `${codeBody}${sourceMapTo("scriptcat-content.js")}\n`;
      const script = {
        id: "scriptcat-content",
        js: [{ code }],
        matches: ["<all_urls>"],
        allFrames: true,
        runAt: "document_start",
        excludeMatches,
        excludeGlobs,
        world: "USER_SCRIPT",
      } satisfies chrome.userScripts.RegisteredUserScript;
      retInject.push(script);
    }
    if (pageRuntimeCode && isFirefox()) {
      // Firefox 的 USER_SCRIPT world 插入的 <script> 仍受页面 CSP 限制，inject.js 只能直接注册在页面环境，
      // 再交给 content.js 启动，见 PageReceiver。其中不能有密钥。
      // 放在 content.js 之后，免得每次都要等它：浏览器按注册次序执行，重启后则按 ID 的字典序
      const script = {
        id: "scriptcat-inject",
        js: [{ code: compileDelivery(pageRuntimeCode, bridgeKeys.notice) }],
        matches: ["<all_urls>"],
        allFrames: true,
        runAt: "document_start",
        excludeMatches: excludeMatches,
        excludeGlobs: excludeGlobs,
        world: "MAIN",
      } satisfies chrome.userScripts.RegisteredUserScript;
      retInject.push(script);
    }

    return { content: retContent, inject: retInject };
  }

  // 如果是重复注册，需要先调用 unregisterUserscripts
  async registerUserscripts() {
    // 若 UserScripts API 不可使用 或 ScriptCat设定为不启用脚本 则退出
    if (!this.isUserScriptsAvailable || !this.isLoadScripts) return;

    const bridgeKeys = await this.getBridgeKeys();
    if (!bridgeKeys) return;

    // 判断是否已经注册过
    if (runtimeGlobal.registerState === RuntimeRegisterCode.REGISTER_DONE) {
      // 异常情况
      // 检查scriptcat-content和scriptcat-scripting是否存在
      const res = await chrome.userScripts.getScripts({ ids: ["scriptcat-content"] });
      const contentScripts = await chrome.scripting.getRegisteredContentScripts({ ids: ["scriptcat-scripting"] });
      // scripting.js 从存储读取密钥，已注册代码中的密钥必须与之一致
      if (res[0]?.js?.[0].code?.includes(bridgeKeys.main) && contentScripts.length === 1) {
        return;
      }
      // scriptcat-content/scriptcat-scripting不存在或密钥不一致的情况
      // 走一次重新注册的流程
      this.logger.warn(
        "registered = true but scriptcat-content/scriptcat-scripting not exists or outdated, re-register userscripts."
      );
      runtimeGlobal.registerState = RuntimeRegisterCode.UNSET; // 异常时强制反注册
    }
    // 删除旧注册
    await this.unregisterUserscripts();
    // 使注册时重新注入 chrome.runtime
    try {
      await chrome.userScripts.resetWorldConfiguration();
    } catch (e: any) {
      this.logger.error("reset userScripts world configuration failed", Logger.E(e));
    }

    const options = {
      excludeMatches: this.blacklistExcludeMatches,
      excludeGlobs: this.blacklistExcludeGlobs,
      bridgeKeys,
    };

    const particularScriptList = await this.getParticularScriptList(options);
    // getContentAndInjectScript依赖loadScriptMatchInfo
    // 需要等getParticularScriptList完成后再执行
    const { inject: injectScriptList, content: contentScriptList } = await this.getContentAndInjectScript(options);

    const list: chrome.userScripts.RegisteredUserScript[] = [...particularScriptList, ...injectScriptList];

    let failed = false;
    // 浏览器按注册次序执行，scripting.js 须排在最前：早期脚本启动时要向它询问是否隐身
    if (contentScriptList.length > 0) {
      try {
        await chrome.scripting.registerContentScripts(contentScriptList);
      } catch (e: any) {
        failed = true;
        this.logger.error("register content.js error", Logger.E(e));
      }
    }
    try {
      await chrome.userScripts.register(list);
    } catch (e: any) {
      this.logger.error("batch registration error", Logger.E(e));
      // 批量注册失败则退回单个注册
      for (const script of list) {
        try {
          await chrome.userScripts.register([script]);
        } catch (e: any) {
          if (e.message?.includes("Duplicate script ID")) {
            // 如果是重复注册, 则更新
            try {
              await chrome.userScripts.update([script]);
            } catch (e) {
              failed = true;
              this.logger.error("update error", Logger.E(e));
            }
          } else {
            this.logger.error("register error", Logger.E(e));
          }
        }
      }
    }
    runtimeGlobal.registerState = failed ? RuntimeRegisterCode.UNSET : RuntimeRegisterCode.REGISTER_DONE;
  }

  // 给指定脚本触发事件
  emitEventToTab(to: ExtMessageSender, req: EmitEventRequest) {
    if (to.tabId === -1) {
      // 如果是-1, 代表给offscreen发送消息
      return sendMessage(this.msgSender, "offscreen/runtime/emitEvent", req);
    }
    return sendMessage(
      new ExtensionContentMessageSend(to.tabId, {
        documentId: to.documentId,
        frameId: to.frameId,
      }),
      "scripting/runtime/emitEvent",
      req
    );
  }

  getPageScriptMatchingResultByUrl(url: string, includeNonEffective: boolean = false) {
    return this.getPageScriptMatchingResultByUrlInternal(url, undefined, includeNonEffective);
  }

  /**
   * 仅供内部调用：构建过程含 await，需配合 disabledMatcherVersion 做完整性校验（见 getDisabledMatcher）。
   * 仅从数据库与脚本 metadata 构建禁用脚本匹配器，不依赖预建的 CompiledResource。
   */
  private async buildDisabledMatcher() {
    const matcher = new UrlMatch<string>();
    matcher.setupSorter(this.sorter);
    const scripts = await this.scriptDAO.all();
    for (const script of scripts) {
      if (script.type !== SCRIPT_TYPE_NORMAL || script.status !== SCRIPT_STATUS_DISABLE) continue;
      const patterns = this.getOrBuildPatternCache(buildScriptRunResourceBasic(script));
      if (!patterns) continue;
      const uuidOri = this.getOriginalMatchUuid(script.uuid);
      matcher.addRules(script.uuid, patterns.scriptUrlPatterns);
      if (patterns.originalUrlPatterns !== patterns.scriptUrlPatterns) {
        matcher.addRules(uuidOri, patterns.originalUrlPatterns);
      }
    }
    return matcher;
  }

  // 懒构建并缓存禁用脚本匹配器。stackAsyncTask 按 key 串行执行，确保并发的 Popup 请求共享同一次构建。
  private getDisabledMatcher(): Promise<UrlMatch<string>> {
    return stackAsyncTask<UrlMatch<string>>(this.disabledMatcherTaskKey, async () => {
      let matcher = this.disabledMatcher;
      if (matcher) return matcher; // 已有缓存直接返回
      let buildVersion;
      do {
        // 记录开工时的版本号；若构建期间发生脚本事件（版本号被 invalidateDisabledMatcher 改变），
        // 说明本次快照已过时，需丢弃并重建，避免 Popup 显示到刚被删除/改动的脚本。
        buildVersion = this.disabledMatcherVersion;
        matcher = await this.buildDisabledMatcher();
      } while (this.disabledMatcherVersion !== buildVersion);
      return (this.disabledMatcher = matcher);
    });
  }

  async getPopupPageScriptMatchingResultByUrl(url: string) {
    const disabledMatcher = await this.getDisabledMatcher();
    return this.getPageScriptMatchingResultByUrlInternal(url, disabledMatcher, true);
  }

  private getPageScriptMatchingResultByUrlInternal(
    url: string,
    disabledMatcher: UrlMatch<string> | undefined,
    includeNonEffective: boolean
  ) {
    // 返回当前页面匹配的uuids
    // 如果有使用自定义排除，原本脚本定义的会返回 uuid{Ori}
    // 因此基于自定义排除页面被排除的情况下，结果只包含 uuid{Ori} 而不包含 uuid
    const matchedUuids = disabledMatcher
      ? [...this.scriptMatchEnable.urlMatch(url!), ...disabledMatcher.urlMatch(url!)]
      : this.scriptMatchEnable.urlMatch(url!);
    const ret = new Map<string, { uuid: string; effective: boolean }>();
    for (const e of matchedUuids) {
      const uuid = e.endsWith(ORIGINAL_URLMATCH_SUFFIX) ? e.slice(0, -ORIGINAL_URLMATCH_SUFFIX.length) : e;
      if (!includeNonEffective && uuid !== e) continue;
      const o = ret.get(uuid) || { uuid, effective: false };
      // 只包含 uuid{Ori} 而不包含 uuid 的情况，effective = false
      if (e === uuid) {
        o.effective = true;
      }
      ret.set(uuid, o);
    }
    // ret 只包含 uuid 为键的 matchingResult
    return ret;
  }

  recordSite(uuids: string[], domain: string) {
    for (const uuid of uuids) {
      this.pendingSites.set(uuid, mergeRecentSites([domain], this.pendingSites.get(uuid)));
    }
  }

  async updateSites() {
    if (this.pendingSites.size === 0 || this.updateSitesBusy) return;
    this.updateSitesBusy = true;
    const batch = this.pendingSites;
    this.pendingSites = new Map();
    try {
      const currentSites = (await this.localStorageDAO.getValue<ScriptSite>("sites")) || ({} as ScriptSite);
      let changed = false;
      for (const [uuid, domains] of batch) {
        const previous = currentSites[uuid] || ([] as string[]);
        const arr = mergeRecentSites(domains, previous);
        if (arr.length === previous.length && arr.every((domain, i) => domain === previous[i])) continue;
        currentSites[uuid] = arr;
        changed = true;
      }
      // 重复打开同一网站时记录不变；整份记录包含所有脚本，写入须完整序列化后交给浏览器
      if (changed) await this.localStorageDAO.saveValue("sites", currentSites);
      this.updateSitesFailing = false;
    } catch (e) {
      // 留到下次页面加载再写，不立即重试：失败可能是持续的（如配额用尽），因此也只在开始失败时记录一次
      for (const [uuid, domains] of batch) {
        this.pendingSites.set(uuid, mergeRecentSites(this.pendingSites.get(uuid) || [], domains));
      }
      if (!this.updateSitesFailing) this.logger.error("update sites error", Logger.E(e));
      this.updateSitesFailing = true;
      return;
    } finally {
      this.updateSitesBusy = false;
    }
    if (this.pendingSites.size > 0) {
      Promise.resolve().then(() => this.updateSites());
    }
  }

  async pageLoad(_: any, sender: IGetSender): Promise<TClientPageLoadInfo> {
    const chromeSender = sender.getSender();
    const url = chromeSender?.url;
    if (!url) {
      // 异常加载
      return { ok: false };
    }
    const tabId = chromeSender.tab?.id;
    const frameId = chromeSender.frameId;
    const incognito = chromeSender.tab?.incognito ?? false;
    // 不属于任何标签页的页面 SW 无法连过去投递，不登记
    const target =
      tabId !== undefined && tabId > 0 ? { tabId, frameId: frameId ?? 0, documentId: chromeSender.documentId } : null;
    // 必须在第一个 await 之前：新页面子 frame 的 pageLoad 可能先于顶层 frame 完成，
    // 若等顶层查完脚本再清，就会把它们一并清掉
    if (target && !frameId) this.valueDelivery.dropTab(target.tabId);
    const finishLoad = target && this.valueDelivery.beginLoad(target);
    const res = await this.getScriptsForTab({ url, tabId, frameId, incognito });
    if (finishLoad) {
      // 与 scripting 计算 activeStorageNames 的口径一致；没有脚本的 frame 也要登记，结束上面「查询中、全部投递」的状态
      const storageNames = res ? [...res.injectScriptList, ...res.contentScriptList].map(getStorageName) : [];
      finishLoad(storageNames);
    }

    // 页面可能不属于任何标签页（sender.tab 缺失或为 TAB_ID_NONE），脚本照常下发，但不能记运行计数：
    // 弹窗把 tabId -1 当作后台脚本的命名空间，记进去普通脚本就会混进后台脚本列表（#1774）。
    if (tabId !== undefined && tabId > 0) {
      this.mq.emit<TPopupPageLoadInfo>("popupPageLoadUpdate", {
        tabId: tabId,
        frameId: frameId,
        url: url,
        scriptmenus: res?.scriptmenus || [], // 对于 popup, resources那些不需要
      });
    }

    if (res) {
      // 返回脚本资料，在页面加载
      return {
        ok: true,
        injectScriptList: res.injectScriptList,
        contentScriptList: res.contentScriptList,
        envInfo: res.envInfo,
      };
    } else {
      // 没有脚本资料，不需要加载
      return { ok: false };
    }
  }
  /**
   * bfcache 还原：文档连同里面已注入的脚本被整体恢复，content script 不会重新执行，
   * 因此不会再走 pageLoad。这里重新广播一次「本页扩展触及得到」，并按 scripting 上报的
   * storageName 重新登记值更新投递（离开时已被新页面的 pageLoad 清掉），再补发各脚本的当前值：
   * bfcache 期间的更新送不到页面，不补的话页面会一直停在旧值，并用旧值覆盖别处的写入。
   * 绝不能顺带重放脚本——脚本本来就还在页面里跑着。
   */
  async pageShow({ storageNames, uuids }: { storageNames: string[]; uuids: string[] }, sender: IGetSender) {
    const chromeSender = sender.getSender();
    const url = chromeSender?.url;
    if (!url) return;
    const tabId = chromeSender.tab?.id;
    const target =
      tabId !== undefined && tabId > 0 && storageNames.length
        ? { tabId, frameId: chromeSender.frameId ?? 0, documentId: chromeSender.documentId }
        : null;
    // 先登记再取值：登记之后保存的更新会推送，之前保存的已包含在补发的值里
    if (target) this.valueDelivery.restoreDocument(target, storageNames);
    this.mq.emit<TPopupPageRestoreInfo>("popupPageRestored", {
      tabId: tabId || -1,
      frameId: chromeSender.frameId,
      url,
    });
    if (target) await this.sendCurrentValues(target, uuids);
  }

  private async sendCurrentValues(target: ValueUpdateTarget, uuids: string[]) {
    const scripts = await this.scriptDAO.gets(uuids);
    await Promise.all(
      scripts.map(async (script) => {
        if (!script) return;
        const storageName = getStorageName(script);
        try {
          await this.value.deliverCurrentValue(script, (value) =>
            this.valueDelivery.sendSnapshot(target, { uuid: script.uuid, storageName, value })
          );
        } catch (e) {
          this.logger.error("send current values failed", { uuid: script.uuid, storageName }, Logger.E(e));
        }
      })
    );
  }

  private shouldSkipPageLoadScript(
    scriptRes: ScriptRunResource,
    frameId: number | undefined,
    incognito: boolean = false
  ) {
    // 判断脚本是否开启
    if (scriptRes.status === SCRIPT_STATUS_DISABLE) {
      return true;
    }
    // 判断注入页面类型
    if (scriptRes.metadata["run-in"]) {
      const runIn = scriptRes.metadata["run-in"][0];
      if (runIn !== "all") {
        // 判断插件运行环境
        const contextType = incognito ? "incognito-tabs" : "normal-tabs";
        if (runIn !== contextType) {
          return true;
        }
      }
    }
    // 如果是iframe,判断是否允许在iframe里运行
    if (frameId && scriptRes.metadata.noframes) {
      return true;
    }
    return false;
  }

  private getPageLoadScriptCacheKey(scriptRes: ScriptRunResource) {
    const { status, type, updatetime, metadata } = scriptRes;
    // 代码/原始 metadata/userConfig/资源变化时，主要靠事件处理器（enable/install/delete）失效缓存。
    // 此缓存键只是低成本的兜底：用于 selfMetadata 修改 match/include/exclude/exclude-match 这类「合并后 metadata 变了
    // 但不一定 bump updatetime」的情况。
    return `${status}:${type}:${updatetime || 0}~${JSON.stringify([metadata.match, metadata.include, metadata.exclude, metadata["exclude-match"]])}`;
  }

  private getCodeCacheKey(script: Script) {
    return `${script.createtime}:${script.updatetime || 0}`;
  }

  private async getScriptInfoForCode(script: Script): Promise<TCodeCache | undefined> {
    const cacheKey = this.getCodeCacheKey(script);
    const cached = this.codeCacheMap.get(script.uuid);
    if (cached?.cacheKey === cacheKey) {
      return cached;
    }
    const code = await this.scriptDAO.scriptCodeDAO.get(script.uuid);
    if (!code) return undefined;
    const metadataStr = getMetadataStr(code.code) || "";
    const userConfigStr = getUserConfigStr(code.code) || "";
    const userConfig = parseUserConfig(userConfigStr) || undefined;
    const info = { cacheKey, code: code.code, metadataStr, userConfigStr, userConfig } satisfies TCodeCache;
    this.codeCacheMap.set(script.uuid, info);
    return info;
  }

  private cloneRuntimeResource(resource: Record<string, TRuntimeResource>) {
    const ret: Record<string, TRuntimeResource> = {};
    for (const [name, res] of Object.entries(resource)) {
      ret[name] = { ...res };
      // 删除base64以节省资源。如果有content就删除base64。
      if (ret[name].content) {
        ret[name].base64 = undefined;
      }
    }
    return ret;
  }

  private cloneRuntimeResourceByType(resourceByType: TRuntimeResourceByType): TRuntimeResourceByType {
    return {
      require: this.cloneRuntimeResource(resourceByType.require),
      "require-css": this.cloneRuntimeResource(resourceByType["require-css"]),
      resource: this.cloneRuntimeResource(resourceByType.resource),
    };
  }

  private mergeRuntimeResourceByType(resourceByType: TRuntimeResourceByType) {
    return {
      ...resourceByType.require,
      ...resourceByType["require-css"],
      ...resourceByType.resource,
    };
  }

  private getLocalResourceCacheList(scriptRes: ScriptRunResource, resourceByType: TRuntimeResourceByType) {
    // 从脚本 metadata 而非 resourceByType 收集 file:/// 声明：初始读取失败时 resourceByType 不含空占位，
    // 仍需保留刷新条目以便文件恢复可读后能热加载。
    const localResources = new Map<string, TLocalResourceCache>();
    for (const type of ["require", "require-css", "resource"] as const) {
      const metadataEntries = scriptRes.metadata[type];
      if (!metadataEntries) continue;
      for (const mdValue of metadataEntries) {
        let resourceKey: string;
        let resourcePath: string;
        if (type === "resource") {
          const declaration = parseResourceDeclaration(mdValue);
          if (!declaration) continue;
          resourceKey = declaration.name;
          resourcePath = declaration.url;
        } else {
          resourceKey = mdValue;
          resourcePath = mdValue;
        }
        if (!resourcePath.startsWith("file:///")) continue;
        const u = parseUrlSRI(resourcePath);
        const res = resourceByType[type][resourceKey];
        localResources.set(`${type}:${resourceKey}`, {
          resourceKey,
          url: u.originalUrl,
          type,
          sha512: res?.hash?.sha512,
        });
      }
    }
    return [...localResources.values()];
  }

  private async buildPageLoadScriptCache(
    scriptRes: ScriptRunResource,
    compiledResource: CompiledResource,
    scriptCacheKey: string
  ): Promise<TPageLoadScriptCache | undefined> {
    const [resourceByType, codeInfo] = await Promise.all([
      this.resource.getScriptResourceValueByType(scriptRes) as Promise<TRuntimeResourceByType>,
      this.getScriptInfoForCode(scriptRes),
    ]);
    if (!codeInfo) return undefined;
    const scriptUrlPatterns = compiledResource.scriptUrlPatterns;
    const originalUrlPatterns = compiledResource.originalUrlPatterns;
    this.cachedPatterns.set(scriptRes.uuid, {
      scriptUrlPatterns,
      originalUrlPatterns: originalUrlPatterns === null ? scriptUrlPatterns : originalUrlPatterns,
    });
    return {
      scriptCacheKey,
      scriptUrlPatterns,
      originalUrlPatterns,
      code: codeInfo.code,
      metadataStr: codeInfo.metadataStr,
      userConfigStr: codeInfo.userConfigStr,
      userConfig: codeInfo.userConfig,
      resourceByType: this.cloneRuntimeResourceByType(resourceByType),
      localResources: this.getLocalResourceCacheList(scriptRes, resourceByType),
      deliverOnPageLoad: compiledResource.deliverOnPageLoad,
    };
  }

  private createPageLoadScriptInfo(scriptRes: ScriptRunResource, cache: TPageLoadScriptCache) {
    const resourceByType = this.cloneRuntimeResourceByType(cache.resourceByType);
    return {
      ...scriptRes,
      scriptUrlPatterns: cache.scriptUrlPatterns,
      originalUrlPatterns: cache.originalUrlPatterns === null ? cache.scriptUrlPatterns : cache.originalUrlPatterns,
      code: cache.code,
      value: {},
      resource: this.mergeRuntimeResourceByType(resourceByType),
      resourceByType,
      metadataStr: cache.metadataStr,
      userConfigStr: cache.userConfigStr,
      userConfig: cache.userConfig,
    } as ScriptLoadInfo & { scriptUrlPatterns: URLRuleEntry[] };
  }

  private getOrBuildPatternCache(scriptRes: ScriptRunResource) {
    let patterns = this.cachedPatterns.get(scriptRes.uuid);
    if (patterns) return patterns;
    const result = scriptURLPatternResults(scriptRes);
    if (!result) return undefined;
    patterns = {
      scriptUrlPatterns: result.scriptUrlPatterns,
      originalUrlPatterns: result.originalUrlPatterns,
    };
    this.cachedPatterns.set(scriptRes.uuid, patterns);
    return patterns;
  }

  // 每次页面加载都重新拉取 file:/// 本地资源；sha512 未变则跳过。
  // 注意：发现变化时会就地更新共享的 pageLoadCaches 缓存对象（cache.resourceByType / localResource.sha512），
  // 使后续加载直接复用最新内容。重复写入的是同一次拉取的结果，幂等。
  private async refreshLocalResourcesForPageLoad(
    enableScriptList: (ScriptLoadInfo & { scriptUrlPatterns: URLRuleEntry[] })[],
    scriptCodes: Record<string, string>
  ) {
    const scriptsWithUpdatedResources = new Map<string, ScriptLoadInfo & { scriptUrlPatterns: URLRuleEntry[] }>();
    await Promise.all(
      enableScriptList.map(async (scriptRes) => {
        const cache = this.pageLoadCaches.get(scriptRes.uuid);
        if (!cache?.localResources.length) return;
        let resourceUpdated = false;
        await Promise.all(
          cache.localResources.map(async (localResource) => {
            try {
              // updateResource 需要解析后的 SRI 信息和旧资源：旧资源用于合并 link、下载失败时回退。
              const u = parseUrlSRI(localResource.url);
              const oldResources = await this.resource.getResourceModel(u);
              const updatedResource = await this.resource.updateResource(
                scriptRes.uuid,
                u,
                localResource.type,
                oldResources
              );
              if (!updatedResource?.contentType || updatedResource.hash?.sha512 === localResource.sha512) return;
              const nextResource = { ...updatedResource } as TRuntimeResource;
              if (nextResource.content) {
                nextResource.base64 = undefined;
              }
              localResource.sha512 = updatedResource.hash?.sha512;
              cache.resourceByType[localResource.type][localResource.resourceKey] = nextResource;
              if (scriptRes.resourceByType) {
                scriptRes.resourceByType[localResource.type][localResource.resourceKey] = { ...nextResource };
              }
              scriptRes.resource[localResource.resourceKey] = { ...nextResource };
              resourceUpdated = true;
            } catch (e) {
              this.logger.error(
                "refresh local resource failed",
                { uuid: scriptRes.uuid, url: localResource.url },
                Logger.E(e)
              );
            }
          })
        );
        if (resourceUpdated) {
          scriptsWithUpdatedResources.set(scriptRes.uuid, scriptRes);
          scriptCodes[scriptRes.uuid] = cache.code;
        }
      })
    );
    return scriptsWithUpdatedResources;
  }

  async getScriptsForTab({ url, frameId, incognito = false }: TTabInfo): Promise<TScriptsForTab> {
    if (!this.isLoadScripts) {
      return null;
    }
    // Firefox spanning 的 event page 是共享的，必须使用消息发送方的 tab.incognito 额外执行隐身总开关。
    if (incognito && !(await this.systemConfig.getEnableScriptIncognito())) {
      return null;
    }

    // 判断是否黑名单（针对网址，与个别脚本设定无关）
    if (this.isUrlBlacklist(url)) {
      // 如果在黑名单中, 则不加载脚本
      return null;
    }

    // 匹配当前页面的脚本（只包含有效脚本。自定义排除了的不包含）
    const matchingResult = this.getPageScriptMatchingResultByUrl(url);

    // 该网址没有任何脚本匹配，包括排除匹配
    if (!matchingResult.size) return null;

    const uuids = [...matchingResult.keys()];
    const scripts = await this.scriptDAO.gets(uuids);
    // 用下标占位收集结果，保证最终列表仍按匹配排序输出（最后再 filter 掉空洞）。
    const enableScriptListByIndex = [] as Array<(ScriptLoadInfo & { scriptUrlPatterns: URLRuleEntry[] }) | undefined>;
    const cacheMisses: Array<{
      index: number;
      script: Script;
      scriptRes: ScriptRunResource;
      scriptCacheKey: string;
    }> = [];

    // 第一趟：能命中页面加载缓存的直接生成；命不中的先收集起来，稍后批量处理。
    for (let idx = 0, l = uuids.length; idx < l; idx++) {
      const script = scripts[idx];
      if (!script) continue;
      const scriptRes = buildScriptRunResourceBasic(script);
      if (this.shouldSkipPageLoadScript(scriptRes, frameId, incognito)) continue;

      const scriptCacheKey = this.getPageLoadScriptCacheKey(scriptRes);
      const cached = this.pageLoadCaches.get(script.uuid);
      if (cached?.scriptCacheKey === scriptCacheKey) {
        enableScriptListByIndex[idx] = this.createPageLoadScriptInfo(scriptRes, cached);
      } else {
        cacheMisses.push({ index: idx, script, scriptRes, scriptCacheKey });
      }
    }

    // 第二趟：只为未命中缓存的脚本批量取 CompiledResource 并并行构建缓存。
    if (cacheMisses.length) {
      const compiledResources = await this.compiledResourceDAO.gets(cacheMisses.map((miss) => miss.script.uuid));
      await Promise.all(
        cacheMisses.map(async (miss, missIndex) => {
          let compiledResource = compiledResources[missIndex];
          if (!compiledResource?.scriptUrlPatterns?.length) {
            const ret = await this.buildAndSaveCompiledResourceFromScript(miss.script);
            compiledResource = ret?.compiledResource;
          }
          if (!compiledResource?.scriptUrlPatterns?.length) return;
          const cache = await this.buildPageLoadScriptCache(miss.scriptRes, compiledResource, miss.scriptCacheKey);
          if (!cache) return;
          this.pageLoadCaches.set(miss.script.uuid, cache);
          enableScriptListByIndex[miss.index] = this.createPageLoadScriptInfo(miss.scriptRes, cache);
        })
      );
    }

    let enableScriptList = enableScriptListByIndex.filter((item) => item !== undefined) as (ScriptLoadInfo & {
      scriptUrlPatterns: URLRuleEntry[];
    })[];

    // 没有任何启用脚本
    if (!enableScriptList.length) return null;

    const scriptCodes = {} as Record<string, string>;
    // 更新资源使用了file协议的脚本
    const scriptsWithUpdatedResources = await this.refreshLocalResourcesForPageLoad(enableScriptList, scriptCodes);

    const { value } = this;
    const unreadable = new Set<string>();
    await Promise.all(
      enableScriptList.map(async (script) => {
        if (!canReadValues(script.metadata)) return;
        try {
          // value（GM 值）会在页面间变化，必须每次页面加载都实时读取，绝不能走页面加载缓存。
          script.value = await value.getScriptValue(script);
        } catch (e) {
          // 不能当作没有值继续运行：脚本会按首次运行处理，用默认值覆盖用户的数据
          unreadable.add(script.uuid);
          this.logger.error("load script values failed, skip the script", { uuid: script.uuid }, Logger.E(e));
        }
      })
    );
    if (unreadable.size) enableScriptList = enableScriptList.filter(({ uuid }) => !unreadable.has(uuid));

    const bridgeKeys = scriptsWithUpdatedResources.size ? await this.getBridgeKeys() : undefined;
    if (bridgeKeys) {
      const scriptRegisterInfoList = (
        (await chrome.userScripts.getScripts({
          ids: [...scriptsWithUpdatedResources.keys()],
        })) as RegisteredUserScriptWithJsCode[]
      ).filter((scriptRegisterInfo) => {
        const targetUUID = scriptRegisterInfo.id;
        const scriptRes = scriptsWithUpdatedResources.get(targetUUID);
        const scriptDAOCode = scriptCodes[targetUUID];
        if (scriptRes && scriptDAOCode) {
          scriptRegisterInfo.js = [
            {
              code: compileRegisteredCode(scriptRes, scriptDAOCode, scriptRes.scriptUrlPatterns, bridgeKeys),
            },
          ];
          return true;
        }
        return false;
      });
      // 批量更新
      if (scriptRegisterInfoList.length) {
        try {
          await chrome.userScripts.update(scriptRegisterInfoList);
        } catch (e) {
          this.logger.error("update registered userscripts error", Logger.E(e));
        }
      }
    }

    // 发布给 Popup 的信息
    const scriptmenus = enableScriptList.map((script) => scriptToMenu(script));

    let domain = "";
    try {
      const u = url ? new URL(url) : null;
      if (u?.protocol?.startsWith("http")) {
        domain = u.hostname;
      }
    } catch {
      // ignore
    }
    if (domain) {
      this.recordSite(
        enableScriptList.map((script) => script.uuid),
        domain
      );
      Promise.resolve().then(() => this.updateSites());
    }

    const injectScriptList: TScriptInfo[] = [];
    const contentScriptList: TScriptInfo[] = [];
    const deliverCode = (script: ScriptLoadInfo) => !!this.pageLoadCaches.get(script.uuid)?.deliverOnPageLoad;
    const codeKeys = enableScriptList.some(deliverCode) ? await this.getBridgeKeys() : undefined;
    for (const script of enableScriptList) {
      const list = isInjectIntoContent(script.metadata) ? contentScriptList : injectScriptList;
      const info = trimScriptInfo({ ...script });
      if (codeKeys && deliverCode(script)) {
        info.code = compileInjectionCode(script, script.code, script.scriptUrlPatterns, codeKeys);
      }
      list.push(info);
    }

    // 发布给 inject 和 content 的信息
    return {
      injectScriptList: injectScriptList,
      contentScriptList: contentScriptList,
      envInfo: {
        isIncognito: incognito,
        userAgentData: this.userAgentData ?? undefined,
        userLanguage: await this.systemConfig.getLanguage(),
      },
      scriptmenus,
    } satisfies TScriptsForTab;
  }

  private async handlePreparationOffscreen(data: { verified: boolean }) {
    if (!data.verified || this.sandboxInitializationReplayed) return;
    this.sandboxInitializationReplayed = true;

    const [list, language] = await Promise.all([this.scriptDAO.all(), this.systemConfig.getLanguage()]);
    const scripts: TEnableScript[] = [];
    for (const script of list) {
      if (script.type === SCRIPT_TYPE_NORMAL) continue;
      bgScriptStorageNames.add(getStorageName(script));
      scripts.push({
        uuid: script.uuid,
        enable: script.status === SCRIPT_STATUS_ENABLE,
      });
    }
    // 语言须先于 enableScripts 到达沙盒：后台脚本启动时即读取 GM_info.userLanguage
    this.mq.publish("setSandboxLanguage", language);
    if (scripts.length > 0) {
      this.mq.publish<TEnableScript[]>("enableScripts", scripts);
    }
    this.systemConfig.addListener("language", (lng) => {
      this.mq.publish("setSandboxLanguage", lng);
    });
  }

  // 停止脚本
  async stopScript(uuid: string) {
    return await stopScript(this.msgSender, uuid);
  }

  // 运行脚本
  async runScript(uuid: string) {
    const res = await this.script.getScriptRunResourceByUUID(uuid);
    if (!res) {
      return;
    }
    return await runScript(this.msgSender, res);
  }

  scriptMatchEntry(
    scriptRes: ScriptRunResource,
    o: {
      scriptUrlPatterns: URLRuleEntry[];
      originalUrlPatterns: URLRuleEntry[];
    }
  ) {
    const { uuid } = scriptRes;
    const { scriptUrlPatterns, originalUrlPatterns } = o;

    const matchInfoEntry = this.createMatchInfoEntry(scriptRes, {
      scriptUrlPatterns: scriptUrlPatterns,
      originalUrlPatterns: originalUrlPatterns === scriptUrlPatterns ? null : originalUrlPatterns,
    });
    const uuidOri = this.getOriginalMatchUuid(uuid);
    this.cachedPatterns.set(uuid, { scriptUrlPatterns, originalUrlPatterns });

    // 这里只负责写入「启用脚本」匹配器（scriptMatchEnable）。禁用脚本刻意不在此写入；
    // Popup 使用的是基于数据库状态、按需懒构建的不可变 disabled 匹配器。
    this.scriptMatchEnable.clearRules(uuid);
    this.scriptMatchEnable.clearRules(uuidOri);
    if (scriptRes.status === SCRIPT_STATUS_ENABLE) {
      this.scriptMatchEnable.addRules(uuid, scriptUrlPatterns);
      if (originalUrlPatterns && originalUrlPatterns !== scriptUrlPatterns) {
        this.scriptMatchEnable.addRules(uuidOri, originalUrlPatterns);
      }
    }
    return matchInfoEntry;
  }

  /**
   * applyScriptMatchInfo 对脚本进行URL匹配信息的处理
   */
  async applyScriptMatchInfo(scriptRes: ScriptRunResource) {
    const o = scriptURLPatternResults(scriptRes);
    if (!o) {
      const { uuid } = scriptRes;
      this.scriptMatchEnable.clearRules(uuid);
      this.scriptMatchEnable.clearRules(this.getOriginalMatchUuid(uuid));
      this.cachedPatterns.delete(uuid);
      return undefined;
    }
    // 构建脚本匹配信息
    return this.scriptMatchEntry(scriptRes, o);
  }

  // 加载页面脚本, 会把脚本信息放入缓存中
  // 如果脚本开启, 则注册脚本
  async loadPageScript(script: Script, registerScript_: chrome.userScripts.RegisteredUserScript) {
    // 如果脚本开启, 则注册脚本
    if (!this.isUserScriptsAvailable || !this.isLoadScripts || script.status !== SCRIPT_STATUS_ENABLE) {
      return;
    }
    const { name } = script;
    const registerScript = registerScript_;
    const res: chrome.userScripts.RegisteredUserScript | undefined = (
      await chrome.userScripts.getScripts({ ids: [registerScript.id] })
    )?.[0];
    const logger = LoggerCore.logger({
      name,
      registerMatch: {
        matches: registerScript.matches,
        excludeMatches: registerScript.excludeMatches,
      },
    });
    if (res) {
      try {
        await chrome.userScripts.update([registerScript]);
      } catch (e) {
        logger.error("update registerScript error", Logger.E(e));
      }
    } else {
      try {
        await chrome.userScripts.register([registerScript]);
      } catch (e) {
        logger.error("registerScript error", Logger.E(e));
      }
    }
  }

  async unregistryPageScripts(uuids: string[], forced: boolean = false) {
    if (forced ? false : !this.isUserScriptsAvailable || !this.isLoadScripts) {
      return;
    }
    try {
      const ids = uuids.flatMap((uuid) => [uuid, startRegistrationId(uuid)]);
      const result = await chrome.userScripts?.getScripts({ ids });
      if (!result || typeof result !== "object" || typeof result.length !== "number") return; // 没 userScripts API 权限
      const filteredIds = result.map((entry) => entry.id).filter((id) => !!id);
      if (filteredIds.length > 0) {
        // 修改脚本状态为disable，浏览器取消注册该脚本
        await chrome.userScripts.unregister({ ids: filteredIds });
      }
    } catch (e) {
      this.logger.error(
        "unregister page scripts failed",
        { count: uuids.length, uuids: uuids.slice(0, 20) },
        Logger.E(e)
      );
    }
  }
}
