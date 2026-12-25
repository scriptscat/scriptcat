import { useMemo, useState } from "react";
import { activeSponsorTiers, EMPTY_SPONSORS, type Sponsor, type SponsorPlacement } from "@App/pkg/sponsors";
import { useSystemConfig } from "./useSystemConfig";

/** 展示期以进入页面的时刻为准，停留期间不因到期而跳动。 */
export function useSponsorTiers(placement: SponsorPlacement) {
  const [data] = useSystemConfig("sponsors");
  const [now] = useState(Date.now);
  return useMemo(() => activeSponsorTiers(data ?? EMPTY_SPONSORS, placement, now), [data, placement, now]);
}

/** 从大席位里随机取一家，停留期间不变。 */
export function useRandomSponsor(placement: SponsorPlacement): Sponsor | undefined {
  const sponsors = useSponsorTiers(placement)[0]?.sponsors ?? [];
  const [seed] = useState(Math.random);
  return sponsors[Math.floor(seed * sponsors.length)];
}
