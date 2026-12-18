import { describe, it, expect } from "vitest";
import { matchScriptInstallUrl, scriptInstallUrlRules } from "./script_install_url";

const match = (url: string, skill = false) => matchScriptInstallUrl(url, { skill });

describe("matchScriptInstallUrl 判断页面导航是否为脚本安装链接", () => {
  it.each([
    ["https://greasyfork.org/scripts/1-a/code/a.user.js", "https://greasyfork.org/scripts/1-a/code/a.user.js"],
    ["http://127.0.0.1:8080/demo.user.js", "http://127.0.0.1:8080/demo.user.js"],
    ["https://e.com/bg.user.bg.js", "https://e.com/bg.user.bg.js"],
    ["https://e.com/sub.user.sub.js", "https://e.com/sub.user.sub.js"],
    ["https://e.com/UPPER.USER.JS", "https://e.com/UPPER.USER.JS"],
  ])("普通站点的脚本链接 %s", (url, expected) => {
    expect(match(url)).toBe(expected);
  });

  it("安装地址去掉查询参数和锚点，与原先交给安装页的地址一致", () => {
    expect(match("https://e.com/a.user.js?v=2#top")).toBe("https://e.com/a.user.js");
  });

  it.each([
    "https://github.com/u/r/blob/main/a.user.js",
    "https://gitlab.com/u/r/-/blob/main/a.user.js",
    "https://gitea.com/u/r/src/branch/main/a.user.js",
    "https://bitbucket.org/u/r/src/main/a.user.js",
    "https://sub.github.com/a.user.js",
  ])("代码托管站点的网页（不是原始文件）不算安装链接：%s", (url) => {
    expect(match(url)).toBeUndefined();
  });

  it.each([
    ["https://github.com/u/r/raw/main/a.user.js", "https://github.com/u/r/raw/main/a.user.js"],
    ["https://github.com/u/r/raw/refs/heads/main/a.user.js", "https://github.com/u/r/raw/refs/heads/main/a.user.js"],
    [
      "https://github.com/u/r/releases/latest/download/a.user.js",
      "https://github.com/u/r/releases/latest/download/a.user.js",
    ],
    ["https://gitlab.com/u/r/-/raw/main/a.user.js", "https://gitlab.com/u/r/-/raw/main/a.user.js"],
    ["https://gitea.com/u/r/raw/branch/main/a.user.js", "https://gitea.com/u/r/raw/branch/main/a.user.js"],
    ["https://bitbucket.org/u/r/raw/main/a.user.js", "https://bitbucket.org/u/r/raw/main/a.user.js"],
  ])("代码托管站点的原始文件与发布附件：%s", (url, expected) => {
    expect(match(url)).toBe(expected);
  });

  it("GitHub 发布附件跳转到 githubusercontent 的下载地址也算，保留到 response-content-type 参数", () => {
    const url =
      "https://objects.githubusercontent.com/a/b?filename=x.user.js&response-content-type=application%2Foctet-stream&x=1";
    expect(match(url)).toBe(
      "https://objects.githubusercontent.com/a/b?filename=x.user.js&response-content-type=application%2Foctet-stream"
    );
  });

  it.each(["https://e.com/a.js", "https://e.com/user.js", "https://e.com/a.user.json", "https://e.com/?q=a.user.js"])(
    "不是脚本安装链接：%s",
    (url) => {
      expect(match(url)).toBeUndefined();
    }
  );

  it("Skill 包只在启用 Agent 时识别", () => {
    expect(match("https://e.com/s.cat.md?x=1", true)).toBe("https://e.com/s.cat.md");
    expect(match("https://e.com/s.cat.md", false)).toBeUndefined();
  });
});

describe("scriptInstallUrlRules 供 DNR 使用的同一份规则", () => {
  it("正则只用 RE2 支持的写法（不含环视），Skill 规则只在启用 Agent 时给出", () => {
    const withSkill = scriptInstallUrlRules({ skill: true });
    const without = scriptInstallUrlRules({ skill: false });
    expect(withSkill.length).toBe(without.length + 1);
    for (const rule of withSkill) expect(rule.pattern).not.toMatch(/\(\?<?[=!]/);
  });
});
