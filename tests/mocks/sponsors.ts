import type { Sponsor, SponsorData, SponsorStyle } from "@App/pkg/sponsors";

export function makeSponsor(id: string, overrides: Partial<Sponsor> = {}): Sponsor {
  return {
    id,
    name: { en: id },
    tagline: { en: `${id} tagline` },
    logo: `/api/v1/system/sponsors/logos/${"a".repeat(64)}`,
    logoDark: "",
    url: `https://${id.toLowerCase()}.example/`,
    startAt: 0,
    endAt: 0,
    ...overrides,
  };
}

export function makeSponsorData(tiers: Partial<Record<SponsorStyle, Sponsor[]>>): SponsorData {
  return {
    placements: { welcome: true, about: true, sidebar: true, popup: true },
    tiers: (Object.keys(tiers) as SponsorStyle[]).map((style) => ({
      id: style,
      style,
      name: { en: `${style} tier` },
      sponsors: tiers[style]!,
    })),
  };
}
