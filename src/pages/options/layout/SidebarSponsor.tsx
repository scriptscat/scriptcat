import { useTranslation } from "react-i18next";
import { SponsorSpot } from "@App/pages/components/sponsors/SponsorSpot";
import { notify } from "@App/pages/components/ui/toast";
import { useRandomSponsor } from "../hooks/useSponsorTiers";
import { useSystemConfig } from "../hooks/useSystemConfig";

/** 窗口太矮时让位给导航菜单。 */
export function SidebarSponsor() {
  const { t } = useTranslation();
  const sponsor = useRandomSponsor("sidebar");
  const [show, setShow] = useSystemConfig("show_sponsor");
  if (!sponsor || !show) return null;

  return (
    <div className="hidden px-2 pt-2 [@media(min-height:720px)]:block">
      <SponsorSpot
        sponsor={sponsor}
        onHide={() => {
          setShow(false);
          notify.info(t("sponsor_hidden"));
        }}
        className="hover:bg-sidebar-accent focus-within:bg-sidebar-accent"
        linkClassName="h-8 gap-2.5 px-3 text-xs text-fg-secondary"
        logoClassName="size-[18px] rounded-[5px]"
      />
    </div>
  );
}
