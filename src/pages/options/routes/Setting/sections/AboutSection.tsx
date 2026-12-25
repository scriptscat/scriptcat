import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Heart, Info } from "lucide-react";
import { DocumentationSite, ExtVersion } from "@App/app/const";
import { localePath } from "@App/locales/locales";
import { Button } from "@App/pages/components/ui/button";
import { versionCompare, VersionCompare } from "@App/pkg/utils/semver";
import { SettingCard } from "../../../components/SettingCard";
import { useSystemConfig } from "../../../hooks/useSystemConfig";
import { AboutSponsors } from "./AboutSponsors";

const REPOSITORY = "https://github.com/scriptscat/scriptcat";

export function AboutSection({ register }: { register: (id: string) => (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const docs = `${DocumentationSite}${localePath}/docs`;
  return (
    <SettingCard
      id="about"
      icon={Info}
      title={t("settings:about")}
      description={t("settings:about_desc")}
      register={register}
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-3">
          <img src={chrome.runtime.getURL("assets/logo.png")} alt="" className="size-11 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-sm font-semibold text-foreground">{"ScriptCat"}</span>
            <VersionStatus />
          </div>
          <Button asChild variant="outline" size="sm">
            <a
              href={`${docs}/change/${ExtVersion.includes("-") ? "beta-changelog/" : ""}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("settings:about_changelog")}
            </a>
          </Button>
        </div>
        <nav className="flex flex-wrap gap-x-4 gap-y-1 text-xs md:pl-14">
          <TextLink href={`${DocumentationSite}${localePath}/`}>{t("settings:about_website")}</TextLink>
          <TextLink href={`${docs}/use/use/`}>{t("user_guide")}</TextLink>
          <TextLink href={REPOSITORY}>{"GitHub"}</TextLink>
          <TextLink href="https://bbs.tampermonkey.net.cn/">{t("community_forum")}</TextLink>
          <TextLink href={`${REPOSITORY}/issues`}>{t("settings:about_feedback")}</TextLink>
          <TextLink href={`${REPOSITORY}/blob/main/LICENSE`}>
            {t("settings:about_license", { license: "GPLv3" })}
          </TextLink>
        </nav>
      </div>
      <AboutSponsors />
      <div className="flex flex-col gap-2.5 border-t border-border pt-3.5 md:flex-row md:items-center">
        <p className="flex flex-1 items-center gap-2 text-xs text-fg-secondary">
          <Heart aria-hidden="true" className="size-4 shrink-0 text-destructive" />
          {t("settings:about_support")}
        </p>
        <div className="flex gap-1.5">
          <Button asChild variant="ghost" size="sm" className="flex-1 md:flex-none">
            <a href={`${docs}/sponsor/#become-a-sponsor`} target="_blank" rel="noopener noreferrer">
              {t("settings:about_become_sponsor")}
            </a>
          </Button>
          <Button asChild variant="outline" size="sm" className="flex-1 md:flex-none">
            <a href={`${docs}/sponsor/#donate`} target="_blank" rel="noopener noreferrer">
              {t("settings:about_donate")}
            </a>
          </Button>
        </div>
      </div>
    </SettingCard>
  );
}

function VersionStatus() {
  const { t } = useTranslation();
  const [checkUpdate] = useSystemConfig("check_update");
  const latest = checkUpdate?.version;
  return (
    <span className="text-xs text-muted-foreground">
      {`v${ExtVersion}`}
      {latest &&
        (versionCompare(ExtVersion, latest) === VersionCompare.LESS ? (
          <>
            {" · "}
            <a
              href={`${REPOSITORY}/releases/tag/v${latest}`}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {`${t("popup:new_version_available")} v${latest}`}
            </a>
          </>
        ) : (
          <>
            {" · "}
            <span className="text-success-fg">{t("script:latest_version")}</span>
          </>
        ))}
    </span>
  );
}

function TextLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded py-0.5 text-fg-secondary outline-none transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {children}
    </a>
  );
}
