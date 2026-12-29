import LoggerCore from "./app/logger/core";
import MessageWriter from "./app/logger/message_writer";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { Server } from "@Packages/message/server";
import { initEnvInfo, ScriptExecutor } from "./app/service/content/script_executor";
import type { Message } from "@Packages/message/types";
import { listenPageScripts, serveScriptCode, serveScripts } from "./app/service/content/script_runtime";
import { PageHost } from "./app/service/content/page_host";
import { PageLauncher, type PageStarter } from "./app/service/content/page_launcher";
import { PageReceiver } from "./app/service/content/page_receiver";
import { isExternalWhitelisted } from "./app/service/content/external";
import { ScriptEnvTag } from "@Packages/message/consts";
import { queryIncognito } from "@Packages/message/incognito_query";

const msg: Message = new CustomEventMessage(UserBridgeKey, false, ScriptEnvTag.content);

// 初始化日志组件
const logger = new LoggerCore({
  writer: new MessageWriter(msg, "scripting/logger"),
  consoleLevel: process.env.NODE_ENV === "development" ? "debug" : "none", // 只让日志在scripting环境中打印
  labels: { env: "content", href: window.location.href },
});

logger.logger().debug("content start");

const envInfo = { ...initEnvInfo, isIncognito: queryIncognito() };
// @inject-into content 的脚本在 USER_SCRIPT 中与页面共享 DOM，但即使通过 unsafeWindow 也无法访问页面的 JS 对象
const pageSandboxMode = "raw";
const contentSandboxMode = "dom";

// 页面环境（inject.js）的脚本
const pageMsg: Message = new CustomEventMessage(UserBridgeKey, false, ScriptEnvTag.inject);
const starter: PageStarter =
  typeof exportFunction === "function"
    ? new PageReceiver(PageRuntimeCode, MainBridgeKey, NoticeName)
    : new PageLauncher(PageRuntimeCode, MainBridgeKey);
const pageHost = new PageHost(MainBridgeKey, pageMsg, { ...envInfo, sandboxMode: pageSandboxMode }, (registrar) =>
  starter.confirmReady(registrar)
);
serveScripts(new Server("inject", pageMsg), pageHost.executor, pageSandboxMode);

// 这些网站没有页面脚本时，也要由 inject.js 提供对外接口
if (isExternalWhitelisted(window.location.hostname)) starter.start();

// 本环境（@inject-into content）的脚本
const server = new Server("content", msg);
serveScriptCode(server, starter);
listenPageScripts(starter, UserBridgeKey, NoticeName);
const scriptExecutor = new ScriptExecutor(msg);
serveScripts(server, scriptExecutor, contentSandboxMode);
scriptExecutor.listenScripts(UserBridgeKey, { ...envInfo, sandboxMode: contentSandboxMode }, NoticeName);
