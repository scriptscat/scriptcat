import { type Server } from "@Packages/message/server";
import type { Message } from "@Packages/message/types";
import { initEnvInfo, type ScriptExecutor } from "./script_executor";
import type { TScriptInfo } from "@App/app/repo/scripts";
import type { EmitEventRequest } from "../service_worker/types";
import type { GMInfoEnv, PageEnvInfo, ValueUpdateDataEncoded } from "./types";
import { ScriptEnvTag } from "@Packages/message/consts";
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
  }

  init() {
    this.server.on("runtime/emitEvent", (data: EmitEventRequest) => {
      // 转发给脚本
      this.scriptExecutor.emitEvent(data);
    });
    this.server.on("runtime/valueUpdate", (data: ValueUpdateDataEncoded) => {
      this.scriptExecutor.valueUpdate(data);
    });

    // content 脚本在 USER_SCRIPT 中与页面共享 DOM，但即使通过 unsafeWindow 也无法访问页面的 JS 对象。
    const sandboxMode = this.scripEnvTag === ScriptEnvTag.content ? "dom" : "raw";
    this.server.on("pageLoad", (data: { scripts: TScriptInfo[]; envInfo: PageEnvInfo }) => {
      this.scriptExecutor.startScripts(data.scripts, { ...data.envInfo, sandboxMode });
    });

    // 用于 early-start 的扩充参数
    const { inIncognitoContext } = this.extensionEnv || {};
    const initialEnvInfo: GMInfoEnv = { ...initEnvInfo, sandboxMode };
    if (typeof inIncognitoContext === "boolean") initialEnvInfo.isIncognito = inIncognitoContext;

    // 检查early-start的脚本
    this.scriptExecutor.checkEarlyStartScript(this.scripEnvTag, initialEnvInfo);
  }

  externalMessage() {
    onInjectPageLoaded(this.msg);
  }
}
