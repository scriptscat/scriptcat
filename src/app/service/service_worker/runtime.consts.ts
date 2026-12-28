export const DefinedFlags = {
  // Server: 回应 outbound (scripting -> content / page)
  inboundFlag: ".ib",
  // Client: 发送至 inbound (content / page -> scripting)
  outboundFlag: ".ob",
  // 使用CustomEvent来进行通讯
  domEvent: ".dom",
} as const;

// 以下是 USER_SCRIPT 环境的 window 上的入口。网页与其他扩展看不到它们；页面的 window 上不能有名称固定的成员，否则网页
// 能借此探测脚本猫是否存在

// 注册代码经此把本环境的脚本函数交给 content.js
export const SCRIPT_REGISTRAR = "#scriptcat-script";

// 注册代码经此把页面环境的脚本交给 content.js 执行
export const PAGE_SCRIPT_LAUNCHER = "#scriptcat-page";
