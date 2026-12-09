type InstallUrlRule = {
  /** 第一个捕获组即交给安装页的脚本地址 */
  re: RegExp;
  domains?: string[];
  excludedDomains?: string[];
};

// 脚本文件名后面只能是地址结尾、查询参数或锚点，避免把 a.user.json 之类的地址当成脚本
const SCRIPT_FILE = String.raw`\.user(?:\.bg|\.sub)?\.js(?=$|[?#])`;
const CODE_HOSTS = ["github.com", "gitlab.com", "gitea.com", "bitbucket.org"];

const SCRIPT_RULES: InstallUrlRule[] = [
  // 代码托管站点的 .user.js 路径多半是网页（blob 视图），只认下面单列的原始文件与发布附件地址
  { re: new RegExp(String.raw`^([^?#]+?${SCRIPT_FILE})`, "i"), excludedDomains: CODE_HOSTS },
  // GitHub 发布附件实际从 githubusercontent 以附件形式下载
  {
    re: /^(.+?\.user(?:\.bg|\.sub)?\.js&response-content-type=application%2Foctet-stream)/i,
    domains: ["githubusercontent.com"],
  },
  {
    re: new RegExp(String.raw`^(https?://github\.com/[^\s/?#]+/[^\s/?#]+/releases/[^?#]+?${SCRIPT_FILE})`, "i"),
    domains: ["github.com"],
  },
  {
    re: new RegExp(String.raw`^(https?://github\.com/[^\s/?#]+/[^\s/?#]+/raw/[^?#]+?${SCRIPT_FILE})`, "i"),
    domains: ["github.com"],
  },
  {
    re: new RegExp(
      String.raw`^(https?://gitlab\.com/[^\s/?#]+/[^\s/?#]+/-/raw/[a-z0-9_/.-]+/[^?#]+?${SCRIPT_FILE})`,
      "i"
    ),
    domains: ["gitlab.com"],
  },
  {
    re: new RegExp(String.raw`^(https?://gitea\.com/[^\s/?#]+/[^\s/?#]+/raw/[a-z0-9_/.-]+/[^?#]+?${SCRIPT_FILE})`, "i"),
    domains: ["gitea.com"],
  },
  {
    re: new RegExp(
      String.raw`^(https?://bitbucket\.org/[^\s/?#]+/[^\s/?#]+/raw/[a-z0-9_/.-]+/[^?#]+?${SCRIPT_FILE})`,
      "i"
    ),
    domains: ["bitbucket.org"],
  },
];

const SKILL_RULE: InstallUrlRule = { re: /^([^?#]+?\.cat\.md)(?=$|[?#])/i };

const onDomain = (hostname: string, domains: string[]) =>
  domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));

/**
 * 判断一次主框架导航是否为脚本安装链接，是则返回交给安装页的地址。
 * skill 为 true 时额外识别 Skill 包（.cat.md），由调用方按 Agent 是否启用传入。
 */
export function matchScriptInstallUrl(url: string, options: { skill: boolean }): string | undefined {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return undefined;
  }
  const rules = options.skill ? [...SCRIPT_RULES, SKILL_RULE] : SCRIPT_RULES;
  for (const rule of rules) {
    if (rule.domains && !onDomain(hostname, rule.domains)) continue;
    if (rule.excludedDomains && onDomain(hostname, rule.excludedDomains)) continue;
    const m = url.match(rule.re);
    if (m) return m[1];
  }
  return undefined;
}

/** 识别出的地址是否为 Skill 包（安装页按地址自行处理，不经后台预取） */
export const isSkillInstallUrl = (url: string) => SKILL_RULE.re.test(url);
