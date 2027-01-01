import { describe, it, expect } from "vitest";
import { matchScriptInstallUrl, scriptInstallUrlRules } from "./script_install_url";

const match = (url: string, skill = false) => matchScriptInstallUrl(url, { skill });

describe("matchScriptInstallUrl 判断页面导航是否为脚本安装链接", () => {
  // DNR 的 regexSubstitution 只替换匹配到的那一段，其余原样留在结果里：规则没匹配整条地址，安装页地址就会被拼坏
  const dnrRedirects = (url: string) =>
    scriptInstallUrlRules({ skill: true })
      .map((rule) => new RegExp(rule.pattern, "i"))
      .filter((re) => re.test(url))
      .map((re) => url.replace(re, "install.html?url=$1"));

  it.each([
    "https://greasyfork.org/scripts/1-a/code/a.user.js",
    "http://127.0.0.1:8080/demo.user.js",
    "https://e.com/100%25%E8%A7%A3.user.js",
    "https://e.com/bg.user.bg.js",
    "https://e.com/sub.user.sub.js",
    "https://e.com/UPPER.USER.JS",
    "https://github.com/u/r/raw/main/a.user.js",
    "https://github.com/u/r/raw/refs/heads/main/a.user.js",
    "https://github.com/u/r/releases/latest/download/a.user.js",
    "https://gitlab.com/u/r/-/raw/main/a.user.js",
    "https://gitea.com/u/r/raw/branch/main/a.user.js",
    "https://bitbucket.org/u/r/raw/main/a.user.js",
    "https://objects.githubusercontent.com/a/b?filename=x.user.js&response-content-type=application%2Foctet-stream",
    "https://e.com/s.cat.md",
  ])("安装地址保留查询参数（令牌、版本等），只去掉锚点，识别与 DNR 重定向一致：%s", (url) => {
    const withQuery = `${url}${url.includes("?") ? "&" : "?"}version=1.0&token=sci_a.b`;
    for (const [link, expected] of [
      [url, url],
      [`${withQuery}#top`, withQuery],
    ]) {
      expect(match(link, true)).toBe(expected);
      expect(new Set(dnrRedirects(link))).toEqual(new Set([`install.html?url=${expected}`]));
    }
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

  it.each(["https://e.com/a.js", "https://e.com/user.js", "https://e.com/a.user.json", "https://e.com/?q=a.user.js"])(
    "不是脚本安装链接：%s",
    (url) => {
      expect(match(url)).toBeUndefined();
    }
  );

  it("未启用 Agent 时不识别 Skill 包", () => {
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
