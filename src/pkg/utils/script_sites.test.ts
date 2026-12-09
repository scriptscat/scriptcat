import { describe, it, expect } from "vitest";
import { summarizeScriptSites } from "./script_sites";

describe("summarizeScriptSites 从 @match/@include 归纳脚本运行的网站", () => {
  it("提取主机名：去掉协议、路径、端口、子域通配和 www，并去重", () => {
    expect(
      summarizeScriptSites({
        match: ["*://*.bilibili.com/video/*", "https://www.bilibili.com/*", "http://example.com:8080/a"],
        include: ["https://search.bilibili.com/all?*"],
      })
    ).toEqual({ allSites: false, hosts: ["bilibili.com", "example.com", "search.bilibili.com"] });
  });

  it.each([["*"], ["<all_urls>"], ["*://*/*"], ["http*://*/*"], ["https://*/*"], ["*://*"]])(
    "%s 视为所有网站",
    (rule) => {
      expect(summarizeScriptSites({ include: [rule] })).toEqual({ allSites: true, hosts: [] });
    }
  );

  it("同时有所有网站规则和具体网站时，两者都保留", () => {
    expect(summarizeScriptSites({ match: ["*://*/*", "https://github.com/*"] })).toEqual({
      allSites: true,
      hosts: ["github.com"],
    });
  });

  it("顶级域通配保留原样，交给页面决定能否用于推荐", () => {
    expect(summarizeScriptSites({ include: ["*://www.google.*/search*"] }).hosts).toEqual(["google.*"]);
  });

  it("不带协议的 @include 也能取出主机名", () => {
    expect(summarizeScriptSites({ include: ["*bilibili.com*", "*.zhihu.com/*"] }).hosts).toEqual([
      "bilibili.com",
      "zhihu.com",
    ]);
  });

  it("正则、本地文件和取不出主机名的规则不计入", () => {
    expect(summarizeScriptSites({ include: ["/^https?:\\/\\/a\\.com\\//", "file:///*", "about:blank", "  "] })).toEqual(
      { allSites: false, hosts: [] }
    );
  });

  it("没有任何规则时返回空结果", () => {
    expect(summarizeScriptSites({})).toEqual({ allSites: false, hosts: [] });
  });
});
