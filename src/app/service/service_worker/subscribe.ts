import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import { ScriptDAO, type Script } from "@App/app/repo/scripts";
import type { SCMetadata, Subscribe, SubscribeScript } from "@App/app/repo/subscribe";
import { SubscribeDAO, SubscribeStatusType } from "@App/app/repo/subscribe";
import { type IMessageQueue } from "@Packages/message/message_queue";
import { type Group } from "@Packages/message/server";
import { type ScriptService } from "./script";
import { createTempCodeEntry, type InstallSource } from "@App/pkg/utils/scriptInstall";
import { type TInstallSubscribe } from "../queue";
import { checkSilenceUpdate } from "@App/pkg/utils/utils";
import { ltever } from "@App/pkg/utils/semver";
import { fetchScriptBody, parseMetadata, prepareSubscribeByCode } from "@App/pkg/utils/script";
import { uuidv4 } from "@App/pkg/utils/uuid";
import i18n, { i18nName } from "@App/locales/locales";
import { InfoNotification } from "./utils";
import { TempStorageDAO, TempStorageItemType } from "@App/app/repo/tempStorage";

// updated：已静默更新；confirm：@connect 新增了域，已打开安装页等待用户确认；false：无更新或检查失败
export type SubscribeCheckUpdateResult = "updated" | "confirm" | false;

export class SubscribeService {
  logger: Logger;
  subscribeDAO = new SubscribeDAO();
  scriptDAO = new ScriptDAO();
  // Same-subscription sync writes full snapshots after async script work, so serialize all record mutations by URL.
  private readonly subscribeOperations = new Map<string, Promise<void>>();

  constructor(
    private group: Group,
    private mq: IMessageQueue,
    private scriptService: ScriptService
  ) {
    this.logger = LoggerCore.logger().with({ service: "subscribe" });
  }

  private withSubscribeOperation<T>(url: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.subscribeOperations.get(url) ?? Promise.resolve();
    const result = previous.then(operation);
    const current = result.then(
      () => undefined,
      () => undefined
    );
    this.subscribeOperations.set(url, current);
    void current.then(() => {
      if (this.subscribeOperations.get(url) === current) this.subscribeOperations.delete(url);
    });
    return result;
  }

  install(param: { subscribe: Subscribe }) {
    return this.withSubscribeOperation(param.subscribe.url, () => this.installSubscribe(param));
  }

  private async installSubscribe(param: { subscribe: Subscribe }) {
    // 1）由安装页呼叫，进行 user.sub.js 的安装
    // 2）静默更新启动状态下，Subscribe 列表自动更新
    const logger = this.logger.with({
      subscribeUrl: param.subscribe.url,
      name: param.subscribe.name,
    });
    try {
      await this.subscribeDAO.save(param.subscribe); // 所谓的安装，仅储存脚本资源。
      logger.info("upsert subscribe success");
      // 广播后才会根据 subscribe.scripts 的 url 取得/更新脚本
      // 注：installSubscribe 的广播是自己和自己对话。（不等待回应）
      this.mq.publish<TInstallSubscribe>("installSubscribe", {
        subscribe: param.subscribe,
      });
      return param.subscribe.url;
    } catch (e) {
      logger.error("upsert subscribe error", Logger.E(e));
      throw e;
    }
  }

  delete(param: { url: string }) {
    return this.withSubscribeOperation(param.url, () => this.deleteSubscribe(param));
  }

  private async deleteSubscribe(param: { url: string }) {
    const url = param.url;
    const logger = this.logger.with({
      subscribeUrl: url,
    });
    const subscribe = await this.subscribeDAO.get(url);
    if (!subscribe) {
      logger.warn("subscribe not found");
      return false;
    }
    try {
      await Promise.all([
        // 删除相关脚本
        this.scriptDAO
          .find((_, value) => {
            return value.subscribeUrl === url;
          })
          .then((scripts) =>
            Promise.all(
              scripts.map((script) => {
                return this.scriptService.deleteScript(script.uuid, "subscribe");
              })
            )
          ),
        // 删除订阅
        this.subscribeDAO.delete(url),
      ]);
      logger.info("delete subscribe success");
      return true;
    } catch (e) {
      logger.error("uninstall subscribe error", Logger.E(e));
      throw e;
    }
  }

  // 更新订阅的脚本（ installSubscribe ）
  // 已订阅的脚本则根据 Script脚本 本身的更新逻辑更新，与 Subscribe脚本 的更新无关
  upsertScript(url: string) {
    return this.withSubscribeOperation(url, () => this.upsertSubscribeScripts(url));
  }

  private async upsertSubscribeScripts(url: string) {
    const subscribe = await this.subscribeDAO.get(url);
    if (!subscribe || !subscribe.metadata.usersubscribe) return; // 有效的 Subscribe 必定有 usersubscribe
    const logger = this.logger.with({
      url: subscribe.url,
      name: subscribe.name,
    });
    // 对比脚本是否有变化
    const addedScripts: string[] = [];
    const removedScripts: SubscribeScript[] = [];
    const metaScriptUrlSet = new Set(subscribe.metadata.scripturl || []); // 订阅列表
    const subscribeScripts = new Set(Object.keys(subscribe.scripts)); // 已关联 uuid 的列表
    // 注：首次安装时， subscribeScripts 是空的。
    for (const url of metaScriptUrlSet) {
      // 不存在于已安装的脚本中, 则添加
      if (!subscribeScripts.has(url)) {
        addedScripts.push(url);
      }
    }
    for (const url of subscribeScripts) {
      // 不存在于订阅的脚本中, 则删除
      if (!metaScriptUrlSet.has(url)) {
        removedScripts.push(subscribe.scripts[url]);
      }
    }

    // 一次性取出所有已安装脚本，建立 URL → Script 的索引，避免每个 addedScript 都全表扫描
    const allScripts = await this.scriptDAO.find();
    const scriptByUrl = new Map<string, Script>();
    for (const script of allScripts) {
      if (script.downloadUrl) scriptByUrl.set(script.downloadUrl, script);
      if (script.origin) scriptByUrl.set(script.origin, script);
    }

    const addedScriptNames: string[] = [];
    const removedScriptNames: string[] = [];
    const promises: Promise<void>[] = [];
    // 添加脚本: 根据 订阅列表 的 Script脚本URLs 进行安装
    addedScripts.forEach((url) => {
      promises.push(
        (async () => {
          const existingScript = scriptByUrl.get(url);
          if (existingScript) {
            // 仅关联至 已安装脚本的 uuid
            // 注：1）已安装的脚本可能是用户用直接下载方式安装
            //     2）已安装的脚本可能是用户用其他 Subscribe 安装
            //     这里的 existingScript 的 subscribeUrl 值不一定是这个 Subscribe 的 url
            subscribe.scripts[url] = {
              url,
              uuid: existingScript.uuid,
            };
          } else {
            // 安装Script脚本 ( script.subscribeUrl 会指定为这个 Subscribe. 当移除 Subscribe 时会一并移除 )
            const script = await this.scriptService.installByUrl(url, "subscribe", subscribe.url);
            const name = i18nName(script);
            // 把Script脚本关联至Subscribe
            subscribe.scripts[url] = {
              url,
              uuid: script.uuid,
            };
            addedScriptNames.push(name);
          }
        })().catch((e) => {
          logger.error("install script failed", Logger.E(e));
        })
      );
    });
    // 删除脚本: 根据 subscribeScripts 的 Script脚本UUIDs 进行反安装
    removedScripts.forEach((item) => {
      // 通过uuid查询脚本id
      promises.push(
        (async () => {
          // 以 uuid 找出已安装的Script脚本资讯
          const script = await this.scriptDAO.get(item.uuid);
          const url = item.url;
          // 无论是否删除脚本，都需要清理 subscribe.scripts 中的关联
          delete subscribe.scripts[url];
          if (script) {
            const name = i18nName(script);
            // 如果不是以此 Subscribe 安装的话则略过删除（例如其他 Subscribe、直接安装、本地安装等）
            if (script.subscribeUrl === subscribe.url) {
              await this.scriptService.deleteScript(script.uuid, "subscribe");
              removedScriptNames.push(name);
            } else {
              logger.warn("Subscribe Update: skip deletion", {
                scriptUUID: script.uuid,
                scriptUrl: url,
                scriptName: name,
              });
            }
          }
        })().catch((e) => {
          logger.error("delete script failed", Logger.E(e));
        })
      );
    });

    await Promise.allSettled(promises);

    // 把 subscribe.scripts 的新资讯储存到 subscribeDAO
    const saved = await this.subscribeDAO.update(subscribe.url, subscribe);
    // 脚本关联到此才是最终结果，订阅列表页据此刷新；installSubscribe 早于脚本同步，不能用于刷新
    if (saved) {
      this.mq.publish<TInstallSubscribe>("upsertSubscribe", { subscribe: saved });
    }

    InfoNotification(
      i18n.t("settings:notification.subscribe_update", { subscribeName: subscribe.name }),
      i18n.t("settings:notification.subscribe_update_desc", {
        newScripts: addedScriptNames.join(","),
        deletedScripts: removedScriptNames.join(","),
      })
    );

    logger.info("subscribe list update", {
      installed: addedScriptNames,
      deleted: removedScriptNames,
    });

    return true;
  }

  async _checkUpdateAvailable(
    subscribe: {
      url: string;
      name: string;
      checkUpdateUrl?: string;
      metadata: Partial<Record<string, any>>;
    },
    delayFn?: () => Promise<any>
  ): Promise<false | { updateAvailable: true; code: string; metadata: SCMetadata }> {
    const { url, name } = subscribe;
    const logger = this.logger.with({
      url,
      name,
    });
    let code: string;
    try {
      if (delayFn) await delayFn();
      code = await fetchScriptBody(url); // user.sub.js 的 代码
    } catch (e) {
      logger.error("check update failed", { ...Logger.E(e), subscribe_url: url });
      throw e;
    }
    const metadata = parseMetadata(code); // user.sub.js 的 metadata = 代码内容分析; metadata.usersubscribe 是 空阵列
    if (!metadata || !metadata.usersubscribe) {
      logger.error("parse metadata failed");
      throw new Error("parse metadata failed");
    }
    const newVersion = metadata.version?.[0] || "0.0";
    const oldVersion = subscribe.metadata.version?.[0] || "0.0";
    // 对比版本大小
    if (ltever(newVersion, oldVersion)) {
      return false;
    }
    return { updateAvailable: true, code, metadata };
  }

  // 检查更新
  /**
   * @param url Subscribe脚本 的 url
   * @param source 系统自动检查: "system"; subscribeClient.checkUpdate(subscribe.url) 的时候: "user"
   * @returns
   */
  async checkUpdate(url: string, source: InstallSource): Promise<SubscribeCheckUpdateResult> {
    const outcome = await this.withSubscribeOperation(url, () => this.checkUpdateSubscribeOutcome(url, source));
    return outcome === "updated" || outcome === "confirm" ? outcome : false;
  }

  private async checkUpdateSubscribeOutcome(
    url: string,
    source: InstallSource
  ): Promise<"updated" | "confirm" | "noUpdate" | "failed"> {
    const subscribe = await this.subscribeDAO.get(url);
    if (!subscribe) {
      return "noUpdate";
    }
    // 先写入更新触发时间
    await this.subscribeDAO.update(url, { checktime: Date.now() });
    const logger = this.logger.with({
      url: subscribe.url,
      name: subscribe.name,
    });
    let res: Awaited<ReturnType<SubscribeService["_checkUpdateAvailable"]>>;
    try {
      res = await this._checkUpdateAvailable(subscribe);
    } catch {
      // 失败已在 _checkUpdateAvailable 记录日志
      return "failed";
    }
    if (res) {
      const { code, metadata } = res;
      const { url } = subscribe;
      const uuid = uuidv4();
      try {
        // 进行更新
        if (true === (await this.trySilenceUpdate(code, url))) {
          return "updated";
        } else {
          const si = await createTempCodeEntry(false, uuid, code, url, source, metadata, {});
          await new TempStorageDAO().save({
            key: uuid,
            value: si,
            savedAt: Date.now(),
            type: TempStorageItemType.tempCode,
          });
          await chrome.tabs.create({
            url: `/src/install.html?uuid=${uuid}`,
          });
        }
        return "confirm";
      } catch (e) {
        logger.error("check update failed", { ...Logger.E(e), subscribe_url: url });
        return "failed";
      }
    }
    return "noUpdate";
  }

  // 订阅始终尝试静默更新，不受「非重要变更静默更新脚本」开关控制
  // 仅当订阅的 @connect 新增了域，或 @scriptURL 从有到无时才需要用户确认
  async trySilenceUpdate(code: string, url: string) {
    const logger = this.logger.with({
      url,
    });
    let newSubscribe: Awaited<ReturnType<typeof prepareSubscribeByCode>>;
    try {
      newSubscribe = await prepareSubscribeByCode(code, url);
    } catch (e) {
      logger.error("prepare script failed", Logger.E(e));
      return;
    }
    const oldMetadata = newSubscribe.oldSubscribe!.metadata;
    const newMetadata = newSubscribe.subscribe.metadata;
    // 缺少 @scriptURL 会被当成空订阅并删除其安装的全部脚本，无法区分作者清空与地址返回了残缺内容
    const scriptsCleared = !!oldMetadata.scripturl?.length && !newMetadata.scripturl?.length;
    if (!scriptsCleared && checkSilenceUpdate(oldMetadata, newMetadata)) {
      logger.info("silence update subscribe");
      await this.installSubscribe({
        subscribe: newSubscribe.subscribe,
      });
      return true;
    }
  }

  async checkSubscribeUpdate(checkCycle: number, checkDisable: boolean) {
    const allSubscribes = await this.subscribeDAO.find();
    if (allSubscribes.length === 0) {
      return;
    }
    const now = Date.now();
    const checkSubscribes = allSubscribes.filter((subscribe) => {
      if (subscribe.checktime + checkCycle * 1000 >= now) {
        return false;
      }
      if (!checkDisable && subscribe.status === SubscribeStatusType.disable) {
        // 旧代码一直写反了这个 enable disable
        return false;
      }
      return true;
    });

    this.logger.info("check subscribe updates start", {
      checkType: "system",
      total: checkSubscribes.length,
      subscribes: checkSubscribes.map((subscribe) => subscribe.name),
    });

    if (checkSubscribes.length === 0) {
      this.logger.info("check subscribe updates finished", {
        checkType: "system",
        total: 0,
        found: 0,
        failed: 0,
        noUpdate: 0,
      });
      return;
    }

    const foundSubscribes: string[] = [];
    const failedSubscribes: string[] = [];
    let noUpdate = 0;

    await Promise.allSettled(
      checkSubscribes.map(async (subscribe) => {
        try {
          const outcome = await this.withSubscribeOperation(subscribe.url, () =>
            this.checkUpdateSubscribeOutcome(subscribe.url, "system")
          );
          if (outcome === "updated" || outcome === "confirm") {
            foundSubscribes.push(subscribe.name);
          } else if (outcome === "failed") {
            failedSubscribes.push(subscribe.name);
          } else {
            noUpdate++;
          }
        } catch {
          failedSubscribes.push(subscribe.name);
        }
      })
    );

    this.logger.info("check subscribe updates finished", {
      checkType: "system",
      total: checkSubscribes.length,
      found: foundSubscribes.length,
      failed: failedSubscribes.length,
      noUpdate,
      ...(foundSubscribes.length > 0 ? { foundSubscribes } : {}),
      ...(failedSubscribes.length > 0 ? { failedSubscribes } : {}),
    });
  }

  requestCheckUpdate({ url }: { url: string }) {
    return this.checkUpdate(url, "user");
  }

  // options 页读取全部订阅，直接从 serviceWorker 内存（DAO 缓存）取出，避免页面侧重复读取存储
  getAllSubscribe(): Promise<Subscribe[]> {
    return this.subscribeDAO.find();
  }

  enable(param: { url: string; enable: boolean }) {
    return this.withSubscribeOperation(param.url, () => this.enableSubscribe(param));
  }

  private async enableSubscribe(param: { url: string; enable: boolean }) {
    const logger = this.logger.with({
      url: param.url,
    });
    try {
      await this.subscribeDAO.update(param.url, {
        status: param.enable ? SubscribeStatusType.enable : SubscribeStatusType.disable,
      });
      logger.info("enable subscribe success");
      return true;
    } catch (e) {
      logger.error("enable subscribe error", Logger.E(e));
      throw e;
    }
  }

  init() {
    this.group.on("getAllSubscribe", this.getAllSubscribe.bind(this));
    this.group.on("install", this.install.bind(this));
    this.group.on("delete", this.delete.bind(this));
    this.group.on("checkUpdate", this.requestCheckUpdate.bind(this));
    this.group.on("enable", this.enable.bind(this));

    this.mq.subscribe<TInstallSubscribe>("installSubscribe", (message) => {
      this.upsertScript(message.subscribe.url);
    });

    chrome.alarms.clear("checkSubscribeUpdate");
  }
}
