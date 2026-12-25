import { Server } from "@Packages/message/server";
import type { Message } from "@Packages/message/types";
import { initEnvInfo, type ScriptExecutor } from "./script_executor";
import type { TScriptInfo } from "@App/app/repo/scripts";
import type { EmitEventRequest } from "../service_worker/types";
import type { GMInfoEnv, ValueSnapshot, ValueUpdateDataEncoded } from "./types";
import { onInjectPageLoaded } from "./external";
import type { CustomEventMessage } from "@Packages/message/custom_event_message";
import type { ScriptEnvTag } from "@Packages/message/consts";
import { queryIncognito } from "@Packages/message/incognito_query";
import type { PageLauncher } from "./page_launcher";
import { PAGE_SCRIPT_LAUNCHER } from "../service_worker/runtime.consts";

// content 环境代为操作 DOM，不受页面 CSP 与 TrustedTypes 限制。请求方与本环境共享 DOM，节点经 msg 交换
export function serveElementRequests(msg: CustomEventMessage) {
  const server = new Server("content", msg);
  server.on("runtime/addElement", (data: { params: [number | null, string, Record<string, any> | null] }) => {
    const [parentNodeId, tagName, tmpAttr] = data.params;

    // 取回 parentNode（如果存在）
    let parentNode: Node | undefined;
    if (parentNodeId) {
      parentNode = msg.getAndDelRelatedTarget(parentNodeId) as Node | undefined;
    }

    // 创建元素并设置属性
    const el = <Element>document.createElement(tagName);
    const attr = tmpAttr ? { ...tmpAttr } : {};
    let textContent = "";
    if (attr.textContent) {
      textContent = attr.textContent;
      delete attr.textContent;
    }
    for (const key of Object.keys(attr)) {
      el.setAttribute(key, attr[key]);
    }
    if (textContent) el.textContent = textContent;

    // 优先挂到 parentNode，否则挂到 head/body/任意节点
    const node = parentNode || document.head || document.body || document.querySelector("*");
    node.appendChild(el);

    // 返回节点引用 id，供另一侧再取回
    const nodeId = msg.sendRelatedTarget(el);
    return nodeId;
  });
}

// 未预注册的脚本（见 getUserScriptRegister 的 deliverOnPageLoad），注入代码随 pageLoad 下发，由 content 环境执行。
// 能执行任意代码，只可接在 USER_SCRIPT 密钥的通道上
export function serveScriptCode(server: Server, launcher: PageLauncher) {
  server.on("loadScriptCode", (data: { pageCodes: string[]; contentCodes: string[] }) => {
    for (const code of data.contentCodes) {
      new Function(code)();
    }
    for (const code of data.pageCodes) launcher.run(code);
  });
}

// 接收注册代码交来的页面环境脚本。密钥使同环境的其他脚本不能借此在页面里执行代码
export function listenPageScripts(launcher: PageLauncher, bridgeKey: string) {
  Object.defineProperty(window, PAGE_SCRIPT_LAUNCHER, {
    value: (key: string, code: string) => {
      if (key === bridgeKey) launcher.run(code);
    },
    writable: false,
    configurable: false,
    enumerable: false,
  });
}

export class ScriptRuntime {
  constructor(
    private readonly server: Server,
    private readonly msg: Message,
    private readonly scriptExecutor: ScriptExecutor,
    private readonly bridgeKey: string,
    private readonly envTag: ScriptEnvTag
  ) {}

  init() {
    this.server.on("runtime/emitEvent", (data: EmitEventRequest) => {
      // 转发给脚本
      this.scriptExecutor.emitEvent(data);
    });
    this.server.on("runtime/valueUpdate", (data: ValueUpdateDataEncoded) => {
      this.scriptExecutor.valueUpdate(data);
    });
    this.server.on("runtime/valueSnapshot", (data: ValueSnapshot) => {
      this.scriptExecutor.valueSnapshot(data);
    });

    this.server.on("pageLoad", (data: { scripts: TScriptInfo[]; envInfo: GMInfoEnv }) => {
      this.scriptExecutor.startScripts(data.scripts, data.envInfo);
    });

    this.scriptExecutor.listenScripts(this.bridgeKey, { ...initEnvInfo, isIncognito: queryIncognito(this.envTag) });
  }

  externalMessage() {
    onInjectPageLoaded(this.msg);
  }
}
