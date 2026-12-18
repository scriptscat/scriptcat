import React, { useCallback, useState } from "react";
import type { SCRIPT_STATUS, SCMetadata } from "@App/app/repo/scripts";
import {
  SCRIPT_STATUS_ENABLE,
  SCRIPT_RUN_STATUS_RUNNING,
  SCRIPT_RUN_STATUS_ERROR,
  SCRIPT_TYPE_NORMAL,
  SCRIPT_TYPE_CRONTAB,
} from "@App/app/repo/scripts";
import { synchronizeClient, type ScriptLoading } from "@App/pages/store/features/script";
import { notify } from "@App/pages/components/ui/toast";
import { Switch } from "@App/pages/components/ui/switch";
import { Badge, badgeVariants } from "@App/pages/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@App/pages/components/ui/tooltip";
import { Button } from "@App/pages/components/ui/button";
import { EmptyState } from "@App/pages/components/ui/empty-state";
import { semTime } from "@App/locales/relative-date";
import { i18nName } from "@App/locales/locales";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cn } from "@App/pkg/utils/cn";
import { getNameAvatarTone, NameAvatar } from "@App/pages/components/NameAvatar";
import { describeFailure, useCheckUpdate, useCheckUpdateEntry } from "./checkUpdate";
import {
  Bug,
  Globe,
  RefreshCw,
  Play,
  Square,
  CircleArrowUp,
  CircleAlert,
  Check,
  Clock,
  Ellipsis,
  ExternalLink,
  House,
  Settings2,
  UploadCloud,
  Pencil,
  Download,
  Trash2,
  Package,
  Plus,
  SearchX,
} from "lucide-react";
import { preloadCloudScriptPlan } from "@App/pages/components/CloudScriptPlan";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@App/pages/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@App/pages/components/ui/alert-dialog";
import { preloadUserConfig } from "./preload";
import { toScriptSourcePage } from "@App/pkg/utils/url-utils";
import { nextTimeDisplay } from "@App/pkg/utils/cron";
import { useSystemConfig } from "@App/pages/options/hooks/useSystemConfig";

// ========== Tag 配色 ==========
// 分类标签 chip 取 --label-* 令牌族（src/index.css），明暗主题自动切换；详见 docs/references/design-tokens.md。
export function getTagColor(tag: string) {
  return getNameAvatarTone(tag);
}

// ========== EnableSwitch ==========
export const EnableSwitch = React.memo(
  ({
    status,
    enableLoading,
    onCheckedChange,
  }: {
    status: SCRIPT_STATUS;
    enableLoading: boolean | undefined;
    onCheckedChange: (checked: boolean) => void;
  }) => {
    // 开关本身即自解释（开/关），无需 Tooltip 提示——全应用其它 Switch 也均无提示。
    return (
      <Switch
        size="sm"
        checked={status === SCRIPT_STATUS_ENABLE}
        disabled={enableLoading}
        onCheckedChange={onCheckedChange}
      />
    );
  },
  (prev, next) => prev.status === next.status && prev.enableLoading === next.enableLoading
);
EnableSwitch.displayName = "EnableSwitch";

// ========== ScriptIcon ==========
// 从 metadata 中提取脚本图标 URL（@icon / @iconURL / @icon64 / @icon64URL）
function getScriptIconUrl(metadata?: SCMetadata): string | undefined {
  if (!metadata) return undefined;
  const [url] = metadata.icon || metadata.iconurl || metadata.icon64 || metadata.icon64url || [];
  return url;
}

export function ScriptIcon({
  name,
  metadata,
  iconUrl,
  size = 28,
  className,
}: {
  name: string;
  metadata?: SCMetadata;
  /** 直接指定图标 URL，优先于从 metadata 提取（popup 等场景已预先抽取好图标） */
  iconUrl?: string;
  size?: number;
  className?: string;
}) {
  const resolvedIcon = iconUrl ?? getScriptIconUrl(metadata);
  const [imgError, setImgError] = useState(false);
  const handleError = useCallback(() => setImgError(true), []);

  if (resolvedIcon && !imgError) {
    return (
      <img
        src={resolvedIcon}
        alt={name}
        onError={handleError}
        className={cn("rounded-md object-cover shrink-0", className)}
        style={{ width: size, height: size }}
      />
    );
  }

  const letter = name.charAt(0).toUpperCase();
  return (
    <NameAvatar seed={name} size={size} className={className}>
      {letter}
    </NameAvatar>
  );
}

// 仅允许 http/https 协议打开外部链接，避免脚本 metadata 注入 javascript:/data:/file: 等异常协议
function isSafeHttpUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// 打开外部链接（仅限 http/https）。脚本主页/站点图标等 URL 均来自脚本 metadata，不可信。
export function openExternalUrl(url: string | undefined) {
  if (isSafeHttpUrl(url)) window.open(url, "_blank");
}

// ========== 列表空状态 ==========
// 「一个脚本都没有」与「搜索/筛选没结果」要给不同出路：前者去新建或安装，后者清掉条件
export function ScriptListEmpty({
  filtered,
  onClearFilters,
  navigate,
}: {
  filtered: boolean;
  onClearFilters: () => void;
  navigate: (to: string) => void;
}) {
  const { t } = useTranslation();
  if (filtered) {
    return (
      <EmptyState
        data-testid="script-list-empty"
        icon={SearchX}
        title={t("script:no_matching_scripts")}
        description={t("script:no_matching_scripts_desc")}
        action={
          <Button variant="outline" size="sm" onClick={onClearFilters}>
            {t("clear_filter")}
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      data-testid="script-list-empty"
      icon={Package}
      title={t("no_scripts")}
      description={t("script:no_scripts_desc")}
      action={
        <div className="flex gap-2">
          <Button size="sm" onClick={() => navigate("/script/editor")}>
            <Plus />
            {t("script:create_script")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => openExternalUrl("https://scriptcat.org/search")}>
            {t("get_script")}
          </Button>
        </div>
      }
    />
  );
}

// ========== FaviconDots ==========
export const FaviconDots = React.memo(
  ({ favorites, maxShow = 5 }: { favorites?: ScriptLoading["favorite"]; maxShow?: number }) => {
    if (!favorites || favorites.length === 0) return null;
    const visible = favorites.slice(0, maxShow);
    const extra = favorites.length - maxShow;
    return (
      <div className="flex items-center gap-1.5">
        {visible.map((fav, i) => (
          <Tooltip key={i}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={fav.match}
                className="inline-flex items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                onClick={() => openExternalUrl(fav.website)}
              >
                {fav.icon ? (
                  <span className="relative inline-flex">
                    <span className="absolute z-0 bg-foreground inset-0 rounded-full" />
                    <img
                      src={fav.icon}
                      alt={fav.match}
                      className="relative z-1 w-3.5 h-3.5 rounded-full object-cover"
                    />
                  </span>
                ) : (
                  <Globe className="w-3.5 h-3.5 text-muted-foreground/50" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{fav.match}</TooltipContent>
          </Tooltip>
        ))}
        {extra > 0 && (
          <span className="text-[10px] text-muted-foreground ml-0.5">
            {"+"}
            {extra}
          </span>
        )}
      </div>
    );
  }
);
FaviconDots.displayName = "FaviconDots";

// ========== RunStatusBadge ==========
export function RunStatusBadge({ runStatus }: { runStatus?: string }) {
  const { t } = useTranslation();
  if (runStatus === SCRIPT_RUN_STATUS_RUNNING) {
    return (
      <div className="flex items-center gap-1.5">
        <div className="w-1.5 h-1.5 rounded-full bg-success" />
        <span className="text-xs text-success">{t("script:running")}</span>
      </div>
    );
  }
  if (runStatus === SCRIPT_RUN_STATUS_ERROR) {
    return (
      <div className="flex items-center gap-1.5">
        <div className="w-1.5 h-1.5 rounded-full bg-destructive" />
        <span className="text-xs text-destructive">{t("error")}</span>
      </div>
    );
  }
  // 停止 / 未运行 / 已完成
  return (
    <div className="flex items-center gap-1.5">
      <div className="w-1.5 h-1.5 rounded-full bg-muted-foreground/40" />
      <span className="text-xs text-muted-foreground">{t("stopped")}</span>
    </div>
  );
}

// ========== UpdateTimeCell ==========
// 检查更新就近放在「最后更新」列：默认常驻可见的刷新图标（不再 opacity-0 隐藏）。
// 状态来自本页的检查更新仓库，单个检查与批量检查都会反映到这里：
// 检查中 → 已是最新（短暂提示后恢复）/ 存在新版本 / 检查失败（点击查看详情，旁边的刷新图标重试）。
export const UpdateTimeCell = React.memo(({ script, emphasized }: { script: ScriptLoading; emphasized?: boolean }) => {
  const { t } = useTranslation();
  const { checkOne, openDetails } = useCheckUpdate();
  const entry = useCheckUpdateEntry(script.uuid);
  const phase = entry?.phase;

  const handleCheck = useCallback(() => {
    if (script.checkUpdateUrl) checkOne(script.uuid);
  }, [checkOne, script.uuid, script.checkUpdateUrl]);

  const time = script.updatetime ? semTime(new Date(script.updatetime)) : "-";
  const refreshButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={t("check_update")}
          onClick={handleCheck}
          className="text-muted-foreground opacity-60 transition-opacity hover:text-foreground hover:opacity-100"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{t("check_update")}</TooltipContent>
    </Tooltip>
  );

  let main: React.ReactNode;
  let showRefresh = false;
  if (phase === "checking") {
    main = (
      <span role="status" className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
        <RefreshCw className="w-3 h-3 animate-spin" />
        {t("script:update_check.checking")}
      </span>
    );
  } else if (phase === "latest") {
    main = (
      <span className="inline-flex items-center gap-1 text-xs text-success">
        <Check className="w-3 h-3" />
        {t("script:latest_version")}
      </span>
    );
  } else if (phase === "found") {
    /* 检查到新版本：直接取代时间展示「存在新版本」入口，点击可再次触发更新 */
    main = (
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={t("check_update")}
            onClick={handleCheck}
            className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-primary hover:underline"
          >
            <CircleArrowUp className="w-3 h-3" />
            {t("script:new_version_available")}
          </button>
        </TooltipTrigger>
        <TooltipContent>{t("check_update")}</TooltipContent>
      </Tooltip>
    );
  } else if (entry?.phase === "failed") {
    main = (
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => openDetails({ focusUuid: script.uuid })}
            className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-destructive hover:underline"
          >
            <CircleAlert className="w-3 h-3" />
            {t("script:update_check.failed")}
          </button>
        </TooltipTrigger>
        <TooltipContent>
          {t("script:update_check.failed_tooltip", { reason: describeFailure(entry.reason, t).title })}
        </TooltipContent>
      </Tooltip>
    );
    showRefresh = true;
  } else {
    // 强调用前景色加粗而非主色：主色在本列表示可点击（旁边的「存在新版本」入口就是主色）
    main = (
      <span className={cn("text-xs", emphasized ? "font-medium text-foreground" : "text-muted-foreground")}>
        {time}
      </span>
    );
    showRefresh = !!script.checkUpdateUrl;
  }

  return (
    <div className="flex items-center gap-1.5">
      <span className="inline-flex w-4">{/*fixed-width*/}</span>
      {main}
      {/* 固定宽度槽位：放空闲与失败时的小刷新图标，其余状态留空占位以保持列对齐 */}
      <span className="inline-flex w-4">{showRefresh && refreshButton}</span>
    </div>
  );
});
UpdateTimeCell.displayName = "UpdateTimeCell";

// ========== 行内操作 ==========
// 操作槽内的统一按钮外观。检查更新不在这里（见 UpdateTimeCell）。
type ActionButtonProps = React.ComponentPropsWithoutRef<typeof Button> & {
  label: string;
  destructive?: boolean;
  onPreload?: () => void;
};

// 透传 props + ref：使其可直接作为 Radix asChild 的 trigger（更多菜单即如此用），
// 让 trigger 语义/焦点/aria 落在真实按钮上，无需外包 div。
const ActionButton = ({
  label,
  onClick,
  destructive,
  disabled,
  onPreload,
  children,
  className,
  ref,
  ...rest
}: ActionButtonProps & { ref?: React.Ref<HTMLButtonElement> }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <Button
        ref={ref}
        variant="ghost"
        size="icon"
        aria-label={label}
        onClick={onClick}
        onPointerEnter={onPreload}
        onFocus={onPreload}
        disabled={disabled}
        className={cn("h-7 w-7", destructive && "hover:text-destructive focus-visible:text-destructive", className)}
        {...rest}
      >
        {children}
      </Button>
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>
);

/**
 * 列表行的固定三槽操作：编辑 / 运行·停止 / 更多。
 * 槽位数与脚本类型无关——普通脚本的运行槽渲染为等宽占位，使各行右缘始终对齐；
 * 条件性操作（主页、用户配置、云端上传、删除）收进「更多」，删除进二级菜单亦降低误触。
 */
export function ScriptRowActionSlots({
  script,
  navigate,
  onDelete,
  onRunStop,
}: {
  script: ScriptLoading;
  navigate: (to: string) => void;
  onDelete: (script: ScriptLoading) => void;
  onRunStop: (script: ScriptLoading) => void;
}) {
  const { t } = useTranslation();
  const [trashEnabled] = useSystemConfig("trash_enabled");
  const [confirmDelete, setConfirmDelete] = useState(false);
  // 回收站开启时删除可由撤销 toast 和回收站找回，不再二次确认；关闭或配置尚未读到时按不可撤销处理，先确认
  const requestDelete = () => (trashEnabled === true ? onDelete(script) : setConfirmDelete(true));
  const home = getScriptHomePage(script.metadata);
  const support = getScriptSupportUrl(script.metadata);
  const sourcePage = toScriptSourcePage(script.origin);
  const isBackground = script.type !== SCRIPT_TYPE_NORMAL;
  const isRunning = script.runStatus === SCRIPT_RUN_STATUS_RUNNING;
  const preloadUserConfigValues = () => void preloadUserConfig(script).catch(() => undefined);
  const preloadCloudPlan = () => void preloadCloudScriptPlan(script).catch(() => undefined);

  const openEditor = () => navigate(`/script/editor/${script.uuid}`);
  const openUserConfig = () => {
    preloadUserConfigValues();
    navigate(`/?userConfig=${script.uuid}`);
  };
  const openCloud = () => {
    preloadCloudPlan();
    navigate(`/?cloud=${script.uuid}`);
  };
  const exportSelf = () => {
    const id = notify.loading(t("editor:exporting"));
    void synchronizeClient.export([script.uuid]).then(() => notify.success(t("settings:export_success"), { id }));
  };

  // 运行槽在两套排布里都出现，故只写一次
  const runButton = (
    <ActionButton
      label={isRunning ? t("stop") : t("editor:run")}
      onClick={() => onRunStop(script)}
      disabled={script.actionLoading}
    >
      {isRunning ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
    </ActionButton>
  );

  return (
    <>
      {/* 宽窗口摊开全部操作；窄窗口它们会把脚本名挤没（#1698），故窄于断点时换成下面的紧凑排布。
          min-w 取满配 8 个按钮的宽度：条件按钮的有无会改变本区宽度，进而把左侧的更新时间列推得逐行参差。
          断点取 1192 而非 1000：摊开态比紧凑态多占 192px，在 1000px 切换会让名称骤然变窄，
          即「窗口拉宽反而更窄」；1192px 起摊开态的名称宽才不低于紧凑态在 1000px 时的宽度。
          加按钮时 min-w 与断点须同步加宽。 */}
      <span
        data-testid="row-actions-wide"
        className="hidden min-w-[252px] items-center justify-end gap-1 min-[1192px]:flex"
      >
        {home && (
          <ActionButton label={t("script:homepage")} onClick={() => openExternalUrl(home)}>
            <House className="w-3.5 h-3.5" />
          </ActionButton>
        )}
        {support && (
          <ActionButton label={t("script:support")} onClick={() => openExternalUrl(support)}>
            <Bug className="w-3.5 h-3.5" />
          </ActionButton>
        )}
        {script.config && (
          <ActionButton label={t("editor:user_config")} onPreload={preloadUserConfigValues} onClick={openUserConfig}>
            <Settings2 className="w-3.5 h-3.5" />
          </ActionButton>
        )}
        {script.metadata?.cloudcat && (
          <ActionButton label={t("editor:upload_to_cloud")} onPreload={preloadCloudPlan} onClick={openCloud}>
            <UploadCloud className="w-3.5 h-3.5" />
          </ActionButton>
        )}
        {isBackground && runButton}
        <ActionButton label={t("edit")} onClick={openEditor}>
          <Pencil className="w-3.5 h-3.5" />
        </ActionButton>
        <ActionButton label={t("export")} onClick={exportSelf}>
          <Download className="w-3.5 h-3.5" />
        </ActionButton>
        <ActionButton label={t("delete")} destructive onClick={requestDelete}>
          <Trash2 className="w-3.5 h-3.5" />
        </ActionButton>
      </span>

      <span data-testid="row-actions-compact" className="flex items-center gap-1 min-[1192px]:hidden">
        {/* 普通脚本没有运行按钮，留等宽占位让更多按钮在所有行对齐同一横坐标 */}
        {isBackground ? runButton : <span aria-hidden className="size-7 shrink-0" />}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ActionButton label={t("script:more_actions")}>
              <Ellipsis className="w-3.5 h-3.5" />
            </ActionButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuItem onClick={openEditor}>
              <Pencil />
              {t("edit")}
            </DropdownMenuItem>
            {sourcePage && (
              <DropdownMenuItem onClick={() => openExternalUrl(sourcePage.url)}>
                <SourceSiteIcon site={sourcePage.site} className="size-4" fallback={<ExternalLink />} />
                {t("script:view_on_site", { site: sourcePage.site })}
              </DropdownMenuItem>
            )}
            {home && (
              <DropdownMenuItem onClick={() => openExternalUrl(home)}>
                <House />
                {t("script:homepage")}
              </DropdownMenuItem>
            )}
            {support && (
              <DropdownMenuItem onClick={() => openExternalUrl(support)}>
                <Bug />
                {t("script:support")}
              </DropdownMenuItem>
            )}
            {script.config && (
              <DropdownMenuItem onPointerEnter={preloadUserConfigValues} onClick={openUserConfig}>
                <Settings2 />
                {t("editor:user_config")}
              </DropdownMenuItem>
            )}
            {script.metadata?.cloudcat && (
              <DropdownMenuItem onPointerEnter={preloadCloudPlan} onClick={openCloud}>
                <UploadCloud />
                {t("editor:upload_to_cloud")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={exportSelf}>
              <Download />
              {t("export")}
            </DropdownMenuItem>
            <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={requestDelete}>
              <Trash2 />
              {t("delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("script:confirm_delete_script_content", { name: i18nName(script) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("editor:cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => onDelete(script)}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ========== 脚本主页 / 反馈链接 ==========
const firstSafeUrl = (metadata: SCMetadata | undefined, keys: readonly string[]): string | undefined => {
  if (!metadata) return undefined;
  for (const key of keys) {
    const url = metadata[key]?.[0];
    if (url && isSafeHttpUrl(url)) return url;
  }
  return undefined;
};

export const getScriptHomePage = (metadata?: SCMetadata) =>
  firstSafeUrl(metadata, ["homepage", "homepageurl", "website", "source"]);

// supportURL 约定指向问题反馈页，与主页分开展示；@support 是它的同义写法
export const getScriptSupportUrl = (metadata?: SCMetadata) => firstSafeUrl(metadata, ["supporturl", "support"]);

// 只用随扩展打包的 logo，不远程拉站点图标；gf / github 是黑色单色图，暗色主题下反色，否则看不见。
// ScriptCat 不用 assets/logo.png：开发版和 beta 构建里那张会被替换成 beta 标识。
const SOURCE_SITE_LOGOS: Record<string, { path: string; mono: boolean }> = {
  "Greasy Fork": { path: "assets/logo/gf.png", mono: true },
  ScriptCat: { path: "assets/logo/scriptcat.png", mono: false },
  GitHub: { path: "assets/logo/github.png", mono: true },
  Gist: { path: "assets/logo/github.png", mono: true },
};

export function SourceSiteIcon({
  site,
  className,
  fallback = null,
}: {
  site: string;
  className?: string;
  fallback?: React.ReactNode;
}) {
  const logo = SOURCE_SITE_LOGOS[site];
  if (!logo) return fallback;
  return (
    <img
      src={chrome.runtime.getURL(logo.path)}
      alt=""
      aria-hidden
      className={cn("shrink-0", logo.mono && "dark:invert", className)}
    />
  );
}

// ========== SourceTag ==========
export const SourceTag = React.memo(
  ({ script }: { script: ScriptLoading }) => {
    const { t } = useTranslation();
    if (script.subscribeUrl) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="warning" className="shrink-0 text-[10px] px-1.5 py-0 cursor-default">
              {t("script:source_subscribe_link")}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>{decodeURIComponent(script.subscribeUrl)}</TooltipContent>
        </Tooltip>
      );
    }
    if (!script.origin) {
      return (
        <Badge variant="secondary" className="shrink-0 text-[10px] px-1.5 py-0 cursor-default">
          {t("script:source_local_script")}
        </Badge>
      );
    }
    const sourcePage = toScriptSourcePage(script.origin);
    if (sourcePage) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t("script:view_on_site", { site: sourcePage.site })}
              onClick={() => openExternalUrl(sourcePage.url)}
              className={cn(
                badgeVariants({ variant: "success" }),
                "shrink-0 cursor-pointer gap-1 px-1.5 py-0 text-[10px] hover:underline"
              )}
            >
              <SourceSiteIcon site={sourcePage.site} className="size-3" />
              {sourcePage.site}
              <ExternalLink aria-hidden className="size-2.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{decodeURIComponent(script.origin)}</TooltipContent>
        </Tooltip>
      );
    }
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="success" className="shrink-0 text-[10px] px-1.5 py-0 cursor-default">
            {t("script:source_script_link")}
          </Badge>
        </TooltipTrigger>
        <TooltipContent>{decodeURIComponent(script.origin)}</TooltipContent>
      </Tooltip>
    );
  },
  (prev, next) => prev.script.subscribeUrl === next.script.subscribeUrl && prev.script.origin === next.script.origin
);
SourceTag.displayName = "SourceTag";

// ========== 脚本类型标签文本 ==========
export function scriptTypeLabel(type: number, t: TFunction): string {
  if (type === SCRIPT_TYPE_NORMAL) return t("script:script_list.sidebar.normal_script");
  if (type === SCRIPT_TYPE_CRONTAB) return t("script:scheduled_script");
  return t("script:background_script");
}

// ========== 定时脚本下次运行时间 ==========
// 仅 crontab 脚本展示，复用安装页同款 nextTimeDisplay；Tooltip 显示完整文案与原始 cron 表达式。
export function ScheduleNextRun({ script, className }: { script: ScriptLoading; className?: string }) {
  const { t } = useTranslation();
  if (script.type !== SCRIPT_TYPE_CRONTAB) return null;
  const cron = script.metadata?.crontab?.[0];
  if (!cron) return null;
  const display = nextTimeDisplay(cron);
  // 槽位仅 140px，「下次运行 + 完整时间」会被截断；行内只保留时间（前置时钟图标已表意），
  // 完整文案与原始 cron 表达式放进 Tooltip，悬浮即可查看，截断也不丢信息。
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn("flex items-center gap-1 text-[11px] text-muted-foreground truncate", className)}>
          <Clock className="size-3 shrink-0" />
          <span className="truncate">{display}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <div>
          {t("script:next_run")} {display}
        </div>
        <div className="font-mono text-[10px] opacity-80">{cron}</div>
      </TooltipContent>
    </Tooltip>
  );
}
