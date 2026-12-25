import { isUrlMatch, extractUrlPatterns, RuleTypeBit, type URLRuleEntry } from "./url_matcher";
import { randNum } from "./utils";

export class UrlMatch<T> {
  public readonly rulesMap = new Map<T, URLRuleEntry[]>();
  public readonly cacheMap = new Map<string, T[]>();
  private sorter: Partial<Record<string, number>> | null = null;

  constructor(private readonly maxCacheEntries: number = 4096) {
    if (this.maxCacheEntries <= 0) throw new Error(`maxCacheEntries ${this.maxCacheEntries} <= 0`);
  }

  public addRules(uuid: T, rules: URLRuleEntry[]) {
    this.cacheMap.clear();
    let map = this.rulesMap.get(uuid);
    if (!map) this.rulesMap.set(uuid, (map = []));
    map.push(...rules);
  }

  public urlMatch(url: string): T[] {
    const cacheMap = this.cacheMap;
    if (cacheMap.has(url)) {
      const cached = cacheMap.get(url) as T[];
      cacheMap.delete(url);
      cacheMap.set(url, cached);
      return cached;
    }
    const res: T[] = [];
    for (const [uuid, rules] of this.rulesMap) {
      try {
        if (isUrlIncluded(url, rules)) {
          res.push(uuid);
        }
      } catch (e) {
        console.warn("Unexpected match error", e);
      }
    }
    const sorter = this.sorter;
    if (sorter !== null && typeof sorter === "object" && typeof res[0] === "string") {
      (res as string[]).sort((a, b) => {
        const p = sorter[a];
        const q = sorter[b];
        if (p! > -1 && q! > -1) {
          return p! - q!;
        }
        return a.localeCompare(b);
      });
    }
    cacheMap.set(url, res);
    if (cacheMap.size > this.maxCacheEntries) {
      const oldest = cacheMap.keys().next().value;
      if (oldest !== undefined) cacheMap.delete(oldest);
    }
    return res;
  }

  public clearRules(uuid: T) {
    this.cacheMap.clear();
    this.rulesMap.delete(uuid);
  }

  // 测试用
  public addInclude(rulePattern: string, uuid: T) {
    // @include xxxxx
    const rules = extractUrlPatterns([rulePattern].map((e) => `@include ${e}`));
    this.addRules(uuid, rules);
  }

  // 测试用
  public addMatch(rulePattern: string, uuid: T) {
    // @match xxxxx
    const rules = extractUrlPatterns([rulePattern].map((e) => `@match ${e}`));
    this.addRules(uuid, rules);
  }

  // 测试用
  public addExclude(rulePattern: string, uuid: T) {
    // @exclude xxxxx
    const rules = extractUrlPatterns([rulePattern].map((e) => `@exclude ${e}`));
    this.addRules(uuid, rules);
  }

  public setupSorter(sorter: Partial<Record<string, number>> | null) {
    if (this.sorter !== sorter) {
      this.cacheMap.clear();
      this.sorter = sorter;
    }
  }
}

// 检查单一网址是否符合 Inclusion 原则
// 即匹配任一@include/@match且不匹配任何@exclude
export function isUrlIncluded(url: string, rules: URLRuleEntry[]): boolean {
  let anyInclusionRule = false;
  let anyExclusionRule = false;
  for (const rule of rules) {
    if (rule.ruleType & RuleTypeBit.INCLUSION) {
      // include
      if (!anyInclusionRule && isUrlMatch(url, rule)) {
        // 符合 inclusion
        anyInclusionRule = true;
      }
    } else {
      // exclude
      if (!isUrlMatch(url, rule)) {
        // 符合 exclusion
        anyExclusionRule = true;
        break;
      }
    }
  }
  // true 条件： ( Any @include/@match = true ) AND ( All @exclude = false )
  return anyInclusionRule && !anyExclusionRule;
}

// 检查单一网址是否符合 Exclusion 原则
// 即匹配任何@exclude或所有@include/@match皆不匹配
export function isUrlExcluded(url: string, rules: URLRuleEntry[]): boolean {
  let anyInclusionRule = false;
  let anyExclusionRule = false;
  for (const rule of rules) {
    if (rule.ruleType & RuleTypeBit.INCLUSION) {
      // include
      if (!anyInclusionRule && isUrlMatch(url, rule)) {
        // 符合 inclusion
        anyInclusionRule = true;
      }
    } else {
      // exclude
      if (!isUrlMatch(url, rule)) {
        // 符合 exclusion
        anyExclusionRule = true;
        break;
      }
    }
  }
  // true 条件： ( All @include/@match = false ) OR ( Any @exclude = true )
  return !anyInclusionRule || anyExclusionRule;
}

export const blackListSelfCheck = (blacklist: string[] | null | undefined) => {
  blacklist = blacklist || [];

  const scriptUrlPatterns = extractUrlPatterns([...blacklist.map((e) => `@include ${e}`)]);
  const blackMatch = new UrlMatch<string>();
  blackMatch.addRules("BK", scriptUrlPatterns);

  for (const line of blacklist) {
    const templateLine = line.replace(/[*?]/g, (a) => {
      // ?: 置换成１个英文字母
      if (a === "?") return String.fromCharCode(randNum(97, 122));
      // *: 置换成３～５个英文字母
      const s = [];
      for (let i = randNum(3, 5); i > 0; i--) {
        s.push(randNum(97, 122));
      }
      return String.fromCharCode(...s);
    });
    if (blackMatch.urlMatch(templateLine)[0] !== "BK") {
      // 无效的复合规则
      // 生成的字串不能被匹对、例如正则表达式
      return { ok: false, line };
    }
  }
  // 有效的复合规则
  // 只包含 match pattern 及 glob pattern
  return { ok: true };
};

export type IneffectiveBlacklistLine = {
  /** 在传入数组中的下标 */
  index: number;
  line: string;
  /** 能拦截该网站的写法；看不出是哪个网站时没有 */
  suggestion?: string;
};

const matchesAny = (pattern: string, urls: string[]) => {
  const rules = extractUrlPatterns([`@include ${pattern}`]);
  return urls.some((url) => isUrlIncluded(url, rules));
};

// 不含同时也是顶级域名的后缀（如 .md、.zip），那些更可能是在写网站
const FILE_SUFFIX =
  /\.(?:[sx]?html?|php|aspx?|jsp|cgi|m?js|css|json|xml|txt|csv|pdf|docx?|xlsx?|pptx?|jpe?g|png|gif|webp|svg|mp[34]|webm)$/i;

/**
 * 找出格式合法、但拦截不到所写网站的黑名单行。
 * 黑名单按 @include 处理，glob 要匹配整条网址，而网址总带路径（至少是 `/`），也总带协议：
 * 只写到域名（`https://*.example.com`）或省略协议（`example.com/*`）的行，格式检查能通过却不会生效。
 * 这里按该行所写的网站造出网址，用真实规则试匹配，正则和没有网站的写法不判断。
 * `*` 能跨过 `/`，所以没写路径的 `*.pdf`、`*login` 拦截的是网址结尾，同样不判断；
 * `*.epub` 与 `*.com` 这种分不清后缀和域名的只指出、不给建议，补上 `/*` 可能让有效的规则失效。
 */
export const findIneffectiveBlacklistLines = (lines: string[]): IneffectiveBlacklistLine[] => {
  const found: IneffectiveBlacklistLine[] = [];
  lines.forEach((raw, index) => {
    const line = raw.trim();
    // 正则；以及 file:/// 这类没有网站的写法
    if (!line || line.startsWith("/") || /^[^/]*:\/{3}/.test(line)) return;
    const parts = /^(?:([^/]*):\/\/)?([^/]+)(\/.*)?$/.exec(line);
    if (!parts) return;
    const [, scheme, hostPattern, pathPattern] = parts;
    // 最后一个 `*` 之后的部分；写了路径时，`*` 只影响网站名，不存在歧义
    const tail = pathPattern ? undefined : /\*([^*]+)$/.exec(hostPattern)?.[1];
    if (tail && (FILE_SUFFIX.test(tail) || (/^[^.:]+$/.test(tail) && tail !== "localhost"))) return;
    const fill = (s: string) => s.replace(/[*?]/g, "a");
    const host = fill(hostPattern.replace(/:\*$/, ":8080"));
    const origins = (!scheme || scheme.includes("*") ? ["https", "http"] : [scheme]).map((s) => `${s}://${host}`);
    const pages = origins.flatMap((origin) => [`${origin}/`, `${origin}/a/b`]);
    if (matchesAny(line, pathPattern ? [...pages, ...origins.map((o) => o + fill(pathPattern))] : pages)) return;

    const targets = origins.map((origin) => origin + (pathPattern ? fill(pathPattern) : "/a/b"));
    const candidates = pathPattern ? [`*://${line}`] : [`${line}/*`, `*://${line}/*`];
    const isSite = /\.[^.]|^localhost(:|$)/.test(tail?.replace(/^\./, "") ?? hostPattern);
    found.push({
      index,
      line,
      suggestion: isSite ? candidates.find((candidate) => matchesAny(candidate, targets)) : undefined,
    });
  });
  return found;
};
