export const BrowserNoSupport = new Error("browserNoSupport");
import type { SCMetadata, Script, ScriptLoadInfo, ScriptRunResource } from "@App/app/repo/scripts";
import { SELF_METADATA_ONLY_RUN_ON_URL } from "@App/app/repo/metadata";
import { getMetadataStr, getTab, getUserConfigStr, isFirefox } from "@App/pkg/utils/utils";
import type { ScriptMatchInfo } from "./types";
import {
  type ScriptRegistration,
  compileInjectScript,
  compilePageScript,
  compilePreInjectScript,
  compileScriptCode,
  compileScriptletCode,
  getScriptFlag,
  isEarlyStartScript,
  isInjectIntoContent,
  isScriptletUnwrap,
} from "../content/utils";
import {
  extractUrlPatterns,
  getApiMatchesAndGlobs,
  isApiSupportedMatchPattern,
  RuleType,
  toUniquePatternStrings,
  type URLRuleEntry,
} from "@App/pkg/utils/url_matcher";
import { cacheInstance } from "@App/app/cache";
import type { BridgeKeys } from "@Packages/message/bridge_key";

export type RegisteredUserScriptWithJsCode = RequireField<chrome.userScripts.RegisteredUserScript, "js">;

export function getRunAt(runAts: string[]): chrome.extensionTypes.RunAt {
  // 没有 run-at 时为 undefined. Fallback 至 document_idle
  const runAt = runAts[0] as string | undefined;
  if (runAt === "document-start" || runAt === "document-body") {
    // 浏览器没有对应 document-body 的时机：尽早注入，再由 ScriptExecutor 的 waitBody 等到 body 出现才执行
    return "document_start";
  } else if (runAt === "document-end") {
    return "document_end";
  }
  return "document_idle";
}

// 检查是不是base64编码
export function isBase64(str: string): boolean {
  if (typeof str !== "string" || str.length === 0) {
    return false;
  }

  // Base64字符串长度必须是4的倍数。不会出现没有填充的情况（Base64定义）
  const lengthMod4 = str.length % 4;
  if (lengthMod4 !== 0) {
    // 长度除以4余数为非0的字符串不可能是有效的Base64
    return false;
  }

  // Base64字符串必须只包含有效的Base64字符
  const base64Regex = /^[A-Za-z0-9+/]+={0,2}$/;
  if (!base64Regex.test(str)) {
    return false;
  }

  // 避免将纯十六进制字符串误判为Base64
  for (let i = 0, l = str.length; i < l; i++) {
    const c = str.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      // 0-9
    } else if (c >= 97 && c <= 102) {
      // a-f
    } else if (c >= 65 && c <= 70) {
      // A-F
    } else {
      // 包括非0-9a-fA-F时接受为 Base64
      return true;
    }
  }
  // 纯十六进制字符串
  return false;
}

export type TUrlSRIInfo = {
  url: string;
  hash: { [key: string]: string } | undefined;
  originalUrl: string;
};

// 解析URL SRI
export function parseUrlSRI(url: string): TUrlSRIInfo {
  const urls = url.split("#");
  if (urls.length < 2) {
    return { url: urls[0], hash: undefined, originalUrl: url };
  }
  const hashs = urls[1].split(/[,;]/);
  const hash: { [key: string]: string } = {};
  const pattern = /^([a-zA-Z0-9]+)[-=](.+)$/;
  for (const val of hashs) {
    // 接受以下格式
    // sha256-abc123== 格式
    // sha256=abc123== 格式
    const match = pattern.exec(val);
    if (match) {
      const [, key, value] = match;
      hash[key] = value;
    }
  }

  // 如果没有解析到任何哈希值，则返回 undefined，与类型定义保持一致
  if (Object.keys(hash).length === 0) {
    return { url: urls[0], hash: undefined, originalUrl: url };
  }
  return { url: urls[0], hash, originalUrl: url };
}

export function shouldAutoOpenChangelog(version: string): boolean {
  return version.includes("-") || version.endsWith(".0");
}

export async function notificationsUpdate(
  notificationId: string,
  options: chrome.notifications.NotificationOptions
): Promise<
  | {
      ok: true;
      res: boolean | null;
    }
  | ({
      ok: false;
    } & {
      browserNoSupport?: true;
      apiError?: Error;
    })
> {
  // No Support in Firefox
  if (typeof chrome.notifications?.update !== "function") {
    return { ok: false, apiError: BrowserNoSupport };
  }
  try {
    // chrome > 116 return Promise<boolean>
    const wasUpdated: any = await chrome.notifications.update(notificationId, options);
    return { ok: true, res: typeof wasUpdated === "boolean" ? wasUpdated : null };
  } catch (e: any) {
    return { ok: false, apiError: e as Error };
  }
}

export function getCombinedMeta(metaBase: SCMetadata, metaCustom: SCMetadata | undefined): SCMetadata {
  const metaRet = { ...metaBase };
  if (!metaCustom) {
    return metaRet;
  }
  for (const key of Object.keys(metaCustom)) {
    if (key === SELF_METADATA_ONLY_RUN_ON_URL) {
      continue;
    }
    const v = metaCustom[key];
    metaRet[key] = v ? [...v] : undefined;
  }
  return metaRet;
}

// valueSet 为 undefined 表示撤销用户覆盖(生效值回落脚本自带 metadata)；
// 空集合表示用户显式清空该项，两者语义不同，不可互相替代
export function selfMetadataUpdate(script: Script, key: string, valueSet: Set<string> | undefined) {
  // 更新 selfMetadata 时建立浅拷贝
  const selfMetadata = { ...(script.selfMetadata || {}) };
  script = { ...script, selfMetadata };
  if (valueSet === undefined) {
    delete selfMetadata[key];
    if (Object.keys(selfMetadata).length === 0) {
      script.selfMetadata = undefined; // delete script.selfMetadata;
    }
  } else {
    selfMetadata[key] = [...valueSet].filter((item) => typeof item === "string");
  }
  return script;
}

export function parseScriptLoadInfo(script: ScriptRunResource, scriptUrlPatterns: URLRuleEntry[]): ScriptLoadInfo {
  const metadataStr = getMetadataStr(script.code) || "";
  const userConfigStr = getUserConfigStr(script.code) || "";
  // 判断是否有正则表达式类型的 URLPattern
  let hasRegex = false;
  for (const pattern of scriptUrlPatterns) {
    if (pattern.ruleType === RuleType.REGEX_INCLUDE || pattern.ruleType === RuleType.REGEX_EXCLUDE) {
      hasRegex = true;
      break;
    }
  }
  return {
    ...script,
    metadataStr,
    userConfigStr,
    // 如有 regex, 需要在 runtime 期间对整个 scriptUrlPatterns （包括但不限于 REGEX ）进行测试
    scriptUrlPatterns: hasRegex ? scriptUrlPatterns : undefined,
  };
}

export function compileInjectionCode(
  scriptRes: ScriptRunResource,
  scriptCode: string,
  scriptUrlPatterns: URLRuleEntry[],
  keys: BridgeKeys
): string {
  // 注意！ restoreJSCodeFromCompiledResource 跟 compileInjectionCode 的处理是不同的！
  let scriptInjectCode;
  const registration = getScriptRegistration(scriptRes.metadata, keys);
  if (isScriptletUnwrap(scriptRes.metadata)) {
    scriptInjectCode = compileScriptletCode(scriptRes, scriptCode, scriptUrlPatterns);
  } else {
    scriptCode = compileScriptCode(scriptRes, scriptCode);
    if (isEarlyStartScript(scriptRes.metadata)) {
      scriptInjectCode = compilePreInjectScript(
        parseScriptLoadInfo(scriptRes, scriptUrlPatterns),
        scriptCode,
        registration
      );
    } else {
      scriptInjectCode = compileInjectScript(scriptRes, scriptCode, registration);
    }
  }
  return scriptInjectCode;
}

// 由 inject.js 运行的脚本。unwrap 脚本由浏览器直接执行，不经运行时
const usesPageRuntime = (metadata: SCMetadata) => !isInjectIntoContent(metadata) && !isScriptletUnwrap(metadata);

// 页面环境的脚本由 content.js 放进页面（见 compilePageScript）
const isLaunchedByContent = (metadata: SCMetadata) => usesPageRuntime(metadata) && !isFirefox();

/** 页面环境的代码不得出现 USER_SCRIPT 的密钥 */
export const getScriptRegistration = (metadata: SCMetadata, keys: BridgeKeys): ScriptRegistration => ({
  via: !usesPageRuntime(metadata) ? "entry" : isFirefox() ? "delivery" : "launch",
  key: isInjectIntoContent(metadata) ? keys.user : keys.main,
  notice: keys.notice,
});

// 把在脚本目标环境执行的代码转为注册代码
export const toRegisteredCode = (metadata: SCMetadata, code: string, keys: BridgeKeys): string =>
  isLaunchedByContent(metadata) ? compilePageScript(code, keys) : code;

export const startRegistrationId = (uuid: string) => `scriptcat-start-${uuid}`;

/**
 * 页面环境的脚本附带的注册：在脚本自己的范围内，于 document_start 通知 content.js 启动页面运行时（见 PageLauncher）。
 * 自己就在 document_start 交给 content.js 的脚本不需要；代码随 pageLoad 下发的脚本没有自己的注册，总是需要；
 * Firefox 的脚本直接注册在页面环境，要等 content.js 开始接收（见 PageReceiver），也总是需要
 */
export const getStartRegistration = (
  metadata: SCMetadata,
  registerScript: chrome.userScripts.RegisteredUserScript,
  deliverOnPageLoad: boolean | undefined,
  keys: BridgeKeys
): chrome.userScripts.RegisteredUserScript | undefined => {
  if (!usesPageRuntime(metadata)) return undefined;
  const startsByItself = isLaunchedByContent(metadata) && !deliverOnPageLoad;
  if (startsByItself && registerScript.runAt === "document_start") return undefined;
  return {
    ...registerScript,
    id: startRegistrationId(registerScript.id),
    js: [{ code: compilePageScript("", keys) }],
    runAt: "document_start",
    world: "USER_SCRIPT",
  };
};

// 构建userScript注册信息（忽略代码部份）
export function getUserScriptRegister(scriptMatchInfo: ScriptMatchInfo) {
  const { matches, includeGlobs, regexUnbounded } = getApiMatchesAndGlobs(scriptMatchInfo.scriptUrlPatterns);
  const { metadata } = scriptMatchInfo;
  // 注册范围收不窄时，预注册等于把代码挂到所有页面（#1803）。改为不预注册，由 pageLoad 按匹配结果把注入代码下发给
  // content，在 USER_SCRIPT world 插入页面（该 world 的 CSP 放行内联脚本，不受页面 CSP 限制）。例外仍全站预注册：
  // early-start 要在页面脚本之前同步挂载、unwrap 注入即执行，都等不了 pageLoad；Firefox 的 USER_SCRIPT world
  // 插入的 <script> 仍受页面 CSP 限制。
  const deliverOnPageLoad =
    regexUnbounded && !isEarlyStartScript(metadata) && !isScriptletUnwrap(metadata) && !isFirefox();

  const excludeMatches = toUniquePatternStrings(
    scriptMatchInfo.scriptUrlPatterns.filter((e) => e.ruleType === RuleType.MATCH_EXCLUDE)
  ).filter(isApiSupportedMatchPattern);
  const excludeGlobs = toUniquePatternStrings(
    scriptMatchInfo.scriptUrlPatterns.filter((e) => e.ruleType === RuleType.GLOB_EXCLUDE)
  );

  const registerScript: chrome.userScripts.RegisteredUserScript = {
    id: scriptMatchInfo.uuid,
    js: [{ code: "" }],
    matches: matches, // primary
    includeGlobs: includeGlobs, // 浏览器与 matches 取并集，见 getApiMatchesAndGlobs
    excludeMatches: excludeMatches,
    excludeGlobs: excludeGlobs,
    allFrames: !scriptMatchInfo.metadata["noframes"],
    world: isInjectIntoContent(metadata) || isLaunchedByContent(metadata) ? "USER_SCRIPT" : "MAIN",
  };

  const runAts = scriptMatchInfo.metadata["run-at"];
  if (runAts) {
    // @unwrap 脚本注入即执行，不经过 waitBody，提前注入会让它在 body 出现前运行
    const cannotWaitBody = runAts[0] === "document-body" && isScriptletUnwrap(scriptMatchInfo.metadata);
    registerScript.runAt = cannotWaitBody ? "document_idle" : getRunAt(runAts);
  }

  return {
    registerScript,
    deliverOnPageLoad,
  };
}

export function buildScriptRunResourceBasic(script: Script): ScriptRunResource {
  const ret: ScriptRunResource = { ...script } as ScriptRunResource;
  // 自定义配置
  const { match, include, exclude, "exclude-match": excludeMatch } = ret.metadata;
  ret.originalMetadata = { match, include, exclude, "exclude-match": excludeMatch }; // 只需要 URL 匹配规则
  if (ret.selfMetadata) {
    ret.metadata = getCombinedMeta(ret.metadata, ret.selfMetadata);
  }
  ret.flag = getScriptFlag(script.uuid);
  // 只用来生成 matchInfo 的话不需要 value, resource, code
  ret.value = {};
  ret.resource = {};
  ret.code = "";
  return ret;
}

export function scriptURLPatternResults(scriptRes: {
  metadata: SCMetadata;
  originalMetadata: SCMetadata;
  selfMetadata?: SCMetadata;
}): {
  scriptUrlPatterns: URLRuleEntry[];
  originalUrlPatterns: URLRuleEntry[];
} | null {
  const { metadata, originalMetadata } = scriptRes;
  const metaMatch = metadata.match;
  const metaInclude = metadata.include;
  const metaExclude = metadata.exclude;
  const metaExcludeMatch = metadata["exclude-match"];
  // 生效规则为空时仍要解析原始规则：用户把当前站点从匹配中移除后可能一条不剩，
  // 此时脚本不匹配任何站点，但 Popup 要靠原始规则继续列出它（未生效），用户才有恢复入口。
  // 只有连原始规则都没有的脚本才真的无从匹配。
  if (
    (metaMatch?.length ?? 0) + (metaInclude?.length ?? 0) === 0 &&
    (originalMetadata.match?.length ?? 0) + (originalMetadata.include?.length ?? 0) === 0
  ) {
    return null;
  }

  // 黑名单排除 统一在脚本注册时添加
  const scriptUrlPatterns = extractUrlPatterns([
    ...(metaMatch || []).map((e) => `@match ${e}`),
    ...(metaInclude || []).map((e) => `@include ${e}`),
    ...(metaExclude || []).map((e) => `@exclude ${e}`),
    ...(metaExcludeMatch || []).map((e) => `@exclude-match ${e}`),
  ]);

  // 如果使用了自定义排除，无法在脚本原有的网域看到匹配情况
  // 所有统一把原本的pattern都解析一下

  const selfMetadata = scriptRes.selfMetadata;
  const originalUrlPatterns: URLRuleEntry[] | null =
    selfMetadata?.match || selfMetadata?.include || selfMetadata?.exclude || selfMetadata?.["exclude-match"]
      ? extractUrlPatterns([
          ...(originalMetadata.match || []).map((e) => `@match ${e}`),
          ...(originalMetadata.include || []).map((e) => `@include ${e}`),
          ...(originalMetadata.exclude || []).map((e) => `@exclude ${e}`),
          ...(originalMetadata["exclude-match"] || []).map((e) => `@exclude-match ${e}`),
        ])
      : scriptUrlPatterns;

  return { scriptUrlPatterns, originalUrlPatterns };
}

export const getFaviconRootFolder = (): Promise<FileSystemDirectoryHandle> => {
  return navigator.storage
    .getDirectory()
    .then((opfsRoot) => opfsRoot.getDirectoryHandle(`cached_favicons`, { create: true }));
};

export const removeFavicon = (filename: string): Promise<void> => {
  return navigator.storage
    .getDirectory()
    .then((opfsRoot) => opfsRoot.getDirectoryHandle(`cached_favicons`))
    .then((faviconsFolder) => faviconsFolder.removeEntry(`${filename}`, { recursive: true }));
};

export type NotificationOptionCache = {
  url?: string;
  // 已为 url 打开过的标签页，点击通知时优先激活它而不是重复打开（#1769）
  tabId?: number;
};

export async function InfoNotification(title: string, msg: string, options?: NotificationOptionCache) {
  const notificationId = await chrome.notifications.create({
    type: "basic",
    title,
    message: msg,
    iconUrl: chrome.runtime.getURL("assets/logo.png"),
  });
  // 如果设定了url，则保存到cache里，在gm_api中集中处理
  if (options) {
    cacheInstance.set(`notification:${notificationId}:options`, options);
  }
}

// 点击带链接的通知：tabId 对应的标签页仍停留在该页面时激活它，否则新开。
// 只比较 hash 之前的部分，页面内跳转锚点不算离开；标签页已关闭或跳到别处则不能抢占它。
export async function openNotificationUrl(url: string, tabId?: number) {
  const tab = tabId === undefined ? undefined : await getTab(tabId);
  const tabUrl = tab?.pendingUrl || tab?.url;
  if (tab?.id !== undefined && tabUrl && tabUrl.split("#")[0] === url.split("#")[0]) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url });
}
