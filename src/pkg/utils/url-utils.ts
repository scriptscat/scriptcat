import { decodePunycode } from "./punycode";

/**
 * Converts a machine-encoded URL into a human-readable format.
 * 把编码URL变成使用者可以阅读的格式
 */
export const prettyUrl = (s: string | undefined | null, baseUrl?: string): string => {
  if (!s) return "";

  const EXTRA = {
    DECODE_URI: 0,
    DECODE_COMP: 1,
    PRESERVE_Q: 2,
    PRESERVE_H: 4,
    PRESERVE_A: 8,
  } as const;
  const safeDecode = (val: string, extra: number) => {
    try {
      const decodeFn = extra & EXTRA.DECODE_COMP ? decodeURIComponent : decodeURI;
      let decoded = decodeFn(val);
      // Re-encode delimiters to prevent breaking the URL structure
      if (extra & EXTRA.PRESERVE_Q) decoded = decoded.replace(/[=&\s]/g, encodeURIComponent);
      if (extra & EXTRA.PRESERVE_H) decoded = decoded.replace(/\s/g, encodeURIComponent);
      if (extra & EXTRA.PRESERVE_A) decoded = decoded.replace(/[=&:@/\\\s]/g, encodeURIComponent);
      return decoded;
    } catch {
      return val;
    }
  };

  try {
    const u = new URL(s, baseUrl);

    // 1. Core components: Protocol, Punycode Host, and Port
    const protocol = u.protocol ? `${u.protocol}//` : "";
    const host = u.hostname
      .split(".")
      .map((p) => {
        try {
          return p.startsWith("xn--") ? decodePunycode(p) : p;
        } catch {
          // punycode 解码失败时回退到原始 label，避免整个 prettyUrl 失败
          return p;
        }
      })
      .join(".");
    const port = u.port ? `:${u.port}` : "";

    // 2. Decode Path and Hash safely
    const path = safeDecode(u.pathname, EXTRA.DECODE_URI);
    let hash = safeDecode(u.hash, EXTRA.DECODE_URI | EXTRA.PRESERVE_H);
    if (!hash && s.endsWith("#")) hash = "#";

    // 3. Search Params: Decode key/value pairs while escaping delimiters
    const params = Array.from(new URLSearchParams(u.search));
    const m = params.map(
      ([k, v]) =>
        `${safeDecode(k, EXTRA.DECODE_COMP | EXTRA.PRESERVE_Q)}=${safeDecode(v, EXTRA.DECODE_COMP | EXTRA.PRESERVE_Q)}`
    );
    const search = params.length ? `?${m.join("&")}` : "";

    // 4. Auth: User and Password
    const user = safeDecode(u.username, EXTRA.DECODE_COMP | EXTRA.PRESERVE_A);
    const pass = safeDecode(u.password, EXTRA.DECODE_COMP | EXTRA.PRESERVE_A);
    const auth = user ? `${user}${pass ? `:${pass}` : ""}@` : "";

    return `${protocol}${auth}${host}${port}${path}${search}${hash}`;
  } catch {
    return s;
  }
};

// 站点语言前缀，如 en、zh-CN、pt-BR
const LOCALE_SEGMENT = "(?:[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]+)*/)?";
// 详情页及其子页面（/code、/versions、/discussions/123 …）；带 "." 的路径已是脚本文件直链，不做转换
const GREASYFORK_PAGE = new RegExp(`^/${LOCALE_SEGMENT}scripts/(\\d+)(?:-([^/]+))?(?:/[^.]*)?$`);
const SCRIPTCAT_PAGE = new RegExp(`^/${LOCALE_SEGMENT}script-show-page/(\\d+)(?:/[^.]*)?$`);
const OPENUSERJS_PAGE = /^\/scripts\/([^/]+)\/([^/]+)(?:\/[^.]*)?$/;
// /{user}/{id}；多文件 Gist 的 /raw 只返回第一个文件，页面锚点 #file-xxx 是有损 slug，无法还原文件名
const GIST_PAGE = /^\/([^/]+)\/([0-9a-f]+)(?:\/[^.]*)?$/;
// /{owner}/{repo}/blob/{ref}/{path}；ref 可能含 "/"，raw 域名下去掉 blob 段后路径布局一致，无需拆分 ref 与 path
const GITHUB_BLOB_PAGE = /^\/([^/]+\/[^/]+)\/blob\/(.+)$/;

/**
 * 把 Greasy Fork / ScriptCat / OpenUserJS 的脚本详情页、GitHub 文件页面与 Gist 页面链接转换为可直接下载脚本的安装链接，其余输入原样返回。
 * Greasy Fork / ScriptCat 的安装链接只按脚本 ID 定位，文件名部分可任意，所以无需请求页面获取真实脚本名。
 */
export const toScriptInstallUrl = (url: string): string => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.hostname === "greasyfork.org") {
    const m = GREASYFORK_PAGE.exec(u.pathname);
    if (m) return `https://update.greasyfork.org/scripts/${m[1]}/${m[2] || m[1]}.user.js`;
  } else if (u.hostname === "scriptcat.org") {
    const m = SCRIPTCAT_PAGE.exec(u.pathname);
    if (m) return `https://scriptcat.org/scripts/code/${m[1]}/${m[1]}.user.js`;
  } else if (u.hostname === "github.com") {
    const m = GITHUB_BLOB_PAGE.exec(u.pathname);
    if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}`;
  } else if (u.hostname === "openuserjs.org") {
    const m = OPENUSERJS_PAGE.exec(u.pathname);
    if (m) return `https://openuserjs.org/install/${m[1]}/${m[2]}.user.js`;
  } else if (u.hostname === "gist.github.com") {
    const m = GIST_PAGE.exec(u.pathname);
    if (m) return `https://gist.githubusercontent.com/${m[1]}/${m[2]}/raw`;
  }
  return url;
};

const FORK_CODE = /^\/scripts\/(\d+)(?:-[^/]*)?\/(?:code\/)?[^/]+\.js$/;
const SCRIPTCAT_CODE = /^\/scripts\/code\/(\d+)\/[^/]+\.js$/;
const OPENUSERJS_INSTALL = /^\/install\/([^/]+)\/([^/]+)\.user\.js$/;
const GITHUB_RAW = /^\/([^/]+)\/([^/]+)\/.+/;
const GITHUB_FILE = /^\/([^/]+)\/([^/]+)\/(?:raw|releases)\/.+/;
const GIST_RAW = /^\/([^/]+)\/([0-9a-f]+)\/raw(?:\/.*)?$/;
const FORK_SITES: Record<string, { site: string; home: string }> = {
  "greasyfork.org": { site: "Greasy Fork", home: "greasyfork.org" },
  "update.greasyfork.org": { site: "Greasy Fork", home: "greasyfork.org" },
  "sleazyfork.org": { site: "Sleazy Fork", home: "sleazyfork.org" },
  "update.sleazyfork.org": { site: "Sleazy Fork", home: "sleazyfork.org" },
};

/**
 * 由脚本安装地址反推它在发布站点上的详情页，与 {@link toScriptInstallUrl} 方向相反。
 * 只认安装地址而不读 @homepage：作者自填的主页可能是引流站，用户要的是能看评论、更新记录、安装量的原始发布页（#1869）。
 * 识别不了的地址返回 undefined，不做猜测。
 */
export const toScriptSourcePage = (installUrl: string | undefined): { site: string; url: string } | undefined => {
  let u: URL;
  try {
    u = new URL(installUrl || "");
  } catch {
    return undefined;
  }
  const fork = FORK_SITES[u.hostname];
  if (fork) {
    const m = FORK_CODE.exec(u.pathname);
    return m ? { site: fork.site, url: `https://${fork.home}/scripts/${m[1]}` } : undefined;
  }
  let m: RegExpExecArray | null = null;
  switch (u.hostname) {
    case "scriptcat.org":
      m = SCRIPTCAT_CODE.exec(u.pathname);
      return m ? { site: "ScriptCat", url: `https://scriptcat.org/script-show-page/${m[1]}` } : undefined;
    case "openuserjs.org":
      m = OPENUSERJS_INSTALL.exec(u.pathname);
      return m ? { site: "OpenUserJS", url: `https://openuserjs.org/scripts/${m[1]}/${m[2]}` } : undefined;
    case "raw.githubusercontent.com":
      m = GITHUB_RAW.exec(u.pathname);
      return m ? { site: "GitHub", url: `https://github.com/${m[1]}/${m[2]}` } : undefined;
    case "github.com":
      m = GITHUB_FILE.exec(u.pathname);
      return m ? { site: "GitHub", url: `https://github.com/${m[1]}/${m[2]}` } : undefined;
    case "gist.githubusercontent.com":
      m = GIST_RAW.exec(u.pathname);
      return m ? { site: "Gist", url: `https://gist.github.com/${m[1]}/${m[2]}` } : undefined;
  }
  return undefined;
};
