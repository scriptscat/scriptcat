import { useTranslation } from "react-i18next";
import { localizeSponsorText, type Sponsor } from "@App/pkg/sponsors";
import { cn } from "@App/pkg/utils/cn";
import { SponsorLink } from "./SponsorLink";
import { SponsorLogo } from "./SponsorLogo";
import { SponsorTag } from "./SponsorTag";

/**
 * 侧栏与弹窗里的单家赞助位。平时显示「赞助」标记，悬停或键盘聚焦时同一位置换成「隐藏」；
 * 触屏没有悬停，两者并排显示。
 */
export function SponsorSpot({
  sponsor,
  onHide,
  className,
  linkClassName,
  logoClassName,
}: {
  sponsor: Sponsor;
  onHide: () => void;
  className?: string;
  linkClassName: string;
  logoClassName: string;
}) {
  const { t, i18n } = useTranslation();
  return (
    <div className={cn("group relative flex min-w-0 items-center rounded-md", className)}>
      <SponsorLink sponsor={sponsor} className={cn("flex flex-1 items-center rounded-md", linkClassName)}>
        <SponsorLogo sponsor={sponsor} className={logoClassName} />
        <span className="min-w-0 flex-1 truncate">{localizeSponsorText(sponsor.name, i18n.language)}</span>
        <SponsorTag className="[@media(hover:hover)]:group-focus-within:invisible [@media(hover:hover)]:group-hover:invisible" />
      </SponsorLink>
      <button
        type="button"
        onClick={onHide}
        aria-label={t("sponsor_hide_label")}
        className="rounded px-1.5 text-[11px] leading-5 text-fg-secondary outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 [@media(hover:hover)]:absolute [@media(hover:hover)]:right-1.5 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100"
      >
        {t("sponsor_hide")}
      </button>
    </div>
  );
}
