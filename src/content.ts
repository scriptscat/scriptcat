import LoggerCore from "./app/logger/core";
import MessageWriter from "./app/logger/message_writer";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { Server } from "@Packages/message/server";
import { ScriptExecutor } from "./app/service/content/script_executor";
import type { Message } from "@Packages/message/types";
import {
  listenPageScripts,
  ScriptRuntime,
  serveElementRequests,
  serveScriptCode,
} from "./app/service/content/script_runtime";
import { PageLauncher } from "./app/service/content/page_launcher";
import { isExternalWhitelisted } from "./app/service/content/external";
import { ScriptEnvTag } from "@Packages/message/consts";

const scriptEnvTag = ScriptEnvTag.content;

const msg: Message = new CustomEventMessage(UserBridgeKey, false, scriptEnvTag);

// 初始化日志组件
const logger = new LoggerCore({
  writer: new MessageWriter(msg, "scripting/logger"),
  consoleLevel: process.env.NODE_ENV === "development" ? "debug" : "none", // 只让日志在scripting环境中打印
  labels: { env: "content", href: window.location.href },
});

logger.logger().debug("content start");

// 为 inject 环境提供 DOM 操作，此通道不提供其他处理
serveElementRequests(new CustomEventMessage(MainBridgeKey, false, scriptEnvTag));
// 本环境脚本的 DOM 操作不带环境标签、独占通道：若与 msg 共用，msg 会在 scripting 就绪前就被本环境的另一端
// 标记为就绪，此时发往 scripting 的请求会丢失
serveElementRequests(new CustomEventMessage(UserBridgeKey, false));

const launcher = new PageLauncher(PageRuntimeCode);
// 这些网站没有页面脚本时，也要由 inject.js 提供对外接口
if (isExternalWhitelisted(window.location.hostname)) launcher.start();

const server = new Server("content", msg);
serveScriptCode(server, launcher);
listenPageScripts(launcher, UserBridgeKey);
const scriptExecutor = new ScriptExecutor(msg, new CustomEventMessage(UserBridgeKey, true));
const runtime = new ScriptRuntime(server, msg, scriptExecutor, UserBridgeKey, scriptEnvTag);
runtime.init();
