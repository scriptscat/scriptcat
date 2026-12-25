import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SponsorLink } from "@App/pages/components/sponsors/SponsorLink";
import { SponsorLogo } from "@App/pages/components/sponsors/SponsorLogo";
import { SponsorTag } from "@App/pages/components/sponsors/SponsorTag";
import { systemConfig } from "@App/pages/store/global";
import { activeSponsorTiers, localizeSponsorText, type Sponsor } from "@App/pkg/sponsors";
import { cn } from "@App/pkg/utils/cn";

/** 只在打开时读一次本地数据：之后才拉取到的不插入，避免弹窗跳动。 */
export function useWelcomeSponsors(): Sponsor[] {
  const [sponsors, setSponsors] = useState<Sponsor[]>([]);
  useEffect(() => {
    let closed = false;
    void systemConfig.getSponsors().then((data) => {
      if (!closed) setSponsors(activeSponsorTiers(data, "welcome", Date.now())[0]?.sponsors ?? []);
    });
    return () => {
      closed = true;
    };
  }, []);
  return sponsors;
}

/** 欢迎弹窗贴底的页脚带；负边距抵消弹窗自身的内边距。 */
export function WelcomeSponsors({ sponsors, className }: { sponsors: Sponsor[]; className?: string }) {
  const { t, i18n } = useTranslation();
  if (sponsors.length === 0) return null;
  return (
    <section className={cn("-mx-6 -mb-6 border-t border-border bg-muted/45 px-3.5 pt-3 pb-3.5", className)}>
      <h3 className="mb-1.5 flex items-center justify-center gap-1.5 text-[11px] font-normal text-muted-foreground">
        {t("guide:welcome_sponsors")}
        <SponsorTag />
      </h3>
      <ul className="flex justify-center gap-1">
        {sponsors.map((sponsor) => (
          <li key={sponsor.id} className="w-1/3 min-w-0">
            <SponsorLink
              sponsor={sponsor}
              className="flex h-full flex-col items-center gap-1 rounded-md px-1.5 py-2 text-center transition-colors hover:bg-card dark:hover:bg-accent"
            >
              <span className="flex max-w-full flex-col items-center gap-1 sm:flex-row sm:gap-1.5">
                <SponsorLogo sponsor={sponsor} className="size-5 rounded-[5px]" />
                <span className="max-w-full truncate text-xs font-semibold text-foreground">
                  {localizeSponsorText(sponsor.name, i18n.language)}
                </span>
              </span>
              <span className="line-clamp-2 text-[11px] leading-4 text-muted-foreground">
                {localizeSponsorText(sponsor.tagline, i18n.language)}
              </span>
            </SponsorLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
