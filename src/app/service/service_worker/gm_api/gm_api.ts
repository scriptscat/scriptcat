import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import { ScriptDAO, type Script } from "@App/app/repo/scripts";
import { SubscribeDAO } from "@App/app/repo/subscribe";
import { type IGetSender, type Group, GetSenderType } from "@Packages/message/server";
import type { ExtMessageSender, MessageConnect, MessageSend, TMessageCommAction } from "@Packages/message/types";
import { connect, sendMessage } from "@Packages/message/client";
import type { IMessageQueue } from "@Packages/message/message_queue";
import { type ValueService } from "@App/app/service/service_worker/value";
import type { ConfirmParam } from "../permission_verify";
import PermissionVerify, { PermissionVerifyApiGet } from "../permission_verify";
import { cacheInstance } from "@App/app/cache";
import { type RuntimeService } from "../runtime";
import {
  getIcon,
  isFirefox,
  getCurrentTab,
  openInCurrentTab,
  cleanFileName,
  makeBlobURL,
  stripUndefined,
} from "@App/pkg/utils/utils";
import { type SystemConfig } from "@App/pkg/config/config";
import i18next, { i18nName } from "@App/locales/locales";
import FileSystemFactory from "@Packages/filesystem/factory";
import type FileSystem from "@Packages/filesystem/filesystem";
import { isWarpTokenError } from "@Packages/filesystem/error";
import { joinPath } from "@Packages/filesystem/utils";
import type {
  EmitEventRequest,
  GMRegisterMenuCommandParam,
  GMUnRegisterMenuCommandParam,
  MessageRequest,
  NotificationMessageOption,
  GMApiRequest,
} from "../types";
import type { TScriptMenuRegister, TScriptMenuUnregister } from "../../queue";
import type { NotificationOptionCache } from "../utils";
import { BrowserNoSupport, getCombinedMeta, notificationsUpdate, openNotificationUrl } from "../utils";
import {
  getSkillScriptGrantsByUuid,
  getSkillScriptNameByUuid,
  SKILL_SCRIPT_UUID_PREFIX,
} from "@App/app/service/agent/core/skill_script_executor";
import i18n from "@App/locales/locales";
import { encodeRValue, type TKeyValuePair } from "@App/pkg/utils/message_value";
import { createObjectURL } from "../../offscreen/client";
import type { GMXhrStrategy } from "./gm_xhr";
import {
  GMXhrFetchStrategy,
  GMXhrXhrStrategy,
  nwErrorResultPromises,
  nwErrorResults,
  redirectedUrls,
  scXhrRequests,
  SWRequestResultParams,
} from "./gm_xhr";
import { dnrHeaderModifierGate, headerModifierMap, headersReceivedMap } from "./gm_xhr";
import { readBlobRef } from "@App/pkg/utils/blob_url";
import { BgGMXhr } from "@App/pkg/utils/xhr/bg_gm_xhr";
import { mightPrepareSetClipboard, setClipboard } from "../clipboard";
import { nativePageWindowOpen } from "../../offscreen/gm_api";
import type { AgentService } from "@App/app/service/agent/service_worker/agent";
// 导入 Agent API 以触发装饰器注册
// 注意：不能使用 import "./gm_agent"，sideEffects 配置会导致 tree-shaking 移除纯副作用导入
import GMAgentApi from "./gm_agent";
void GMAgentApi;
import GMAgentSkillsApi from "./gm_agent_skills";
void GMAgentSkillsApi;
import GMAgentDomApi from "./gm_agent_dom";
void GMAgentDomApi;
import GMAgentTaskApi from "./gm_agent_task";
void GMAgentTaskApi;
import GMAgentModelApi from "./gm_agent_model";
void GMAgentModelApi;
import GMAgentOPFSApi from "./gm_agent_opfs";
void GMAgentOPFSApi;
import { nextSessionRuleId, removeSessionRuleIdEntry } from "./dnr_id_controller";
import type { DownloadCallback } from "../download";
import { detachDownloadCallback, startDownload } from "../download";
import {
  exactUrlFilter,
  isRequestInitiatorOriginMatched,
  getMarkerID,
  gmXhrRequestLinker,
  stripRequestMarker,
  type IWebRequestDetails,
} from "./mv3_utils";
import { INTERNAL_DNR_PRIORITY } from "../dnr_rule_ids";

let generatedUniqueMarkerIDs = "";
let generatedUniqueMarkerIDWhen = "";
// 用来生成绝不重复的 MarkerID
const generateUniqueMarkerID = () => {
  const u1 = Math.floor(Date.now()).toString(36);
  let u2 = `_${Math.floor(Math.random() * 2514670967279938 + 1045564536402193).toString(36)}`;
  if (u1 !== generatedUniqueMarkerIDWhen) {
    generatedUniqueMarkerIDWhen = u1;
    generatedUniqueMarkerIDs = u2;
  } else {
    // 实际上 u2 的重复可能性非常低
    while (generatedUniqueMarkerIDs.indexOf(u2) >= 0) {
      u2 = `_${Math.floor(Math.random() * 2514670967279938 + 1045564536402193).toString(36)}`;
    }
    generatedUniqueMarkerIDs += u2;
  }
  return `MARKER::${u1}${u2}`;
};

type OnBeforeSendHeadersOptions = `${chrome.webRequest.OnBeforeSendHeadersOptions}`;
type ReceiveHeaderOptions = `${chrome.webRequest.OnHeadersReceivedOptions}` &
  `${chrome.webRequest.OnResponseStartedOptions}`;

// 删除关联与DNR: 不再处理 headerModifier 时清空 Map 关联 及 浏览器 Session Rule，之后才放行同 URL 的后续请求
const headersSettled = (markerID: string) => {
  const modifier = headerModifierMap.get(markerID);
  if (!modifier) return;
  headerModifierMap.delete(markerID);
  const ruleID = modifier.rule.id;
  modifier.ruleUpdate
    .then(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleID] }))
    .then(
      () => removeSessionRuleIdEntry(ruleID),
      // removeRuleIds 失败: 浏览器里仍保留该规则，本地不释放 ruleID 避免复用。
      // 仍然放行后续请求：一直占着会让同 URL 的请求永久挂起，代价是它们可能命中这条残留规则
      (e) => console.error("chrome.declarativeNetRequest.updateSessionRules:", e)
    )
    .finally(modifier.release);
};

// 重定向后使用的规则：匹配条件换成目标的，并且不再带上 cookie
const toRedirectRule = (
  rule: chrome.declarativeNetRequest.Rule,
  urlFilter: string
): chrome.declarativeNetRequest.Rule => ({
  ...rule,
  condition: { ...rule.condition, urlFilter },
  action: {
    ...rule.action,
    requestHeaders: rule.action.requestHeaders?.filter((header) => header.header.toLowerCase() !== "cookie"),
  },
});

const cleanupOnAPIError = (requestId: string) => {
  const markerID = scXhrRequests.get(requestId) as string | undefined;
  scXhrRequests.delete(requestId);
  if (!markerID) return;
  redirectedUrls.delete(markerID);
  nwErrorResults.delete(markerID);
  nwErrorResultPromises.delete(markerID);
  scXhrRequests.delete(markerID);
  headersReceivedMap.delete(markerID);
  headersSettled(markerID); // 处理完毕
};

// GMExternalDependencies接口定义
// 为了支持外部依赖注入，方便测试和扩展
interface IGMExternalDependencies {
  emitEventToTab(to: ExtMessageSender, req: EmitEventRequest): void;
  isBlacklistNetwork(url: URL): boolean;
}

/**
 * 这里的值如果末尾是-结尾，将会判断使用.startsWith()判断，否则使用.includes()
 *
 * @link https://developer.mozilla.org/zh-CN/docs/Glossary/Forbidden_request_header
 */
export const unsafeHeaders: {
  [key: string]: boolean;
} = {
  // 部分浏览器中并未允许
  "user-agent": true,
  // 这两个是前缀
  "proxy-": true,
  "sec-": true,
  // cookie已经特殊处理
  cookie: true,
  "accept-charset": true,
  "accept-encoding": true,
  "access-control-request-headers": true,
  "access-control-request-method": true,
  connection: true,
  "content-length": true,
  date: true,
  dnt: true,
  expect: true,
  "feature-policy": true,
  host: true,
  "keep-alive": true,
  origin: true,
  referer: true,
  te: true,
  trailer: true,
  "transfer-encoding": true,
  upgrade: true,
  via: true,
};

/**
 * 检测是否存在不安全的请求头（xhr不允许自定义的的请求头）
 * @returns
 * + true 存在
 * + false 不存在
 */
export const checkHasUnsafeHeaders = (key: string) => {
  key = key.toLowerCase();
  if (unsafeHeaders[key]) {
    return true;
  }
  // ends with "-"
  const specialHeaderKeys = ["proxy-", "sec-"];
  if (specialHeaderKeys.some((specialHeaderKey) => key.startsWith(specialHeaderKey))) {
    return true;
  }
  return false;
};

/**
 * 合并脚本自定义 cookie 与网站本身存储的 cookie，供 GM_xmlhttpRequest 非 anonymous 请求使用。
 * TM兼容:
 * - 某个 cookie 名称若未被脚本指定，保留浏览器该名称下原本的全部值（无论是 0 个、1 个还是多个，均不改动）。
 * - 某个 cookie 名称若被脚本指定，则完全以脚本指定的值覆盖该名称浏览器已有的全部值；
 *   脚本指定的值本身也可以是同名多值，一并保留、不做去重。
 * @link https://github.com/Tampermonkey/tampermonkey/issues/2754 自定义 cookie 应覆盖同名的已有 cookie
 * @link https://github.com/Tampermonkey/tampermonkey/issues/2829 覆盖逻辑不应截断其余的 cookie
 */
export const mergeCookieHeader = (
  customCookie: string | undefined,
  storedCookies: { name: string; value: string }[] | undefined
): string => {
  const customNames = new Set<string>();
  const parts: string[] = [];
  if (customCookie) {
    for (const rawPart of customCookie.split(";")) {
      const part = rawPart.trim();
      if (!part) continue;
      const name = part.split("=", 1)[0].trim();
      if (!name) continue;
      customNames.add(name);
      parts.push(part);
    }
  }
  if (storedCookies?.length) {
    for (const { name, value } of storedCookies) {
      if (!customNames.has(name)) {
        parts.push(`${name}=${value}`);
      }
    }
  }
  return parts.join("; ");
};

export enum ConnectMatch {
  NONE = 0, // 没有匹配
  ALL = 1, // 遇到 "*" 通配符
  DOMAIN = 2, // 匹配子域
  EXACT = 3, // 完全匹配
}

export enum SelfMatch {
  NONE = 0,
  EXACT = 1,
  SUB = 2,
}

// 不属于任何标签页的网页 frame（如扩展页面里内嵌的网页）：SW 无法按 tabId 连过去投递，值更新只能随 GM_setValue 的应答带回。
// 扩展自身的页面（offscreen 里的后台脚本）不算：它们由 offscreen 投递送达
const isTablessPageFrame = (sender: chrome.runtime.MessageSender | undefined) =>
  !!sender?.url &&
  !((sender.tab?.id ?? -1) > 0) &&
  new URL(sender.url).origin !== new URL(chrome.runtime.getURL("/")).origin;

export const getConnectMatched = (
  metadataConnect: string[] | undefined,
  reqURL: URL,
  sender: IGetSender
): ConnectMatch => {
  const checkSelfDomainMatching = () => {
    const senderURL = sender.getSender()?.url;
    if (senderURL) {
      let senderURLObject;
      try {
        senderURLObject = new URL(senderURL);
      } catch {
        // ignore
      }
      if (senderURLObject) {
        if (reqURL.hostname === senderURLObject.hostname) return SelfMatch.EXACT; // 自身
        if (`.${reqURL.hostname}`.endsWith(`.${senderURLObject.hostname}`)) return SelfMatch.SUB; // 子域
      }
    }
    return SelfMatch.NONE;
  };
  const selfCheckRes = checkSelfDomainMatching();
  if (selfCheckRes === SelfMatch.EXACT) {
    // TM 行为：只要是同一个网域的Xhr都放行。目前SC未支持finalUrl改变的拒绝
    return ConnectMatch.EXACT; // 完全匹配
  }
  // 不是同一网域时，检查一下 @connect
  if (metadataConnect?.length) {
    for (let i = 0, l = metadataConnect.length; i < l; i += 1) {
      const lowerMetaConnect = metadataConnect[i].toLowerCase();
      if (lowerMetaConnect === "self") {
        // 此处包含子网域
        if (selfCheckRes === SelfMatch.SUB) return ConnectMatch.DOMAIN; // 匹配其子域
      } else if (lowerMetaConnect === "*") {
        // 不完全遵照TM。SC 只要有 @connect * 就全放行不询问
        return ConnectMatch.ALL;
      } else if (`.${reqURL.hostname}`.endsWith(`.${lowerMetaConnect}`)) {
        return ConnectMatch.DOMAIN; // 完全匹配或其子域
      }
    }
  }
  return ConnectMatch.NONE;
};

export const getExtensionSiteAccessOriginPattern = (url: URL): string | undefined => {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return undefined;
  }
  return `${url.protocol}//${url.hostname}/*`;
};

const NOTIFICATION_ALARM_PREFIX = "GM_notification:";
const NOTIFICATION_ALARM_MIN_MS = 30_000;

type NotificationData = {
  uuid: string;
  details: GMTypes.NotificationDetails;
  sender: ExtMessageSender;
};

// GMExternalDependencies接口定义
// 为了支持外部依赖注入，方便测试和扩展

export class GMExternalDependencies implements IGMExternalDependencies {
  constructor(private runtimeService: RuntimeService) {}

  emitEventToTab(to: ExtMessageSender, req: EmitEventRequest): void {
    this.runtimeService.emitEventToTab(to, req);
  }
  isBlacklistNetwork(url: URL) {
    const isBlackListed =
      this.runtimeService.isUrlBlacklist(url.href) || // 黑名单中含有该网址 https://abc.com/page.html
      this.runtimeService.isUrlBlacklist(`${url.protocol}//${url.hostname}`) || // 黑名单中含有该网域 https://abc.com
      this.runtimeService.isUrlBlacklist(`${url.protocol}//${url.hostname}/`); // 黑名单中含有该网域 https://abc.com/
    return isBlackListed;
  }
}

export class MockGMExternalDependencies implements IGMExternalDependencies {
  emitEventToTab(to: ExtMessageSender, req: EmitEventRequest): void {
    // Mock implementation for testing
    console.log("Mock emitEventToTab called", { to, req });
  }
  isBlacklistNetwork(_url: URL) {
    return false;
  }
}

const supportedRequestMethods = new Set<string>([
  "connect",
  "delete",
  "get",
  "head",
  "options",
  "patch",
  "post",
  "put",
]);

export default class GMApi {
  logger: Logger;

  scriptDAO: ScriptDAO = new ScriptDAO();
  subscribeDAO: SubscribeDAO = new SubscribeDAO();

  agentService?: AgentService;

  constructor(
    private systemConfig: SystemConfig,
    public permissionVerify: PermissionVerify,
    private group: Group,
    private msgSender: MessageSend,
    private mq: IMessageQueue,
    private value: ValueService,
    private gmExternalDependencies: IGMExternalDependencies
  ) {
    this.logger = LoggerCore.logger().with({ service: "runtime/gm_api" });
  }

  setAgentService(agentService: AgentService) {
    this.agentService = agentService;
  }

  // PermissionVerify.API
  // sendMessage from Content Script, etc
  async handlerRequest(data: MessageRequest, sender: IGetSender) {
    this.logger.trace("GM API request", { api: data.api, uuid: data.uuid, param: data.params });
    const api = PermissionVerifyApiGet(data.api);
    if (!api) {
      throw new Error("gm api is not found");
    }
    const req = await this.parseRequest(data);
    try {
      await this.permissionVerify.verify(req, api, sender, this);
    } catch (e) {
      this.logger.error("verify error", { api: data.api }, Logger.E(e));
      throw e;
    }
    return api.api.call(this, req, sender);
  }

  // 解析请求
  async parseRequest<T>(data: MessageRequest<T>): Promise<GMApiRequest<T>> {
    let script;
    if (data.uuid.startsWith(SKILL_SCRIPT_UUID_PREFIX)) {
      // Skill Script GM API 调用：构造虚拟 Script 对象（Skill Script 不在 ScriptDAO 中）
      // 直接从 UUID map 获取 grants，避免查 repo（skill 的 Skill Script 不在 skillScriptRepo 中）
      const grants = getSkillScriptGrantsByUuid(data.uuid);
      const toolName = getSkillScriptNameByUuid(data.uuid);
      // 使用基于工具名的稳定标识符，使权限缓存在多次执行间有效
      // 每次执行生成新的临时 UUID，但权限应绑定到工具本身而非单次执行
      const stableUuid = SKILL_SCRIPT_UUID_PREFIX + toolName;
      script = {
        uuid: stableUuid,
        name: toolName || data.uuid,
        namespace: "",
        metadata: { grant: grants },
        type: 3,
        status: 1,
        sort: 0,
        runStatus: "running" as const,
        createtime: Date.now(),
        checktime: 0,
      } as Script;
    } else {
      script = await this.scriptDAO.get(data.uuid);
      if (!script) {
        throw new Error("script is not found");
      }
      // 设置面板改的运行时机等只写 selfMetadata，GM API 校验要看合并后的生效值（#1649）
      if (script.selfMetadata) {
        script = { ...script, metadata: getCombinedMeta(script.metadata, script.selfMetadata) };
      }
    }
    // 订阅脚本的 connect 使用订阅声明的 connect 覆盖脚本自身的
    if (script.subscribeUrl) {
      const subscribe = await this.subscribeDAO.get(script.subscribeUrl);
      if (subscribe?.metadata?.connect) {
        script.metadata = { ...script.metadata, connect: subscribe.metadata.connect };
      }
    }
    // Skill Script 使用稳定标识符覆盖 uuid，确保权限 DB 查询/保存也用同一个标识符
    const uuid = data.uuid.startsWith(SKILL_SCRIPT_UUID_PREFIX) ? script.uuid : data.uuid;
    return { ...data, uuid, script } as GMApiRequest<T>;
  }

  @PermissionVerify.API({
    confirm: async (request: GMApiRequest<[string, GMTypes.CookieDetails]>, sender: IGetSender, gmApi: GMApi) => {
      if (request.params[0] === "store") {
        return true;
      }
      const detail = request.params[1];
      // 未指定 url 和 domain 时，自动使用当前页面的 URL（兼容 Tampermonkey 行为）
      const senderURL = sender.getSender()?.url;
      if (!detail.url && !detail.domain && senderURL) {
        detail.url = senderURL;
      }
      let url: URL = <URL>{};
      if (detail.url) {
        url = new URL(`${detail.url}`);
      } else if (detail.domain) {
        url.hostname = url.host = `${detail.domain}`;
      } else {
        throw new Error("there must be one of url or domain");
      }
      if (getConnectMatched(request.script.metadata.connect, url, sender) === ConnectMatch.NONE) {
        // 检查是否配置了权限
        const ret = await gmApi.permissionVerify.queryPermission(request, {
          permission: "cookie",
          permissionValue: url.host,
        });
        if (ret && ret.allow) {
          return true;
        }
        throw new Error("hostname must be in the definition of connect");
      }
      const metadata: { [key: string]: string } = {};
      metadata[i18next.t("script_name")] = i18nName(request.script);
      metadata[i18next.t("permission:request_domain")] = url.host;
      return {
        permission: "cookie",
        permissionValue: url.host,
        title: i18next.t("permission:access_cookie_content")!,
        metadata,
        describe: i18next.t("permission:confirm_script_operation")!,
        permissionContent: i18next.t("permission:cookie_domain")!,
        uuid: "",
      };
    },
  })
  async GM_cookie(request: GMApiRequest<[string, GMTypes.CookieDetails]>, sender: IGetSender) {
    const param = request.params;
    if (param.length !== 2) {
      throw new Error("there must be two parameters");
    }
    const cookieAction: string = `${param[0]}`;
    const detail: GMTypes.CookieDetails = param[1];
    // 未指定 url 和 domain 时，自动使用当前页面的 URL（兼容 Tampermonkey 行为）
    const senderURL = sender.getSender()?.url;
    if (!detail.url && !detail.domain && senderURL) {
      detail.url = senderURL;
    }
    if (detail.domain) detail.domain = `${detail.domain}`.trim();
    if (detail.url) detail.url = `${detail.url}`.trim();
    if (!detail.partitionKey || typeof detail.partitionKey !== "object") {
      detail.partitionKey = {};
    }
    if (typeof detail.partitionKey.topLevelSite !== "string") {
      // string | undefined
      detail.partitionKey.topLevelSite = undefined;
    }
    // 处理tab的storeid
    const tabId = sender.getExtMessageSender().tabId;
    let storeId: string | undefined;
    if (tabId !== -1) {
      const stores = await chrome.cookies.getAllCookieStores();
      const store = stores.find((val) => val.tabIds.includes(tabId));
      if (store) {
        storeId = store.id;
      }
    }
    switch (cookieAction) {
      case "list": {
        detail.domain = detail.domain || undefined;
        detail.url = detail.url || undefined;
        const cookies = await chrome.cookies.getAll(
          stripUndefined({
            domain: detail.domain,
            name: detail.name,
            path: detail.path,
            secure: detail.secure,
            session: detail.session,
            url: detail.url,
            storeId: storeId,
            partitionKey: stripUndefined(detail.partitionKey),
          })
        );
        return cookies;
      }
      case "delete": {
        detail.domain = undefined;
        detail.url = detail.url || senderURL;
        if (!detail.url || !detail.name) {
          throw new Error("delete operation must have url and name");
        }
        await chrome.cookies.remove(
          stripUndefined({
            name: detail.name,
            url: detail.url,
            storeId: storeId,
            partitionKey: stripUndefined(detail.partitionKey),
          })
        );
        break;
      }
      case "set": {
        detail.domain = detail.domain || undefined;
        detail.url = detail.url || senderURL;
        // https://developer.chrome.com/docs/extensions/reference/api/cookies#method-set
        if (!detail.name) detail.name = ""; // Empty by default if omitted.
        if (!detail.value) detail.value = ""; // Empty by default if omitted.
        if (!detail.url) {
          throw new Error("set operation must have url");
        }
        await chrome.cookies.set(
          stripUndefined({
            url: detail.url,
            name: detail.name,
            domain: detail.domain,
            value: detail.value,
            expirationDate: detail.expirationDate,
            path: detail.path,
            httpOnly: detail.httpOnly,
            secure: detail.secure,
            sameSite: detail.sameSite,
            storeId: storeId,
            partitionKey: stripUndefined(detail.partitionKey),
          })
        );
        break;
      }
      default: {
        throw new Error("action can only be: get, set, delete, store");
      }
    }
  }

  @PermissionVerify.API()
  async GM_log(
    request: GMApiRequest<[string, GMTypes.LoggerLevel, GMTypes.LoggerLabel[]?]>,
    _sender: IGetSender
  ): Promise<boolean> {
    const message = request.params[0];
    const level = request.params[1] || "info";
    const labels = request.params[2] || [];
    LoggerCore.logger(...labels).log(level, message, {
      uuid: request.uuid,
      name: request.script.name,
      component: "GM_log",
    });
    return true;
  }

  private async writeValues(
    request: GMApiRequest<unknown>,
    sender: IGetSender,
    id: string,
    keyValuePairs: TKeyValuePair[]
  ) {
    const chromeSender = sender.getSender();
    const update = await this.value.setValues({
      uuid: request.script.uuid,
      id,
      keyValuePairs,
      isReplace: false,
      valueSender: {
        runFlag: request.runFlag,
        tabId: chromeSender?.tab?.id || -1,
        frameId: chromeSender?.frameId,
        documentId: chromeSender?.documentId,
      },
    });
    return isTablessPageFrame(chromeSender) ? update : undefined;
  }

  @PermissionVerify.API({ link: ["GM_deleteValue", "GM_deleteValues"] })
  async GM_setValue(request: GMApiRequest<[string, string, any?]>, sender: IGetSender) {
    if (!request.params || request.params.length < 2) {
      throw new Error("param is failed");
    }
    const [id, key, value] = request.params as [string, string, any];
    const keyValuePairs = [[key, encodeRValue(value)]] as TKeyValuePair[];
    return this.writeValues(request, sender, id, keyValuePairs);
  }

  @PermissionVerify.API({ link: ["GM_deleteValues"] })
  async GM_setValues(request: GMApiRequest<[string, TKeyValuePair[]]>, sender: IGetSender) {
    if (!request.params || request.params.length !== 2) {
      throw new Error("param is failed");
    }
    const [id, keyValuePairs] = request.params;
    return this.writeValues(request, sender, id, keyValuePairs);
  }

  @PermissionVerify.API()
  CAT_userConfig(request: GMApiRequest<void>, sender: IGetSender): void {
    const { tabId } = sender.getExtMessageSender();
    openInCurrentTab(`/src/options.html#/?userConfig=${request.uuid}`, tabId === -1 ? undefined : tabId);
  }

  @PermissionVerify.API({
    confirm: async (request: GMApiRequest<[string, CATType.CATFileStorageDetails]>, _sender: IGetSender) => {
      const [action, details] = request.params;
      if (action === "config") {
        return true;
      }
      const dir = details.baseDir ? details.baseDir : request.script.uuid;
      const metadata: { [key: string]: string } = {};
      metadata[i18next.t("script_name")] = i18nName(request.script);
      return {
        permission: "file_storage",
        permissionValue: dir,
        title: i18next.t("permission:script_operation_title"),
        metadata,
        describe: i18next.t("permission:script_operation_description", { dir }),
        wildcard: false,
        permissionContent: i18next.t("permission:script_permission_content"),
      } as ConfirmParam;
    },
  })
  async CAT_fileStorage(
    request: GMApiRequest<["config"] | ["list" | "download" | "upload" | "delete", CATType.CATFileStorageDetails]>,
    sender: IGetSender
  ): Promise<{ action: string; data: any } | boolean> {
    const [action, details] = request.params;
    if (action === "config") {
      const { tabId, windowId } = sender.getExtMessageSender();
      chrome.tabs.create({
        url: `/src/options.html#/setting`,
        openerTabId: tabId === -1 ? undefined : tabId,
        windowId: windowId === -1 ? undefined : windowId,
      });
      return true;
    }
    const fsConfig = await this.systemConfig.getCatFileStorage();
    if (fsConfig.status === "unset") {
      return { action: "error", data: { code: 1, error: "file storage is unset" } };
    }
    if (fsConfig.status === "error") {
      return { action: "error", data: { code: 2, error: "file storage is error" } };
    }
    let fs: FileSystem;
    const baseDir = `ScriptCat/app/${details.baseDir ? details.baseDir : request.script.uuid}`;
    try {
      fs = await FileSystemFactory.create(fsConfig.filesystem, fsConfig.params[fsConfig.filesystem]);
      await FileSystemFactory.mkdirAll(fs, baseDir);
      fs = await fs.openDir(baseDir);
    } catch (e: any) {
      if (isWarpTokenError(e)) {
        fsConfig.status = "error";
        this.systemConfig.setCatFileStorage(fsConfig);
        return { action: "error", data: { code: 2, error: e.error.message } };
      }
      return { action: "error", data: { code: 8, error: e.message } };
    }
    switch (action) {
      case "list":
        try {
          const list = await fs.list();
          for (const file of list) {
            (<any>file).absPath = file.path;
            file.path = joinPath(file.path.substring(file.path.indexOf(baseDir) + baseDir.length));
          }
          return { action: "onload", data: list };
        } catch (e: any) {
          return { action: "error", data: { code: 3, error: e.message } };
        }
      case "upload":
        try {
          const w = await fs.create(details.path);
          await w.write(await readBlobRef(details.data!));
          return { action: "onload", data: true };
        } catch (e: any) {
          return { action: "error", data: { code: 4, error: e.message } };
        }
      case "download":
        try {
          const info: CATType.FileStorageFileInfo = details.file;
          fs = await fs.openDir(`${info.path}`);
          const r = await fs.open({
            fsid: (<any>info).fsid,
            name: info.name,
            path: info.absPath,
            size: info.size,
            digest: info.digest,
            createtime: info.createtime,
            updatetime: info.updatetime,
          });
          const blob = await r.read("blob");
          // Firefox 的网页读不了后台的 blob 地址，但消息可以直接携带 Blob
          if (isFirefox()) return { action: "onload", data: blob };
          const url = await makeBlobURL({ blob, persistence: false }, (params) =>
            createObjectURL(this.msgSender, params)
          );
          return { action: "onload", data: url };
        } catch (e: any) {
          return { action: "error", data: { code: 5, error: e.message } };
        }
        break;
      case "delete":
        try {
          await fs.delete(`${details.path}`);
          return { action: "onload", data: true };
        } catch (e: any) {
          return { action: "error", data: { code: 6, error: e.message } };
        }
      default:
        throw new Error("action is not supported");
    }
  }

  // 根据header生成dnr规则
  async buildDNRRule(markerID: string, params: GMSend.XHRDetails, sender: IGetSender): Promise<boolean> {
    // 添加请求header
    const headers = params.headers || (params.headers = {});
    const { anonymous, cookie } = params;

    gmXhrRequestLinker.prepareRequest(params, headers, markerID);

    // 关联 reqID 方法
    // 1) 尝试在 onBeforeRequest 进行关连
    // 2) 如果在 chrome.webRequest.onBeforeSendHeaders 执行时，modifyHeaders DNR 未被执行，则以 "x-sc-request-marker" 进行关连

    // 如果header中没有origin就设置为空字符串，如果有origin就不做处理，注意处理大小写
    if (typeof headers["Origin"] !== "string" && typeof headers["origin"] !== "string") {
      headers["Origin"] = "";
    }

    const modifyReqHeaders = [] as chrome.declarativeNetRequest.ModifyHeaderInfo[];
    // 判断是否是anonymous
    if (anonymous) {
      // 如果是anonymous，并且有cookie，则设置为自定义的cookie
      if (cookie) {
        modifyReqHeaders.push({
          header: "cookie",
          operation: "set",
          value: cookie,
        });
      } else {
        // 否则删除cookie
        modifyReqHeaders.push({
          header: "cookie",
          operation: "remove",
        });
      }
    } else {
      // 该网站本身存储的cookie
      const tabId = sender.getExtMessageSender().tabId;
      let storeId: string | undefined;
      if (tabId !== -1 && typeof tabId === "number") {
        const stores = await chrome.cookies.getAllCookieStores();
        const store = stores.find((val) => val.tabIds.includes(tabId));
        if (store) {
          storeId = store.id;
        }
      }

      const cookies = await chrome.cookies.getAll(
        stripUndefined({
          url: params.url,
          storeId: storeId,
          partitionKey: stripUndefined(params.cookiePartition),
        })
      );
      // 合并cookie：脚本自定义的cookie覆盖同名的已有cookie，不同名的cookie全部保留
      const merged = mergeCookieHeader(cookie, cookies);
      if (merged) {
        headers["cookie"] = merged;
      }
    }

    /** 请求的header的值 */
    for (const [key, headerValue] of Object.entries(headers)) {
      if (!headerValue) {
        modifyReqHeaders.push({
          header: key,
          operation: "remove",
        });
        delete headers[key];
      } else if (checkHasUnsafeHeaders(key)) {
        modifyReqHeaders.push({
          header: key,
          operation: "set",
          value: `${headerValue}`,
        });
        delete headers[key];
      }
    }

    if (modifyReqHeaders.length > 0) {
      let requestMethod = (params.method || "GET").toLowerCase() as chrome.declarativeNetRequest.RequestMethod;
      if (!supportedRequestMethods.has(requestMethod)) {
        requestMethod = "other" as chrome.declarativeNetRequest.RequestMethod;
      }
      const redirectNotManual = params.redirect !== "manual";

      const urlFilter = exactUrlFilter(gmXhrRequestLinker.requestUrl(params.url, markerID));
      const release = await dnrHeaderModifierGate.acquire(`${requestMethod} ${urlFilter}`, modifyReqHeaders);
      let ruleId: number | undefined;
      try {
        ruleId = await nextSessionRuleId();
        const rule = {
          id: ruleId,
          action: {
            type: "modifyHeaders",
            requestHeaders: modifyReqHeaders,
          },
          priority: INTERNAL_DNR_PRIORITY,
          condition: {
            resourceTypes: ["xmlhttprequest"],
            urlFilter,
            requestMethods: [requestMethod],
            tabIds: [chrome.tabs.TAB_ID_NONE], // 只限于后台 service_worker / offscreen
          },
        } as chrome.declarativeNetRequest.Rule;
        await chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: [ruleId],
          addRules: [rule],
        });
        headerModifierMap.set(markerID, { rule, redirectNotManual, release, ruleUpdate: Promise.resolve() });
      } catch (e) {
        // addRules 失败: 释放 ruleId 与占位，避免永久占位导致限额锁死、同 URL 请求挂起
        if (ruleId !== undefined) removeSessionRuleIdEntry(ruleId);
        release();
        throw e;
      }
    }
    return true;
  }

  // GM_xmlhttpRequest 与 native GM_download 共用的跨域校验（@connect / 黑名单 / 站点访问）
  // softConnect=true（GM_download）：未列入 @connect 的域名改为弹窗询问而非直接拒绝，避免破坏 TM 下载脚本
  private async verifyXhrConnect(
    request: GMApiRequest<[GMSend.XHRDetails?]>,
    sender: IGetSender,
    softConnect = false
  ): Promise<boolean | ConfirmParam> {
    const msgConn = sender.getConnect();
    if (!msgConn) {
      throw new Error("GM_xmlhttpRequest ERROR: msgConn is undefined");
    }
    // conn 为 nested scope 内 local 存取
    let throwErrorFn: ((error: string) => Error) | null = ((conn: MessageConnect) => {
      let myConn: MessageConnect | null = conn;
      let errorOccur: string | null = null;
      const doLoadEnd = () => {
        myConn?.sendMessage({
          action: "onloadend",
          data: {
            status: 0,
            responseHeaders: "",
            error: errorOccur,
            readyState: 4, // ERROR. DONE.
          },
        });
        myConn?.disconnect(true); // 断开连结(容忍已断开)
        myConn = null; // 释放
      };
      return (error: string) => {
        errorOccur = error;
        myConn?.sendMessage({
          action: "onerror",
          data: {
            status: 0,
            responseHeaders: "",
            error: errorOccur,
            readyState: 4, // ERROR. DONE.
          },
        });
        // throwErrorFn 不是由通讯管控 onloadend. 需要手动处理. 排程在下一个 microTask 避免影响 throw Error 流程
        Promise.resolve().then(doLoadEnd);
        return new Error(errorOccur);
      };
    })(msgConn);
    const details = request.params[0];
    if (!details) {
      throw throwErrorFn("param is failed");
    }
    let url;
    try {
      url = new URL(details.url);
    } catch {
      const msg = `Refused to connect to "${details.url}": The url is invalid`;
      throw throwErrorFn(msg);
    }
    if (this.gmExternalDependencies.isBlacklistNetwork(url)) {
      const msg = `Refused to connect to "${details.url}": URL is blacklisted`;
      throw throwErrorFn(msg);
    }
    let hasOriginPermission = false;
    const originPattern = getExtensionSiteAccessOriginPattern(url);
    if (!originPattern) {
      hasOriginPermission = true; // TBC
    } else {
      try {
        hasOriginPermission = await chrome.permissions.contains({ origins: [originPattern] });
      } catch (e) {
        this.logger.warn("check extension origin permission failed", { originPattern }, Logger.E(e));
      }
    }
    const extensionSiteAccessOrigins = hasOriginPermission ? undefined : [originPattern];
    const confirmExtensionSiteAccess = (): ConfirmParam => {
      const metadata: { [key: string]: string } = {};
      metadata[i18next.t("script_name")] = i18nName(request.script);
      metadata[i18next.t("permission:request_domain")] = url.hostname;
      metadata[i18next.t("permission:request_url")] = details.url;
      throwErrorFn = null; // 确保 GC 可以释放 conn
      return {
        permission: "extension-site-access",
        permissionValue: originPattern,
        title: i18next.t("permission:extension_site_access_title"),
        metadata,
        describe: i18next.t("permission:extension_site_access_description"),
        permissionContent: i18next.t("permission:extension_site_access_content"),
        extensionSiteAccessOrigins,
      } as ConfirmParam;
    };
    const connectMatched = getConnectMatched(request.script.metadata.connect, url, sender);
    if (connectMatched === ConnectMatch.ALL) {
      // SC: 有 @connect * 就不询问
      return hasOriginPermission ? true : confirmExtensionSiteAccess();
    } else {
      // 如果 @connect 有匹配到就放行
      if (connectMatched > 0) {
        return hasOriginPermission ? true : confirmExtensionSiteAccess();
      }
      // @connect 没有匹配，但有列明 @connect 的话，则自动拒绝
      if (request.script.metadata.connect?.find((e) => !!e)) {
        // 查询数据库权限记录，如果之前用户允许过该域名，则放行，否则拒绝
        const ret = await this.permissionVerify.queryPermission(request, {
          permission: "cors",
          permissionValue: url.hostname,
          wildcard: true,
        });
        if (ret && ret.allow) {
          return hasOriginPermission ? true : confirmExtensionSiteAccess();
        }
        // softConnect（GM_download）：不直接拒绝，落到下方用户确认，由用户决定是否放行
        if (!softConnect) {
          const msg = `Refused to connect to "${details.url}": This domain is not a part of the @connect list`;
          throw throwErrorFn(msg);
        }
      }
      // 其他情况：要询问用户
    }
    const metadata: { [key: string]: string } = {};
    metadata[i18next.t("script_name")] = i18nName(request.script);
    metadata[i18next.t("permission:request_domain")] = url.hostname;
    metadata[i18next.t("permission:request_url")] = details.url;

    throwErrorFn = null; // 确保 GC 可以释放 conn

    const ret = await this.permissionVerify.queryPermission(request, {
      permission: "cors",
      permissionValue: url.hostname,
      wildcard: true,
    });
    if (ret?.allow && !hasOriginPermission) {
      return confirmExtensionSiteAccess();
    }
    return {
      permission: "cors",
      permissionValue: url.hostname,
      title: i18next.t("permission:script_accessing_cross_origin_resource"),
      metadata,
      describe: i18next.t("permission:confirm_operation_description"),
      wildcard: true,
      permissionContent: i18next.t("domain"),
      extensionSiteAccessOrigins,
    } as ConfirmParam;
  }

  @PermissionVerify.API({
    confirm: (request, sender, gmApi) => gmApi.verifyXhrConnect(request, sender),
    alias: ["GM.xmlHttpRequest"],
  })
  async GM_xmlhttpRequest(request: GMApiRequest<[GMSend.XHRDetails]>, sender: IGetSender) {
    if (!sender.isType(GetSenderType.CONNECT)) {
      throw new Error("GM_xmlhttpRequest ERROR: sender is not MessageConnect");
    }
    const msgConn = sender.getConnect();
    if (!msgConn) {
      throw new Error("GM_xmlhttpRequest ERROR: msgConn is undefined");
    }

    let isConnDisconnected = false;
    let onPageClosed: (() => void) | undefined;
    // 只在这里登记：准备请求期间页面可能已关闭，对已断开的连接再登记会抛出错误
    msgConn.onDisconnect(() => {
      isConnDisconnected = true;
      onPageClosed?.();
    });

    // 关联自己生成的请求id与chrome.webRequest的请求id
    // 随机生成(同步)，不需要 chrome.storage 存取
    const markerID = generateUniqueMarkerID();

    const resultParam = new SWRequestResultParams(markerID);

    const details = request.params[0];

    const loadendCleanUp = () => {
      redirectedUrls.delete(markerID);
      nwErrorResults.delete(markerID);
      nwErrorResultPromises.delete(markerID);
      const reqId = scXhrRequests.get(markerID);
      if (reqId) scXhrRequests.delete(reqId);
      scXhrRequests.delete(markerID);
      headersReceivedMap.delete(markerID);
      headersSettled(markerID); // 处理完毕
    };

    // 请求没有自己的结束事件时，由这里收尾并通知脚本。
    // 必须成对发送：脚本端收到 onerror 后会等 onloadend 才结束 Promise，其后的 code: -1 不再处理
    const failRequest = (error: string) => {
      loadendCleanUp();
      if (isConnDisconnected) return;
      const data = {
        status: resultParam.statusCode,
        responseHeaders: resultParam.responseHeaders,
        error,
        readyState: 4, // ERROR. DONE.
      };
      msgConn.sendMessage({ action: "onerror", data });
      msgConn.sendMessage({ action: "onloadend", data });
    };

    try {
      /*
        There are TM-specific parameters:
          - cookie a cookie to be patched into the sent cookie set
          - cookiePartition object?, containing the partition key to be used for sent and received partitioned cookies
                topLevelSite string?, representing the top frame site for partitioned cookies
        The ScriptCat implementation for cookie, cookiePartition, cookiePartition.topLevelSite are limited.
      */

      // 处理cookiePartition
      // 详见 https://github.com/scriptscat/scriptcat/issues/392
      // https://github.com/scriptscat/scriptcat/commit/3774aa3acebeadb6b08162625a9af29a9599fa96
      // cookiePartition shall refers to the following issue:
      // https://github.com/Tampermonkey/tampermonkey/issues/2419
      if (!details.cookiePartition || typeof details.cookiePartition !== "object") {
        details.cookiePartition = {};
      }
      if (typeof details.cookiePartition.topLevelSite !== "string") {
        // string | undefined
        details.cookiePartition.topLevelSite = undefined;
      }

      // 添加请求header, 处理unsafe hearder
      await this.buildDNRRule(markerID, details, sender);
      // 等待response

      let useFetch;
      {
        const anonymous = details.anonymous ?? details.mozAnon ?? false;

        const redirect = details.redirect;

        const isFetch = details.fetch ?? false;

        const isBufferStream = details.responseType === "stream";

        useFetch = isFetch || !!redirect || anonymous || isBufferStream;
      }
      let strategy: GMXhrStrategy | undefined = undefined;
      if (useFetch) {
        strategy = new GMXhrFetchStrategy(details, resultParam);
      } else if (typeof XMLHttpRequest === "function") {
        // No offscreen in Firefox, but Firefox background script itself provides XMLHttpRequest.
        // Firefox 中没有 offscreen，但 Firefox 的"后台脚本"本身提供了 XMLHttpRequest。
        strategy = new GMXhrXhrStrategy(resultParam);
      }
      if (strategy) {
        const bgGmXhr = new BgGMXhr(details, resultParam, msgConn, strategy, markerID);
        bgGmXhr.onLoaded(loadendCleanUp);
        bgGmXhr.do();
      } else {
        // 再发送到offscreen, 处理请求
        const offscreenCon = await connect(this.msgSender, "offscreen/gmApi/xmlHttpRequest", details);
        let isFinished = false; // 已收到 onloadend 或页面已关闭，之后的断开属于正常
        // 关闭连接。断开后 offscreen 的 onloadend 不会再传回来，在这里收尾，否则同 URL 的后续请求会一直等它的 gate 占位
        // 建立连接前页面已关闭时不会执行：请求照常发出，由 onloadend 收尾
        onPageClosed = () => {
          isFinished = true;
          loadendCleanUp();
          offscreenCon.disconnect(true);
        };
        // offscreen 先断开时不会再有 onloadend，不能等到页面关闭才收尾
        offscreenCon.onDisconnect(() => {
          if (!isFinished) failRequest("GM_xmlhttpRequest ERROR: offscreen disconnected");
        });
        offscreenCon.onMessage((msg) => {
          // 发送到content
          let data = msg.data;
          // 修正 statusCode 在 接收responseHeader 后会变化的问题 (例如 401 -> 200)
          if (msg.data?.status && resultParam.statusCode > 0 && resultParam.statusCode !== msg.data?.status) {
            resultParam.resultParamStatusCode = msg.data.status;
          }
          data = {
            ...data,
            finalUrl: resultParam.finalUrl, // 替换finalUrl
            responseHeaders: resultParam.responseHeaders || data.responseHeaders || "", // 替换msg.data.responseHeaders
            status: resultParam.statusCode || data.statusCode || data.status,
          };
          msg = {
            action: msg.action,
            data: data,
          } as TMessageCommAction;
          if (msg.action === "onloadend") {
            isFinished = true;
            loadendCleanUp();
          }
          if (!isConnDisconnected) {
            msgConn.sendMessage(msg);
          }
        });
      }
    } catch (e: any) {
      const errorMsg = `GM_xmlhttpRequest ERROR: ${e?.message || e || "Unknown Error"}`;
      failRequest(errorMsg);
      throw new Error(errorMsg);
    }
  }

  @PermissionVerify.API({ alias: ["CAT_registerMenuInput"] })
  GM_registerMenuCommand(request: GMApiRequest<GMRegisterMenuCommandParam>, sender: IGetSender): any {
    const [key, name, options] = request.params;
    // 触发菜单注册, 在popup中处理
    this.mq.emit<TScriptMenuRegister>("registerMenuCommand", {
      uuid: request.script.uuid,
      key,
      name,
      options,
      tabId: sender.getSender()?.tab?.id || -1,
      frameId: sender.getSender()?.frameId,
      documentId: sender.getSender()?.documentId,
    });
  }

  @PermissionVerify.API({ alias: ["CAT_unregisterMenuInput"] })
  GM_unregisterMenuCommand(request: GMApiRequest<GMUnRegisterMenuCommandParam>, sender: IGetSender) {
    const [key] = request.params;
    // 触发菜单取消注册, 在popup中处理
    this.mq.emit<TScriptMenuUnregister>("unregisterMenuCommand", {
      uuid: request.script.uuid,
      key,
      tabId: sender.getSender()?.tab?.id || -1,
      frameId: sender.getSender()?.frameId,
      documentId: sender.getSender()?.documentId,
    });
  }

  @PermissionVerify.API({})
  async GM_openInTab(request: GMApiRequest<[string, GMTypes.SWOpenTabOptions]>, sender: IGetSender) {
    const url = request.params[0];
    const options = request.params[1];
    if (options.useOpen) {
      const prevTab = await getCurrentTab();
      // 发送给offscreen页面处理 （使用window.open）
      let ok;
      if (typeof window === "object" && typeof window?.open === "function") {
        // Firefox Background Page
        ok = nativePageWindowOpen({ url });
      } else {
        ok = await sendMessage(this.msgSender, "offscreen/gmApi/windowOpen", { url });
      }
      // 注：一般而言，特殊打开的话没有实际 tab id.
      // ------------------------------------------
      if (ok) {
        // 由于window.open强制在前台打开标签，因此获取状态为 { active:true } 的标签即为新标签
        const tab = await getCurrentTab();
        const tabId = tab?.id;
        if (tabId && tabId !== prevTab?.id) return tabId;
      }
      // 当新tab被浏览器阻止时 window.open() 会返回 null 视为已经关闭
      // 似乎在Firefox中禁止在background页面使用window.open()，强制返回null
      return false;
    }
    const getNewTabId = async () => {
      const { tabId, windowId } = sender.getExtMessageSender();
      const active = options.active;
      let currentTab: chrome.tabs.Tab | undefined;
      if (tabId !== -1) {
        currentTab = await chrome.tabs.get(tabId);
      }
      let newTabIndex = -1;
      if (options.incognito && !currentTab?.incognito) {
        // incognito: "split" 在 normal 里不会看到 incognito
        // 只能创建新 incognito window
        // pinned 无效
        // insert 不重要
        await chrome.windows.create({
          url,
          incognito: true,
          focused: active,
        });
        return 0;
      }
      if ((typeof options.insert === "number" || options.insert === true) && currentTab && currentTab.index >= 0) {
        // insert 为 boolean 时，插入至当前Tab下一格 (TM行为)
        // insert 为 number 时，插入至相对位置 （SC独自）
        const insert = +options.insert;
        newTabIndex = currentTab.index + insert;
        if (newTabIndex < 0) newTabIndex = 0;
      }
      const createProperties = {
        url,
        active: active,
      } as chrome.tabs.CreateProperties;
      if (options.setParent) {
        // SC 预设 setParent: true 以避免不可预计的问题
        createProperties.openerTabId = tabId === -1 ? undefined : tabId;
        createProperties.windowId = windowId === -1 ? undefined : windowId;
      }
      if (options.pinned) {
        // VM/FM行为
        createProperties.pinned = true;
      } else if (newTabIndex >= 0) {
        // insert option; pinned 情况下无效
        createProperties.index = newTabIndex;
      }
      const tab = await chrome.tabs.create(createProperties);
      return tab.id;
    };
    const tabId = await getNewTabId();
    if (tabId) {
      // 有 tab 创建的话
      await cacheInstance.set(`GM_openInTab:${tabId}`, {
        uuid: request.uuid,
        sender: sender.getExtMessageSender(),
      });
      return tabId;
    }
    // 创建失败时返回 0
    return 0;
  }

  @PermissionVerify.API({
    link: ["GM_openInTab"],
  })
  async GM_closeInTab(request: GMApiRequest<[number]>, _sender: IGetSender): Promise<boolean> {
    try {
      await chrome.tabs.remove(request.params[0]);
    } catch (e) {
      this.logger.error("GM_closeInTab", Logger.E(e));
    }
    return true;
  }

  @PermissionVerify.API({})
  GM_getTab(request: GMApiRequest<void>, sender: IGetSender) {
    return cacheInstance.tx(`GM_getTab:${request.uuid}`, (tabData: { [key: number]: any } | undefined) => {
      const ret = tabData?.[sender.getExtMessageSender().tabId];
      return ret;
    });
  }

  @PermissionVerify.API()
  async GM_saveTab(request: GMApiRequest<[object]>, sender: IGetSender) {
    const data = request.params[0];
    const tabId = sender.getExtMessageSender().tabId;
    await cacheInstance.tx(`GM_getTab:${request.uuid}`, (tabData: { [key: number]: any } | undefined, tx) => {
      tabData = tabData || {};
      tabData[tabId] = data;
      tx.set(tabData);
    });
    return true;
  }

  @PermissionVerify.API()
  GM_getTabs(request: GMApiRequest<void>, _sender: IGetSender) {
    return cacheInstance.tx(`GM_getTab:${request.uuid}`, (tabData: { [key: number]: any } | undefined, tx) => {
      if (!tabData) tx.set((tabData = {}));
      return tabData;
    });
  }

  @PermissionVerify.API({})
  async GM_notification(request: GMApiRequest<[GMTypes.NotificationDetails, string | undefined]>, sender: IGetSender) {
    const details: GMTypes.NotificationDetails = request.params[0];
    const notificationId: string | undefined = request.params[1];
    if (!details || typeof (notificationId ?? "") !== "string") {
      throw new Error("param is failed");
    }
    const options: chrome.notifications.NotificationCreateOptions = {
      title: details.title || "ScriptCat",
      message: details.text || i18n.t("no_message_content"),
      iconUrl: details.image || getIcon(request.script) || chrome.runtime.getURL("assets/logo.png"),
      type: isFirefox() || details.progress === undefined ? "basic" : "progress",
    };
    if (!isFirefox()) {
      options.silent = details.silent;
      options.buttons = details.buttons;
    }
    if (options.type === "progress") {
      const progress = parseInt(details.progress as any, 10);
      // Chrome 收到 NaN 会拒绝整条通知；进度无效时只丢弃进度
      if (!Number.isNaN(progress)) options.progress = progress;
    }

    if (typeof notificationId === "string") {
      let res = await notificationsUpdate(notificationId, options);
      if (!res.ok && res.apiError === BrowserNoSupport) {
        // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/notifications/update#browser_compatibility
        this.logger.error("Your browser does not support GM_updateNotification");
      } else if (!res.ok && res.apiError) {
        if (res.apiError.message.includes("images")) {
          // 如果更新失败，删除图标再次尝试
          options.iconUrl = chrome.runtime.getURL("assets/logo.png");
          res = await notificationsUpdate(notificationId, options);
        }
        // 仍然失败，输出 error log
        if (!res.ok && res.apiError) {
          this.logger.error("GM_notification update", Logger.E(res.apiError));
        }
      }
      if (!res?.ok) {
        this.logger.error("GM_notification update by tag", {
          notificationId,
          options,
        });
      }
      return notificationId;
    } else {
      let notificationId: string;
      try {
        notificationId = await chrome.notifications.create(options);
      } catch (e: any) {
        this.logger.error("GM_notification create", Logger.E(e));
        if (e.message.includes("images")) {
          // 如果创建失败，删除图标再次尝试
          options.iconUrl = chrome.runtime.getURL("assets/logo.png");
          notificationId = await chrome.notifications.create(options);
        } else {
          throw e;
        }
      }
      await cacheInstance.set(`GM_notification:${notificationId}`, {
        uuid: request.script.uuid,
        details: details,
        sender: sender.getExtMessageSender(),
      });
      if (details.timeout) {
        setTimeout(() => this.closeExpiredNotification(notificationId), details.timeout);
        // 后台空闲约 30s 会被终止，计时器随之消失，由 alarm 唤醒后台补上。
        // 不能只用 alarm：它可能延迟触发，且 Chrome 不支持短于 30s 的
        if (details.timeout >= NOTIFICATION_ALARM_MIN_MS) {
          try {
            await chrome.alarms.create(`${NOTIFICATION_ALARM_PREFIX}${notificationId}`, {
              when: Date.now() + Number(details.timeout),
            });
          } catch (e) {
            this.logger.warn("GM_notification create timeout alarm", Logger.E(e));
          }
        }
      }
      return notificationId;
    }
  }

  @PermissionVerify.API({
    link: ["GM_notification"],
  })
  GM_closeNotification(request: GMApiRequest<[string]>, _sender: IGetSender) {
    const notificationId = request.params[0];
    if (!notificationId) {
      throw new Error("param is failed");
    }
    cacheInstance.del(`GM_notification:${notificationId}`);
    chrome.notifications.clear(notificationId);
  }

  @PermissionVerify.API({
    link: ["GM_notification"],
  })
  GM_updateNotification(request: GMApiRequest<[string, GMTypes.NotificationDetails]>, _sender: IGetSender) {
    if (typeof chrome.notifications?.update !== "function") {
      // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/notifications/update#browser_compatibility
      throw new Error("Your browser does not support GM_updateNotification");
    }
    const id = request.params[0];
    const details = request.params[1];
    const options: chrome.notifications.NotificationOptions = {
      title: details.title,
      message: details.text,
      iconUrl: details.image,
      type: details.progress === undefined ? "basic" : "progress",
      silent: details.silent,
      progress: details.progress && parseInt(details.progress as any, 10),
    };
    chrome.notifications.update(<string>id, options);
  }

  @PermissionVerify.API({
    // native 下载会发起真实跨域请求，需校验黑名单 / 站点访问 / @connect。
    // 与 TM 不同（TM 的 @connect 只作用于 xhr/fetch），未列入 @connect 的域名改为弹窗询问由用户决定，而非直接拒绝。
    // data: URI 内容自带、不发起网络请求，没有可校验的域名，直接放行 (#1635)
    confirm: async (request, sender, gmApi) => {
      const details = request.params[0];
      if (details?.downloadMode !== "native" || /^\s*data:/i.test(details.url)) {
        return true;
      }
      return gmApi.verifyXhrConnect(request, sender, true);
    },
  })
  async GM_download(request: GMApiRequest<[GMTypes.DownloadDetails<string>]>, sender: IGetSender) {
    if (!sender.isType(GetSenderType.CONNECT)) {
      throw new Error("GM_download ERROR: sender is not MessageConnect");
    }
    const msgConn = sender.getConnect();
    if (!msgConn) {
      throw new Error("GM_download ERROR: msgConn is undefined");
    }
    const params = request.params[0];
    // 如果downloadMode为native则走GM_xmlhttpRequest
    if (params.downloadMode === "native") {
      return this.GM_xmlhttpRequest(request satisfies GMApiRequest<[GMSend.XHRDetails?]>, sender);
    }
    let reqCompleteWith = "";
    let cDownloadId: number | undefined = 0;
    let isConnDisconnected = false;
    // 替换掉windows下文件名的非法字符为 -
    const fileName = cleanFileName(params.name);
    // blob本地文件或显示指定downloadMode为"browser"则直接下载
    const blobURL = params.url;
    const downloadCallback = (o: DownloadCallback) => {
      if (o.state === "complete") {
        if (!isConnDisconnected && !reqCompleteWith) {
          reqCompleteWith = "ok";
          msgConn.sendMessage({
            action: "onload",
            data: { loaded: o.loaded, total: o.total, mode: "native" }, // compatible with GM.download in TM
          });
        }
      } else if (o.state === "save_cancelled") {
        if (!isConnDisconnected && !reqCompleteWith) {
          reqCompleteWith = "save_cancelled";
          msgConn.sendMessage({
            action: "save_cancelled",
            data: { loaded: o.loaded, total: o.total, mode: "native" }, // compatible with GM.download in TM
          });
        }
      } else if (o.state === "interrupted") {
        if (!isConnDisconnected && !reqCompleteWith) {
          reqCompleteWith = "interrupted";
          // 这情况须进一步确认 TM 的 GM.download 回传值
          msgConn.sendMessage({
            action: "onerror",
            data: null,
          });
        }
      }
    };
    msgConn.onDisconnect(() => {
      if (isConnDisconnected) return;
      isConnDisconnected = true;
      if (typeof cDownloadId === "number" && cDownloadId > 0 && !reqCompleteWith) {
        reqCompleteWith = "disconnected";
        chrome.downloads.cancel(cDownloadId, () => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            console.error("chrome.runtime.lastError in chrome.downloads.cancel:", lastError);
          }
        });
        detachDownloadCallback(cDownloadId);
      }
    });
    if (!blobURL) {
      if (!isConnDisconnected && !reqCompleteWith) {
        reqCompleteWith = "error:no_blob_url";
        // 这情况须进一步确认 TM 的 GM.download 回传值
        msgConn.sendMessage({
          action: "onerror",
          data: null,
        });
      }
      throw new Error("GM_download ERROR: blobURL is not provided.");
    }
    const downloadAPIOptions = {
      url: blobURL,
    } as chrome.downloads.DownloadOptions;
    if (typeof fileName === "string" && fileName) {
      downloadAPIOptions.filename = fileName;
    }
    if (typeof params.saveAs === "boolean") {
      downloadAPIOptions.saveAs = params.saveAs;
    }
    if (typeof params.conflictAction === "string") {
      downloadAPIOptions.conflictAction = params.conflictAction;
    }
    cDownloadId = await startDownload(downloadAPIOptions, downloadCallback);
    if (cDownloadId === undefined) {
      if (!isConnDisconnected && !reqCompleteWith) {
        reqCompleteWith = "error:download_api_error";
        // 这情况须进一步确认 TM 的 GM.download 回传值
        msgConn.sendMessage({
          action: "onerror",
          data: null,
        });
      }
    }
  }

  @PermissionVerify.API()
  async GM_setClipboard(request: GMApiRequest<[string, string]>, _sender: IGetSender) {
    const [data, mimetype] = request.params;
    if (typeof document === "object" && document?.documentElement) {
      // FF background script
      mightPrepareSetClipboard();
      setClipboard(data, mimetype);
    } else {
      await sendMessage(this.msgSender, "offscreen/gmApi/setClipboard", { data, mimetype });
    }
  }

  @PermissionVerify.API()
  async ["window.close"](request: GMApiRequest<void>, sender: IGetSender) {
    /*
     * Note: for security reasons it is not allowed to close the last tab of a window.
     * https://www.tampermonkey.net/documentation.php#api:window.close
     * 暂不清楚安全原因具体指什么
     * 原生window.close也可能关闭最后一个标签，暂不做限制
     */
    const tabId = sender.getSender()?.tab?.id;
    if (Number.isFinite(tabId)) {
      await chrome.tabs.remove(tabId as number);
    }
  }

  @PermissionVerify.API()
  async ["window.focus"](request: GMApiRequest<void>, sender: IGetSender) {
    const tab = sender.getSender()?.tab;
    const tabId = tab?.id;
    if (Number.isFinite(tabId)) {
      await chrome.tabs.update(tabId as number, {
        active: true,
      });
      if (tab && Number.isFinite(tab.windowId) && tab.windowId >= 0) {
        await chrome.windows.update(tab.windowId as number, {
          focused: true,
        });
      }
    }
  }

  // 计时器与 alarm 都会执行：取出记录的一方负责通知脚本，另一方不再重复
  private async closeExpiredNotification(notificationId: string) {
    chrome.alarms.clear(`${NOTIFICATION_ALARM_PREFIX}${notificationId}`);
    const data = await cacheInstance.tx(
      `GM_notification:${notificationId}`,
      (data: NotificationData | undefined, tx) => {
        if (data) tx.del();
        return data;
      }
    );
    chrome.notifications.clear(notificationId);
    if (!data) return;
    this.gmExternalDependencies.emitEventToTab(data.sender, {
      event: "GM_notification",
      eventId: notificationId,
      uuid: data.uuid,
      data: {
        event: "close",
        params: {
          byUser: false,
        },
      } as NotificationMessageOption,
    });
  }

  handlerNotification() {
    chrome.alarms.onAlarm.addListener((alarm) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.alarms.onAlarm:", lastError);
      }
      if (alarm.name.startsWith(NOTIFICATION_ALARM_PREFIX)) {
        this.closeExpiredNotification(alarm.name.slice(NOTIFICATION_ALARM_PREFIX.length));
      }
    });
    const send = async (
      event: NotificationMessageOption["event"],
      notificationId: string,
      params: NotificationMessageOption["params"] = {}
    ) => {
      const sender = await cacheInstance.get<NotificationData>(`GM_notification:${notificationId}`);
      if (sender) {
        this.gmExternalDependencies.emitEventToTab(sender.sender, {
          event: "GM_notification",
          eventId: notificationId,
          uuid: sender.uuid,
          data: {
            event,
            params,
          } as NotificationMessageOption,
        });
      } else {
        // 从缓存中检查是不是有选项
        const options = await cacheInstance.get<NotificationOptionCache>(`notification:${notificationId}:options`);
        if (options) {
          if (event === "click") {
            if (options.url) {
              openNotificationUrl(options.url, options.tabId).catch((e) =>
                this.logger.error("open notification url failed", { url: options.url }, Logger.E(e))
              );
              // 关闭通知
              chrome.notifications.clear(notificationId);
              cacheInstance.del(`notification:${notificationId}:options`);
            }
          } else if (event === "close") {
            // 删除缓存
            cacheInstance.del(`notification:${notificationId}:options`);
          }
        }
      }
    };
    chrome.notifications.onClosed.addListener((notificationId, byUser) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.notifications.onClosed:", lastError);
        // 无视 通知API 错误
      }
      send("close", notificationId, {
        byUser,
      });
      cacheInstance.del(`GM_notification:${notificationId}`);
      chrome.alarms.clear(`${NOTIFICATION_ALARM_PREFIX}${notificationId}`);
    });
    chrome.notifications.onClicked.addListener((notificationId) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.notifications.onClosed:", lastError);
        // 无视 通知API 错误
      }
      send("click", notificationId);
    });
    chrome.notifications.onButtonClicked.addListener((notificationId, index) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.notifications.onClosed:", lastError);
        // 无视 通知API 错误
      }
      send("buttonClick", notificationId, {
        index,
      });
    });
  }

  // 处理GM_xmlhttpRequest请求
  handlerGmXhr() {
    gmXhrRequestLinker.setup({ cleanupOnAPIError });
    const currentOrigin: string = new URL(chrome.runtime.getURL("/")).origin;
    const isInitiatedBySC = (details: IWebRequestDetails) => {
      return details.tabId === -1 && isRequestInitiatorOriginMatched(details, currentOrigin);
    };
    chrome.webRequest.onBeforeRedirect.addListener(
      (details) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onBeforeRedirect:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (isInitiatedBySC(details)) {
          const markerID = scXhrRequests.get(details.requestId);
          if (markerID) {
            redirectedUrls.set(markerID, stripRequestMarker(details.redirectUrl, markerID));
          }
        }
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
        tabId: chrome.tabs.TAB_ID_NONE, // 只限于后台 service_worker / offscreen
      }
    );
    const reqOpt: OnBeforeSendHeadersOptions[] = ["requestHeaders"];
    const respOpt: ReceiveHeaderOptions[] = ["responseHeaders"];
    if (!isFirefox()) {
      reqOpt.push("extraHeaders");
      respOpt.push("extraHeaders");
    }

    chrome.webRequest.onErrorOccurred.addListener(
      (details) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onErrorOccurred:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (isInitiatedBySC(details)) {
          const markerID = scXhrRequests.get(details.requestId);
          if (!markerID) return;
          nwErrorResults.set(markerID, details.error);
          nwErrorResultPromises.get(markerID)?.();

          headersSettled(markerID); // 错误发生，不处理 header modifiers
        }
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
        tabId: chrome.tabs.TAB_ID_NONE, // 只限于后台 service_worker / offscreen
      }
    );

    chrome.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onBeforeSendHeaders:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (isInitiatedBySC(details)) {
          const reqId = details.requestId;
          const requestHeaders = details.requestHeaders;
          if (requestHeaders) {
            // 如 onBeforeSendHeaders 是在 modifyHeaders 前执行，可以更新一下 reqId 和 markerID 的关联
            const markerID = requestHeaders?.find((h) => h.name.toLowerCase() === "x-sc-request-marker")?.value;
            if (markerID) {
              // 双向关联
              scXhrRequests.set(reqId, markerID);
              scXhrRequests.set(markerID, reqId); // 用于清理
            }
          }
          const markerID = scXhrRequests.get(reqId);
          if (!markerID) return undefined;
          redirectedUrls.set(markerID, stripRequestMarker(details.url, markerID));
          // 开始下一跳时，前一跳的 headers 不再是最终响应的，不能交给脚本。
          // 不在 onBeforeRedirect 中清除：Chrome 在 redirect: "manual" 时也会触发它，而脚本要读取该响应的 Location
          headersReceivedMap.delete(markerID);
        }
        return undefined;
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
        tabId: chrome.tabs.TAB_ID_NONE, // 只限于后台 service_worker / offscreen
      },
      reqOpt
    );

    // 请求头发出后规则就不再需要：移除规则并放行同 URL 的后续请求，只在请求头发出的瞬间串行。
    // 跟随重定向时保留 ruleId 与规则内容（不调用 headersSettled），收到重定向时在 onHeadersReceived 中为目标 URL 重新加回
    chrome.webRequest.onSendHeaders.addListener(
      (details) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onSendHeaders:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (isInitiatedBySC(details)) {
          const markerID = scXhrRequests.get(details.requestId);
          const modifier = markerID ? headerModifierMap.get(markerID) : undefined;
          if (!markerID || !modifier) return undefined;
          if (!modifier.redirectNotManual) {
            headersSettled(markerID);
            return undefined;
          }
          const ruleID = modifier.rule.id;
          // 能按请求辨认时，在请求头发出后就换成重定向用的规则，不必等收到重定向才与下一跳竞争
          const urlFilter = gmXhrRequestLinker.requestUrlFilter(markerID);
          if (urlFilter) modifier.rule = toRedirectRule(modifier.rule, urlFilter);
          const addRules = urlFilter ? [modifier.rule] : [];
          modifier.ruleUpdate = modifier.ruleUpdate
            .then(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleID], addRules }))
            .catch((e) => console.error("chrome.declarativeNetRequest.updateSessionRules:", e));
          void modifier.ruleUpdate.then(modifier.release);
        }
        return undefined;
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
        tabId: chrome.tabs.TAB_ID_NONE, // 只限于后台 service_worker / offscreen
      }
    );

    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onBeforeSendHeaders:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (isInitiatedBySC(details)) {
          const reqId = details.requestId;

          const markerID = scXhrRequests.get(reqId);
          if (!markerID) return;
          headersReceivedMap.set(markerID, {
            responseHeaders: details.responseHeaders,
            statusCode: details.statusCode,
          });

          // 判断请求是否与gmXhrRequest关联
          const modifier = headerModifierMap.get(markerID);
          if (modifier) {
            const { rule, redirectNotManual } = modifier;
            // 判断是否重定向
            let location = "";
            details.responseHeaders?.forEach((header) => {
              if (header?.name?.length === 8 && header.name.toLowerCase() === "location" && header.value?.length) {
                // 重定向
                try {
                  // https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Location
                  // <url> May be relative to the request URL or an absolute URL.
                  const url = new URL(header.value, details.url);
                  // 重定向目标没有 fragment 时继承原请求的，urlFilter 按含 fragment 的 URL 匹配
                  if (!url.hash) url.hash = new URL(details.url).hash;
                  if (url.href) {
                    location = url.href;
                  }
                } catch {
                  // ignore
                }
              }
            });

            // 如果是重定向，并且不是manual模式，则需要重新设置dnr规则
            if (location && redirectNotManual) {
              // 重定向目标继承了标记：onSendHeaders 换上的规则已经能匹配它
              if (getMarkerID(location) === markerID) return;
              // 处理重定向后的unsafeHeader。重定向目标的规则不经 gate 排队：
              // 同时直接请求该目标 URL 且请求头不同的请求仍可能命中它（不含 cookie），与 #1870 之前相同
              const newRule = toRedirectRule(rule, exactUrlFilter(location));
              modifier.rule = newRule;
              modifier.ruleUpdate = modifier.ruleUpdate
                .then(() =>
                  chrome.declarativeNetRequest.updateSessionRules({
                    removeRuleIds: [rule.id],
                    addRules: [newRule],
                  })
                )
                .catch((e) => console.error("chrome.declarativeNetRequest.updateSessionRules:", e));
              return;
            }
          }
        }
        return undefined;
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
      },
      respOpt
    );

    chrome.webRequest.onResponseStarted.addListener(
      (details) => {
        // onResponseStarted 触发后，headers 不会再有改动
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.webRequest.onResponseStarted:", lastError);
          // webRequest API 出错不进行后续处理
          cleanupOnAPIError(details?.requestId);
          return undefined;
        }
        if (isInitiatedBySC(details)) {
          const reqId = details.requestId;

          const markerID = scXhrRequests.get(reqId);
          if (!markerID) return;
          if (details.responseHeaders && details.statusCode) {
            headersReceivedMap.set(markerID, {
              responseHeaders: details.responseHeaders,
              statusCode: details.statusCode,
            });
          }

          headersSettled(markerID); // onResponseStarted 已触发，headers 已固定
        }
      },
      {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
      },
      respOpt
    );
  }

  start() {
    this.group.on("gmApi", this.handlerRequest.bind(this));
    this.handlerGmXhr();
    this.handlerNotification();

    chrome.tabs.onRemoved.addListener(async (tabId) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.tabs.onRemoved:", lastError);
        // chrome.tabs.onRemoved API 出错不进行后续处理
        return undefined;
      }
      // 处理GM_openInTab关闭事件
      const sender = await cacheInstance.get<{
        uuid: string;
        sender: ExtMessageSender;
      }>(`GM_openInTab:${tabId}`);
      if (sender) {
        this.gmExternalDependencies.emitEventToTab(sender.sender, {
          event: "GM_openInTab",
          eventId: tabId.toString(),
          uuid: sender.uuid,
          data: {
            event: "onclose",
            tabId: tabId,
          },
        });
        cacheInstance.del(`GM_openInTab:${tabId}`);
      }
    });
  }
}
