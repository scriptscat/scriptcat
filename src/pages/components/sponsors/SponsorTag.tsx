import { useTranslation } from "react-i18next";
import { cn } from "@App/pkg/utils/cn";

/** 任何赞助内容旁边都要有的标记。 */
export function SponsorTag({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        "shrink-0 rounded border border-border px-1.5 text-[10px] font-normal leading-4 text-muted-foreground",
        className
      )}
    >
      {t("sponsor_tag")}
    </span>
  );
}
