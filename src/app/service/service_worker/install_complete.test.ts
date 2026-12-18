import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { initTestEnv } from "@Tests/utils";
import { MessageQueue } from "@Packages/message/message_queue";
import { SenderRuntime } from "@Packages/message/server";
import type { Group } from "@Packages/message/server";
import { SystemConfig } from "@App/pkg/config/config";
import { ScriptDAO, SCRIPT_TYPE_NORMAL, SCRIPT_STATUS_ENABLE, SCRIPT_RUN_STATUS_COMPLETE } from "@App/app/repo/scripts";
import type { Script } from "@App/app/repo/scripts";
import { InstallCompleteService } from "./install_complete";

initTestEnv();

const PAGE_URL = "https://docs.scriptcat.org/install-complete/";

const installPage = (tabId: number) =>
  new SenderRuntime({ url: chrome.runtime.getURL("src/install.html?uuid=u1"), tab: { id: tabId } as chrome.tabs.Tab });

const contentScript = (tabId: number, url = PAGE_URL, frameId = 0) =>
  new SenderRuntime({ url, frameId, tab: { id: tabId } as chrome.tabs.Tab });

const script: Script = {
  uuid: "s1",
  name: "视频自动网页全屏",
  namespace: "ns",
  type: SCRIPT_TYPE_NORMAL,
  status: SCRIPT_STATUS_ENABLE,
  sort: 0,
  runStatus: SCRIPT_RUN_STATUS_COMPLETE,
  createtime: 0,
  checktime: 0,
  metadata: { version: ["3.11.9"], match: ["*://*.bilibili.com/video/*"] },
};

describe("InstallCompleteService 安装完成页", () => {
  let systemConfig: SystemConfig;
  let service: InstallCompleteService;

  beforeEach(async () => {
    await chrome.storage.sync.clear();
    await chrome.storage.local.clear();
    systemConfig = new SystemConfig(new MessageQueue());
    const scriptDAO = new ScriptDAO();
    await scriptDAO.save(script);
    service = new InstallCompleteService({} as Group, systemConfig, scriptDAO);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("安装页装完新脚本后", () => {
    it("默认开启：返回文档站安装完成页地址", async () => {
      expect(await service.prepare("s1", installPage(7))).toBe(PAGE_URL);
    });

    it("用户关闭后不再返回地址，安装页照常离开", async () => {
      systemConfig.setInstallCompletePage(false);
      expect(await service.prepare("s1", installPage(7))).toBeUndefined();
    });

    it("脚本不存在或不在标签页中时不返回地址", async () => {
      expect(await service.prepare("missing", installPage(7))).toBeUndefined();
      expect(await service.prepare("s1", new SenderRuntime({ url: "chrome-extension://x/" }))).toBeUndefined();
    });
  });

  describe("文档站页面读取刚安装的脚本信息", () => {
    it("同一标签页的文档站顶层页面可以读到脚本名、版本和运行网站", async () => {
      await service.prepare("s1", installPage(7));
      expect(service.getInfo(undefined, contentScript(7))).toEqual({
        name: "视频自动网页全屏",
        version: "3.11.9",
        allSites: false,
        hosts: ["bilibili.com"],
      });
    });

    it("只能读取一次，刷新后不再返回", async () => {
      await service.prepare("s1", installPage(7));
      service.getInfo(undefined, contentScript(7));
      expect(service.getInfo(undefined, contentScript(7))).toBeUndefined();
    });

    it("其他标签页、其他网站、子框架都读不到", async () => {
      await service.prepare("s1", installPage(7));
      expect(service.getInfo(undefined, contentScript(8))).toBeUndefined();
      expect(service.getInfo(undefined, contentScript(7, "https://greasyfork.org/"))).toBeUndefined();
      expect(
        service.getInfo(undefined, contentScript(7, "https://evil.docs.scriptcat.org.example.com/"))
      ).toBeUndefined();
      expect(service.getInfo(undefined, contentScript(7, PAGE_URL, 2))).toBeUndefined();
      expect(service.getInfo(undefined, contentScript(7))).toBeDefined();
    });

    it("超过 5 分钟没被读取的信息作废", async () => {
      vi.useFakeTimers({ now: 0, toFake: ["Date"] });
      await service.prepare("s1", installPage(7));
      vi.setSystemTime(5 * 60_000 + 1);
      expect(service.getInfo(undefined, contentScript(7))).toBeUndefined();
    });
  });

  describe("文档站页面上的开关与扩展设置同步", () => {
    it("文档站页面可以读取和修改设置", async () => {
      expect(await service.getEnabled(undefined, contentScript(7))).toBe(true);
      await service.setEnabled(false, contentScript(7));
      expect(await systemConfig.getInstallCompletePage()).toBe(false);
      expect(await service.getEnabled(undefined, contentScript(7))).toBe(false);
    });

    it("其他网站和子框架不能读取或修改设置", async () => {
      await expect(service.setEnabled(false, contentScript(7, "https://greasyfork.org/"))).rejects.toThrow();
      await expect(service.setEnabled(false, contentScript(7, PAGE_URL, 2))).rejects.toThrow();
      await expect(service.getEnabled(undefined, contentScript(7, "https://greasyfork.org/"))).rejects.toThrow();
      expect(await systemConfig.getInstallCompletePage()).toBe(true);
    });
  });
});
