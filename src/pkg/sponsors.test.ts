import { afterEach, describe, expect, it, vi } from "vitest";
import { activeSponsorTiers, fetchSponsors, localizeSponsorText, parseSponsors, sponsorLogoUrl } from "./sponsors";

const logo = `/api/v1/system/sponsors/logos/${"a".repeat(64)}`;
const sponsor = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: { en: id },
  tagline: {},
  logo,
  logo_dark: "",
  url: `https://${id}.example/`,
  start_at: 1000,
  end_at: 2000,
  ...overrides,
});
const response = (sponsors: unknown[], style = "large") => ({
  placements: { welcome: true, about: true, sidebar: true, popup: false, docs_home: true },
  tiers: [{ id: "gold", style, name: { en: "Gold", "zh-CN": "金牌赞助" }, sponsors }],
});
const ids = (raw: unknown, placement: Parameters<typeof activeSponsorTiers>[1] = "about", now = 1500) =>
  activeSponsorTiers(parseSponsors(raw)!, placement, now).flatMap((tier) => tier.sponsors.map((item) => item.id));

afterEach(() => vi.unstubAllGlobals());

describe("赞助商数据解析", () => {
  it.each([
    ["跳转地址不是 https", { url: "http://bad.example/" }],
    ["跳转地址是脚本", { url: "javascript:alert(1)" }],
    ["Logo 指向其他网站", { logo: "https://evil.example/a.png" }],
    ["Logo 路径里夹带其他地址", { logo: `//evil.example${logo}` }],
    ["暗色 Logo 不合规", { logo_dark: "x.png" }],
    ["没有英文名称", { name: { "zh-CN": "坏" } }],
    ["名称不是文字", { name: { en: { toString: "x" } } }],
    ["没有展示时间", { start_at: undefined }],
  ])("%s 时只丢弃这一家", (_, overrides) => {
    expect(ids(response([sponsor("bad", overrides), sponsor("good")]))).toEqual(["good"]);
  });

  it.each([[undefined], [null], ["<html>"], [{}], [{ placements: {}, tiers: "x" }]])(
    "响应整体不合规（%j）时返回 undefined，由调用方保留旧数据",
    (raw) => {
      expect(parseSponsors(raw)).toBeUndefined();
    }
  );

  it("未知样式的级别不展示", () => {
    expect(ids(response([sponsor("a")], "huge"))).toEqual([]);
  });
});

describe("赞助商展示范围", () => {
  it("只展示在展示期内的，结束时刻起不再展示，end_at 为 0 表示长期", () => {
    const raw = response([
      sponsor("future", { start_at: 1501 }),
      sponsor("starting", { start_at: 1500 }),
      sponsor("ended", { end_at: 1500 }),
      sponsor("forever", { end_at: 0 }),
    ]);
    expect(ids(raw)).toEqual(["starting", "forever"]);
  });

  it("席位数按正在展示的计算，还没上线的不占名额", () => {
    const raw = response([
      sponsor("future", { start_at: 9000, end_at: 0 }),
      ...["a", "b", "c", "d"].map((id) => sponsor(id)),
    ]);
    expect(ids(raw)).toEqual(["a", "b", "c"]);
  });

  it("位置关闭时不展示；除关于页外只用大席位", () => {
    expect(ids(response([sponsor("a")]), "popup")).toEqual([]);
    expect(ids(response([sponsor("a")]), "sidebar")).toEqual(["a"]);
    expect(ids(response([sponsor("a")], "medium"), "sidebar")).toEqual([]);
    expect(ids(response([sponsor("a")], "medium"), "about")).toEqual(["a"]);
  });
});

describe("赞助商文字与图片地址", () => {
  it("界面语言没有时，中文回落到 zh-CN，其余回落到英文", () => {
    const text = { en: "Cloud", "zh-CN": "云" };
    expect(localizeSponsorText(text, "zh-CN")).toBe("云");
    expect(localizeSponsorText(text, "zh-TW")).toBe("云");
    expect(localizeSponsorText(text, "ja-JP")).toBe("Cloud");
    expect(localizeSponsorText({ "zh-CN": "云" }, "en-US")).toBe("");
  });

  it("Logo 只从扩展服务端加载", () => {
    expect(sponsorLogoUrl(logo)).toBe(`https://ext.scriptcat.org${logo}`);
  });
});

describe("拉取赞助商", () => {
  it("不携带任何参数，返回解析后的数据", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ code: 0, data: response([sponsor("a")]) }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const data = await fetchSponsors();
    expect(fetchMock).toHaveBeenCalledWith("https://ext.scriptcat.org/api/v1/system/sponsors");
    expect(data.tiers[0].sponsors[0].id).toBe("a");
  });

  it.each([
    ["服务端报错", { ok: false, status: 502, json: async () => ({}) }],
    ["返回内容不合规", { ok: true, json: async () => ({ code: -1 }) }],
  ])("%s 时抛出错误，不产生空数据", async (_, resp) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp)
    );
    await expect(fetchSponsors()).rejects.toThrow();
  });
});
