import { Client, sendMessage } from "@Packages/message/client";
import { type CustomEventMessage } from "@Packages/message/custom_event_message";
import { forwardMessage, type IGetSender, type Server } from "@Packages/message/server";
import type { MessageSend } from "@Packages/message/types";
import { RuntimeClient } from "../service_worker/client";
import { getStorageName, makeBlobURL } from "@App/pkg/utils/utils";
import type { Logger } from "@App/app/repo/logger";
import LoggerCore from "@App/app/logger/core";
import LoggerUtil from "@App/app/logger/logger";
import type { ValueSnapshot, ValueUpdateDataEncoded } from "./types";

const PageOrContent = {
  PAGE: 1,
  CONTENT: 2,
  PAGE_AND_CONTENT: 3,
} as const;

type PageOrContent = ValueOf<typeof PageOrContent>;

// scripting页的处理
export default class ScriptingRuntime {
  private activeStorageNames: Map<string, PageOrContent> | null = null;
  private activeUuids: string[] = [];

  constructor(
    // 监听来自service_worker的消息
    private readonly extServer: Server,
    // 监听来自inject的消息
    private readonly server: Server,
    // 发送给扩展service_worker的通信接口
    private readonly senderToExt: MessageSend,
    // 发送给 content的消息接口
    private readonly senderToContent: CustomEventMessage,
    // 发送给inject的消息接口
    private readonly senderToInject: CustomEventMessage
  ) {}

  // 广播消息给 content 和 inject
  broadcastToPage(
    action: string,
    data?: any,
    activeOn: PageOrContent = (PageOrContent.PAGE | PageOrContent.CONTENT) as PageOrContent
  ): Promise<undefined> {
    return Promise.all([
      activeOn & PageOrContent.CONTENT && sendMessage(this.senderToContent, "content/" + action, data),
      activeOn & PageOrContent.PAGE && sendMessage(this.senderToInject, "inject/" + action, data),
    ]).then(() => undefined);
  }

  init() {
    this.extServer.on("runtime/emitEvent", (data) => {
      // 转发给inject和content
      return this.broadcastToPage("runtime/emitEvent", data);
    });
    // SW 有值更新要推时向本 document 打开的 Port，之后的每条消息带一个更新或一份值快照。
    // 断开（SW 被回收）时什么都不用做：下一次有更新，SW 会重新连过来
    this.extServer.on("runtime/valueUpdates", (_: undefined, sender: IGetSender) => {
      sender.getConnect()!.onMessage((msg) => {
        const action = msg.action === "runtime/valueSnapshot" ? msg.action : "runtime/valueUpdate";
        this.forwardValue(action, msg.data as ValueUpdateDataEncoded | ValueSnapshot);
      });
    });
    this.server.on("logger", (data: Logger) => {
      LoggerCore.logger().log(data.level, data.message, data.label);
    });

    forwardMessage("serviceWorker", "script/isInstalled", this.server, this.senderToExt);
    forwardMessage("serviceWorker", "installComplete/getInfo", this.server, this.senderToExt);
    forwardMessage("serviceWorker", "installComplete/getEnabled", this.server, this.senderToExt);
    forwardMessage("serviceWorker", "installComplete/setEnabled", this.server, this.senderToExt);
    forwardMessage(
      "serviceWorker",
      "runtime/gmApi",
      this.server,
      this.senderToExt,
      (data: { api: string; params: any; uuid: string }) => {
        // 拦截关注的 API，未命中则返回 false 交由默认转发处理
        switch (data.api) {
          case "CAT_createBlobUrl": {
            const file = data.params[0] as File;
            const url = makeBlobURL({ blob: file, persistence: false }) as string;
            return url;
          }
          case "CAT_fetchBlob": {
            return fetch(data.params[0]).then((res) => res.blob());
          }
          case "CAT_agentOPFS": {
            // chrome.runtime 不支持 Blob，write 操作的 Blob content 需先转为 blob URL
            const req = data.params[0];
            if (req?.action === "write" && req.content instanceof Blob) {
              req.content = makeBlobURL({ blob: req.content, persistence: true }) as string;
            }
            return false; // 继续转发到 SW
          }
          case "CAT_fetchDocument": {
            const [url, isContent] = data.params;
            // 根据来源选择不同的消息桥（content / inject）
            let msg: CustomEventMessage | null = isContent ? this.senderToContent : this.senderToInject;
            return new Promise((resolve) => {
              const xhr = new XMLHttpRequest();
              xhr.responseType = "document";
              xhr.open("GET", url);
              xhr.onloadend = function () {
                const nodeId = msg!.sendRelatedTarget(this.response);
                resolve(nodeId);
                msg = null;
              };
              xhr.send();
            });
          }
          case "GM_log":
            // 拦截 GM_log：直接打印到控制台（某些页面可能劫持 console.log）
            switch (data.params.length) {
              case 1:
                console.log(data.params[0]);
                break;
              case 2:
                console.log("[" + data.params[1] + "]", data.params[0]);
                break;
              case 3:
                console.log("[" + data.params[1] + "]", data.params[0], data.params[2]);
                break;
            }
            break;
        }
        return false;
      }
    );
  }

  private forwardValue(action: string, data: ValueUpdateDataEncoded | ValueSnapshot) {
    // 按脚本运行在哪一侧转发；pageLoad 返回前还不知道，两侧都转发
    const activeOn =
      this.activeStorageNames === null ? PageOrContent.PAGE_AND_CONTENT : this.activeStorageNames.get(data.storageName);
    if (!activeOn) return;
    this.broadcastToPage(action, data, activeOn).catch((e) => {
      LoggerCore.logger().error("forward value failed", { action, storageName: data.storageName }, LoggerUtil.E(e));
    });
  }

  pageLoad() {
    const client = new RuntimeClient(this.senderToExt);
    // bfcache 还原不会重新执行 content script，pageLoad 因此只发生一次；但页面里的脚本仍在运行，需要补一次上报：
    // 顶层 frame 让 Popup 不误判本页没有脚本在跑；运行着脚本的每个 frame 都带上 storageName 与脚本，
    // 重新登记值更新投递（离开本页时已被新页面的 pageLoad 清掉），并让 SW 补发 bfcache 期间错过的值
    const isTop = window.top === window;
    window.addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      const storageNames = this.activeStorageNames ? [...this.activeStorageNames.keys()] : [];
      if (isTop || storageNames.length) client.pageShow(storageNames, this.activeUuids);
    });
    // 向service_worker请求脚本列表及环境信息
    client.pageLoad().then((o) => {
      if (!o.ok) return;
      const { injectScriptList, contentScriptList, envInfo } = o;
      this.activeUuids = [...injectScriptList, ...contentScriptList].map((script) => script.uuid);
      const pairs = {} as Record<string, PageOrContent>;
      for (const script of injectScriptList) {
        pairs[getStorageName(script)] |= PageOrContent.PAGE;
      }
      for (const script of contentScriptList) {
        pairs[getStorageName(script)] |= PageOrContent.CONTENT;
      }
      this.activeStorageNames = new Map(Object.entries(pairs));

      const contentClient = new Client(this.senderToContent, "content");
      // 未预注册脚本的注入代码交给 content 环境注入：本环境是 ISOLATED world，插入的 <script> 会被页面 CSP 拦下
      const pageCodes: string[] = [];
      const contentCodes: string[] = [];
      for (const [list, codes] of [
        [injectScriptList, pageCodes],
        [contentScriptList, contentCodes],
      ] as const) {
        for (const script of list) {
          if (!script.code) continue;
          codes.push(script.code);
          script.code = "";
        }
      }
      if (pageCodes.length || contentCodes.length) {
        contentClient.do("loadScriptCode", { pageCodes, contentCodes });
      }

      // 向页面 发送脚本列表及环境信息
      if (contentScriptList.length) {
        // 根据@inject-into content过滤脚本
        contentClient.do("pageLoad", { scripts: contentScriptList, envInfo });
      }

      if (injectScriptList.length) {
        const injectClient = new Client(this.senderToInject, "inject");
        // 根据@inject-into content过滤脚本
        injectClient.do("pageLoad", { scripts: injectScriptList, envInfo });
      }
    });
  }
}
