import { DocumentationSite, ExternalWhitelist } from "@App/app/const";
import { sendMessage } from "@Packages/message/client";
import type { Message } from "@Packages/message/types";

// ================================
// 对外接口：external 注入
// ================================

// 判断当前 hostname 是否命中白名单（含子域名）
export const isExternalWhitelisted = (hostname: string) => {
  return ExternalWhitelist.some(
    (t) => hostname.endsWith(t) && (hostname.length === t.length || hostname.endsWith(`.${t}`))
  );
};

// 生成暴露给页面的 Scriptcat 外部接口
const createScriptcatExpose = (msg: Message) => {
  const scriptExpose: App.ExternalScriptCat = {
    isInstalled(name: string, namespace: string, callback: (res: App.IsInstalledResponse | undefined) => unknown) {
      sendMessage<App.IsInstalledResponse>(msg, "scripting/script/isInstalled", { name, namespace }).then(callback);
    },
  };
  return scriptExpose;
};

// 安装完成页在文档站上，只有它需要读取刚安装的脚本和修改该页面的开关
const createInstallCompleteExpose = (msg: Message): App.ExternalScriptCatInstallComplete => ({
  getInstallCompleteInfo: () => sendMessage<App.InstallCompleteInfo>(msg, "scripting/installComplete/getInfo"),
  getInstallCompletePage: () =>
    sendMessage<boolean>(msg, "scripting/installComplete/getEnabled").then((enabled) => enabled === true),
  setInstallCompletePage: (enabled: boolean) =>
    sendMessage<void>(msg, "scripting/installComplete/setEnabled", enabled).then(() => undefined),
});

/** 当前网站可用的外部接口；不在白名单内的网站没有 */
export const createExternalApi = (msg: Message): App.ExternalScriptCat | undefined => {
  const { hostname } = window.location;
  if (!isExternalWhitelisted(hostname)) return undefined;
  const isDocumentationSite = hostname === new URL(DocumentationSite).hostname;
  return { ...createScriptcatExpose(msg), ...(isDocumentationSite ? createInstallCompleteExpose(msg) : {}) };
};
