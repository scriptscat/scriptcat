import { type Server } from "@Packages/message/server";
import type { Message } from "@Packages/message/types";
import { initEnvInfo, type ScriptExecutor } from "./script_executor";
import type { TScriptInfo } from "@App/app/repo/scripts";
import type { EmitEventRequest } from "../service_worker/types";
import type { GMInfoEnv, ValueSnapshot, ValueUpdateDataEncoded } from "./types";
import type { ScriptEnvTag } from "@Packages/message/consts";
import { onInjectPageLoaded } from "./external";
import type { CustomEventMessage } from "@Packages/message/custom_event_message";
import { type TExtensionEnv } from "../extension/extension_env";

export class ScriptRuntime {
  constructor(
    private readonly scripEnvTag: ScriptEnvTag,
    private readonly server: Server,
    private readonly msg: Message,
    private readonly scriptExecutor: ScriptExecutor,
    private readonly extensionEnv: TExtensionEnv | undefined
  ) {}

  // content环境的特殊初始化
  contentInit() {
    this.server.on("runtime/addElement", (data: { params: [number | null, string, Record<string, any> | null] }) => {
      const [parentNodeId, tagName, tmpAttr] = data.params;

      const msg = this.msg as CustomEventMessage;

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

    // 未预注册的脚本（见 getUserScriptRegister 的 deliverOnPageLoad），注入代码随 pageLoad 下发到这里挂载 window[flag]，
    // 执行环境照常通过 flag 接手。content 运行在 USER_SCRIPT world，其 CSP 放行内联脚本与 eval，
    // 插入页面的 <script> 不受页面 CSP 限制
    this.server.on("loadScriptCode", (data: { pageCodes: string[]; contentCodes: string[] }) => {
      for (const code of data.contentCodes) {
        new Function(code)();
      }
      for (const code of data.pageCodes) {
        // createElementNS 确保 XML 文档里也能执行（#211）
        const el = document.createElementNS("http://www.w3.org/1999/xhtml", "script");
        el.setAttribute("type", "text/javascript");
        el.textContent = code;
        document.documentElement.appendChild(el);
        el.remove();
      }
    });
  }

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
      // 监听事件
      this.startScripts(data.scripts, data.envInfo);
    });

    // 用于 early-start 的扩充参数
    const { inIncognitoContext } = this.extensionEnv || {};
    const initialEnvInfo = { ...initEnvInfo };
    if (typeof inIncognitoContext === "boolean") initialEnvInfo.isIncognito = inIncognitoContext;

    // 检查early-start的脚本
    this.scriptExecutor.checkEarlyStartScript(this.scripEnvTag, initialEnvInfo);
  }

  startScripts(scripts: TScriptInfo[], envInfo: GMInfoEnv) {
    this.scriptExecutor.startScripts(scripts, envInfo);
  }

  externalMessage() {
    onInjectPageLoaded(this.msg);
  }
}
