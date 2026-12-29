import { describe, expect, it } from "vitest";
import { findIneffectiveBlacklistLines, isUrlExcluded, isUrlIncluded, UrlMatch } from "./match";
import { uuidv4 } from "@App/pkg/utils/uuid";
import { extractUrlPatterns } from "./url_matcher";

describe.concurrent("UrlMatch-internal1", () => {
  const url = new UrlMatch<string>();
  url.addMatch("*://**/*", "ok1");
  url.addMatch("*://*/*", "ok2");
  url.addInclude("*gro?.com*", "ok3");
  it.concurrent("match & glob", () => {
    expect(url.urlMatch("https://www.google.com/")).toEqual(["ok1", "ok2"]);
    expect(url.urlMatch("https://example.org/foo/bar.html")).toEqual(["ok1", "ok2"]);
    expect(url.urlMatch("https://grok.com/")).toEqual(["ok1", "ok2", "ok3"]);
    expect(url.urlMatch("https://grok1.com/")).toEqual(["ok1", "ok2"]);
    expect(url.urlMatch("https://gro.com/")).toEqual(["ok1", "ok2"]);
  });

  const url2 = new UrlMatch<string>();
  url2.addRules(
    "ok1",
    extractUrlPatterns([
      "@match *://page.org/*",
      "@match *://example.org/*",
      "@match *://my-page.org/*",
      "@match *://api.example.org/*",
      "@match *://api.my-page.org/*",
    ])
  );
  url2.addRules("ok2", extractUrlPatterns(["@include *docs.scriptcat.org/docs/change/*/"]));
  url2.addRules("ok3", extractUrlPatterns(["@match https://docs.scriptcat.org/docs/change/*/"]));
  it.concurrent("match2", () => {
    expect(url2.urlMatch("https://docs.scriptcat.org/docs/change/beta-changelog/#1.0.0-beta.2")).toEqual([
      "ok2",
      "ok3",
    ]);
    expect(
      url2.urlMatch(
        "https://www.google.com/recaptcha/api2/anchor?ar=2&k=abc&co=def&hl=en&v=ghj&size=invisible&anchor-ms=20000&execute-ms=15000&cb=we3"
      )
    ).toEqual([]);
  });
});

describe.concurrent("UrlMatch-cache", () => {
  it.concurrent("limits cached URL entries and refreshes recently used entries", () => {
    const url = new UrlMatch<string>(2);
    url.addMatch("*://*/*", "ok");

    expect(url.urlMatch("https://a.example/")).toEqual(["ok"]);
    expect(url.urlMatch("https://b.example/")).toEqual(["ok"]);
    expect(url.urlMatch("https://a.example/")).toEqual(["ok"]);
    expect(url.urlMatch("https://c.example/")).toEqual(["ok"]);

    expect([...url.cacheMap.keys()]).toEqual(["https://a.example/", "https://c.example/"]);
  });
});

describe.concurrent("UrlMatch-internal2", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*gro???***???.com*", "ok1");
  it.concurrent("glob-test-1", () => {
    expect(url.urlMatch("https://www.google.com/31grokrr000abc.com")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.google.com/31grokrr0abc.com")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.google.com/31grokrrabc.com")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.google.com/31grokrabc.com")).toEqual([]);
    expect(url.urlMatch("https://www.31grokrr000abc.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.31grokrr0abc.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.31grokrrabc.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.31grokrabc.com/")).toEqual([]);
  });

  url.addInclude("*hel?o?.?om*", "ok2");
  it.concurrent("glob-test-2", () => {
    expect(url.urlMatch("https://www.hello.com")).toEqual([]);
    expect(url.urlMatch("https://www.hello1.com")).toEqual(["ok2"]);
    expect(url.urlMatch("https://www.hello12.com")).toEqual([]);
    expect(url.urlMatch("https://www.helxlo1.com")).toEqual([]);
    expect(url.urlMatch("https://www.hello1.ccom")).toEqual([]);
    expect(url.urlMatch("https://www.hello1.eomx")).toEqual(["ok2"]);
    expect(url.urlMatch("https://www.helo1.eomx")).toEqual([]);
  });

  url.addInclude("*gel*?.?*om*", "ok3");
  it.concurrent("glob-test-3", () => {
    expect(url.urlMatch("https://www.gello.com")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gello1.com")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gello12.com")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gelxlo1.com")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gello1.ccom")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gello1.eomx")).toEqual(["ok3"]);
    // gelo1
    expect(url.urlMatch("https://www.gelo1.eomx")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gelo.eomx")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gel.eomx")).toEqual([]);
    // eomx
    expect(url.urlMatch("https://www.gelo1.aeomx")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gelo1.eomx")).toEqual(["ok3"]);
    expect(url.urlMatch("https://www.gelo1.omx")).toEqual([]);
    expect(url.urlMatch("https://www.gelo1.mx")).toEqual([]);
  });
});

// https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts?hl=en#incl-globs
describe.concurrent("UrlMatch-globs1", () => {
  const url = new UrlMatch<string>();
  url.addRules("ok1", extractUrlPatterns(["@include https://???.example.com/foo/*"]));
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://www.example.com/foo/bar")).toEqual(["ok1"]);
    expect(url.urlMatch("https://the.example.com/foo/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://my.example.com/foo/bar")).toEqual([]);
    expect(url.urlMatch("https://example.com/foo/*")).toEqual([]);
    expect(url.urlMatch("https://www.example.com/foo")).toEqual([]);
  });
});

// https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts?hl=en#excl-globs
// https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts?hl=en#all-custom
describe.concurrent("UrlMatch-globs2", () => {
  const url1 = new UrlMatch<string>();
  url1.addRules("ok1", extractUrlPatterns(["@match https://*.example.com/*", "@exclude *science*"]));
  it.concurrent("globs-2a", () => {
    expect(url1.urlMatch("https://abc.com/")).toEqual([]);
    expect(url1.urlMatch("https://example.com/")).toEqual(["ok1"]);
    expect(url1.urlMatch("https://history.example.com/")).toEqual(["ok1"]);
    expect(url1.urlMatch("https://t.example.com/music")).toEqual(["ok1"]);
    expect(url1.urlMatch("https://science.example.com/")).toEqual([]);
    expect(url1.urlMatch("https://www.example.com/science")).toEqual([]);
  });

  const url2 = new UrlMatch<string>();
  url2.addRules(
    "ok1",
    extractUrlPatterns(["@match https://*.example.com/*", "@exclude *://*/*business*", "@exclude *science*"])
  );
  it.concurrent("globs-2b", () => {
    expect(url2.urlMatch("https://abc.com")).toEqual([]);
    expect(url2.urlMatch("https://example.com/")).toEqual(["ok1"]);
    expect(url2.urlMatch("https://www.example.com/arts/index.html")).toEqual(["ok1"]);
    expect(url2.urlMatch("https://t.example.com/jobs/index.html")).toEqual(["ok1"]);
    expect(url2.urlMatch("https://science.example.com/")).toEqual([]); // @exclude *science*
    expect(url2.urlMatch("https://www.example.com/jobs/business")).toEqual([]); // @exclude *://*/*business*
    expect(url2.urlMatch("https://www.example.com/science")).toEqual([]); // @exclude *science*
  });
});

describe.concurrent("UrlMatch-globs2", () => {
  const url1 = new UrlMatch<string>();
  url1.addRules("ok1", extractUrlPatterns(["@include *.example.com/*", "@exclude *science*"]));
  it.concurrent("globs-2c", () => {
    expect(url1.urlMatch("https://abc.com/")).toEqual([]);
    expect(url1.urlMatch("https://example.com/")).toEqual([]);
    expect(url1.urlMatch("https://history.example.com/")).toEqual(["ok1"]);
    expect(url1.urlMatch("https://t.example.com/music")).toEqual(["ok1"]);
    expect(url1.urlMatch("https://science.example.com/")).toEqual([]);
    expect(url1.urlMatch("https://www.example.com/science")).toEqual([]);
  });

  const url2 = new UrlMatch<string>();
  url2.addRules(
    "ok1",
    extractUrlPatterns(["@include *.example.com/*", "@exclude *://*/*business*", "@exclude *science*"])
  );
  it.concurrent("globs-2d", () => {
    expect(url2.urlMatch("https://abc.com/")).toEqual([]);
    expect(url2.urlMatch("https://example.com/")).toEqual([]);
    expect(url2.urlMatch("https://www.example.com/arts/index.html")).toEqual(["ok1"]);
    expect(url2.urlMatch("https://t.example.com/jobs/index.html")).toEqual(["ok1"]);
    expect(url2.urlMatch("https://science.example.com/")).toEqual([]); // @exclude *science*
    expect(url2.urlMatch("https://www.example.com/jobs/business")).toEqual([]); // @exclude *://*/*business*
    expect(url2.urlMatch("https://www.example.com/science")).toEqual([]); // @exclude *science*
  });

  const url3 = new UrlMatch<string>();
  url3.addRules("ok1", extractUrlPatterns(["@include *.example.com/*", "@include *def.com/*", "@exclude *science*"]));
  it.concurrent("globs-2e", () => {
    expect(url3.urlMatch("https://abc.com/")).toEqual([]);
    expect(url3.urlMatch("https://def.com/")).toEqual(["ok1"]);
    expect(url3.urlMatch("https://example.com/")).toEqual([]);
    expect(url3.urlMatch("https://www.example.com/arts/index.html")).toEqual(["ok1"]);
    expect(url3.urlMatch("https://www.example.com/science/index.html")).toEqual([]);
  });
});

// https://developer.chrome.com/docs/extensions/mv3/match_patterns/
describe.concurrent("UrlMatch-google", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://*/*", "ok1");
  url.addMatch("https://*/foo*", "ok2");
  url.addMatch("https://*.google.com/foo*bar", "ok3");
  url.addMatch("https://example.org/foo/bar.html", "ok4");
  url.addMatch("http://127.0.0.1/*", "ok5");
  url.addMatch("*://mail.google.com/*", "ok6");
  url.addExclude("https://example-2.org/foo/bar.html", "ok1");
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://www.google.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://example.org/foo/bar.html")).toEqual(["ok1", "ok2", "ok4"]);
  });
  it.concurrent("match2", () => {
    expect(url.urlMatch("https://example.com/foo/bar.html")).toEqual(["ok1", "ok2"]);
    expect(url.urlMatch("https://www.google.com/foo")).toEqual(["ok1", "ok2"]);
    expect(url.urlMatch("https://www.google.com/foo2")).toEqual(["ok1", "ok2"]);
  });
  it.concurrent("match3", () => {
    expect(url.urlMatch("https://www.google.com/foo/baz/bar")).toEqual(["ok1", "ok2", "ok3"]);
    expect(url.urlMatch("https://docs.google.com/foobar")).toEqual(["ok1", "ok2", "ok3"]);
  });
  it.concurrent("match5", () => {
    expect(url.urlMatch("http://127.0.0.1/")).toEqual(["ok5"]);
    expect(url.urlMatch("http://127.0.0.1/foo/bar.html")).toEqual(["ok5"]);
  });
  it.concurrent("match6", () => {
    expect(url.urlMatch("http://mail.google.com/foo/baz/bar")).toEqual(["ok6"]);
    expect(url.urlMatch("https://mail.google.com/foobar")).toEqual(["ok1", "ok2", "ok3", "ok6"]);
  });
  it.concurrent("exclude", () => {
    expect(url.urlMatch("https://example-2.org/foo/bar.html")).toEqual(["ok2"]);
  });
});

describe.concurrent("UrlMatch-google-error", () => {
  it.concurrent("error-1", () => {
    const url = new UrlMatch<string>();
    url.addInclude("https://*bar/baz", "ok1"); // @include glob *
    expect(url.urlMatch("https://foo.api.bar/baz")).toEqual(["ok1"]);
    url.addMatch("https://*api/bar", "ok2");
    expect(url.urlMatch("https://foo.api.bar/baz")).toEqual(["ok1"]); // @match 无效
  });
  it.concurrent("error-2", () => {
    const url = new UrlMatch<string>();
    url.addInclude("https://foo.*.bar/baz", "ok1"); // @include glob *
    expect(url.urlMatch("https://foo.api.bar/baz")).toEqual(["ok1"]);
    url.addMatch("https://foo.*.bar/baz", "ok2");
    expect(url.urlMatch("https://foo.api.bar/baz")).toEqual(["ok1"]); // @match 无效
  });
  it.concurrent("error-3", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http:/bar", "ok1");
    expect(url.urlMatch("http://foo.api.bar/baz")).toEqual([]);
    url.addMatch("http:/bar", "ok2");
    expect(url.urlMatch("https://foo.api.bar/baz")).toEqual([]);
  });
});

// 从tm找的一些特殊的匹配规则
describe.concurrent("UrlMatch-special", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://www.google.com/search?q=*", "ok1"); // @match
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://www.google.com/search?q=foo")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.google.com/search?q1=foo")).toEqual([]);
  });

  url.addMatch("https://bbs.tampermonkey.net.cn", "ok2");
  it.concurrent("match2", () => {
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn")).toEqual(["ok2"]);
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn/")).toEqual(["ok2"]);
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn/foo/bar.html")).toEqual([]);
  });

  it.concurrent("http://api.*.example.com/*", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http://api.*.example.com/*", "ok1"); // @include (glob *)
    expect(url.urlMatch("http://api.foo.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://api.bar.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://api.example.com/")).toEqual([]);
  });
  it.concurrent("*://example*/*/example.path*", () => {
    const url = new UrlMatch<string>();
    url.addInclude("*://example*/*/example.path*", "ok1");
    expect(url.urlMatch("https://example.com/foo/example.path")).toEqual(["ok1"]);
    expect(url.urlMatch("https://example.com/foo/bar/example.path")).toEqual(["ok1"]);
    expect(url.urlMatch("https://example.com/foo/bar/example.path2")).toEqual(["ok1"]);
  });
  it.concurrent("*.example.com/path/*", () => {
    const url = new UrlMatch<string>();
    url.addInclude("*.example.com/path/*", "ok1"); // @include (glob *)
    expect(url.urlMatch("https://www.example.com/path/foo")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.example.com/path/foo/bar")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.example.com/path/foo/bar/baz")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.example.com/path2/foo")).toEqual([]);
  });
  // 与 TM, VM 一致
  it.concurrent("http*", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http*", "ok1"); // @include (glob *)
    expect(url.urlMatch("http://www.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.example.com/")).toEqual(["ok1"]);
  });
  // 与 GM, TM, VM 一致
  it.concurrent("/^.*?://.*?.example.com.*?$/", () => {
    const url = new UrlMatch<string>();
    url.addInclude("/^.*?://.*?.example.com.*?$/", "ok1"); // @include (regex)
    expect(url.urlMatch("https://www.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://www.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://api.example.com/foo/bar")).toEqual(["ok1"]);
    expect(url.urlMatch("https://api.foo.example.com/foo/bar")).toEqual(["ok1"]);
  });
  // 与 GM, TM, VM 一致
  it.concurrent("/^.*?://.*?.example.com.*?$/ case-insensitive", () => {
    const url = new UrlMatch<string>();
    url.addInclude("/^.*?://.*?.EXAMPLE.com.*?$/", "ok1"); // @include (regex)
    expect(url.urlMatch("https://www.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://www.example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("https://api.example.com/foo/bar")).toEqual(["ok1"]);
    expect(url.urlMatch("https://api.foo.example.com/foo/bar")).toEqual(["ok1"]);
  });

  describe.concurrent("https://*example.com/*", () => {
    it.concurrent("match", () => {
      const url = new UrlMatch<string>();
      url.addMatch("https://*example.com/*", "ok1");
      expect(url.urlMatch("https://example.com/")).toEqual(["ok1"]);
      expect(url.urlMatch("https://www.example.com/")).toEqual(["ok1"]);
      expect(url.urlMatch("https://123example.com/")).toEqual([]);
    });

    it.concurrent("include", () => {
      const url = new UrlMatch<string>();
      url.addInclude("https://*example.com/*", "ok1");
      expect(url.urlMatch("https://example.com/")).toEqual(["ok1"]);
      expect(url.urlMatch("https://www.example.com/")).toEqual(["ok1"]);
      expect(url.urlMatch("https://123example.com/")).toEqual(["ok1"]);
    });
  });
});

describe.concurrent("UrlMatch-match1", () => {
  const url = new UrlMatch<string>();
  url.addMatch("http://test.list.ggnb.top/search", "ok1"); // @match
  it.concurrent("match1", () => {
    expect(url.urlMatch("http://test.list.ggnb.top/search")).toEqual(["ok1"]);
    expect(url.urlMatch("http://test.list.ggnb.top/search?")).toEqual(["ok1"]); // 跟随TM
    expect(url.urlMatch("http://test.list.ggnb.top/search?foo=bar")).toEqual([]);
  });

  it.concurrent("port", () => {
    // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Match_patterns
    expect(url.urlMatch("http://test.list.ggnb.top:80/search")).toEqual(["ok1"]);
    expect(url.urlMatch("http://test.list.ggnb.top:443/search")).toEqual(["ok1"]);
  });

  url.addMatch("http://port.test.com:8000/search", "ok2"); // @match
  it.concurrent("match1-port", () => {
    expect(url.urlMatch("http://port.test.com:8000/search")).toEqual(["ok2"]);
    expect(url.urlMatch("http://port.test.com:3000/search?")).toEqual(["ok2"]); // 跟随TM
    expect(url.urlMatch("http://port.test.com:2000/search?foo=bar")).toEqual([]);
  });
});

describe.concurrent("UrlMatch-match2", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://blank.page/index.html", "ok1"); // @match
  it.concurrent("match2", () => {
    expect(url.urlMatch("https://blank.page/index.html")).toEqual(["ok1"]);
    expect(url.urlMatch("https://blank.page/index.html?")).toEqual(["ok1"]);
    expect(url.urlMatch("https://blank.page/index.html?a")).toEqual([]);
  });
});

describe.concurrent("UrlMatch-match3", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://blank.page/index.html?", "ok1"); // @match
  it.concurrent("match2", () => {
    expect(url.urlMatch("https://blank.page/index.html")).toEqual(["ok1"]);
    expect(url.urlMatch("https://blank.page/index.html?")).toEqual(["ok1"]); // 不跟随TM
    expect(url.urlMatch("https://blank.page/index.html?a")).toEqual([]);
  });
});

describe.concurrent("UrlMatch-match4", () => {
  const url = new UrlMatch<string>();
  // match pattern 不接受port
  // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Match_patterns
  // https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns?hl=en
  // 改为 glob * 处理
  url.addInclude("http://test.list.ggnb.top:80/search", "ok1"); // @include (glob *)
  url.addInclude("http://test.list.ggnb.top*/search", "ok2"); // @include (glob *)
  url.addInclude("http://test.list.ggnb.top:*/search", "ok3"); // @include (glob *)
  url.addInclude("http://localhost:3000/", "ok4"); // @include (glob *)
  url.addInclude("http://localhost:5000/*", "ok5"); // @include (glob *)
  it.concurrent("port1", () => {
    expect(url.urlMatch("http://test.list.ggnb.top:80/search")).toEqual(["ok1", "ok2", "ok3"]);
    expect(url.urlMatch("http://test.list.ggnb.top:81/search")).toEqual(["ok2", "ok3"]);
  });
  it.concurrent("port2", () => {
    expect(url.urlMatch("http://localhost:3000/")).toEqual(["ok4"]);
    expect(url.urlMatch("http://localhost:8000/")).toEqual([]);
    expect(url.urlMatch("http://localhost:3000/abc.html")).toEqual([]);
    expect(url.urlMatch("http://localhost:5000/")).toEqual(["ok5"]);
    expect(url.urlMatch("http://localhost:5000/abc.html")).toEqual(["ok5"]);
  });
});

describe.concurrent("UrlMatch-exclude", () => {
  it.concurrent("exclue-port", () => {
    const url = new UrlMatch<string>();
    url.addInclude("*://*/*", "ok3");
    url.addExclude("*:5244*", "ok3");
    expect(url.urlMatch("http://test.list.ggnb.top:5244/search")).toEqual([]);
    expect(url.urlMatch("http://test.list.ggnb.top:80/search")).toEqual(["ok3"]);
  });
});

const makeUrlMatcher = (uuid: string, matchesList: string[], excludeMatchesList: string[]) => {
  const urlMatcher = new UrlMatch<string>();
  urlMatcher.addRules(
    uuid,
    extractUrlPatterns([...matchesList.map((e) => `@include ${e}`), ...excludeMatchesList.map((e) => `@exclude ${e}`)])
  );
  return { urlMatcher };
};

describe.concurrent("UrlMatch-exclusion", () => {
  it.concurrent("exclusion-1", () => {
    const matchesList: string[] = ["*://**/*"];
    const excludeMatchesList: string[] = [
      "*://steamcommunity.com/*", // @match
      "*.jd.com/*", // @include glob *
      "*docs.google.com/*", // @include glob *
      "*://*.amazon.tld/*", // @include glob * (*://*.amazon.??*/*)
      "*shop*", // @include glob *
      "/.*(?<!test)store.*/", // @include regex
      "*/releases", // @include glob *
      "*/releases/*", // @include glob *
      "*:5244*", // @include glob *
    ];
    const uuid = uuidv4();
    const { urlMatcher } = makeUrlMatcher(uuid, matchesList, excludeMatchesList);
    expect(urlMatcher.urlMatch("https://foo.api.bar/baz")).toEqual([uuid]);
    expect(urlMatcher.urlMatch("https://steamcommunity.com/foo")).toEqual([]);
    expect(urlMatcher.urlMatch("https://jd.com/foo")).toEqual([uuid]);
    expect(urlMatcher.urlMatch("https://www.jd.com/foo")).toEqual([]);
    expect(urlMatcher.urlMatch("https://docs.google.com/foo")).toEqual([]);
    expect(urlMatcher.urlMatch("https://amazon.com/foo")).toEqual([uuid]);
    expect(urlMatcher.urlMatch("https://amazon.tld/foo")).toEqual([uuid]);
    expect(urlMatcher.urlMatch("https://www.amazon.co.uk/foo")).toEqual([]);
    expect(urlMatcher.urlMatch("https://www.amazon.com/foo")).toEqual([]);
    expect(urlMatcher.urlMatch("https://www.amazon.tld/foo")).toEqual([]);
    expect(urlMatcher.urlMatch("https://test.store.com/aaa")).toEqual([]);
    expect(urlMatcher.urlMatch("https://foo.api.bar:5244/baz")).toEqual([]);
  });
});

describe.concurrent("UrlMatch-Issue629", () => {
  it.concurrent("match-1", () => {
    const scriptUrlPatterns = extractUrlPatterns(["@match     http*://*example.com/*"]);
    const um = new UrlMatch<string>();
    um.addRules("ok1", scriptUrlPatterns);
    expect(um.urlMatch("https://www.example.com/cn/?v=example")).toEqual(["ok1"]);
    expect(um.urlMatch("https://example.com/")).toEqual(["ok1"]);
    expect(um.urlMatch("https://my-example.com/")).toEqual([]);
    expect(um.urlMatch("https://abcexample.com/")).toEqual([]);
  });
  it.concurrent("include-1", () => {
    const scriptUrlPatterns = extractUrlPatterns(["@include     http*://*example.com/*"]);
    const um = new UrlMatch<string>();
    um.addRules("ok1", scriptUrlPatterns);
    expect(um.urlMatch("https://www.example.com/cn/?v=example")).toEqual(["ok1"]);
    expect(um.urlMatch("https://example.com/")).toEqual(["ok1"]);
    expect(um.urlMatch("https://my-example.com/")).toEqual(["ok1"]);
    expect(um.urlMatch("https://abcexample.com/")).toEqual(["ok1"]);
  });
});

describe.concurrent("UrlMatch-port1 (match)", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://scriptcat.org/zh-CN/search", "ok1");
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search")).toEqual(["ok1"]);
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search?")).toEqual(["ok1"]); // 与TM一致
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search?foo=bar")).toEqual([]);
  });

  it.concurrent("port", () => {
    expect(url.urlMatch("https://scriptcat.org:80/zh-CN/search")).toEqual(["ok1"]);
  });
});

describe.concurrent("UrlMatch-port2 (match)", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://scriptcat.org:443/zh-CN/search", "ok1"); // 自动修正为 @match https://scriptcat.org/zh-CN/search
  url.addMatch("https://scriptcat.org*/zh-CN/search", "ok2"); // 自动修正为 @match https://scriptcat.org/zh-CN/search
  url.addMatch("https://scriptcat.org:*/zh-CN/search", "ok3"); // 自动修正为 @match https://scriptcat.org/zh-CN/search
  url.addMatch("http://localhost:3000/", "ok4"); // 自动修正为 @match http://localhost/
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://scriptcat.org:443/zh-CN/search")).toEqual(["ok1", "ok2", "ok3"]);
    expect(url.urlMatch("https://scriptcat.org:446/zh-CN/search")).toEqual(["ok1", "ok2", "ok3"]); // 与TM一致
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search")).toEqual(["ok1", "ok2", "ok3"]);
  });
  it.concurrent("case2", () => {
    expect(url.urlMatch("http://localhost:3000/")).toEqual(["ok4"]);
    expect(url.urlMatch("http://localhost:8000/")).toEqual(["ok4"]); // 与TM一致
    expect(url.urlMatch("http://localhost:3000/a")).toEqual([]);
    expect(url.urlMatch("http://localhost:8000/a")).toEqual([]);
    expect(url.urlMatch("http://localhost:3000/?x")).toEqual([]);
    expect(url.urlMatch("http://localhost:8000/?x")).toEqual([]);
    expect(url.urlMatch("http://localhost:3000/#x")).toEqual(["ok4"]);
    expect(url.urlMatch("http://localhost:8000/#x")).toEqual(["ok4"]);
  });
});

describe.concurrent("UrlMatch-port1 (include)", () => {
  const url = new UrlMatch<string>();
  url.addInclude("https://scriptcat.org/zh-CN/search", "ok1");
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search")).toEqual(["ok1"]);
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search?")).toEqual(["ok1"]); // 与TM一致
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search?foo=bar")).toEqual([]);
  });

  it.concurrent("port", () => {
    expect(url.urlMatch("https://scriptcat.org:80/zh-CN/search")).toEqual(["ok1"]);
  });
});

describe.concurrent("UrlMatch-port2 (include)", () => {
  const url = new UrlMatch<string>();
  url.addInclude("https://scriptcat.org:443/zh-CN/search", "ok1"); // @include https://scriptcat.org:443/zh-CN/search
  url.addInclude("https://scriptcat.org*/zh-CN/search", "ok2"); // @include https://scriptcat.org*/zh-CN/search
  url.addInclude("https://scriptcat.org:*/zh-CN/search", "ok3"); // @include https://scriptcat.org:*/zh-CN/search
  url.addInclude("http://localhost:3000/", "ok4");
  it.concurrent("match1", () => {
    expect(url.urlMatch("https://scriptcat.org:443/zh-CN/search")).toEqual(["ok1", "ok2", "ok3"]);
    expect(url.urlMatch("https://scriptcat.org:446/zh-CN/search")).toEqual(["ok2", "ok3"]); // 与TM一致
    expect(url.urlMatch("https://scriptcat.org/zh-CN/search")).toEqual(["ok2"]); // 与TM一致
  });
  it.concurrent("case2", () => {
    expect(url.urlMatch("http://localhost:3000/")).toEqual(["ok4"]);
    expect(url.urlMatch("http://localhost:8000/")).toEqual([]); // 与TM一致
  });
});

describe.concurrent("特殊情况", () => {
  it.concurrent("** (match)", () => {
    const url = new UrlMatch<string>();
    url.addMatch("*://**/*", "ok1"); // 自动修正为 @match *://*/*
    expect(url.urlMatch("http://www.example.com/")).toEqual(["ok1"]);
  });

  it.concurrent("** (include)", () => {
    const url = new UrlMatch<string>();
    url.addInclude("*://**/*", "ok1"); // 自动修正为 @match *://*/*
    expect(url.urlMatch("http://www.example.com/")).toEqual(["ok1"]);
  });

  it.concurrent("http* (match)", () => {
    const url = new UrlMatch<string>();
    url.addMatch("http*://example.com/*", "ok1"); // 自动修正为 @match *://example.com/*
    expect(url.urlMatch("https://example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://example.com/")).toEqual(["ok1"]);
  });

  it.concurrent("http* (include)", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http*://example.com/*", "ok1"); // @include http*://example.com/*
    expect(url.urlMatch("https://example.com/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://example.com/")).toEqual(["ok1"]);
  });
});

describe.concurrent("UrlInclude-1", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*://*.baidu.com/", "ok");
  url.addInclude("*://*.m.baidu.com/test*", "ok2");
  url.addInclude("*://*.test.m.baidu.com/lll*233", "ok3");
  url.addInclude("http://test.baidu.com/*", "ok4");
  url.addInclude("http://example.org/foo/bar.html", "ok5");
  url.addInclude("https://bbs.tampermonkey.net.cn/*", "ok6");
  url.addInclude("https://bbs.tampermonkey.net.cn/test/*", "ok66");
  url.addInclude("*://*/test/param?*", "ok7");
  url.addInclude("i.tampermonkey.net.cn/*", "ok8"); // @include i.tampermonkey.net.cn/* 在TM无效
  url.addInclude("*i.tampermonkey.net.cn/*", "ok9");
  url.addInclude("http://bbs.tampermonkey.net.cn/test?id=*", "ok10");
  it.concurrent("match", () => {
    expect(url.urlMatch("https://www.baidu.com/")).toEqual(["ok"]); // url参数永远有/
    expect(url.urlMatch("https://m.baidu.com/")).toEqual(["ok"]); // url参数永远有/
    expect(url.urlMatch("https://www.m.baidu.com/")).toEqual(["ok"]); // url参数永远有/
    expect(url.urlMatch("https://www.m.baidu.com/undefined")).toEqual([]);
    expect(url.urlMatch("http://test.m.baidu.com/test")).toEqual(["ok2"]);
    expect(url.urlMatch("http://test.m.baidu.com/test/233")).toEqual(["ok2"]);
    expect(url.urlMatch("http://test.m.baidu.com/test233")).toEqual(["ok2"]);
    expect(url.urlMatch("http://a.test.m.baidu.com/lll")).toEqual([]);
    expect(url.urlMatch("http://a.test.m.baidu.com/lll/a/233")).toEqual(["ok3"]);
    expect(url.urlMatch("http://a.test.m.baidu.com/lll/233")).toEqual(["ok3"]);
    expect(url.urlMatch("http://a.test.m.baidu.com/lll233")).toEqual(["ok3"]);
    expect(url.urlMatch("http://a.test.m.baidu.com/lll233end")).toEqual([]);
    expect(url.urlMatch("http://test.baidu.com/aaa")).toEqual(["ok4"]);
    expect(url.urlMatch("http://test.baidu.com/")).toEqual(["ok", "ok4"]);
    expect(url.urlMatch("http://example.org/foo/bar.html")).toEqual(["ok5"]);
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn/test/thread-63-1-1.html")).toEqual(["ok6", "ok66"]);
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn/forum-68-1.html")).toEqual(["ok6"]);
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn/")).toEqual(["ok6"]);
    expect(url.urlMatch("https://bbs.tampermonkey.net.cn/test/param?a=1&b=2")).toEqual(["ok6", "ok66", "ok7"]);
    expect(url.urlMatch("https://www.baidu.com/test/param?id=123")).toEqual(["ok7"]);
    expect(url.urlMatch("https://i.tampermonkey.net.cn/aa")).toEqual(["ok9"]); // 与TM一致
    expect(url.urlMatch("https://wwi.tampermonkey.net.cn/aa")).toEqual(["ok9"]);
    expect(url.urlMatch("http://bbs.tampermonkey.net.cn/test?id=1234124")).toEqual(["ok10"]);
  });
  it.concurrent("delete", () => {
    url.clearRules("ok5");
    expect(url.urlMatch("http://example.org/foo/bar.html")).toEqual([]);
    url.addInclude("http://example.org/foo/bar.html", "ok4");
    expect(url.urlMatch("http://example.org/foo/bar.html")).toEqual(["ok4"]);
    url.clearRules("ok5");
    expect(url.urlMatch("http://example.org/foo/bar.html")).toEqual(["ok4"]);
    url.clearRules("ok4");
    expect(url.urlMatch("http://example.org/foo/bar.html")).toEqual([]);
    expect(url.urlMatch("http://test.baidu.com/")).toEqual(["ok"]);
  });
  it.concurrent("tld 顶域测试 (include only - 1)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addInclude("*://*.test-tld.tld/", "ok9");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/

    expect(url.urlMatch("https://www.sub.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (match invalid - 1)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addMatch("*://*.test-tld.tld/", "ok9x");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual([]); // url参数永远有/

    expect(url.urlMatch("https://www.sub.test-tld.com/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.org.cn/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.co.uk/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.dk/")).toEqual([]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (include only - 2)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addInclude("*://*.test-tld.tld/*", "ok9");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/

    expect(url.urlMatch("https://www.sub.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (match invalid - 2)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addMatch("*://*.test-tld.tld/*", "ok9x");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual([]); // url参数永远有/

    expect(url.urlMatch("https://www.sub.test-tld.com/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.org.cn/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.co.uk/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.sub.test-tld.dk/")).toEqual([]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (include-k1)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addInclude("*.test-tld.tld/", "ok9");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (include-k2)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addInclude("*test-tld.tld/", "ok9");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (include-k3)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addInclude("*.tld/", "ok9");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual(["ok9"]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual(["ok9"]); // url参数永远有/
  });

  it.concurrent("tld 顶域测试 (include-k4)", () => {
    url.clearRules("ok9");
    url.clearRules("ok9x");
    url.addInclude("*.tld*", "ok9");
    expect(url.urlMatch("https://www.test-tld.com/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.org.cn/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.co.uk/")).toEqual([]); // url参数永远有/
    expect(url.urlMatch("https://www.test-tld.dk/")).toEqual([]); // url参数永远有/
  });

  it.concurrent("trump", () => {
    url.addInclude("*://*.x.com/*", "ok10"); // @include *://*.x.com/*
    expect(url.urlMatch("https://x.com/trump_chinese")).toEqual([]); // 与TM一致
    url.clearRules("ok10");
    url.addMatch("*://*.x.com/*", "ok10"); // @match *://*.x.com/*
    expect(url.urlMatch("https://x.com/trump_chinese")).toEqual(["ok10"]); // 与TM一致
    url.addExclude("*://*.x.com/*", "ok10"); // @exclude *://*.x.com/*
    expect(url.urlMatch("https://x.com/trump_chinese")).toEqual(["ok10"]); // 与TM一致
    url.addExclude("*://*x.com/*", "ok10"); // @exclude *://*x.com/*
    expect(url.urlMatch("https://x.com/trump_chinese")).toEqual([]); // 与TM一致
  });

  it.concurrent("多*", () => {
    url.addInclude("*://*.google*/search*", "ok11"); // 自动修正为 @include *://*.google*/search*
    expect(
      url.urlMatch(
        "https://www.google.com.hk/search?q=%E6%88%91&oq=%E6%88%91&aqs=edge.0.69i59j0i512l5j69i61l3.1416j0j4&sourceid=chrome&ie=UTF-8"
      )
    ).toEqual(["ok11"]);
  });
});

describe.concurrent("UrlInclude-2", () => {
  it.concurrent("http* (include)", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http*", "ok1");
    url.addInclude("*://*", "ok2");
    expect(url.urlMatch("http://www.http.com/")).toEqual(["ok1", "ok2"]); // url参数永远有/
    expect(
      url.urlMatch("https://pan.baidu.com/disk/home?from=newversion&stayAtHome=true#/all?path=%2F&vmode=list")
    ).toEqual(["ok1", "ok2"]);
    expect(url.urlMatch("https://github.com/CodFrm")).toEqual(["ok1", "ok2"]);
    url.addInclude("http*://example.com/*", "ok3");
    expect(url.urlMatch("https://example.com/")).toEqual(["ok1", "ok2", "ok3"]);
    expect(url.urlMatch("http://example.com/")).toEqual(["ok1", "ok2", "ok3"]);
  });
  it.concurrent("port (match)", () => {
    const url = new UrlMatch<string>();
    url.addMatch("http://domain:8080", "ok2"); // 自动修正为 @match http://domain:8080/
    expect(url.urlMatch("http://domain:8080/")).toEqual(["ok2"]); // 与TM一致
    expect(url.urlMatch("http://domain:8080/123")).toEqual([]);
  });
  it.concurrent("port (include)", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http://domain:8080", "ok2"); // @include http://domain:8080
    expect(url.urlMatch("http://domain:8080/")).toEqual([]); // 与TM一致
    expect(url.urlMatch("http://domain:8080/123")).toEqual([]);
  });
  it.concurrent("无/ (match)", () => {
    const url = new UrlMatch<string>();
    url.addMatch("http://domain2", "ok3"); // @match http://domain2
    url.addMatch("http://domain2*", "ok4"); // @match http://domain2*
    expect(url.urlMatch("http://domain2/")).toEqual(["ok3", "ok4"]); // 与TM一致
    expect(url.urlMatch("http://domain2.com/")).toEqual([]); // 与TM一致
    expect(url.urlMatch("http://domain2/123")).toEqual([]);
  });
  it.concurrent("无/ (include)", () => {
    const url = new UrlMatch<string>();
    url.addInclude("http://domain2", "ok3"); // @include http://domain2
    url.addInclude("http://domain2*", "ok4"); // @include http://domain2*
    expect(url.urlMatch("http://domain2/")).toEqual(["ok4"]); // 与TM一致
    expect(url.urlMatch("http://domain2.com/")).toEqual(["ok4"]);
    expect(url.urlMatch("http://domain2/123")).toEqual(["ok4"]);
  });
  it.concurrent("nomral (match)", () => {
    const url = new UrlMatch<string>();
    url.addMatch("*://*.bilibili.com/bangumi/play/*", "ok1");
    expect(url.urlMatch("https://www.bilibili.com/bangumi/play/ep691613")).toEqual(["ok1"]);
  });
  it.concurrent("nomral (include)", () => {
    const url = new UrlMatch<string>();
    url.addInclude("*://*.bilibili.com/bangumi/play/*", "ok1");
    expect(url.urlMatch("https://www.bilibili.com/bangumi/play/ep691613")).toEqual(["ok1"]);
  });
});

// 与 TM 一致
describe.concurrent("@match * (root only)", () => {
  const url = new UrlMatch<string>();
  url.addMatch("*", "ok1");
  it.concurrent("ok1", () => {
    expect(url.urlMatch("http://www.baidu.com/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("http://www.baidu.com/search")).toEqual([]);
    expect(url.urlMatch("http://my.apple.com.cn/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("http://my.apple.com.cn/home?page=1")).toEqual([]);
    expect(url.urlMatch("https://www.baidu.com/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://www.baidu.com/search")).toEqual([]);
    expect(url.urlMatch("https://my.apple.com.cn/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://my.apple.com.cn/home?page=1")).toEqual([]);
    expect(url.urlMatch("https://www.baidu.com:123/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://www.baidu.com:456/search")).toEqual([]);
    expect(url.urlMatch("https://my.apple.com.cn:7890/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://my.apple.com.cn:36901/home?page=1")).toEqual([]);
    expect(url.urlMatch("http://109.70.80.1/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/?")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/?")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/?a")).toEqual([]);
    expect(url.urlMatch("http://109.70.80.1:40/?a")).toEqual([]);
    expect(url.urlMatch("http://109.70.80.1/#page")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/#page")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/?#page")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/?#page")).toEqual(["ok1"]);
  });
});

describe.concurrent("@include * (all)", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*", "ok1");
  it.concurrent("ok1", () => {
    expect(url.urlMatch("http://www.baidu.com/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("http://www.baidu.com/search")).toEqual(["ok1"]);
    expect(url.urlMatch("http://my.apple.com.cn/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("http://my.apple.com.cn/home?page=1")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.baidu.com/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://www.baidu.com/search")).toEqual(["ok1"]);
    expect(url.urlMatch("https://my.apple.com.cn/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://my.apple.com.cn/home?page=1")).toEqual(["ok1"]);
    expect(url.urlMatch("https://www.baidu.com:123/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://www.baidu.com:456/search")).toEqual(["ok1"]);
    expect(url.urlMatch("https://my.apple.com.cn:7890/")).toEqual(["ok1"]); // url参数永远有/
    expect(url.urlMatch("https://my.apple.com.cn:36901/home?page=1")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/?")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/?")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/?a")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/?a")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/#page")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/#page")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1/?#page")).toEqual(["ok1"]);
    expect(url.urlMatch("http://109.70.80.1:40/?#page")).toEqual(["ok1"]);
  });
});

describe.concurrent("urlExclude urlMatch 1", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*://*.example.com/*", "ok1");
  url.addExclude("*://sub.example.com/*", "ok1");
  it.concurrent("exclude-subdomain", () => {
    expect(isUrlExcluded("http://www.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlExcluded("http://sub.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);

    expect(isUrlIncluded("http://www.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlIncluded("http://sub.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
  });
});

describe.concurrent("@exclude /REGEX/", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*://*.dummy1.com/*", "ok1");
  url.addExclude("*://sub.dummy1.com/*", "ok1");
  url.addInclude("*://*.dummy2.com/*", "ok2");
  url.addExclude("*://sub.dummy2.com/*", "ok2");
  url.addInclude("*://*.example.com/*", "ok1");
  url.addExclude("*://sub.example.com/*", "ok1");
  url.addExclude("/h\\d\\.example\\.com/", "ok1");
  it.concurrent("test R1", () => {
    expect(isUrlExcluded("http://www.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlExcluded("http://sub.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlExcluded("http://h7.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlExcluded("http://hl.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);

    expect(isUrlIncluded("http://www.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlIncluded("http://sub.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlIncluded("http://h7.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlIncluded("http://hl.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
  });
});

describe.concurrent("@include /REGEX/", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*://*.dummy1.com/*", "ok1");
  url.addExclude("*://sub.dummy1.com/*", "ok1");
  url.addInclude("*://*.dummy2.com/*", "ok2");
  url.addExclude("*://sub.dummy2.com/*", "ok2");
  url.addInclude("*://*.example.com/*", "ok1");
  url.addExclude("*://sub.example.com/*", "ok1");
  url.addInclude("/\\.h\\dample\\.com/", "ok1");
  it.concurrent("test R2", () => {
    expect(isUrlExcluded("http://www.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlExcluded("http://sub.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlExcluded("http://www.h7ample.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlExcluded("http://www.hlample.com/", url.rulesMap.get("ok1")!)).toEqual(true);

    expect(isUrlIncluded("http://www.example.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlIncluded("http://sub.example.com/", url.rulesMap.get("ok1")!)).toEqual(false);
    expect(isUrlIncluded("http://www.h7ample.com/", url.rulesMap.get("ok1")!)).toEqual(true);
    expect(isUrlIncluded("http://www.hlample.com/", url.rulesMap.get("ok1")!)).toEqual(false);
  });
});

describe.concurrent("通配符后的最后一段在网址中重复出现", () => {
  const url = new UrlMatch<string>();
  url.addMatch("https://example.com/*/", "match-slash");
  url.addMatch("https://example.com/*.html", "match-html");
  url.addInclude("https://example.com/*/", "include-slash");
  url.addInclude("*.html", "include-html");
  it.concurrent("最后一段匹配结尾", () => {
    expect(url.urlMatch("https://example.com/a/")).toEqual(["match-slash", "include-slash"]);
    expect(url.urlMatch("https://example.com/a/b/")).toEqual(["match-slash", "include-slash"]);
    expect(url.urlMatch("https://example.com/a.html/b.html")).toEqual(["match-html", "include-html"]);
  });
  it.concurrent("最后一段不在结尾时不匹配", () => {
    expect(url.urlMatch("https://example.com/a/b")).toEqual([]);
    expect(url.urlMatch("https://example.com/a.html/b")).toEqual([]);
  });
  it.concurrent("only ignores a trailing ? for an empty query", () => {
    expect(url.urlMatch("https://example.com/a.html/b.html?")).toEqual(["match-html", "include-html"]);
    expect(url.urlMatch("https://example.com/a.html?next=b.html?")).toEqual([]);
  });
  it.concurrent("keeps a nonempty query ending in ? when checking exclusions", () => {
    const page = "https://example.com/a.html?next=b.html?";
    for (const exclude of ["@exclude *.html", "@exclude-match https://example.com/*.html"]) {
      const rules = extractUrlPatterns(["@match https://example.com/*", exclude]);
      expect(isUrlIncluded(page, rules)).toBe(true);
    }
  });
  it.concurrent("最后一个 * 之后含 ? 时，整段匹配结尾", () => {
    const page = "https://example.com/?q=vv?";
    const include = extractUrlPatterns(["@include *v?"]);
    const exclude = extractUrlPatterns(["@match https://example.com/*", "@exclude *v?"]);
    expect(isUrlIncluded(page, include)).toBe(true);
    expect(isUrlIncluded(page, exclude)).toBe(false);
    expect(isUrlIncluded(`${page}x`, include)).toBe(false);

    const repeated = extractUrlPatterns(["@include *a?c"]);
    expect(isUrlIncluded("https://example.com/abcabc", repeated)).toBe(true);
    expect(isUrlIncluded("https://example.com/abcabc?", repeated)).toBe(true);
    expect(isUrlIncluded("https://example.com/abcabcd", repeated)).toBe(false);
  });
  it.concurrent("最后一个 * 之后含 ? 时，不与前面已匹配的内容重叠", () => {
    const rules = extractUrlPatterns(["@include *example.com/ab*b?"]);
    expect(isUrlIncluded("https://example.com/abc", rules)).toBe(false);
    expect(isUrlIncluded("https://example.com/abbc", rules)).toBe(true);
  });
  it.concurrent("exclude 同样生效", () => {
    const rules = extractUrlPatterns(["@match https://example.com/*", "@exclude https://example.com/*/edit"]);
    expect(isUrlIncluded("https://example.com/a/edit/b/edit", rules)).toBe(false);
    expect(isUrlIncluded("https://example.com/a/edit/b", rules)).toBe(true);
  });
});

describe.concurrent("invalid or unsupported glob #1271", () => {
  const url = new UrlMatch<string>();
  url.addInclude("*://*?*", "ok1");
  url.addInclude("*://*?page*", "ok2");
  it.concurrent("include *://*?*", () => {
    expect(url.urlMatch("http://www.example.com/?a=1")).toEqual(["ok1"]);
    expect(url.urlMatch("http://www.example.com/?page=1")).toEqual(["ok1", "ok2"]);
  });
});

describe.concurrent("findIneffectiveBlacklistLines 找出不会拦截所写网站的黑名单行", () => {
  // 期望值取自 UrlMatch 的真实结果：glob 要求整条网址匹配，而网址总带路径，只写到域名就匹配不上
  it.concurrent.each([
    ["https://*.example.com", "https://*.example.com/*"],
    ["*://example.com", "*://example.com/*"],
    ["*.example.com", "*.example.com/*"],
    ["*example.com", "*example.com/*"],
    ["*localhost:3000", "*localhost:3000/*"],
    ["example.com", "*://example.com/*"],
    ["example.com/*", "*://example.com/*"],
    ["example.com/docs", "*://example.com/docs"],
    ["https://example.com:8080", "https://example.com:8080/*"],
  ])("%s 不会生效，建议改为 %s", (line, suggestion) => {
    expect(findIneffectiveBlacklistLines([line])).toEqual([{ index: 0, line, suggestion }]);

    const url = new UrlMatch<string>();
    url.addInclude(line, "before");
    url.addInclude(suggestion, "after");
    const site = `https://${line
      .replace(/^.*:\/\//, "")
      .replace(/^\*\.?/, "www.")
      .replace(/\*$/, "")}`;
    const page = site.endsWith("/docs") ? site : `${site.replace(/\/$/, "")}/a/b`;
    expect(url.urlMatch(page)).toEqual(["after"]);
  });

  it.concurrent.each([
    "https://*.example.com/*",
    // 只拦截首页，仍是有效规则
    "https://*.example.com/",
    "https://example.com/docs/a",
    "https://example.com:8080/*",
    "*example.com*",
    "https://example.*",
    "*",
    "/example\\.com/",
    "file:///*",
  ])("%s 能匹配页面，不提示", (line) => {
    expect(findIneffectiveBlacklistLines([line])).toEqual([]);
  });

  // `*` 能跨过 `/`，这些行拦截的是路径的结尾；当成域名去补 `/*` 反而会让它们失效
  it.concurrent.each([
    ["*.pdf", "https://a.com/x.pdf"],
    ["*.HTML", "https://a.com/x.HTML"],
    ["*.user.js", "https://a.com/x.user.js"],
    ["*index.html", "https://a.com/index.html"],
    ["https://*.pdf", "https://a.com/x.pdf"],
    ["https://example.com*.pdf", "https://example.com/x.pdf"],
    ["*login", "https://a.com/login"],
    ["https://example.com*login", "https://example.com/login"],
  ])("%s 能拦截 %s，不提示", (line, page) => {
    const url = new UrlMatch<string>();
    url.addInclude(line, "line");
    expect(url.urlMatch(page)).toEqual(["line"]);
    expect(findIneffectiveBlacklistLines([line])).toEqual([]);
  });

  it.concurrent.each(["example", "*.epub", "https://*.com"])("%s 看不出是哪个网站时只指出行，不给修改建议", (line) => {
    expect(findIneffectiveBlacklistLines([line])).toEqual([{ index: 0, line, suggestion: undefined }]);
  });

  it.concurrent("行号按原文计算，空行不算问题", () => {
    expect(findIneffectiveBlacklistLines(["https://ok.example.com/*", "", " example.com "])).toEqual([
      { index: 2, line: "example.com", suggestion: "*://example.com/*" },
    ]);
  });
});
