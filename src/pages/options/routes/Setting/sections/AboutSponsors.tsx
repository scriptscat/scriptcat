import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { SponsorLink } from "@App/pages/components/sponsors/SponsorLink";
import { SponsorLogo } from "@App/pages/components/sponsors/SponsorLogo";
import { SponsorTag } from "@App/pages/components/sponsors/SponsorTag";
import { localizeSponsorText, type Sponsor, type SponsorTier } from "@App/pkg/sponsors";
import { cn } from "@App/pkg/utils/cn";
import { useSponsorTiers } from "../../../hooks/useSponsorTiers";

export function AboutSponsors() {
  const { t, i18n } = useTranslation();
  const tiers = useSponsorTiers("about");
  if (tiers.length === 0) return null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-x-2 gap-y-0.5 sm:flex-row sm:items-center sm:justify-between">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
          {t("settings:about_sponsors")}
          <SponsorTag />
        </h3>
        <p className="text-xs text-muted-foreground">{t("settings:about_sponsors_privacy")}</p>
      </div>
      {tiers.map((tier) => (
        <section key={tier.id}>
          <h4 className="mb-2.5 flex items-center gap-2.5 text-xs font-normal text-muted-foreground after:h-px after:flex-1 after:bg-border">
            {localizeSponsorText(tier.name, i18n.language)}
          </h4>
          <TierSponsors tier={tier} language={i18n.language} />
        </section>
      ))}
    </div>
  );
}

function TierSponsors({ tier, language }: { tier: SponsorTier; language: string }) {
  const name = (sponsor: Sponsor) => localizeSponsorText(sponsor.name, language);
  const tagline = (sponsor: Sponsor) => localizeSponsorText(sponsor.tagline, language);

  if (tier.style === "large") {
    return (
      <ul className="flex justify-center">
        {tier.sponsors.map((sponsor) => (
          <li
            key={sponsor.id}
            className="w-1/3 min-w-0 border-y border-l border-border bg-background first:rounded-l-xl last:rounded-r-xl last:border-r"
          >
            <SponsorLink
              sponsor={sponsor}
              className="flex h-full flex-col items-center gap-2 rounded-[inherit] px-2 py-4 text-center transition-colors hover:bg-accent md:px-3.5 md:py-5"
            >
              <SponsorLogo sponsor={sponsor} className="size-9 rounded-[10px] md:size-10" />
              <span className="max-w-full truncate text-[13px] font-semibold text-foreground">{name(sponsor)}</span>
              <span className="line-clamp-2 text-xs text-muted-foreground">{tagline(sponsor)}</span>
            </SponsorLink>
          </li>
        ))}
      </ul>
    );
  }
  if (tier.style === "medium") {
    return (
      <ul className="grid grid-cols-2 gap-x-2 gap-y-0.5 lg:grid-cols-3">
        {tier.sponsors.map((sponsor) => (
          <li key={sponsor.id} className="min-w-0">
            <SponsorLink
              sponsor={sponsor}
              className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-accent"
            >
              <SponsorLogo sponsor={sponsor} className="size-7 rounded-[7px]" />
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-[13px] font-semibold text-foreground">{name(sponsor)}</span>
                <span className="truncate text-xs text-muted-foreground">{tagline(sponsor)}</span>
              </span>
            </SponsorLink>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <TwoLines total={tier.sponsors.length}>
      {tier.sponsors.map((sponsor) => (
        <li key={sponsor.id} className="max-w-full min-w-0">
          <SponsorLink
            sponsor={sponsor}
            className="flex h-6 items-center gap-1.5 rounded-md pr-2 pl-1 text-xs text-fg-secondary transition-colors hover:bg-accent hover:text-foreground"
          >
            <SponsorLogo sponsor={sponsor} className="size-[18px] rounded-[5px]" />
            <span className="truncate">{name(sponsor)}</span>
          </SponsorLink>
        </li>
      ))}
    </TwoLines>
  );
}

/** 超过两行时折叠，宽度变化后重新判断。 */
function TwoLines({ children, total }: { children: ReactNode; total: number }) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const list = listRef.current;
    if (!list || expanded) return;
    const observer = new ResizeObserver(() => setOverflowing(list.scrollHeight > list.clientHeight + 1));
    observer.observe(list);
    return () => observer.disconnect();
  }, [expanded, total]);

  return (
    <>
      <ul
        ref={listRef}
        // 键盘走到被折叠的那几家时展开，否则焦点落在看不见的链接上
        onFocus={(e) => {
          if (e.target.offsetTop - e.currentTarget.offsetTop >= e.currentTarget.clientHeight) setExpanded(true);
        }}
        className={cn("flex flex-wrap gap-x-1.5 gap-y-1", !expanded && "max-h-[52px] overflow-hidden")}
      >
        {children}
      </ul>
      {overflowing && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="mt-1.5 rounded text-xs text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {t("settings:about_expand_sponsors", { total })}
        </button>
      )}
    </>
  );
}
