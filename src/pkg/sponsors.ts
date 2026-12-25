import { ExtServer } from "@App/app/const";

export type SponsorPlacement = "welcome" | "about" | "sidebar" | "popup";
export type SponsorStyle = "large" | "medium" | "small";
/** 语言 -> 文字，en 为兜底 */
export type SponsorText = Record<string, string>;

export type Sponsor = {
  id: string;
  name: SponsorText;
  tagline: SponsorText;
  logo: string; // 扩展服务端上的路径
  logoDark: string; // 空表示暗色主题也用 logo
  url: string;
  startAt: number; // ms
  endAt: number; // ms，不含当刻；0 表示长期
};

export type SponsorTier = {
  id: string;
  style: SponsorStyle;
  name: SponsorText;
  sponsors: Sponsor[];
};

export type SponsorData = {
  placements: Record<SponsorPlacement, boolean>;
  tiers: SponsorTier[];
};

export const EMPTY_SPONSORS: SponsorData = {
  placements: { welcome: false, about: false, sidebar: false, popup: false },
  tiers: [],
};

// 同时展示的上限，与 scriptcat-server 的席位数一致
const STYLE_CAPACITY: Record<SponsorStyle, number> = { large: 3, medium: 6, small: Infinity };

const LOGO_PATH = /^\/api\/v1\/system\/sponsors\/logos\/[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseText(value: unknown): SponsorText {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1])
  );
}

function isHttps(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const isLogoPath = (value: unknown): value is string => typeof value === "string" && LOGO_PATH.test(value);

function parseSponsor(raw: unknown): Sponsor[] {
  if (!isRecord(raw) || typeof raw.id !== "string") return [];
  const { id, logo, logo_dark: logoDark, url, start_at: startAt, end_at: endAt } = raw;
  const name = parseText(raw.name);
  if (!name.en || !isHttps(url) || !isLogoPath(logo)) return [];
  if (logoDark !== "" && !isLogoPath(logoDark)) return [];
  if (typeof startAt !== "number" || typeof endAt !== "number") return [];
  return [{ id, name, tagline: parseText(raw.tagline), logo, logoDark, url, startAt, endAt }];
}

function parseTier(raw: unknown): SponsorTier[] {
  if (!isRecord(raw) || typeof raw.id !== "string" || !Array.isArray(raw.sponsors)) return [];
  const { id, style } = raw;
  if (style !== "large" && style !== "medium" && style !== "small") return [];
  return [{ id, style, name: parseText(raw.name), sponsors: raw.sponsors.flatMap(parseSponsor) }];
}

/** 丢弃不合规的条目；响应整体不是赞助数据时返回 undefined。 */
export function parseSponsors(raw: unknown): SponsorData | undefined {
  if (!isRecord(raw) || !isRecord(raw.placements) || !Array.isArray(raw.tiers)) return undefined;
  const { welcome, about, sidebar, popup } = raw.placements;
  return {
    placements: {
      welcome: welcome === true,
      about: about === true,
      sidebar: sidebar === true,
      popup: popup === true,
    },
    tiers: raw.tiers.flatMap(parseTier),
  };
}

export async function fetchSponsors(): Promise<SponsorData> {
  const resp = await fetch(`${ExtServer}api/v1/system/sponsors`);
  if (!resp.ok) throw new Error(`sponsors request failed: HTTP ${resp.status}`);
  const body: unknown = await resp.json();
  const data = parseSponsors(isRecord(body) ? body.data : undefined);
  if (!data) throw new Error("sponsors response is malformed");
  return data;
}

/** 某个位置此刻应展示的级别（不含空级别）。关于页展示全部级别，其余位置只有大席位。 */
export function activeSponsorTiers(data: SponsorData, placement: SponsorPlacement, now: number): SponsorTier[] {
  if (!data.placements[placement]) return [];
  return data.tiers
    .filter((tier) => placement === "about" || tier.style === "large")
    .map((tier) => ({
      ...tier,
      sponsors: tier.sponsors
        .filter((item) => item.startAt <= now && (item.endAt === 0 || now < item.endAt))
        .slice(0, STYLE_CAPACITY[tier.style]),
    }))
    .filter((tier) => tier.sponsors.length > 0);
}

export function localizeSponsorText(text: SponsorText, language: string): string {
  return text[language] || (language.startsWith("zh") && text["zh-CN"]) || text.en || "";
}

export const sponsorLogoUrl = (path: string) => new URL(path, ExtServer).href;
