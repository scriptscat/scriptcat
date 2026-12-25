import type { ComponentProps } from "react";
import { cn } from "@App/pkg/utils/cn";
import type { Sponsor } from "@App/pkg/sponsors";

/** 原样打开赞助商填写的地址，不追加参数，也不带来源。 */
export function SponsorLink({ sponsor, className, ...props }: { sponsor: Sponsor } & ComponentProps<"a">) {
  return (
    <a
      className={cn("min-w-0 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", className)}
      href={sponsor.url}
      rel="noopener noreferrer"
      target="_blank"
      {...props}
    />
  );
}
