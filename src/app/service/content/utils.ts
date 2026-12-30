import type { SCMetadata, ScriptRunResource, TScriptInfo } from "@App/app/repo/scripts";
import type { ScriptFunc } from "./types";
import type { ScriptLoadInfo } from "../service_worker/types";
import type { BridgeKeys } from "@Packages/message/bridge_key";
import { PAGE_SCRIPT_LAUNCHER, SCRIPT_REGISTRAR } from "../service_worker/runtime.consts";
import { sourceMapTo } from "@App/pkg/utils/utils";
import { embeddedPatternCheckerString, type EmbeddedURLRuleEntry, type URLRuleEntry } from "@App/pkg/utils/url_matcher";
import { parseResourceDeclaration } from "@App/pkg/utils/resource";
import { getGrantCandidates } from "./gm_api/grant";
import { pickPageLoadScriptFields } from "./page_load_contract";

export type CompileScriptCodeResource = {
  name: string;
  code: string;
  require: Array<{ url: string; content: string }>;
  isContextMenu: boolean;
};

// 参考了tm的实现
const waitBody = (callback: () => void) => {
  // 只读取一次 document，避免重复访问 getter
  let doc: Document | null = document;

  // body 已存在，直接执行回调
  if (doc.body) {
    try {
      callback();
    } catch {
      // 屏蔽错误，防止脚本报错导致后续脚本无法执行
    }
    return;
  }

  // Chrome 127 起移除了 DOMNodeInserted 等 mutation event，只能用 MutationObserver 才能在 body 出现时立即得知
  let observer: MutationObserver | null = null;

  const handler = function (this: Document) {
    // 通常只需等待 body 就绪
    // 兼容少数页面在加载过程中替换 document 的情况
    // 确保只清理一次，防止因页面代码骑劫使移除失败后反复触发
    if (observer !== null && (this.body || document !== this)) {
      this.removeEventListener("load", handler, false);
      this.removeEventListener("DOMContentLoaded", handler, false);
      observer.disconnect();
      observer = null; // 释放引用，便于 GC

      // 兼容 document 被替换时重新执行
      waitBody(callback);
    }
  };

  // 注意：避免使用 EventListenerObject
  // 某些页面会 hook 事件 API，导致EventListenerObject的监听器或会失灵
  doc.addEventListener("load", handler, false);
  doc.addEventListener("DOMContentLoaded", handler, false);
  observer = new MutationObserver(handler.bind(doc));
  observer.observe(doc, { childList: true, subtree: true });

  doc = null; // 释放引用，便于 GC
};

const runSafely = (callback: () => void) => {
  try {
    callback();
  } catch {
    // 屏蔽错误，防止脚本报错导致后续脚本无法执行
  }
};

const onDOMReady = (callback: () => void) => {
  if (document.readyState !== "loading") {
    callback();
    return;
  }
  document.addEventListener("DOMContentLoaded", callback, { once: true });
};

const waitDOMContentLoaded = (callback: () => void) => onDOMReady(() => runSafely(callback));

const waitDocumentIdle = (callback: () => void) => {
  if (document.readyState === "complete") {
    runSafely(callback);
    return;
  }
  // 浏览器原生的 document_idle 多在 readyState 还是 interactive 时就注入，等 load 会被图片等资源拖慢数秒。
  // 这里在 DOM 就绪后让出一个宏任务：既不早于 document-end，也不受资源加载拖累
  onDOMReady(() => setTimeout(() => runSafely(callback), 0));
};

/**
 * 按 @run-at 调度脚本执行。
 *
 * 收不窄的正则 @include 脚本不向浏览器注册，代码随 pageLoad 下发（见 getUserScriptRegister 的 deliverOnPageLoad），
 * 没有浏览器把关的 runAt；已注册脚本则总是在浏览器 runAt 之后才登记，到这里时 DOM 状态已满足，立即放行
 * （document-body 除外：浏览器没有对应的时机，注册为 document_start，由这里等待）。
 * 两类脚本都经这里调度，时机契约只有一个 owner。
 */
export function scheduleScriptExec(metadata: SCMetadata, exec: () => void) {
  switch (metadata["run-at"]?.[0]) {
    // context-menu 的脚本体已延后到菜单回调里，这里执行的只是菜单注册，同样越早越好
    case "document-start":
    case "context-menu":
      runSafely(exec);
      break;
    case "document-body":
      waitBody(exec);
      break;
    case "document-end":
      waitDOMContentLoaded(exec);
      break;
    // 没写 @run-at 时浏览器默认就是 document_idle，调度侧对齐
    default:
      waitDocumentIdle(exec);
  }
}

// 根据ScriptRunResource获取require的资源
export function getScriptRequire(scriptRes: ScriptRunResource): CompileScriptCodeResource["require"] {
  const resourceArray = new Array<{ url: string; content: string }>();
  const resource = scriptRes.resourceByType?.require || scriptRes.resource;
  if (Array.isArray(scriptRes.metadata.require)) {
    for (const val of scriptRes.metadata.require) {
      const res = resource[val];
      if (res) {
        resourceArray.push({ url: res.url, content: res.content });
      }
    }
  }
  return resourceArray;
}

/**
 * 构建unwrap脚本运行代码
 * @see {@link ExecScript}
 * @param scriptRes
 * @param scriptCode
 * @returns
 */
export function compileScriptletCode(
  scriptRes: ScriptRunResource,
  scriptCode: string,
  scriptUrlPatterns: URLRuleEntry[]
): string {
  scriptCode = scriptCode ?? scriptRes.code;
  const requireArray = getScriptRequire(scriptRes);
  const requireCode = requireArray.map((r) => r.content).join("\n;");
  const reducedPatterns = scriptUrlPatterns.map(({ ruleType, ruleContent }) => ({
    ruleType,
    ruleContent,
  })) satisfies EmbeddedURLRuleEntry[];
  const urlCondition = embeddedPatternCheckerString("location.href", JSON.stringify(reducedPatterns));
  const codeBody = `if(${urlCondition}){\n${requireCode}\n${scriptCode}\n}`;
  return `${codeBody}${sourceMapTo(`${scriptRes.name}.user.js`)}\n`;
}

/**
 * 构建脚本运行代码
 * @see {@link ExecScript}
 * @param scriptRes
 * @param scriptCode
 * @returns
 */
export function compileScriptCode(scriptRes: ScriptRunResource, scriptCode?: string): string {
  scriptCode = scriptCode ?? scriptRes.code;
  const requireArray = getScriptRequire(scriptRes);
  return compileScriptCodeByResource({
    name: scriptRes.name,
    code: scriptCode,
    require: requireArray,
    isContextMenu: isContextMenuScript(scriptRes.metadata),
  });
}

export function compileScriptCodeByResource(resource: CompileScriptCodeResource): string {
  const requireCode = resource.require.map((r) => r.content).join("\n;");
  const preCode = requireCode; // 不需要 async 封装
  let code = resource.code; // 需要 async 封装, 可top-level await
  // 由 startScript 分步调用：以 context 为 this 执行 → 箭头函数（执行 @require）→ 以 context 为 this 执行 → 箭头函数（执行脚本）
  // arguments = [named: Object]，不命名，避免代码能直接以变量名存取
  // 使用sandboxContext时，arguments[0]为undefined, this.$则为一次性Proxy变量，用于全域拦截context
  // 非沙盒环境时，先读取 arguments[0]，因此不会读取页面环境的 this.$
  // with 里不能引用包装代码自己的变量，arguments 也不行：沙盒的成员抄自 window，网页可用同名的成员遮蔽它们
  // 页面还可经 V8 的 CallSite.getThis 取得栈上非严格函数的 this。因此以 context 为 this 的函数只返回箭头函数，
  // 自己先退出调用栈，再由运行时调用箭头函数执行脚本

  if (resource.isContextMenu) {
    // 脚本体整体延后到菜单回调里执行，它自己的 GM_registerMenuCommand 也随之推迟到点击后才注册
    code = `GM_registerMenuCommand((${JSON.stringify(resource.name)}), ()=>{\n${code}\n}, {nested:false});\n`;
  }

  const joinedCode = [
    "with(arguments[0]||this.$){",
    `${preCode}`,
    "return function(){return async()=>{",
    `${code}`,
    "}}}",
  ]
    .filter(Boolean)
    .join("\n");
  const codeBody = `return()=>{${joinedCode}}`;
  return `${codeBody}${sourceMapTo(`${resource.name}.user.js`)}\n`;
}

// 通过脚本代码编译脚本函数
export function compileScript(code: string): ScriptFunc {
  return <ScriptFunc>new Function(code);
}

/**
 * 脚本怎样登记到运行时：
 * - entry：@inject-into content 的脚本，经 USER_SCRIPT 环境的 window 上的入口
 * - launch：页面脚本，由 content.js 放进页面执行，见 PageLauncher
 * - delivery：Firefox 的页面脚本，直接注册在页面环境，经事件交给 content.js，见 PageReceiver
 */
export type ScriptRegistration = { via: "entry" | "launch" | "delivery"; key: string; notice: string };

/**
 * 将脚本函数编译为注入脚本代码，执行时凭密钥向所在环境的运行时登记
 *
 * 密钥只作为实参出现在脚本函数之外，脚本代码无法经 arguments、caller 或函数源码取得
 */
export function compileInjectScript(
  script: ScriptRunResource,
  scriptCode: string,
  registration: ScriptRegistration
): string {
  return compileInjectScriptByFlag(script.flag, scriptCode, registration);
}

// 浏览器不保证注册代码与 content.js 的先后：批量重新注册或重启浏览器后，脚本可能先执行，此时等 content.js 发出通知。
// 事件经过网页也能触及的 performance，因此收到后再确认入口；监听函数及其源码里不能有密钥
const callWhenReady = (entry: string, args: string, notice: string) =>
  [
    `const call = () => window['${entry}'](${args});`,
    `let isWaiting = true;`,
    `const attempt = () => { if (isWaiting && window['${entry}']) { isWaiting = false; call(); } };`,
    `attempt(); if (isWaiting) performance.addEventListener('${notice}', attempt);`,
  ].join(" ");

/**
 * 页面环境的脚本改由 USER_SCRIPT 环境交给 content.js 执行：直接注册在页面环境时，脚本可能先于 inject.js 执行，
 * 而页面环境可能已被其他同源窗口改动，密钥与脚本会落到对方手里
 */
export function compilePageScript(code: string, { user, notice }: Pick<BridgeKeys, "user" | "notice">): string {
  const args = `'${user}', ${JSON.stringify(code)}`;
  return `((key, code) => { ${callWhenReady(PAGE_SCRIPT_LAUNCHER, "key, code", notice)} })(${args});\n`;
}

/**
 * Firefox 里代替脚本函数交出去的函数。网页能监听到交接的事件，因此它只对知道密钥的一方登记脚本；
 * content.js 则先核对源码，确认不会把密钥交给网页写的函数
 */
export const SCRIPT_COURIER = `function (candidate, register) { "use strict"; if (candidate === key) register(key, flag, scriptFunc, earlyScriptInfo); }`;

/** Firefox 里注册代码把函数交给 content.js 的事件，以及 content.js 开始接收时发出的事件 */
export const deliveryEvents = (notice: string) => ({ deliver: `${notice}-deliver`, open: `${notice}-open` });

/** Firefox 里直接注册在页面环境的代码：把 fn 交给 content.js，见 PageReceiver */
export const compileDelivery = (fn: string, notice: string) => {
  const { deliver, open } = deliveryEvents(notice);
  const send = `const send = () => { performance.dispatchEvent(new CustomEvent('${deliver}', { detail: fn })); };`;
  return `((fn) => { "use strict"; ${send} performance.addEventListener('${open}', send); send(); })(${fn});`;
};

/** 登记代码写在脚本函数之前的同一行，避免脚本的报错行号偏移 */
export function compileInjectScriptByFlag(
  flag: string,
  scriptCode: string,
  { via, key, notice }: ScriptRegistration,
  earlyScriptInfo?: TScriptInfo
): string {
  const params = "key, flag, scriptFunc, earlyScriptInfo";
  const args = `'${key}', '${flag}', function(){${scriptCode}}, ${JSON.stringify(earlyScriptInfo)}`;
  // 求值得到一个函数，由 PageLauncher 以登记函数调用
  if (via === "launch") return `((${params}) => (register) => { "use strict"; register(${params}); })(${args})\n`;
  const register =
    via === "delivery" ? compileDelivery(SCRIPT_COURIER, notice) : callWhenReady(SCRIPT_REGISTRAR, params, notice);
  return `((${params}) => { "use strict"; ${register} })(${args});\n`;
}

/**
 * 脚本加载信息。（Inject/Content环境用，避免过多不必要信息公开，减少页面加载信息存储量）
 */
export const trimScriptInfo = (script: ScriptLoadInfo): TScriptInfo => {
  // --- 处理 resource ---
  // 由于不需要 complie code, resource 只用在 GM_getResourceURL 和 GM_getResourceText
  const resource = {} as Record<string, { base64?: string; content: string; contentType: string }>;
  const requireCssResource = {} as Record<string, { base64?: string; content: string; contentType: string }>;
  const resourceByType = script.resourceByType;
  const resourceResources = resourceByType?.resource || script.resource;
  const requireCssResources = resourceByType?.["require-css"] || script.resource;
  for (const name of script.metadata["require-css"] || []) {
    const res = requireCssResources[name];
    if (res) {
      requireCssResource[name] = { base64: res.base64, content: res.content, contentType: res.contentType };
    }
  }
  if (hasResourceGrant(script.metadata)) {
    for (const name of getDeclaredResourceNames(script.metadata)) {
      const res = resourceResources[name];
      if (res) {
        resource[name] = { base64: res.base64, content: res.content, contentType: res.contentType };
      }
    }
  }
  // --- 处理 resource ---
  // pageLoad 跨上下文只允许显式列出的字段，新增内部字段不会自动进入页面桥。
  return pickPageLoadScriptFields(script, {
    resource,
    requireCssResource,
    code: "",
  });
};

/**
 * 将脚本函数编译为预注入脚本代码，登记时附带脚本信息，不等 pageLoad 名单即可执行
 */
export function compilePreInjectScript(
  script: ScriptLoadInfo,
  scriptCode: string,
  registration: ScriptRegistration
): string {
  return compileInjectScriptByFlag(script.flag, scriptCode, registration, trimScriptInfo(script));
}

export function addStyle(css: string): HTMLStyleElement {
  const dom = document.createElement("style");
  dom.textContent = css;
  if (document.head) {
    return document.head.appendChild(dom);
  }
  return document.documentElement.appendChild(dom);
}

export function addStyleSheet(css: string): CSSStyleSheet {
  // see https://unarist.hatenablog.com/entry/2020/07/06/012540
  const sheet = new CSSStyleSheet();
  // it might return as Promise
  sheet.replaceSync(css);
  // adoptedStyleSheets is FrozenArray so it has to be re-assigned.
  document.adoptedStyleSheets = document.adoptedStyleSheets.concat(sheet);
  return sheet;
}

export function metadataBlankOrTrue(metadata: SCMetadata, key: string): boolean {
  const s = metadata[key]?.[0];
  return s === "" || s === "true";
}

export function isContextMenuScript(metadata: SCMetadata): boolean {
  return metadata["run-at"]?.[0] === "context-menu";
}

/** 脚本声明的权限；@grant none 时为 undefined。右键菜单脚本总要注册菜单，不受 none 限制 */
export function resolveGrants(metadata: SCMetadata): Set<string> | undefined {
  const grants = new Set(metadata.grant);
  if (isContextMenuScript(metadata)) {
    grants.add("GM_registerMenuCommand");
    grants.delete("none");
  }
  return grants.has("none") ? undefined : grants;
}

export function isEarlyStartScript(metadata: SCMetadata): boolean {
  return metadataBlankOrTrue(metadata, "early-start") && metadata["run-at"]?.[0] === "document-start";
}

export function isScriptletUnwrap(metadata: SCMetadata): boolean {
  return metadataBlankOrTrue(metadata, "unwrap");
}

export function isInjectIntoContent(metadata: SCMetadata): boolean {
  return metadata["inject-into"]?.[0] === "content";
}

const resourceGrantNames = new Set([
  "GM_getResourceText",
  "GM_getResourceURL",
  "GM.getResourceText",
  "GM.getResourceUrl",
]);

const getDeclaredResourceNames = (metadata: SCMetadata): Set<string> => {
  const names = new Set<string>();
  for (const value of metadata.resource || []) {
    const declaration = parseResourceDeclaration(value);
    if (declaration) {
      names.add(declaration.name);
    }
  }
  return names;
};

const hasAnyGrant = (metadata: SCMetadata, names: Set<string>): boolean =>
  [...(resolveGrants(metadata) ?? [])].some((grant) =>
    getGrantCandidates(grant).some((candidate) => names.has(candidate))
  );

const hasResourceGrant = (metadata: SCMetadata): boolean => hasAnyGrant(metadata, resourceGrantNames);

// 监听也算：bfcache 还原与隐身窗口同步时，以脚本持有的值作为监听的旧值
const valueReadGrantNames = new Set(["GM_getValue", "GM_getValues", "GM_listValues", "GM_addValueChangeListener"]);

/** 脚本能否读到存储的值。读不到的脚本启动时不需要带上值。getGrantCandidates 会补上 GM_ 写法，不必列出 GM. 写法 */
export const canReadValues = (metadata: SCMetadata): boolean =>
  !isScriptletUnwrap(metadata) && hasAnyGrant(metadata, valueReadGrantNames);

export const getScriptFlag = (uuid: string) => {
  // scriptFlag 对同一脚本永远一致。重新开启浏览器也不会变。
  // 实作内容有待检讨
  return `#-${uuid}`;
};
