import { ExtensionMessage } from "@Packages/message/extension_message";
import LoggerCore from "./app/logger/core";
import Logger from "./app/logger/logger";
import MessageWriter from "./app/logger/message_writer";
import type { Message } from "@Packages/message/types";
import { readBridgeKeys } from "@Packages/message/bridge_key";
import { Server } from "@Packages/message/server";
import ScriptingRuntime from "./app/service/content/scripting";
import { answerIncognitoQuery } from "@Packages/message/incognito_query";
import { extensionEnv } from "./app/service/extension/extension_env";

if (extensionEnv.inIncognitoContext) answerIncognitoQuery();

// 建立与service_worker页面的连接
const extMsgComm: Message = new ExtensionMessage();
// 初始化日志组件
const logger = new LoggerCore({
  writer: new MessageWriter(extMsgComm, "serviceWorker/logger"),
  labels: { env: "scripting" },
});

// 接收连接：SW 有值更新要推时会向本 document 打开 Port。
// #534 时 Opera 的 content script 没有 chrome.runtime.onConnect；Opera 142 实测已有，且能收到 tabs.connect
const extServer = new Server("scripting", extMsgComm);
const runtime = new ScriptingRuntime(extServer, extMsgComm);

logger.logger().debug("scripting start");

runtime.init();
// 页面加载，注入脚本。没有密钥就无法与页面环境通信，只能上报
runtime.pageLoad(readBridgeKeys()).catch((e) => logger.logger().error("scripting start failed", Logger.E(e)));
