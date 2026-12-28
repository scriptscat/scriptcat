import { describe, it, expect, afterEach, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import { createExternalApi } from "./external";
import { exposeExternal } from "./page/expose_external";

type PageExternal = {
  Scriptcat?: App.ExternalScriptCat & Partial<App.ExternalScriptCatInstallComplete>;
  Tampermonkey?: Partial<App.ExternalScriptCatInstallComplete>;
};

const originalUrl = window.location.href;
const setPageUrl = (url: string) =>
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);

const loadOn = (url: string) => {
  setPageUrl(url);
  Reflect.deleteProperty(window, "external");
  const sendMessage = vi.fn(async ({ action }: { action: string }) => ({
    data: action === "scripting/installComplete/getEnabled" ? true : undefined,
  }));
  const api = createExternalApi({ sendMessage } as unknown as Message);
  if (api) exposeExternal(api);
  return { external: window.external as unknown as PageExternal, sendMessage };
};

describe("window.external 安装完成页接口", () => {
  afterEach(() => {
    setPageUrl(originalUrl);
    Reflect.deleteProperty(window, "external");
  });

  it("文档站上暴露安装完成页接口，并经 content 转发给扩展", async () => {
    const { external, sendMessage } = loadOn("https://docs.scriptcat.org/install-complete/");

    expect(await external.Scriptcat!.getInstallCompletePage!()).toBe(true);
    await external.Scriptcat!.setInstallCompletePage!(false);
    await external.Scriptcat!.getInstallCompleteInfo!();

    expect(sendMessage.mock.calls.map(([m]) => m)).toEqual([
      { action: "scripting/installComplete/getEnabled", data: undefined },
      { action: "scripting/installComplete/setEnabled", data: false },
      { action: "scripting/installComplete/getInfo", data: undefined },
    ]);
  });

  it.each(["https://greasyfork.org/", "https://scriptcat.org/", "https://bbs.tampermonkey.net.cn/"])(
    "其他白名单网站 %s 只有 isInstalled，没有安装完成页接口",
    (url) => {
      const { external } = loadOn(url);
      expect(typeof external.Scriptcat?.isInstalled).toBe("function");
      expect(external.Scriptcat?.getInstallCompleteInfo).toBeUndefined();
    }
  );

  it("文档站上 Tampermonkey 兼容别名不带安装完成页接口", () => {
    const { external } = loadOn("https://docs.scriptcat.org/install-complete/");
    expect(external.Tampermonkey?.getInstallCompleteInfo).toBeUndefined();
  });
});
