import { ExtensionMessage } from "@Packages/message/extension_message";
import LoggerCore from "./app/logger/core";
import MessageWriter from "./app/logger/message_writer";
import type { Message } from "@Packages/message/types";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { ScriptEnvTag } from "@Packages/message/consts";
import { Server } from "@Packages/message/server";
import ScriptingRuntime from "./app/service/content/scripting";
import { negotiateEventFlag } from "@Packages/message/common";
import { extensionEnv } from "./app/service/extension/extension_env";

const messageFlag = process.env.SC_RANDOM_KEY!;

// 将初始化流程完成后，将EventFlag通知到其他环境
negotiateEventFlag(messageFlag, extensionEnv, 2, (eventFlag) => {
  // 建立与service_worker页面的连接
  const extMsgComm: Message = new ExtensionMessage(false);
  // 初始化日志组件
  const logger = new LoggerCore({
    writer: new MessageWriter(extMsgComm, "serviceWorker/logger"),
    labels: { env: "scripting" },
  });

  logger.logger().debug("scripting start");

  const contentMsg = new CustomEventMessage(eventFlag, true, ScriptEnvTag.content);
  const injectMsg = new CustomEventMessage(eventFlag, true, ScriptEnvTag.inject);

  const server = new Server("scripting", [contentMsg, injectMsg]);

  // 接收连接：SW 有值更新要推时会向本 document 打开 Port。
  // #534 时 Opera 的 content script 没有 chrome.runtime.onConnect；Opera 142 实测已有，且能收到 tabs.connect
  const extServer = new Server("scripting", extMsgComm);
  // scriptExecutor的消息接口
  // 初始化运行环境
  const runtime = new ScriptingRuntime(extServer, server, extMsgComm, contentMsg, injectMsg);
  runtime.init();
  // 页面加载，注入脚本
  runtime.pageLoad();
});
