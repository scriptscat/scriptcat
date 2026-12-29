import type { Server } from "@Packages/message/server";
import { openEntry, type ScriptExecutor } from "./script_executor";
import type { TScriptInfo } from "@App/app/repo/scripts";
import type { EmitEventRequest } from "../service_worker/types";
import type { GMInfoEnv, PageEnvInfo, ValueSnapshot, ValueUpdateDataEncoded } from "./types";
import type { PageStarter } from "./page_launcher";
import { PAGE_SCRIPT_LAUNCHER } from "../service_worker/runtime.consts";

// 未预注册的脚本（见 getUserScriptRegister 的 deliverOnPageLoad），注入代码随 pageLoad 下发，由 content 环境执行。
// 能执行任意代码，只可接在 USER_SCRIPT 密钥的通道上
export function serveScriptCode(server: Server, starter: PageStarter) {
  server.on("loadScriptCode", (data: { pageCodes: string[]; contentCodes: string[] }) => {
    for (const code of data.contentCodes) {
      new Function(code)();
    }
    for (const code of data.pageCodes) starter.run?.(code);
  });
}

// 接收注册代码交来的页面环境脚本。密钥使同环境的其他脚本不能借此在页面里执行代码
export function listenPageScripts(starter: PageStarter, bridgeKey: string, notice: string) {
  const launch = (key: string, code: string) => {
    if (key !== bridgeKey) return;
    if (code) starter.run?.(code);
    else starter.start();
  };
  openEntry(PAGE_SCRIPT_LAUNCHER, launch, notice);
}

/** 接收 scripting.js 发来的脚本名单、事件与值更新，交给对应环境的执行器 */
export function serveScripts(server: Server, scriptExecutor: ScriptExecutor, sandboxMode: GMInfoEnv["sandboxMode"]) {
  server.on("runtime/emitEvent", (data: EmitEventRequest) => {
    // 转发给脚本
    scriptExecutor.emitEvent(data);
  });
  server.on("runtime/valueUpdate", (data: ValueUpdateDataEncoded) => {
    scriptExecutor.valueUpdate(data);
  });
  server.on("runtime/valueSnapshot", (data: ValueSnapshot) => {
    scriptExecutor.valueSnapshot(data);
  });
  server.on("pageLoad", (data: { scripts: TScriptInfo[]; envInfo: PageEnvInfo }) => {
    scriptExecutor.startScripts(data.scripts, { ...data.envInfo, sandboxMode });
  });
}
