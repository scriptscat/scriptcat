import LoggerCore from "./app/logger/core";
import MessageWriter from "./app/logger/message_writer";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { Server } from "@Packages/message/server";
import { ScriptExecutor } from "./app/service/content/script_executor";
import type { Message } from "@Packages/message/types";
import { ScriptRuntime } from "./app/service/content/script_runtime";
import { ScriptEnvTag } from "@Packages/message/consts";

const msg: Message = new CustomEventMessage(MainBridgeKey, false, ScriptEnvTag.inject);

// 初始化日志组件
const logger = new LoggerCore({
  writer: new MessageWriter(msg, "scripting/logger"),
  consoleLevel: process.env.NODE_ENV === "development" ? "debug" : "none", // 只让日志在scripting环境中打印
  labels: { env: "inject", href: window.location.href },
});

logger.logger().debug("inject start");

const server = new Server("inject", msg);
const scriptExecutor = new ScriptExecutor(msg, new CustomEventMessage(MainBridgeKey, true, ScriptEnvTag.content));
const runtime = new ScriptRuntime(server, msg, scriptExecutor, MainBridgeKey, ScriptEnvTag.inject);
runtime.init();

// inject环境，直接判断白名单，注入对外接口
runtime.externalMessage();
