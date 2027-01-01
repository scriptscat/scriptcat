export type ScriptInstallUrlRule = {
  /**
   * 第一个捕获组即交给安装页的脚本地址。DNR 也直接用这个正则（RE2），所以不能写环视；
   * 且必须匹配整条地址：DNR 只替换匹配到的那一段，剩下的会原样接在安装页地址后面。
   */
  pattern: string;
  domains?: string[];
  excludedDomains?: string[];
};

const SCRIPT_FILE = String.raw`\.user(?:\.bg|\.sub)?\.js`;
// 脚本文件名后面只能是查询参数、锚点或地址结尾，避免把 a.user.json 之类的地址当成脚本。
// 查询参数属于脚本地址（令牌、版本等），要放在捕获组里；锚点不交给安装页
const QUERY = String.raw`(?:\?[^#]*)?`;
const URL_END = "(?:#.*)?$";
const CODE_HOSTS = ["github.com", "gitlab.com", "gitea.com", "bitbucket.org"];

const SCRIPT_RULES: ScriptInstallUrlRule[] = [
  // 代码托管站点的 .user.js 路径多半是网页（blob 视图），只认下面单列的原始文件与发布附件地址
  { pattern: String.raw`^([^?#]+?${SCRIPT_FILE}${QUERY})${URL_END}`, excludedDomains: CODE_HOSTS },
  // GitHub 发布附件实际从 githubusercontent 以附件形式下载
  {
    pattern: String.raw`^(.+?${SCRIPT_FILE}&response-content-type=application%2Foctet-stream[^#]*)${URL_END}`,
    domains: ["githubusercontent.com"],
  },
  {
    pattern: String.raw`^(https?://github\.com/[^\s/?#]+/[^\s/?#]+/releases/[^?#]+?${SCRIPT_FILE}${QUERY})${URL_END}`,
    domains: ["github.com"],
  },
  {
    pattern: String.raw`^(https?://github\.com/[^\s/?#]+/[^\s/?#]+/raw/[^?#]+?${SCRIPT_FILE}${QUERY})${URL_END}`,
    domains: ["github.com"],
  },
  {
    pattern: String.raw`^(https?://gitlab\.com/[^\s/?#]+/[^\s/?#]+/-/raw/[a-z0-9_/.-]+/[^?#]+?${SCRIPT_FILE}${QUERY})${URL_END}`,
    domains: ["gitlab.com"],
  },
  {
    pattern: String.raw`^(https?://gitea\.com/[^\s/?#]+/[^\s/?#]+/raw/[a-z0-9_/.-]+/[^?#]+?${SCRIPT_FILE}${QUERY})${URL_END}`,
    domains: ["gitea.com"],
  },
  {
    pattern: String.raw`^(https?://bitbucket\.org/[^\s/?#]+/[^\s/?#]+/raw/[a-z0-9_/.-]+/[^?#]+?${SCRIPT_FILE}${QUERY})${URL_END}`,
    domains: ["bitbucket.org"],
  },
];

const SKILL_RULE: ScriptInstallUrlRule = { pattern: String.raw`^([^?#]+?\.cat\.md${QUERY})${URL_END}` };

/** 识别脚本安装链接的规则；skill 为 true 时含 Skill 包（.cat.md），由调用方按 Agent 是否启用传入 */
export const scriptInstallUrlRules = (options: { skill: boolean }) =>
  options.skill ? [...SCRIPT_RULES, SKILL_RULE] : SCRIPT_RULES;

const compiled = new Map<string, RegExp>();
const regexOf = (rule: ScriptInstallUrlRule) => {
  let re = compiled.get(rule.pattern);
  if (!re) {
    // DNR 规则设了 isUrlFilterCaseSensitive: false，这里同样不区分大小写
    re = new RegExp(rule.pattern, "i");
    compiled.set(rule.pattern, re);
  }
  return re;
};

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
  for (const rule of scriptInstallUrlRules(options)) {
    if (rule.domains && !onDomain(hostname, rule.domains)) continue;
    if (rule.excludedDomains && onDomain(hostname, rule.excludedDomains)) continue;
    const m = url.match(regexOf(rule));
    if (m) return m[1];
  }
  return undefined;
}

/** 识别出的地址是否为 Skill 包（安装页按地址自行处理，不经后台预取） */
export const isSkillInstallUrl = (url: string) => regexOf(SKILL_RULE).test(url);
