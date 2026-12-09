import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  ChevronDown,
  ExternalLink,
  FileWarning,
  FileX,
  Lock,
  Pencil,
  RefreshCw,
  ServerCrash,
  TriangleAlert,
  WifiOff,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { i18nName } from "@App/locales/locales";
import type { ScriptLoading } from "@App/pages/store/features/script";
import { Button } from "@App/pages/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@App/pages/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@App/pages/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@App/pages/components/ui/tooltip";
import { useIsMobile } from "@App/pages/components/use-is-mobile";
import { notify } from "@App/pages/components/ui/toast";
import { cn } from "@App/pkg/utils/cn";
import { ScriptIcon } from "./components";
import {
  describeFailure,
  useCheckUpdate,
  useCheckUpdateFailures,
  type CheckUpdateDetailsState,
  type CheckUpdateFailureItem,
  type FailureCopy,
  type FailureGroupKey,
} from "./checkUpdate";

// 一组超过这个数量时折叠，只先展示前 COLLAPSED_ROWS 个
const COLLAPSE_THRESHOLD = 5;
const COLLAPSED_ROWS = 4;

const groupIcon = (key: FailureGroupKey): LucideIcon => {
  if (key === "network") return WifiOff;
  if (key === "http_404") return FileX;
  if (key.startsWith("http_")) return ServerCrash;
  if (key === "html") return Lock;
  if (key === "invalid") return FileWarning;
  return TriangleAlert;
};

// 处理顺序：先是整组重试就可能解决的，再是需要逐个处理的，最后是未分类的
const groupRank = (key: FailureGroupKey) => {
  if (key === "network") return 0;
  if (key === "http_404") return 2;
  if (key.startsWith("http_")) return 1;
  if (key === "html") return 3;
  if (key === "invalid") return 4;
  return 5;
};

type FailureRow = CheckUpdateFailureItem & { script: ScriptLoading };
type FailureGroup = { copy: FailureCopy; rows: FailureRow[] };

export default function CheckUpdateDetails({
  state,
  scripts,
  onClose,
}: {
  state: CheckUpdateDetailsState;
  scripts: ScriptLoading[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const { store } = useCheckUpdate();
  const failures = useCheckUpdateFailures();

  const groups = useMemo(() => {
    const byUuid = new Map(scripts.map((s) => [s.uuid, s]));
    const map = new Map<FailureGroupKey, FailureGroup>();
    for (const item of failures) {
      const script = byUuid.get(item.uuid);
      // 检查后被删除的脚本已无从处理
      if (!script) continue;
      const copy = describeFailure(item.reason, t);
      const group = map.get(copy.group) ?? { copy, rows: [] };
      group.rows.push({ ...item, script });
      map.set(copy.group, group);
    }
    return [...map.values()].sort((a, b) => groupRank(a.copy.group) - groupRank(b.copy.group));
  }, [failures, scripts, t]);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);

  // 最后一个失败被解决后自动收起：详情框只承载待处理的失败
  const hadFailures = useRef(false);
  useEffect(() => {
    if (!state.open) {
      hadFailures.current = false;
      return;
    }
    if (total > 0) {
      hadFailures.current = true;
      return;
    }
    if (hadFailures.current) notify.success(t("script:update_check.all_resolved"));
    onClose();
  }, [state.open, total, onClose, t]);

  const retry = (uuids: string[]) => {
    for (const uuid of uuids) void store.check(uuid);
  };
  const pending = groups.flatMap((g) => g.rows).filter((r) => !r.retrying);

  const title = t("script:update_check.details_title");
  const summary = state.summary
    ? t("script:update_check.details_summary", state.summary)
    : t("script:update_check.details_footer");
  const titleRow = (Title: typeof DialogTitle | typeof SheetTitle) => (
    <div className="flex items-center gap-2">
      <Title className={cn("leading-none", isMobile ? "text-base" : "text-lg")}>{title}</Title>
      <span className="inline-flex items-center rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive tabular-nums">
        {total}
      </span>
    </div>
  );
  const body = (
    <FailureList
      groups={groups}
      focusUuid={state.open ? state.focusUuid : undefined}
      onRetry={retry}
      onEdit={(uuid) => {
        onClose();
        void navigate(`/script/editor/${uuid}`);
      }}
    />
  );
  const retryAll = (
    <Button
      size={isMobile ? "lg" : "default"}
      className={cn(isMobile && "w-full")}
      disabled={pending.length === 0}
      onClick={() => retry(pending.map((r) => r.uuid))}
    >
      <RefreshCw />
      {t("script:update_check.retry_all")}
    </Button>
  );
  const close = (
    <Button variant="outline" size={isMobile ? "lg" : "default"} className={cn(isMobile && "w-full")} onClick={onClose}>
      {t("close")}
    </Button>
  );

  if (isMobile) {
    return (
      <Sheet open={state.open} onOpenChange={(open) => !open && onClose()}>
        <SheetContent
          side="bottom"
          className="flex max-h-[85vh] flex-col gap-3 rounded-t-xl p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)]"
        >
          <div className="flex shrink-0 flex-col gap-1.5 pr-6 text-left">
            {titleRow(SheetTitle)}
            <SheetDescription>{summary}</SheetDescription>
          </div>
          {body}
          <div className="flex shrink-0 flex-col gap-2">
            {retryAll}
            {close}
          </div>
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={state.open} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-4 sm:max-w-[560px]">
        <div className="flex shrink-0 flex-col gap-1.5 pr-6">
          {titleRow(DialogTitle)}
          <DialogDescription>{summary}</DialogDescription>
        </div>
        {body}
        <div className="flex shrink-0 items-center justify-end gap-2">
          {state.summary && (
            <span className="mr-auto text-xs text-muted-foreground">{t("script:update_check.details_footer")}</span>
          )}
          {close}
          {retryAll}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function FailureList({
  groups,
  focusUuid,
  onRetry,
  onEdit,
}: {
  groups: FailureGroup[];
  focusUuid?: string;
  onRetry: (uuids: string[]) => void;
  onEdit: (uuid: string) => void;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [expanded, setExpanded] = useState<ReadonlySet<FailureGroupKey>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);

  // 从某一行打开时，展开它所在的组并滚到它；渲染期比较避免在 effect 里同步 setState
  const [lastFocus, setLastFocus] = useState<string | undefined>(undefined);
  if (focusUuid !== lastFocus) {
    setLastFocus(focusUuid);
    const target = groups.find((g) => g.rows.some((r) => r.uuid === focusUuid));
    if (target && !expanded.has(target.copy.group)) setExpanded(new Set(expanded).add(target.copy.group));
  }
  useEffect(() => {
    if (!focusUuid) return;
    listRef.current?.querySelector(`[data-uuid="${CSS.escape(focusUuid)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [focusUuid]);

  const toggle = (key: FailureGroupKey) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div
      ref={listRef}
      className="scrollbar-custom -mx-2 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto [scrollbar-gutter:stable]"
    >
      {groups.map(({ copy, rows }, index) => {
        const Icon = groupIcon(copy.group);
        const collapsible = rows.length > COLLAPSE_THRESHOLD;
        const isExpanded = expanded.has(copy.group);
        const shown = collapsible && !isExpanded ? rows.slice(0, COLLAPSED_ROWS) : rows;
        const idle = rows.filter((r) => !r.retrying);
        return (
          <section key={copy.group} className={cn("flex flex-col gap-1", index > 0 && "border-t border-border pt-4")}>
            <div className="sticky top-0 z-10 flex items-start gap-2.5 bg-background px-2 py-1">
              <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-destructive/10 text-destructive">
                <Icon className="size-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-medium">
                  {copy.title}
                  <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{rows.length}</span>
                </h3>
                <div className="text-xs text-muted-foreground">{copy.hint}</div>
              </div>
              {copy.bulkRetry && rows.length > 1 && (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={idle.length === 0}
                  onClick={() => onRetry(idle.map((r) => r.uuid))}
                >
                  <RefreshCw />
                  {t("script:update_check.retry_group", { count: rows.length })}
                </Button>
              )}
            </div>
            <div className="flex flex-col">
              {shown.map((row) => (
                <FailureRowItem
                  key={row.uuid}
                  row={row}
                  emphasis={copy.emphasis}
                  stacked={isMobile}
                  onRetry={() => onRetry([row.uuid])}
                  onEdit={() => onEdit(row.uuid)}
                />
              ))}
            </div>
            {collapsible && (
              <Button
                variant="ghost"
                size="xs"
                className="ml-1 self-start text-muted-foreground"
                onClick={() => toggle(copy.group)}
              >
                <ChevronDown className={cn(isExpanded && "rotate-180")} />
                {isExpanded
                  ? t("script:update_check.collapse")
                  : t("script:update_check.expand", { count: rows.length - COLLAPSED_ROWS })}
              </Button>
            )}
          </section>
        );
      })}
    </div>
  );
}

function RowAction({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function FailureRowItem({
  row,
  emphasis,
  stacked,
  onRetry,
  onEdit,
}: {
  row: FailureRow;
  emphasis?: "edit" | "open";
  stacked: boolean;
  onRetry: () => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const name = i18nName(row.script);
  // 未分类的失败没有现成的处理建议，直接展示原始错误；其余展示检查地址便于核对
  const detail = row.reason.kind === "unknown" ? row.reason.message : (row.script.checkUpdateUrl ?? "");
  const iconButton = (highlighted: boolean) => cn("text-muted-foreground", highlighted && "bg-accent text-foreground");
  const openLabel = t("script:update_check.open_url");
  const editLabel = t("script:update_check.edit_script");
  const retryLabel = t("script:update_check.retry");

  return (
    <div data-uuid={row.uuid} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent">
      <ScriptIcon name={name} metadata={row.script.metadata} size={24} />
      <div className={cn("flex min-w-0 flex-1", stacked ? "flex-col" : "items-baseline gap-2")}>
        <span className="truncate text-sm">{name}</span>
        <span className="truncate text-xs text-muted-foreground">{detail}</span>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {row.retrying ? (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <RefreshCw className="size-3 animate-spin" />
            {t("script:update_check.retrying")}
          </span>
        ) : (
          <>
            {row.script.checkUpdateUrl && (
              <RowAction label={openLabel}>
                <Button variant="ghost" size="icon-xs" className={iconButton(emphasis === "open")} asChild>
                  <a href={row.script.checkUpdateUrl} target="_blank" rel="noreferrer" aria-label={openLabel}>
                    <ExternalLink />
                  </a>
                </Button>
              </RowAction>
            )}
            <RowAction label={editLabel}>
              <Button
                variant="ghost"
                size="icon-xs"
                className={iconButton(emphasis === "edit")}
                aria-label={editLabel}
                onClick={onEdit}
              >
                <Pencil />
              </Button>
            </RowAction>
            <RowAction label={retryLabel}>
              <Button
                variant="ghost"
                size="icon-xs"
                className={iconButton(false)}
                aria-label={retryLabel}
                onClick={onRetry}
              >
                <RefreshCw />
              </Button>
            </RowAction>
          </>
        )}
      </div>
    </div>
  );
}
