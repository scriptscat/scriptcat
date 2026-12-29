import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUp,
  ChevronDown,
  Copy,
  Download,
  FileJson,
  FileText,
  Inbox,
  ScrollText,
  Trash,
  Trash2,
} from "lucide-react";
import { notify } from "@App/pages/components/ui/toast";
import { cn } from "@App/pkg/utils/cn";
import { dayFormat, formatUnixTime } from "@App/pkg/utils/day_format";
import { makeBlobURL } from "@App/pkg/utils/utils";
import { useIsMobile } from "@App/pages/components/use-is-mobile";
import { Button } from "@App/pages/components/ui/button";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@App/pages/components/ui/dropdown-menu";
import { EmptyState } from "@App/pages/components/ui/empty-state";
import { LoadingState } from "@App/pages/components/ui/loading-state";
import { Progress } from "@App/pages/components/ui/progress";
import { Popconfirm } from "@App/pages/components/ui/popconfirm";
import { SearchInput } from "@App/pages/components/ui/search-input";
import { useLogger } from "./hooks";
import {
  aggregateLabels,
  countLevels,
  filterLogs,
  parseMessageSearch,
  formatLogLine,
  formatLogsJson,
  formatLogsText,
  presetRange,
  type LevelBucket,
  type LogQuery,
  type TimePreset,
} from "./logic";
import {
  AllChip,
  getIntervalLabel,
  LabelFilterBar,
  LEVEL_BUCKETS,
  LevelChip,
  LogRow,
  RefreshControl,
  TimeRangePicker,
} from "./components";

export default function Logger() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const {
    logs,
    loading,
    refreshing,
    reload,
    clearLogs,
    deleteLogs,
    cleanCycle,
    setCleanCycle,
    refreshInterval,
    setRefreshInterval,
    preset,
    setPreset,
    range,
    setRange,
    isNow,
    setIsNow,
    initialQueries,
  } = useLogger();

  const [queries, setQueries] = useState<LogQuery[]>(initialQueries);
  const [search, setSearch] = useState("");
  const [activeLevels, setActiveLevels] = useState<Set<LevelBucket>>(() => new Set(LEVEL_BUCKETS));
  const [advancedOpen, setAdvancedOpen] = useState(initialQueries.length > 0);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [showTop, setShowTop] = useState(false);
  const streamRef = useRef<HTMLDivElement>(null);

  const labelsMap = useMemo(() => aggregateLabels(logs), [logs]);
  const counts = useMemo(() => countLevels(logs), [logs]);
  const messageRegex = useMemo(() => parseMessageSearch(search), [search]);
  const filtered = useMemo(
    () => filterLogs(logs, { queries, messageRegex, activeLevels }),
    [logs, queries, messageRegex, activeLevels]
  );

  const onSelectPreset = (p: TimePreset) => {
    setPreset(p);
    setIsNow(true);
    setRange(presetRange(p, Date.now()));
  };
  const onApplyCustomRange = (start: number, end: number) => {
    setPreset(null);
    setIsNow(false);
    setRange({ start, end });
  };
  const toggleLevel = (b: LevelBucket) =>
    setActiveLevels((prev) => {
      const next = new Set(prev);
      if (next.has(b)) next.delete(b);
      else next.add(b);
      return next;
    });

  const handleDeleteCurrent = () => {
    const ids = filtered.map((l) => l.id);
    if (!ids.length) return;
    void deleteLogs(ids).then(() => notify.success(t("logs:delete_completed")));
  };
  const copyText = (text: string, count: number) =>
    navigator.clipboard.writeText(text).then(
      () => notify.success(t("logs:copied_logs", { count })),
      (e) => notify.error(`${t("logs:copy_failed")}: ${e instanceof Error ? e.message : e}`)
    );
  const handleDownload = async (ext: "log" | "json") => {
    const content = ext === "log" ? formatLogsText(filtered) : formatLogsJson(filtered);
    const type = ext === "log" ? "text/plain" : "application/json";
    try {
      const url = await makeBlobURL({ blob: new Blob([content], { type }), persistence: false });
      await chrome.downloads.download({
        url,
        saveAs: true,
        filename: `scriptcat-logs-${dayFormat(new Date(), "YYYYMMDD-HHmmss")}.${ext}`,
      });
    } catch (e) {
      notify.error(`${t("logs:export_failed")}: ${e instanceof Error ? e.message : e}`);
    }
  };
  const handleClear = () => {
    void clearLogs().then(() => notify.success(t("logs:clear_completed")));
  };

  return (
    <div className="relative flex flex-col h-full">
      <AlertDialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("logs:clear_logs")}</AlertDialogTitle>
            <AlertDialogDescription>{t("logs:clear_logs_confirm")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("editor:cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleClear}>
              {t("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("logs:delete_current_logs")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("logs:delete_current_logs_confirm", { count: filtered.length })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("editor:cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleDeleteCurrent}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* 顶栏 */}
      <div className="flex items-center justify-between h-14 px-4 md:px-5 shrink-0 border-b border-border bg-card">
        <div className="flex items-center gap-2 md:gap-3 min-w-0">
          <ScrollText className="w-5 h-5 shrink-0 text-foreground" />
          <h1 className="text-base md:text-lg font-semibold text-foreground shrink-0">{t("logs:log_title")}</h1>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              {isMobile ? (
                <Button variant="outline" size="icon-sm" aria-label={t("export")} disabled={!filtered.length}>
                  <Download className="w-3.5 h-3.5" />
                </Button>
              ) : (
                <Button variant="outline" size="sm" disabled={!filtered.length}>
                  <Download className="w-3.5 h-3.5" />
                  {t("export")}
                  <ChevronDown className="w-3.5 h-3.5 opacity-60" />
                </Button>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                {t("logs:export_scope", { count: filtered.length })}
              </DropdownMenuLabel>
              <DropdownMenuItem onClick={() => void copyText(formatLogsText(filtered), filtered.length)}>
                <Copy />
                {t("logs:export_copy_text")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleDownload("log")}>
                <FileText />
                {t("logs:export_download_log")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleDownload("json")}>
                <FileJson />
                {t("logs:export_download_json")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {isMobile ? (
            // 窄屏放不下文字标签：两个破坏性操作收进一个菜单并写明各自范围，而不是并排两个只靠颜色区分的垃圾桶图标
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon-sm" aria-label={t("logs:delete_logs")}>
                  <Trash2 className="w-3.5 h-3.5 text-destructive" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!filtered.length} onSelect={() => setDeleteConfirmOpen(true)}>
                  <Trash />
                  {t("logs:delete_current_logs")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onSelect={() => setClearConfirmOpen(true)}
                >
                  <Trash2 />
                  {t("logs:clear_logs")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              <Popconfirm
                description={t("logs:delete_current_logs_confirm", { count: filtered.length })}
                destructive
                confirmText={t("delete")}
                cancelText={t("editor:cancel")}
                onConfirm={handleDeleteCurrent}
              >
                <Button variant="outline" size="sm" disabled={!filtered.length}>
                  <Trash className="w-3.5 h-3.5" />
                  {t("logs:delete_current_logs")}
                </Button>
              </Popconfirm>
              <Popconfirm
                description={t("logs:clear_logs_confirm")}
                destructive
                confirmText={t("confirm")}
                cancelText={t("editor:cancel")}
                onConfirm={handleClear}
              >
                <Button variant="destructive" size="sm">
                  <Trash2 className="w-3.5 h-3.5" />
                  {t("logs:clear_logs")}
                </Button>
              </Popconfirm>
            </>
          )}
        </div>
      </div>

      {/* 筛选工具栏 */}
      <div className="flex flex-col gap-3 px-4 py-3 shrink-0 border-b border-border bg-card">
        <div className="flex items-center gap-2.5 flex-wrap">
          <TimeRangePicker
            preset={preset}
            range={range}
            isNow={isNow}
            onSelectPreset={onSelectPreset}
            onApplyRange={onApplyCustomRange}
          />
          <RefreshControl interval={refreshInterval} onRefresh={reload} onIntervalChange={setRefreshInterval} />

          {/* 级别筛选条:移动端窄屏可横向滚动,避免挤压时间/刷新控件 */}
          <div
            data-testid="level-chip-bar"
            className="flex items-center gap-1.5 overflow-x-auto scrollbar-custom min-w-0 pb-0.5 md:overflow-visible md:pb-0"
          >
            <AllChip
              active={activeLevels.size === LEVEL_BUCKETS.length}
              onClick={() => setActiveLevels(new Set(LEVEL_BUCKETS))}
            />
            {LEVEL_BUCKETS.map((b) => (
              <LevelChip
                key={b}
                bucket={b}
                count={counts[b]}
                active={activeLevels.has(b)}
                onToggle={() => toggleLevel(b)}
              />
            ))}
          </div>

          <div className="hidden md:block flex-1 min-w-[80px]" />

          <SearchInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onClear={() => setSearch("")}
            placeholder={t("logs:search_regex")}
            aria-label={t("logs:search_regex")}
            className="h-8 w-full border border-input bg-secondary/50 md:w-[220px]"
            inputClassName="text-[13px]"
          />
          <Button size="sm" className="flex-1 md:flex-none" onClick={reload}>
            {t("logs:query")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setAdvancedOpen((o) => !o)}>
            {t("logs:advanced")}
            <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", advancedOpen && "rotate-180")} />
          </Button>
        </div>

        {advancedOpen && (
          <LabelFilterBar
            queries={queries}
            labelsMap={labelsMap}
            onChange={(i, q) => setQueries((prev) => prev.map((x, idx) => (idx === i ? q : x)))}
            onAdd={() => setQueries((prev) => [...prev, { key: "", condition: "=", value: "" }])}
            onRemove={(i) => setQueries((prev) => prev.filter((_, idx) => idx !== i))}
          />
        )}
      </div>

      {/* 范围 / 统计条 */}
      <div
        data-testid="logger-stats-bar"
        className="flex flex-col gap-1 min-h-[34px] px-4 py-1.5 shrink-0 border-b border-border bg-muted/40 text-xs md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-x-2 md:gap-y-1 md:py-1"
      >
        <div
          data-testid="logger-stats-summary"
          className="flex w-full items-center gap-2 min-w-0 text-fg-secondary md:w-auto"
        >
          <span className="truncate font-mono">
            {`${formatUnixTime(range.start / 1000)} → ${formatUnixTime(range.end / 1000)}`}
          </span>
          {isNow && (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-primary-light px-1.5 py-0.5 text-[11px] font-medium text-primary">
              {t("logs:now")}
            </span>
          )}
          {refreshInterval !== "off" && (
            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-success-bg px-1.5 py-0.5 text-[11px] font-medium text-success-fg">
              <span className="h-1.5 w-1.5 rounded-full bg-success" />
              {`${t("logs:live")} · ${getIntervalLabel(refreshInterval, t)}`}
            </span>
          )}
          <span className="text-muted-foreground">{"·"}</span>
          <span className="shrink-0">
            {`${t("logs:total_count", { count: logs.length })} · ${t("logs:filtered_count", { count: filtered.length })}`}
          </span>
        </div>
        <div
          data-testid="logger-clean-schedule"
          className="flex w-full flex-wrap items-center gap-1.5 text-muted-foreground md:w-auto md:flex-nowrap md:shrink-0"
        >
          <span>{t("logs:clean_schedule")}</span>
          <input
            type="number"
            min={0}
            value={cleanCycle}
            onChange={(e) => setCleanCycle(parseInt(e.target.value, 10) || 0)}
            aria-label={t("logs:clean_schedule")}
            className="w-12 h-6 rounded border border-input bg-card text-center text-xs text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          />
          <span>{t("logs:days_ago_logs")}</span>
        </div>
      </div>

      {/* 零高度容器：进度条浮在日志流上沿，出现与消失都不推动列表 */}
      <div className="relative z-10 h-0 shrink-0">
        {refreshing && !loading && <Progress variant="top" indeterminate aria-label={t("loading")} />}
      </div>

      {/* 日志流 */}
      <div
        ref={streamRef}
        onScroll={(e) => setShowTop(e.currentTarget.scrollTop > 200)}
        className="flex-1 min-h-0 overflow-auto scrollbar-custom bg-card"
      >
        {loading ? (
          <LoadingState label={t("loading")} showLabel={false} className="h-full" iconClassName="size-6" />
        ) : filtered.length === 0 ? (
          <EmptyState icon={Inbox} title={t("logs:no_logs")} compact className="h-full" />
        ) : (
          filtered.map((log) => (
            <LogRow
              key={log.id}
              log={log}
              mobile={isMobile}
              expanded={expandedId === log.id}
              onToggle={() => setExpandedId((id) => (id === log.id ? null : log.id))}
              onCopy={() => void copyText(formatLogLine(log), 1)}
            />
          ))
        )}
      </div>

      {/* 回到顶部 */}
      {showTop && (
        <button
          type="button"
          aria-label={t("logs:back_to_top")}
          onClick={() => streamRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
          className="absolute bottom-5 right-5 z-10 flex h-11 w-11 items-center justify-center rounded-full border border-border bg-card text-fg-secondary shadow-md transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ArrowUp className="w-[18px] h-[18px]" />
        </button>
      )}
    </div>
  );
}
