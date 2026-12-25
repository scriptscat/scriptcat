import { useState } from "react";
import { sponsorLogoUrl, type Sponsor } from "@App/pkg/sponsors";
import { cn } from "@App/pkg/utils/cn";

/** 名称总在旁边，图片只作装饰；加载失败时换成名称首字。 */
export function SponsorLogo({ sponsor, className }: { sponsor: Sponsor; className: string }) {
  const [failed, setFailed] = useState(false);
  const classes = cn("shrink-0 object-cover", className);

  if (failed) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex items-center justify-center bg-muted text-[10px] font-semibold text-muted-foreground",
          classes
        )}
      >
        {Array.from(sponsor.name.en)[0]}
      </span>
    );
  }
  const image = (path: string, themeClass?: string) => (
    <img
      alt=""
      className={cn(classes, themeClass)}
      // 隐藏的那一张不会被下载
      loading="lazy"
      onError={() => setFailed(true)}
      src={sponsorLogoUrl(path)}
    />
  );
  return sponsor.logoDark ? (
    <>
      {image(sponsor.logo, "dark:hidden")}
      {image(sponsor.logoDark, "hidden dark:block")}
    </>
  ) : (
    image(sponsor.logo)
  );
}
