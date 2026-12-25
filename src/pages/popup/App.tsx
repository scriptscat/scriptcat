import { useState, useEffect, useRef, useCallback } from "react";
import { Accordion as AccordionPrimitive, Collapsible as CollapsiblePrimitive } from "radix-ui";
import {
  Settings,
  Bell,
  MoreVertical,
  ChevronDown,
  Menu as MenuIcon,
  Pencil,
  MinusCircle,
  PlusCircle,
  Trash2,
  RefreshCw,
  Search,
  Play,
  Square,
  Loader2,
  Plus,
  Bug,
  BookOpen,
  MessageCircle,
  SlidersHorizontal,
  CircleDot,
} from "lucide-react";
import { GithubIcon } from "../components/icons/GithubIcon";
import { Switch } from "../components/ui/switch";
import { Input } from "../components/ui/input";
import { SearchInput } from "../components/ui/search-input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "../components/ui/dropdown-menu";
import { Popconfirm } from "../components/ui/popconfirm";
import {
  usePopupData,
  getVisibleMenuItems,
  ExtVersion,
  VersionCompare,
  versionCompare,
  type ScriptProvider,
} from "./usePopupData";
import type {
  MenuClickEventInit,
  ScriptMenu,
  ScriptMenuItem,
  TPopupPageStatus,
} from "@App/app/service/service_worker/types";
import { serializeMenuEvent } from "@App/pkg/utils/menu_event";
import { ScriptIcon } from "@App/pages/options/routes/ScriptList/components";
import PopupWarnings from "./PopupWarnings";
import { SponsorSpot } from "../components/sponsors/SponsorSpot";
import { notify } from "../components/ui/toast";
import type { Sponsor } from "@App/pkg/sponsors";
import { SCRIPT_RUN_STATUS_RUNNING, SCRIPT_RUN_STATUS_ERROR } from "@App/app/repo/scripts";
import { Discord, DocumentationSite } from "@App/app/const";
import { isChineseUser, localePath } from "@App/locales/locales";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { cn } from "@App/pkg/utils/cn";
import { sanitizeHTML } from "@App/pkg/utils/sanitize";
import { collectUserAgentHints, describeUserAgent, type UserAgentHints } from "@App/pkg/utils/user_agent";
import { usePreventEvent } from "../components/ui/use-prevent-event";

export default function App() {
  const { t } = useTranslation();
  const data = usePopupData();

  // accessKey 键盘快捷键：基于全量脚本注册，确保对被截断/搜索过滤掉的脚本同样生效
  const { handleMenuClick, allScripts } = data;
  useEffect(() => {
    const checkItems = new Map<string, { uuid: string; key: string; menus: ScriptMenuItem[]; isInput: boolean }>();
    for (const script of allScripts) {
      const visibleMenus = getVisibleMenuItems(script.menus);
      for (const menuItem of visibleMenus) {
        const accessKey = menuItem.options?.accessKey;
        if (typeof accessKey === "string") {
          const isInput = Boolean(menuItem.options?.inputType);
          const sameGroup = script.menus.filter(
            (m) => m.groupKey === menuItem.groupKey && Boolean(m.options?.inputType) === isInput
          );
          checkItems.set(`${script.uuid}:${menuItem.groupKey}`, {
            uuid: script.uuid,
            key: accessKey.toUpperCase(),
            menus: sameGroup,
            isInput,
          });
        }
      }
    }
    if (!checkItems.size) return;
    const listener = (e: KeyboardEvent) => {
      // 焦点位于输入框/文本域/下拉/可编辑元素时跳过，避免用户打字误触脚本菜单快捷键
      const target = e.target as HTMLElement | null;
      if (target?.matches?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
      const keyUpper = e.key.toUpperCase();
      checkItems.forEach(({ uuid, key, menus, isInput }) => {
        if (keyUpper === key) void handleMenuClick(uuid, menus, undefined, isInput ? undefined : serializeMenuEvent(e));
      });
    };
    document.addEventListener("keypress", listener);
    return () => document.removeEventListener("keypress", listener);
  }, [allScripts, handleMenuClick]);

  if (data.loading) {
    return (
      <div className="w-full flex items-center justify-center bg-background text-foreground py-20">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    // 高度交给浏览器：popup 窗口按内容自适应、超出窗口上限时由文档滚动。不能写死 600px 上限——
    // 窗口上限是 600 DIP，缩放 125% 时只有 480 CSS px，写死会把页眉页脚挤出可视区(#1800)；
    // 也不能用 vh 当上限，自适应时视口高度依赖内容，会被夹到最小高度。
    // 内容高度同样不能依赖视口（min-h-screen 等）：窗口高=内容高，内容又被撑到窗口高，窗口就只增不减，
    // 展开分组再收起后底部留下空白。页脚因此用 fixed 贴视口底（移动端整屏 popup 也贴底），pb-9 为它留位。
    <div className="w-full pb-9 flex flex-col bg-background text-foreground">
      {/* 吸顶区域：警告、黑名单、Header、错误/公告、搜索 */}
      <div className="shrink-0 sticky top-0 z-10 bg-background">
        {/* 顶部警告区：UserScripts API 不可用引导 / 申请权限 / Edge 移动端二维码 / 黑名单 */}
        <PopupWarnings />
        {/* 本页不会运行脚本时说明原因，取代「列出一堆并没有在跑的脚本」 */}
        {data.pageStatus !== "ok" && (
          <div className="px-4 py-2 bg-warning-bg text-warning-fg text-xs font-medium border-b border-border">
            {getPageStatusMessage(data.pageStatus, t)}
          </div>
        )}
        <Header
          isEnableScript={data.isEnableScript}
          onToggleEnableScript={data.handleToggleEnableScript}
          onOpenSettings={data.handleOpenSettings}
          checkUpdate={data.checkUpdate}
          onNotificationClick={data.handleNotificationClick}
          onCreateScript={data.handleCreateScript}
          onMenuCheckUpdate={data.handleMenuCheckUpdate}
          onGetMoreScript={data.handleGetMoreScript}
        />
        {/* 错误提示 */}
        {data.errorMessage && (
          <div className="px-4 py-2 border-b border-border bg-destructive/10 text-destructive text-xs">
            {data.errorMessage}
          </div>
        )}
        {/* 通知公告面板 */}
        {data.showAlert && data.checkUpdate.notice && (
          <div className="px-4 py-2 border-b border-border bg-primary-light">
            <div
              className="text-xs text-foreground"
              dangerouslySetInnerHTML={{ __html: sanitizeHTML(data.checkUpdate.notice) }}
            />
          </div>
        )}
        {data.showSearch && <SearchBar value={data.searchQuery} onChange={data.handleSearch} />}
      </div>
      <div>
        <AccordionPrimitive.Root
          type="multiple"
          defaultValue={data.fullBackScriptCount > 0 ? ["current", "background"] : ["current"]}
        >
          <Section
            id="current"
            title={t("popup:current_page_scripts")}
            enabledCount={data.enabledScriptCount}
            totalCount={data.fullScriptCount}
            compact={data.popupCompactLayout}
          >
            {data.scriptList.map((script) => (
              <ScriptRow
                key={script.uuid}
                script={script}
                host={data.host}
                isPageScript
                menuExpandNum={data.menuExpandNum}
                compact={data.popupCompactLayout}
                onToggle={data.handleToggleScript}
                onDelete={data.handleDeleteScript}
                trashEnabled={data.trashEnabled}
                onOpenEditor={data.handleOpenEditor}
                onOpenScriptSettings={data.handleOpenScriptSettings}
                onOpenUserConfig={data.handleOpenUserConfig}
                onExcludeFromMatch={data.handleExcludeFromMatch}
                onOnlyRunOnUrl={data.handleOnlyRunOnUrl}
                onAllowUrl={data.handleAllowUrl}
                onMenuClick={data.handleMenuClick}
              />
            ))}
            {data.canExpandCurrent && (
              <ShowMoreButton
                count={data.remainingCurrentCount}
                expanded={data.isCurrentExpanded}
                onClick={() => data.handleToggleExpand("current")}
              />
            )}
            {data.fullScriptCount === 0 && <EmptyHint>{t("no_data")}</EmptyHint>}
          </Section>
          <Divider />
          <Section
            id="background"
            title={t("popup:enabled_background_scripts")}
            enabledCount={data.enabledBackScriptCount}
            totalCount={data.fullBackScriptCount}
            runningSummary={data.backRunningCount > 0 ? `${data.backRunningCount} ${t("script:running")}` : undefined}
            compact={data.popupCompactLayout}
          >
            {data.backScriptList.map((script) => (
              <ScriptRow
                key={script.uuid}
                script={script}
                isPageScript={false}
                menuExpandNum={data.menuExpandNum}
                compact={data.popupCompactLayout}
                onToggle={data.handleToggleScript}
                onDelete={data.handleDeleteScript}
                trashEnabled={data.trashEnabled}
                onOpenEditor={data.handleOpenEditor}
                onOpenScriptSettings={data.handleOpenScriptSettings}
                onOpenUserConfig={data.handleOpenUserConfig}
                onMenuClick={data.handleMenuClick}
                onRun={data.handleRunScript}
                onStop={data.handleStopScript}
              />
            ))}
            {data.canExpandBack && (
              <ShowMoreButton
                count={data.remainingBackCount}
                expanded={data.isBackExpanded}
                onClick={() => data.handleToggleExpand("background")}
              />
            )}
            {data.fullBackScriptCount === 0 && <EmptyHint>{t("no_data")}</EmptyHint>}
          </Section>
        </AccordionPrimitive.Root>
      </div>
      <Footer
        checkUpdate={data.checkUpdate}
        checkUpdateStatus={data.checkUpdateStatus}
        sponsor={data.sponsor}
        onHideSponsor={data.handleHideSponsor}
        onVersionClick={data.handleVersionClick}
      />
    </div>
  );
}

// ========== Header ==========
function Header({
  isEnableScript,
  onToggleEnableScript,
  onOpenSettings,
  checkUpdate,
  onNotificationClick,
  onCreateScript,
  onMenuCheckUpdate,
  onGetMoreScript,
}: {
  isEnableScript: boolean;
  onToggleEnableScript: (val: boolean) => void;
  onOpenSettings: () => void;
  checkUpdate: { notice: string; isRead: boolean };
  onNotificationClick: () => void;
  onCreateScript: () => void;
  onMenuCheckUpdate: () => void;
  onGetMoreScript: (provider?: ScriptProvider) => void;
}) {
  const { t } = useTranslation();
  const hasUnreadNotice = !checkUpdate.isRead;

  return (
    <header className="h-12 px-4 flex items-center gap-2.5 bg-card border-b border-border">
      <img src={chrome.runtime.getURL("assets/logo.png")} alt="ScriptCat" className="w-6 h-6 shrink-0" />
      <h1 className="text-[15px] font-semibold text-foreground">{"ScriptCat"}</h1>
      <div className="flex-1" />
      <Switch checked={isEnableScript} onCheckedChange={onToggleEnableScript} />
      <HeaderIconButton aria-label={t("settings")} onClick={onOpenSettings}>
        <Settings className="w-4 h-4" />
      </HeaderIconButton>
      {/* 没有公告时点铃铛什么也看不到，直接不显示(#1625) */}
      {checkUpdate.notice && (
        <HeaderIconButton aria-label={t("notifications")} badge={hasUnreadNotice} onClick={onNotificationClick}>
          <Bell className="w-4 h-4" />
        </HeaderIconButton>
      )}
      <MoreMenu
        onCreateScript={onCreateScript}
        onMenuCheckUpdate={onMenuCheckUpdate}
        onGetMoreScript={onGetMoreScript}
      />
    </header>
  );
}

function HeaderIconButton({
  children,
  badge = false,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { badge?: boolean }) {
  return (
    <button
      type="button"
      className="relative w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors"
      {...props}
    >
      {children}
      {badge && <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-destructive" />}
    </button>
  );
}

// ========== More Menu (匹配设计稿 DropdownPanel - More Menu) ==========
const MORE_MENU_SIDE_OFFSET = 4;
const MORE_MENU_EDGE_GAP = 8;

// popup 窗口高度跟着文档内容走，而菜单是 portal 里的 fixed 浮层，不计入文档高度：本页内容很短时（如浏览器
// 不允许运行脚本的页面）窗口只有两百多像素，菜单下半截被窗口截掉(#1881)。菜单挂上时把文档撑到菜单底边以下，
// 浏览器随之把窗口拉高；菜单开始关闭时退回打开前的高度，过渡结束再撤掉内联值，窗口缩回原高。
// 窗口逐帧跟随 min-height，popup.html 给它的过渡就是窗口伸缩的动画。
// 菜单此刻的位置已被 Radix 按矮窗口挤过，不能拿来算，所以用按钮底边 + 间距 + 菜单自身高度；
// 用 px 而不是视口单位，避免内容高度依赖窗口高度（见 App 根容器的注释）。
function useMenuWindowHeight() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef(false);
  const baseHeightRef = useRef(0);
  const reserveMenuHeight = useCallback((content: HTMLDivElement | null) => {
    // 菜单每次重渲染都会以 null→节点 重挂 ref，收起只在 onOpenChange 里做；
    // 关闭后的退出动画期间菜单仍在、也会重挂，此时不能再撑回去
    if (!content || !triggerRef.current || !openRef.current) return;
    const root = document.documentElement;
    const menuBottom = triggerRef.current.getBoundingClientRect().bottom + MORE_MENU_SIDE_OFFSET + content.offsetHeight;
    const target = Math.ceil(menuBottom + MORE_MENU_EDGE_GAP);
    if (!root.style.minHeight) {
      baseHeightRef.current = root.scrollHeight;
      // 内容本来就放得下菜单时不碰窗口
      if (target <= baseHeightRef.current) return;
      // 过渡要从当前高度起步，否则从样式表的 150px 起跳，前一段窗口不动；落定起点这一下不能带过渡
      root.style.transition = "none";
      root.style.minHeight = `${baseHeightRef.current}px`;
      root.getBoundingClientRect();
      root.style.transition = "";
    }
    root.style.minHeight = `${target}px`;
  }, []);
  const onMenuOpenChange = useCallback((open: boolean) => {
    openRef.current = open;
    const root = document.documentElement;
    if (open || !root.style.minHeight) return;
    root.style.minHeight = `${baseHeightRef.current}px`;
    const release = (event: Event) => {
      // transitionend 会从子元素冒上来；收起途中又打开菜单时，过渡改道去新的目标高度，不能撤
      if (event.target !== root) return;
      root.removeEventListener("transitionend", release);
      root.removeEventListener("transitioncancel", release);
      if (!openRef.current) root.style.minHeight = "";
    };
    root.addEventListener("transitionend", release);
    root.addEventListener("transitioncancel", release);
  }, []);
  // 菜单开着时整块被卸下（不经过 onOpenChange），撑高的值不能留在文档上
  useEffect(
    () => () => {
      document.documentElement.style.minHeight = "";
    },
    []
  );
  return { triggerRef, reserveMenuHeight, onMenuOpenChange };
}

function MoreMenu({
  onCreateScript,
  onMenuCheckUpdate,
  onGetMoreScript,
}: {
  onCreateScript: () => void;
  onMenuCheckUpdate: () => void;
  onGetMoreScript: (provider?: ScriptProvider) => void;
}) {
  const { t } = useTranslation();
  const preventEvent = usePreventEvent();
  // client hints 只能异步取，而反馈按钮点击后要同步 window.open（await 之后再开会被弹窗拦截），
  // 所以挂载时先取好；取不到时 describeUserAgent 会退回纯 UA 解析。
  const [uaHints, setUaHints] = useState<UserAgentHints>();
  useEffect(() => {
    let cancelled = false;
    void collectUserAgentHints().then((hints) => {
      if (!cancelled) setUaHints(hints);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const { triggerRef, reserveMenuHeight, onMenuOpenChange } = useMenuWindowHeight();
  return (
    <DropdownMenu modal={false} onOpenChange={onMenuOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={t("more_menu")}
          className="w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors"
        >
          <MoreVertical className="w-4 h-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        ref={reserveMenuHeight}
        align="end"
        sideOffset={MORE_MENU_SIDE_OFFSET}
        className="w-48"
        onFocusOutside={preventEvent}
      >
        <DropdownMenuItem onClick={onCreateScript}>
          <Plus className="w-4 h-4" />
          {t("script:create_script")}
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            onClick={(e) => {
              e.stopPropagation();
              // 父级点击：打开记忆的脚本站点
              onGetMoreScript();
            }}
          >
            <Search className="w-4 h-4" />
            {t("get_script")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onClick={() => onGetMoreScript("scriptcat")}>{"ScriptCat"}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onGetMoreScript("greasyfork")}>{"Greasy Fork"}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onGetMoreScript("openuserjs")}>{"OpenUserJS"}</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onMenuCheckUpdate}>
          <RefreshCw className="w-4 h-4" />
          {t("check_update")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            // 落到模板选择页而非直接开某个模板：让用户自己挑（也顺带看一眼有没有重复的 issue）。
            // 参数名必须与 .github/ISSUE_TEMPLATE 里的字段 id 一致，对不上 GitHub 会静默丢弃；
            // 且必须写成字面量，scripts/check-issue-templates.mjs 靠 AST 读它们来守这条契约。
            const issueUrl =
              `https://github.com/scriptscat/scriptcat/issues/new/choose` +
              `?scriptcat-version=${encodeURIComponent(ExtVersion)}` +
              `&browser=${encodeURIComponent(describeUserAgent(navigator.userAgent, uaHints))}`;
            window.open(issueUrl, "_blank");
          }}
        >
          <Bug className="w-4 h-4" />
          {t("report_issue")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => window.open(`${DocumentationSite}${localePath}`, "_blank")}>
          <BookOpen className="w-4 h-4" />
          {t("project_docs")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => window.open(isChineseUser() ? "https://bbs.tampermonkey.net.cn/" : Discord, "_blank")}
        >
          <MessageCircle className="w-4 h-4" />
          {t("community")}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => window.open("https://github.com/scriptscat/scriptcat", "_blank")}>
          <GithubIcon className="w-4 h-4" />
          {"GitHub"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ========== Search ==========
function SearchBar({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="px-3 py-1 bg-card">
      <SearchInput
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onClear={() => onChange("")}
        aria-label={t("script:search_scripts")}
        placeholder={t("script:search_scripts")}
        className="h-8 rounded-lg"
        inputClassName="text-[13px]"
      />
    </div>
  );
}

// ========== Section (Accordion) ==========
interface SectionProps {
  id: string;
  title: string;
  enabledCount: number;
  totalCount: number;
  runningSummary?: string;
  compact?: boolean;
  children: React.ReactNode;
}

function Section({ id, title, enabledCount, totalCount, runningSummary, compact = false, children }: SectionProps) {
  return (
    <AccordionPrimitive.Item value={id}>
      <AccordionPrimitive.Header className="flex">
        <AccordionPrimitive.Trigger
          className={cn(
            "flex flex-1 items-center gap-1.5 text-left group focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 hover:bg-accent transition-colors",
            compact ? "h-8 px-3" : "h-9 px-4"
          )}
        >
          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground transition-transform duration-200 group-data-[state=closed]:-rotate-90" />
          <span className="text-xs font-semibold text-fg-secondary">{`${title} (${enabledCount}/${totalCount})`}</span>
          <div className="flex-1" />
          {runningSummary && (
            <span className="inline-flex items-center gap-1 text-[10px] text-success mr-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-success" />
              {runningSummary}
            </span>
          )}
        </AccordionPrimitive.Trigger>
      </AccordionPrimitive.Header>
      <AccordionPrimitive.Content className="overflow-hidden data-[state=closed]:animate-accordion-up data-[state=open]:animate-accordion-down">
        {children}
      </AccordionPrimitive.Content>
    </AccordionPrimitive.Item>
  );
}

function Divider() {
  return <div className="h-px bg-border" />;
}

function ShowMoreButton({ count, expanded, onClick }: { count: number; expanded: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center justify-center gap-1 h-8 w-full text-xs text-primary hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors"
    >
      {expanded ? t("collapse") : t("popup:show_more_scripts", { count })}
      <ChevronDown className={`w-3 h-3 transition-transform ${expanded ? "rotate-180" : ""}`} />
    </button>
  );
}

function EmptyHint({ children }: { children: React.ReactNode }) {
  return <div className="py-4 text-center text-xs text-muted-foreground">{children}</div>;
}

// ========== Script Row ==========
interface ScriptRowProps {
  script: ScriptMenu;
  host?: string;
  isPageScript?: boolean;
  menuExpandNum?: number;
  compact?: boolean;
  onToggle: (uuid: string, enable: boolean) => void;
  onDelete: (uuid: string) => void;
  trashEnabled?: boolean;
  onOpenEditor: (uuid: string) => void;
  onOpenScriptSettings: (uuid: string) => void;
  onOpenUserConfig: (uuid: string) => void;
  onExcludeFromMatch?: (uuid: string) => void;
  onOnlyRunOnUrl?: (uuid: string) => void;
  onAllowUrl?: (uuid: string) => void;
  onMenuClick: (uuid: string, menus: ScriptMenuItem[], inputValue?: any, event?: MenuClickEventInit) => void;
  onRun?: (uuid: string) => void;
  onStop?: (uuid: string) => void;
}

function ScriptRow({
  script,
  host,
  isPageScript = true,
  menuExpandNum = 5,
  compact = false,
  onToggle,
  onDelete,
  trashEnabled,
  onOpenEditor,
  onOpenScriptSettings,
  onOpenUserConfig,
  onExcludeFromMatch,
  onOnlyRunOnUrl,
  onAllowUrl,
  onMenuClick,
  onRun,
  onStop,
}: ScriptRowProps) {
  const { t } = useTranslation();
  const allVisibleMenus = getVisibleMenuItems(script.menus);
  const [isActive, setIsActive] = useState(false);
  const [isMenuExpanded, setIsMenuExpanded] = useState(false);
  // menuExpandNum=0 时菜单移入折叠面板并排在编辑等操作项之前（菜单比操作项更常用）；>0 时常驻行下方并按数量截断
  const menusInCollapsible = menuExpandNum === 0;
  const shouldTruncateMenus = menuExpandNum > 0 && allVisibleMenus.length > menuExpandNum;
  const visibleMenus =
    shouldTruncateMenus && !isMenuExpanded ? allVisibleMenus.slice(0, menuExpandNum) : allVisibleMenus;
  // 只匹配到子 frame（iframe）的脚本：站点范围操作按顶层 host 生成规则，对它不成立，故不显示
  const siteHost = isPageScript && script.matchesTopFrame !== false ? host : undefined;
  const statusBadge = getStatusBadge(script, isPageScript, t);
  const displayName = script.name;

  const menuNodes = visibleMenus.map((menuItem) =>
    menuItem.options?.inputType ? (
      <InputMenuItem
        key={menuItem.groupKey}
        menuItem={menuItem}
        allMenus={script.menus}
        uuid={script.uuid}
        onMenuClick={onMenuClick}
      />
    ) : (
      <ActionItem
        key={menuItem.groupKey}
        icon={<MenuIcon className="w-3.5 h-3.5" />}
        title={menuItem.options?.title}
        onClick={(e) => {
          const sameGroup = script.menus.filter((m) => m.groupKey === menuItem.groupKey && !m.options?.inputType);
          onMenuClick(script.uuid, sameGroup, undefined, serializeMenuEvent(e.nativeEvent));
        }}
      >
        {menuItem.name}
        {menuItem.options?.accessKey && (
          <span className="ml-auto text-[10px] text-muted-foreground">
            {`(${menuItem.options.accessKey.toUpperCase()})`}
          </span>
        )}
      </ActionItem>
    )
  );

  // 运行次数 tooltip
  const runTitle = !script.enable
    ? t("script:script_disabled")
    : script.runNumByIframe
      ? t("script:script_total_runs", { runNum: script.runNum, runNumByIframe: script.runNumByIframe })
      : t("script:script_total_runs_single", { runNum: script.runNum });

  return (
    <CollapsiblePrimitive.Root open={isActive} onOpenChange={setIsActive}>
      <div
        className={cn(
          "flex items-center hover:bg-accent transition-colors",
          compact ? "h-9 px-3 gap-2" : "h-11 px-4 gap-2.5"
        )}
      >
        <CollapsiblePrimitive.Trigger
          className={cn(
            "flex flex-1 min-w-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            compact ? "gap-2" : "gap-2.5"
          )}
        >
          <ScriptIcon
            name={script.name}
            iconUrl={script.icon}
            size={compact ? 16 : 20}
            className={script.enable ? undefined : "opacity-40"}
          />
          <span
            className={`text-[13px] font-medium truncate ${script.runNum > 0 ? "text-foreground" : "text-muted-foreground"}`}
            title={runTitle}
          >
            {displayName}
          </span>
        </CollapsiblePrimitive.Trigger>
        {statusBadge}
        <Switch size="sm" checked={script.enable} onCheckedChange={(checked) => onToggle(script.uuid, checked)} />
      </div>

      {/* 折叠区域：操作按钮（点击展开） */}
      <CollapsiblePrimitive.Content className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
        <div className={cn("flex flex-col gap-0.5", compact ? "pl-9 pr-3 pt-0.5 pb-1" : "pl-11 pr-4 pt-1 pb-2")}>
          {menusInCollapsible && menuNodes}
          {/* 运行/停止（仅后台脚本） */}
          {!isPageScript && onRun && onStop && (
            <>
              {script.runStatus === SCRIPT_RUN_STATUS_RUNNING ? (
                <ActionItem icon={<Square className="w-3.5 h-3.5" />} danger onClick={() => onStop(script.uuid)}>
                  {t("stop")}
                </ActionItem>
              ) : (
                <ActionItem icon={<Play className="w-3.5 h-3.5" />} onClick={() => onRun(script.uuid)}>
                  {t("run_once")}
                </ActionItem>
              )}
            </>
          )}
          {/* 编辑 */}
          <ActionItem icon={<Pencil className="w-3.5 h-3.5" />} onClick={() => onOpenEditor(script.uuid)}>
            {t("edit")}
          </ActionItem>
          <ActionItem
            icon={<SlidersHorizontal className="w-3.5 h-3.5" />}
            onClick={() => onOpenScriptSettings(script.uuid)}
          >
            {t("editor:script_setting")}
          </ActionItem>
          {siteHost && script.isEffective === false && onAllowUrl && (
            <ActionItem icon={<PlusCircle className="w-3.5 h-3.5" />} primary onClick={() => onAllowUrl(script.uuid)}>
              {t("allow_on_site").replace("$0", siteHost)}
            </ActionItem>
          )}
          {siteHost && script.isEffective === true && !script.hasMatchOverride && onOnlyRunOnUrl && (
            <Popconfirm description={t("confirm_only_run_on_site")} onConfirm={() => onOnlyRunOnUrl(script.uuid)}>
              <ActionItem icon={<CircleDot className="w-3.5 h-3.5" />} primary>
                {t("only_on_site").replace("$0", siteHost)}
              </ActionItem>
            </Popconfirm>
          )}
          {/* 关掉本站执行无需确认：优先从匹配移除，SW 判断移不掉时才写排除 */}
          {siteHost && script.isEffective === true && onExcludeFromMatch && (
            <ActionItem
              icon={<MinusCircle className="w-3.5 h-3.5" />}
              warn
              onClick={() => onExcludeFromMatch(script.uuid)}
            >
              {t("exclude_off").replace("$0", siteHost)}
            </ActionItem>
          )}
          {/* 删除（AlertDialog 二次确认） */}
          <Popconfirm
            description={
              trashEnabled === true
                ? t("script:confirm_trash_script_content", { name: displayName })
                : t("script:confirm_delete_script_content", { name: displayName })
            }
            onConfirm={() => onDelete(script.uuid)}
            destructive
            confirmText={t("delete")}
          >
            <ActionItem icon={<Trash2 className="w-3.5 h-3.5" />} danger>
              {t("delete")}
            </ActionItem>
          </Popconfirm>
        </div>
      </CollapsiblePrimitive.Content>

      {/* 始终可见区域：GM 菜单、用户配置（与旧版一致，不在折叠内） */}
      {((!menusInCollapsible && visibleMenus.length > 0) || script.hasUserConfig) && (
        <div className={cn("flex flex-col gap-0.5", compact ? "pl-9 pr-3 pb-0.5" : "pl-11 pr-4 pb-1")}>
          {!menusInCollapsible && menuNodes}
          {/* 菜单展开/收起 */}
          {shouldTruncateMenus && (
            <button
              type="button"
              onClick={() => setIsMenuExpanded((prev) => !prev)}
              className="h-[30px] px-2 flex items-center gap-2 rounded-md text-[13px] text-primary hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors"
            >
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isMenuExpanded ? "rotate-180" : ""}`} />
              <span>{isMenuExpanded ? t("collapse") : t("expand")}</span>
            </button>
          )}
          {/* 用户配置 */}
          {script.hasUserConfig && (
            <ActionItem
              icon={<Settings className="w-3.5 h-3.5" />}
              muted={!script.enable}
              onClick={() => onOpenUserConfig(script.uuid)}
            >
              {t("editor:user_config")}
            </ActionItem>
          )}
        </div>
      )}
    </CollapsiblePrimitive.Root>
  );
}

/** 当前页不运行脚本的原因说明；`ok` 不显示提示。 */
function getPageStatusMessage(pageStatus: TPopupPageStatus, t: TFunction): string {
  switch (pageStatus) {
    case "blacklist":
      return t("popup:page_in_blacklist");
    case "restricted":
      return t("popup:page_restricted");
    case "file-access-denied":
      return t("popup:page_file_access_denied");
    case "userscripts-unavailable":
      return t("popup:page_userscripts_unavailable");
    case "scripts-disabled":
      return t("popup:page_scripts_disabled");
    case "site-access-denied":
      return t("popup:page_site_access_denied");
    case "not-injected":
      return t("popup:page_not_injected");
    case "ok":
      return "";
  }
}

function getStatusBadge(script: ScriptMenu, isPageScript: boolean, t: TFunction): React.ReactNode {
  if (script.runStatus === SCRIPT_RUN_STATUS_RUNNING) {
    // 与设计稿一致：页面脚本运行中=蓝色(info)，后台脚本运行中=绿色(success)
    return <Tag variant={isPageScript ? "info" : "success"}>{t("script:running")}</Tag>;
  }
  if (script.runStatus === SCRIPT_RUN_STATUS_ERROR) {
    return <Tag variant="destructive">{t("error")}</Tag>;
  }
  return null;
}

// ========== InputMenuItem（带输入框的菜单项） ==========
function InputMenuItem({
  menuItem,
  allMenus,
  uuid,
  onMenuClick,
}: {
  menuItem: ScriptMenuItem;
  allMenus: ScriptMenuItem[];
  uuid: string;
  onMenuClick: (uuid: string, menus: ScriptMenuItem[], inputValue?: any, event?: MenuClickEventInit) => void;
}) {
  const opts = menuItem.options!;
  const [value, setValue] = useState<string | number | boolean>(opts.inputDefaultValue ?? "");

  const submit = () => {
    const sameGroup = allMenus.filter((m) => m.groupKey === menuItem.groupKey);
    onMenuClick(uuid, sameGroup, value);
  };

  return (
    <div className="flex flex-col gap-0.5">
      {/* 菜单名按钮：点击即以当前输入值提交（与旧版一致，菜单名按钮本身就是提交动作） */}
      <ActionItem icon={<MenuIcon className="w-3.5 h-3.5" />} title={opts.title} onClick={submit}>
        {menuItem.name}
        {opts.accessKey && (
          <span className="ml-auto text-[10px] text-muted-foreground">{`(${opts.accessKey.toUpperCase()})`}</span>
        )}
      </ActionItem>
      {/* 输入控件（位于菜单名下方） */}
      {opts.inputType === "boolean" ? (
        <div className="flex items-center gap-2 pl-7 pr-2 py-0.5">
          {opts.inputLabel && (
            <span className="flex-1 truncate text-[11px] text-muted-foreground">{opts.inputLabel}</span>
          )}
          <Switch size="sm" checked={!!value} onCheckedChange={(checked) => setValue(checked)} />
        </div>
      ) : (
        <div className="flex flex-col gap-1 pl-7 pr-2 py-0.5">
          {opts.inputLabel && <span className="text-[11px] text-muted-foreground">{opts.inputLabel}</span>}
          <Input
            type={opts.inputType === "number" ? "number" : "text"}
            value={String(value)}
            onChange={(e) => setValue(opts.inputType === "number" ? Number(e.target.value) : e.target.value)}
            placeholder={opts.inputPlaceholder}
            className="h-7 text-xs"
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </div>
      )}
    </div>
  );
}

// ========== ActionItem ==========
interface ActionItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon: React.ReactNode;
  danger?: boolean;
  warn?: boolean;
  primary?: boolean;
  muted?: boolean;
}

// 透传 props + ref：使其可直接作为 Popconfirm（Radix asChild）的 trigger，无需外包 div
const ActionItem = ({
  icon,
  children,
  danger = false,
  warn = false,
  primary = false,
  muted = false,
  className,
  ref,
  ...rest
}: ActionItemProps & { ref?: React.Ref<HTMLButtonElement> }) => {
  const color = danger
    ? "text-destructive hover:text-destructive"
    : warn
      ? "text-type-orange hover:text-type-orange"
      : primary
        ? "text-primary hover:text-primary"
        : muted
          ? "text-muted-foreground"
          : "";
  return (
    <button
      ref={ref}
      type="button"
      className={cn(
        "h-[30px] px-2 flex items-center gap-2 rounded-md text-[13px] text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50",
        color,
        className
      )}
      {...rest}
    >
      {icon}
      <span className="flex-1 truncate">{children}</span>
    </button>
  );
};

// ========== Tag ==========
interface TagProps {
  variant: "info" | "success" | "muted" | "destructive";
  children: React.ReactNode;
}

function Tag({ variant, children }: TagProps) {
  const cls =
    variant === "info"
      ? "bg-primary-light text-primary"
      : variant === "success"
        ? "bg-success-bg text-success-fg"
        : variant === "destructive"
          ? "bg-destructive/10 text-destructive"
          : "bg-muted text-fg-secondary";
  return (
    <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${cls}`}>
      {children}
    </span>
  );
}

// ========== Footer ==========
function Footer({
  checkUpdate,
  checkUpdateStatus,
  sponsor,
  onHideSponsor,
  onVersionClick,
}: {
  checkUpdate: { version: string };
  checkUpdateStatus: number;
  sponsor?: Sponsor;
  onHideSponsor: () => void;
  onVersionClick: () => void;
}) {
  const { t } = useTranslation();
  const hasNewVersion = versionCompare(ExtVersion, checkUpdate.version) === VersionCompare.LESS;

  return (
    <footer className="h-9 fixed inset-x-0 bottom-0 z-10 px-4 flex items-center border-t border-border bg-background">
      {hasNewVersion ? (
        <button
          type="button"
          onClick={() => window.open(`https://github.com/scriptscat/scriptcat/releases/tag/v${checkUpdate.version}`)}
          title={`${t("popup:new_version_available")} (v${checkUpdate.version})`}
          className="bg-transparent border-none p-0 rounded font-mono text-[11px] font-medium text-primary underline underline-offset-2 cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/50"
        >{`v${ExtVersion}`}</button>
      ) : checkUpdateStatus === 0 ? (
        <button
          type="button"
          onClick={onVersionClick}
          title={t("check_update")}
          className="bg-transparent border-none p-0 rounded font-mono text-[11px] font-medium text-muted-foreground cursor-pointer hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/50"
        >{`v${ExtVersion}`}</button>
      ) : checkUpdateStatus === 1 ? (
        <span className="text-xs font-medium text-muted-foreground">{t("script:checking_for_updates")}</span>
      ) : (
        <button
          type="button"
          onClick={onVersionClick}
          title={t("check_update")}
          className="bg-transparent border-none p-0 rounded text-xs font-medium text-muted-foreground cursor-pointer hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {t("script:latest_version")}
        </button>
      )}
      {/* 有新版本或正在检查更新时让位给版本信息 */}
      {sponsor && !hasNewVersion && checkUpdateStatus !== 1 && (
        <SponsorSpot
          sponsor={sponsor}
          onHide={() => {
            onHideSponsor();
            notify.info(t("sponsor_hidden"));
          }}
          className="ml-auto max-w-[200px]"
          linkClassName="h-6 gap-1.5 px-1.5 text-[11px] text-fg-secondary hover:text-foreground"
          logoClassName="size-4 rounded"
        />
      )}
    </footer>
  );
}
