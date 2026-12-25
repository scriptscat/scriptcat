export const DefinedFlags = {
  // Server: 回应 outbound (scripting -> content / page)
  inboundFlag: ".ib",
  // Client: 发送至 inbound (content / page -> scripting)
  outboundFlag: ".ob",
  // 环境加载完成事件
  envLoadComplete: ".elc",
  // 使用CustomEvent来进行通讯
  domEvent: ".dom",
} as const;

// 正式版与测试版可能同时安装并共用页面，页面上固定的名称须带扩展 ID 以免互相占用。
// inject.js / content.js 读不到 chrome.runtime.id，由注册代码传入 ExtensionId
const extensionId = typeof ExtensionId === "string" ? ExtensionId : globalThis.chrome?.runtime?.id;

// 页面 window 上的脚本登记入口，注册代码经此把脚本函数交给 inject.js / content.js
export const SCRIPT_REGISTRAR = `#scriptcat-${extensionId}`;

// USER_SCRIPT 环境的 window 上的入口，注册代码经此把页面环境的脚本交给 content.js 执行
export const PAGE_SCRIPT_LAUNCHER = "#scriptcat-page";
