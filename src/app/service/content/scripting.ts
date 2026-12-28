import { Client, sendMessage } from "@Packages/message/client";
import type { BridgeKeys } from "@Packages/message/bridge_key";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { forwardMessage, type IGetSender, Server } from "@Packages/message/server";
import type { MessageSend } from "@Packages/message/types";
import { ScriptEnvTag } from "@Packages/message/consts";
import { RuntimeClient } from "../service_worker/client";
import { getStorageName, makeBlobURL } from "@App/pkg/utils/utils";
import type { Logger as LogRecord } from "@App/app/repo/logger";
import Logger from "@App/app/logger/logger";
import LoggerCore from "@App/app/logger/core";
import type { TClientPageLoadInfo, TScriptInfo } from "@App/app/repo/scripts";
import type { ValueSnapshot, ValueUpdateDataEncoded } from "./types";
import type { EmitEventRequest } from "../service_worker/types";

const PageOrContent = {
  PAGE: 1,
  CONTENT: 2,
  PAGE_AND_CONTENT: 3,
} as const;

type PageOrContent = ValueOf<typeof PageOrContent>;

type GmApiRequest = { api: string; params: any; uuid: string };

// scripting页的处理
export default class ScriptingRuntime {
  private activeStorageNames = new Map<string, PageOrContent>();
  // service_worker 为本文档下发的脚本 uuid，按运行环境区分；名单到达前为 null
  private deliveredScripts: Record<ScriptEnvTag, Set<string>> | null = null;
  // 名单到达前收到的 GM 请求
  private pendingTasks: (() => void)[] = [];
  // 名单交给页面前收到的值更新；页面收到名单后才认识脚本，更早投递会被丢弃。交付后为 null
  private pendingValues: (() => void)[] | null = [];
  // 与各页面环境通信的接口；取得密钥前为 null，此时本文档还没有运行中的脚本
  private page: Record<ScriptEnvTag, CustomEventMessage> | null = null;

  constructor(
    // 监听来自service_worker的消息
    private readonly extServer: Server,
    // 发送给扩展service_worker的通信接口
    private readonly senderToExt: MessageSend
  ) {}

  // 发送消息给 content 和 inject 中有目标脚本的环境
  private async sendToPage(action: string, data: any, activeOn: PageOrContent): Promise<undefined> {
    if (!this.page) return;
    await Promise.all([
      activeOn & PageOrContent.CONTENT && sendMessage(this.page[ScriptEnvTag.content], "content/" + action, data),
      activeOn & PageOrContent.PAGE && sendMessage(this.page[ScriptEnvTag.inject], "inject/" + action, data),
    ]);
  }

  init() {
    this.extServer.on("runtime/emitEvent", (data: EmitEventRequest) => {
      const inContent = this.deliveredScripts?.[ScriptEnvTag.content].has(data.uuid);
      return this.sendToPage("runtime/emitEvent", data, inContent ? PageOrContent.CONTENT : PageOrContent.PAGE);
    });

    // SW 有值更新要推时向本 document 打开的 Port，之后的每条消息带一个更新或一份值快照。
    // 断开（SW 被回收）时什么都不用做：下一次有更新，SW 会重新连过来
    this.extServer.on("runtime/valueUpdates", (_: undefined, sender: IGetSender) => {
      sender.getConnect()!.onMessage((msg) => this.forwardValue(msg.action!, msg.data));
    });
  }

  // 只转发到运行该 storageName 的环境
  private forwardValue(action: string, data: ValueUpdateDataEncoded | ValueSnapshot) {
    if (this.pendingValues) {
      this.pendingValues.push(() => this.forwardValue(action, data));
      return;
    }
    const activeOn = this.activeStorageNames.get(data.storageName);
    if (!activeOn) return;
    this.sendToPage(action, data, activeOn).catch((e) => {
      LoggerCore.logger().error("forward value failed", { action, storageName: data.storageName }, Logger.E(e));
    });
  }

  // 处理来自页面环境（content / inject）的请求
  private servePage(envTag: ScriptEnvTag, msg: CustomEventMessage) {
    const server = new Server("scripting", msg);
    server.on("logger", (data: LogRecord) => {
      LoggerCore.logger().log(data.level, data.message, data.label);
    });
    forwardMessage("serviceWorker", "script/isInstalled", server, this.senderToExt);
    forwardMessage("serviceWorker", "installComplete/getInfo", server, this.senderToExt);
    forwardMessage("serviceWorker", "installComplete/getEnabled", server, this.senderToExt);
    forwardMessage("serviceWorker", "installComplete/setEnabled", server, this.senderToExt);
    forwardMessage("serviceWorker", "runtime/gmApi", server, this.senderToExt, (data: GmApiRequest, sender) => {
      if (this.deliveredScripts) return this.handleGmApi(envTag, msg, data);
      let disconnected = false;
      sender.getConnect()?.onDisconnect(() => {
        disconnected = true;
      });
      return new Promise((resolve, reject) => {
        this.pendingTasks.push(() => {
          try {
            resolve(disconnected ? undefined : this.handleGmApi(envTag, msg, data));
          } catch (e) {
            reject(e);
          }
        });
      });
    });
  }

  // 返回 false 表示交由默认转发处理
  private handleGmApi(envTag: ScriptEnvTag, msg: CustomEventMessage, data: GmApiRequest) {
    if (!this.deliveredScripts?.[envTag].has(data.uuid)) {
      // 长连接只会把 Promise 的错误回复给请求方，因此不直接抛出
      return Promise.reject(new Error("script is not running in this context"));
    }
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
        const [url] = data.params;
        return new Promise((resolve) => {
          const xhr = new XMLHttpRequest();
          xhr.responseType = "document";
          xhr.open("GET", url);
          xhr.onloadend = function () {
            // 节点经请求来源的消息桥交还
            resolve(msg.sendRelatedTarget(this.response));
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

  // 记录名单并处理排队的任务
  private setDeliveredScripts(injectScriptList: TScriptInfo[], contentScriptList: TScriptInfo[]) {
    this.deliveredScripts = {
      [ScriptEnvTag.inject]: new Set(injectScriptList.map((script) => script.uuid)),
      [ScriptEnvTag.content]: new Set(contentScriptList.map((script) => script.uuid)),
    };
    const tasks = this.pendingTasks;
    this.pendingTasks = [];
    for (const task of tasks) task();
  }

  async pageLoad(bridgeKeys: Promise<BridgeKeys | undefined>) {
    const client = new RuntimeClient(this.senderToExt);
    // bfcache 还原不会重新执行 content script，pageLoad 因此只发生一次；但页面里的脚本仍在运行，需要补一次上报：
    // 顶层 frame 让 Popup 不误判本页没有脚本在跑；运行着脚本的每个 frame 都带上 storageName 与脚本，
    // 重新登记值更新投递（离开本页时已被新页面的 pageLoad 清掉），并让 SW 补发 bfcache 期间错过的值
    const isTop = window.top === window;
    window.addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      const storageNames = [...this.activeStorageNames.keys()];
      const uuids = this.deliveredScripts ? Object.values(this.deliveredScripts).flatMap((set) => [...set]) : [];
      if (isTop || storageNames.length) client.pageShow(storageNames, uuids);
    });
    // 名单请求不需要密钥，与读取密钥同时进行：脚本常依赖 load 等事件启动，推迟执行会使其错过
    const pageInfo = this.requestScripts(client);
    const keys = await bridgeKeys;
    if (!keys) throw new Error("bridge keys not found");
    const page = {
      [ScriptEnvTag.content]: new CustomEventMessage(keys.user, true, ScriptEnvTag.content),
      // 页面脚本的请求由 content.js 代为发出，MAIN 环境的密钥只用于它与 inject.js 之间
      [ScriptEnvTag.inject]: new CustomEventMessage(keys.user, true, ScriptEnvTag.inject),
    };
    this.page = page;
    this.servePage(ScriptEnvTag.content, page[ScriptEnvTag.content]);
    this.servePage(ScriptEnvTag.inject, page[ScriptEnvTag.inject]);
    await this.deliverScripts(page, await pageInfo);
  }

  // 向service_worker请求脚本列表及环境信息
  private async requestScripts(client: RuntimeClient): Promise<TClientPageLoadInfo> {
    try {
      return await client.pageLoad();
    } catch (e) {
      LoggerCore.logger(Logger.E(e)).error("page load failed");
      return { ok: false };
    }
  }

  private async deliverScripts(page: Record<ScriptEnvTag, CustomEventMessage>, info: TClientPageLoadInfo) {
    if (!info.ok) {
      this.setDeliveredScripts([], []);
      this.pendingValues = null;
      return;
    }
    const { injectScriptList, contentScriptList, envInfo } = info;
    const pairs = {} as Record<string, PageOrContent>;
    for (const script of injectScriptList) {
      pairs[getStorageName(script)] |= PageOrContent.PAGE;
    }
    for (const script of contentScriptList) {
      pairs[getStorageName(script)] |= PageOrContent.CONTENT;
    }
    this.activeStorageNames = new Map(Object.entries(pairs));

    this.setDeliveredScripts(injectScriptList, contentScriptList);
    // 排队的请求在下一个微任务才转发；脚本收到名单后会同步发出新请求，须让排队的先走
    await Promise.resolve();

    const contentClient = new Client(page[ScriptEnvTag.content], "content");
    // 未预注册脚本的注入代码交给 content 环境注入：本环境是 ISOLATED world，插入的 <script> 会被页面 CSP 拦下
    const takeCodes = (scripts: TScriptInfo[]) => {
      const codes = scripts.map((script) => script.code).filter(Boolean);
      for (const script of scripts) script.code = "";
      return codes;
    };
    const pageCodes = takeCodes(injectScriptList);
    const contentCodes = takeCodes(contentScriptList);
    if (pageCodes.length || contentCodes.length) {
      contentClient.do("loadScriptCode", { pageCodes, contentCodes });
    }

    // 向页面 发送脚本列表及环境信息
    if (contentScriptList.length) {
      // 根据@inject-into content过滤脚本
      contentClient.do("pageLoad", { scripts: contentScriptList, envInfo });
    }

    if (injectScriptList.length) {
      const injectClient = new Client(page[ScriptEnvTag.inject], "inject");
      // 根据@inject-into content过滤脚本
      injectClient.do("pageLoad", { scripts: injectScriptList, envInfo });
    }

    const values = this.pendingValues ?? [];
    this.pendingValues = null;
    for (const forward of values) forward();
  }
}
