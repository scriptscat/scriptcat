import { DocumentationSite } from "@App/app/const";
import type { ScriptDAO } from "@App/app/repo/scripts";
import type { SystemConfig } from "@App/pkg/config/config";
import { summarizeScriptSites } from "@App/pkg/utils/script_sites";
import { i18nName, localePath } from "@App/locales/locales";
import type { Group, IGetSender } from "@Packages/message/server";

const INFO_TTL_MS = 5 * 60_000;
const PAGE_HOST = new URL(DocumentationSite).hostname;

/**
 * 安装新脚本成功后，安装页会被换成文档站的安装完成页（同一个标签页）。
 * 刚装的脚本信息不能放进页面地址：文档站的统计会上报完整地址，所以由页面通过 window.external.Scriptcat
 * 向扩展读取，这里按标签页暂存。
 */
export class InstallCompleteService {
  private pending = new Map<number, { info: App.InstallCompleteInfo; time: number }>();

  constructor(
    private group: Group,
    private systemConfig: SystemConfig,
    private scriptDAO: ScriptDAO
  ) {}

  /** 安装页调用：返回要跳转的安装完成页地址；用户关闭了该页面时返回 undefined */
  async prepare(uuid: string, sender: IGetSender): Promise<string | undefined> {
    const { tabId } = sender.getExtMessageSender();
    if (tabId < 0 || !(await this.systemConfig.getInstallCompletePage())) return undefined;
    const script = await this.scriptDAO.get(uuid);
    if (!script) return undefined;
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (now - entry.time > INFO_TTL_MS) this.pending.delete(id);
    }
    this.pending.set(tabId, {
      info: {
        name: i18nName(script),
        version: script.metadata.version?.[0] || "",
        ...summarizeScriptSites(script.metadata),
      },
      time: now,
    });
    return `${DocumentationSite}${localePath}/install-complete/`;
  }

  /** 文档站页面调用：读取后即删除，页面自行缓存以应对刷新 */
  getInfo(_: unknown, sender: IGetSender): App.InstallCompleteInfo | undefined {
    if (!this.isFromPage(sender)) return undefined;
    const { tabId } = sender.getExtMessageSender();
    const entry = this.pending.get(tabId);
    this.pending.delete(tabId);
    if (!entry || Date.now() - entry.time > INFO_TTL_MS) return undefined;
    return entry.info;
  }

  async getEnabled(_: unknown, sender: IGetSender): Promise<boolean> {
    this.assertFromPage(sender);
    return this.systemConfig.getInstallCompletePage();
  }

  async setEnabled(enabled: boolean, sender: IGetSender): Promise<void> {
    this.assertFromPage(sender);
    this.systemConfig.setInstallCompletePage(enabled === true);
  }

  // 消息经 content script 转发，sender 由浏览器填写，页面无法伪造；子框架排除在外，防止文档站被别的网站嵌入后调用
  private isFromPage(sender: IGetSender) {
    const url = sender.getSender()?.url;
    if (!url || sender.getExtMessageSender().frameId !== 0) return false;
    return new URL(url).hostname === PAGE_HOST;
  }

  private assertFromPage(sender: IGetSender) {
    if (!this.isFromPage(sender))
      throw new Error("install complete page api is only available to the documentation site");
  }

  init() {
    this.group.on("prepare", this.prepare.bind(this));
    this.group.on("getInfo", this.getInfo.bind(this));
    this.group.on("getEnabled", this.getEnabled.bind(this));
    this.group.on("setEnabled", this.setEnabled.bind(this));
  }
}
