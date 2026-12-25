import { useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  Ban,
  Bot,
  Check,
  ChevronUp,
  CircleCheck,
  CircleX,
  CloudOff,
  Code2,
  Database,
  Download,
  FileArchive,
  FileCode,
  FileX,
  Globe,
  List,
  Loader2,
  Minus,
  MoreHorizontal,
  PackageOpen,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  Rss,
  Server,
  ShieldCheck,
  Timer,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { cn } from "@App/pkg/utils/cn";
import { Button } from "@App/pages/components/ui/button";
import { Progress } from "@App/pages/components/ui/progress";
import { StateScreen } from "@App/pages/components/ui/state-screen";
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
import { DataPanel } from "@App/pages/components/ui/data-panel";
import { Checkbox } from "@App/pages/components/ui/checkbox";
import { Switch } from "@App/pages/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@App/pages/components/ui/tooltip";
import { Popover, PopoverAnchor, PopoverContent } from "@App/pages/components/ui/popover";
import type { ConfigSection, SectionId } from "@App/pkg/backup/config_sections";
import {
  importableScriptIds,
  importableSubscribeIds,
  type ImportOp,
  type ImportSource,
  type ScriptImportItem,
  type SubscribeImportItem,
} from "./logic";

export type ImportPhase = "loading" | "invalid" | "error" | "empty" | "ready" | "importing" | "done";

/** 导入过程中单项的逐行状态(warning=脚本已导入但部分资源失败) */
export type ImportItemStatus = "pending" | "importing" | "done" | "skipped" | "warning" | "failed";

/** 覆盖模式下会被移除(或已移除)的本地脚本 */
export interface LocalScripts {
  count: number;
  /** 其中被备份里同一脚本覆盖的数量；导入会删掉它们在回收站里的条目，因此始终无法恢复 */
  replaced: number;
  /** 回收站开启时，未被覆盖的可恢复 */
  recoverable: boolean;
}

/** 导入失败项;name 为空表示「还原设置」 */
export interface ImportFailure {
  id: string;
  name: string;
  reason: string;
}

/** 导入页视图(桌面/移动共用)所需的数据与回调 */
export interface ImportView {
  phase: ImportPhase;
  /** 备份文件名(工具栏来源 chip / 加载屏展示) */
  filename: string;
  /** 失败屏展示的错误信息 */
  errorMessage: string;
  scripts: ScriptImportItem[];
  subscribes: SubscribeImportItem[];
  selectedScripts: Set<string>;
  selectedSubscribes: Set<string>;
  /** 导入进行中/完成时,各项的逐行状态(id → status) */
  importStatus: Record<string, ImportItemStatus>;
  /** 导入后各脚本导入失败的资源名(uuid → 资源名列表) */
  resourceErrors: Record<string, string[]>;
  /** 覆盖模式:导入前删除所有本地脚本(#841) */
  overwriteLocal: boolean;
  /** 备份包是否含 ScriptCat 设置(#1533) */
  hasConfig: boolean;
  /** 备份内可还原的设置板块(含计数);空数组表示无设置 */
  configSections: ConfigSection[];
  /** 已勾选还原的板块 */
  selectedSections: Set<SectionId>;
  onToggleSection: (id: SectionId) => void;
  onToggleAllSections: () => void;
  doneCount: number;
  totalCount: number;
  /** 完成屏统计(实际导入成功的项) */
  summary: { scripts: number; subscribes: number; values: number };
  failures: ImportFailure[];
  /** 勾选覆盖模式后读到的本地脚本;未读到前为 undefined */
  localScripts?: LocalScripts;
  /** 本次导入实际移除的本地脚本 */
  removedLocal?: LocalScripts;
  onToggleScript: (id: string) => void;
  onToggleAllScripts: () => void;
  onToggleSubscribe: (id: string) => void;
  onToggleAllSubscribes: () => void;
  onSetEnabled: (id: string, enabled: boolean) => void;
  onToggleOverwrite: () => void | Promise<void>;
  onImport: () => void | Promise<void>;
  onCancel: () => void;
  onClose: () => void;
  onRetry: () => void;
  /** 只重新导入失败项 */
  onRetryFailed: () => void | Promise<void>;
  onOpenScriptList: () => void;
}

const PILL = "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap";

const COL = {
  // 固定列必须允许内部收缩并裁剪，否则超长版本号会溢出覆盖下一列。
  version: "w-[150px] min-w-0 shrink-0 overflow-hidden",
  source: "w-[150px] shrink-0",
  data: "w-24 shrink-0",
  status: "w-[92px] shrink-0",
  enable: "w-[72px] shrink-0",
};

function BrandMark() {
  return (
    <div className="flex items-center gap-2">
      <img src={chrome.runtime.getURL("assets/logo.png")} alt="ScriptCat" className="size-6 shrink-0" />
      <span className="text-[15px] font-semibold text-foreground">{"ScriptCat"}</span>
    </div>
  );
}

/** 顶部进度条:导入进行中时贴在 TopBar 下方,不随内容滚动;按 done/total 确定填充 */
export function TopProgressBar({ done, total }: { done: number; total: number }) {
  const { t } = useTranslation();
  return (
    <Progress
      variant="top"
      aria-label={t("install:importpage.context_importing")}
      value={done}
      max={total}
      className="h-[3px] bg-primary-light"
    />
  );
}

/** TopBar 上下文 chip:随阶段切换语义色 + 图标(审阅/解析/导入/完成/失败) */
type ChipState = ImportPhase | "partial";
const CHIP: Record<ChipState, { cls: string; icon: ReactNode; key: string }> = {
  ready: { cls: "bg-muted text-fg-secondary", icon: <Download className="size-3.5 shrink-0" />, key: "context_review" },
  empty: { cls: "bg-muted text-fg-secondary", icon: <Download className="size-3.5 shrink-0" />, key: "context_review" },
  loading: {
    cls: "bg-primary-light text-primary",
    icon: <Loader2 className="size-3.5 shrink-0 animate-spin" />,
    key: "context_review",
  },
  importing: {
    cls: "bg-primary-light text-primary",
    icon: <Loader2 className="size-3.5 shrink-0 animate-spin" />,
    key: "context_importing",
  },
  done: {
    cls: "bg-success-bg text-success-fg",
    icon: <CircleCheck className="size-3.5 shrink-0" />,
    key: "context_done",
  },
  partial: {
    cls: "bg-warning-bg text-warning-fg",
    icon: <TriangleAlert className="size-3.5 shrink-0" />,
    key: "failed_title",
  },
  error: {
    cls: "bg-destructive/10 text-destructive",
    icon: <CircleX className="size-3.5 shrink-0" />,
    key: "context_review",
  },
  invalid: {
    cls: "bg-destructive/10 text-destructive",
    icon: <CircleX className="size-3.5 shrink-0" />,
    key: "context_review",
  },
};

function ContextChip({ phase }: { phase: ChipState }) {
  const { t } = useTranslation();
  const c = CHIP[phase];
  return (
    <span
      className={cn("ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", c.cls)}
    >
      {c.icon}
      {t(`install:importpage.${c.key}`)}
    </span>
  );
}

/** 外壳:吸顶 TopBar(含上下文 chip)+ 可选顶部进度条 + 滚动 ContentArea + 可选吸底 ActionBar */
export function ImportLayout({
  phase,
  progress,
  actions,
  children,
}: {
  /** 顶栏状态;"partial" 为完成但有失败项 */
  phase: ChipState;
  progress?: { done: number; total: number };
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div data-testid="import-layout" className="flex h-dvh flex-col bg-background text-foreground">
      <header
        data-testid="top-bar"
        className="sticky top-0 z-10 flex h-[52px] shrink-0 items-center gap-3 border-b border-border bg-card/95 px-6 backdrop-blur"
      >
        <BrandMark />
        <ContextChip phase={phase} />
      </header>
      {progress && <TopProgressBar done={progress.done} total={progress.total} />}
      <main data-testid="content-area" className="min-h-0 flex-1 overflow-y-auto scrollbar-custom px-6 py-7">
        <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-4">{children}</div>
      </main>
      {actions && (
        <footer
          data-testid="action-bar"
          className="sticky bottom-0 z-10 flex min-h-[68px] shrink-0 items-center border-t border-border bg-card/95 px-6 py-3 backdrop-blur"
        >
          <div className="mx-auto w-full max-w-[1120px]">{actions}</div>
        </footer>
      )}
    </div>
  );
}

/** 脚本图标:有 @icon 显示图片,失败/缺省回退图标块;解析失败用红色 file-x 块 */
export function ScriptAvatar({ item, size = 30 }: { item: ScriptImportItem; size?: number }) {
  const [error, setError] = useState(false);
  const box = "flex shrink-0 items-center justify-center rounded-lg";
  const style = { width: size, height: size };
  if (item.op === "error") {
    return (
      <span className={cn(box, "bg-muted")} style={style}>
        <FileX className="size-4 text-destructive" />
      </span>
    );
  }
  if (item.iconUrl && !error) {
    return (
      <img
        src={item.iconUrl}
        alt={item.name}
        onError={() => setError(true)}
        className="shrink-0 rounded-lg object-cover"
        style={style}
      />
    );
  }
  return (
    <span className={cn(box, "bg-primary-light")} style={style}>
      <FileCode className="size-4 text-primary" />
    </span>
  );
}

const OP_CLASS: Record<ImportOp, string> = {
  add: "bg-success-bg text-success-fg",
  update: "bg-primary-light text-primary",
  error: "bg-destructive/10 text-destructive",
};
const OP_KEY: Record<ImportOp, string> = { add: "op_add", update: "op_update", error: "op_error" };
const OP_ICON: Record<ImportOp, ReactNode> = {
  add: <Plus className="size-3 shrink-0" />,
  update: <RefreshCw className="size-3 shrink-0" />,
  error: <TriangleAlert className="size-3 shrink-0" />,
};

export function OpBadge({ op }: { op: ImportOp }) {
  const { t } = useTranslation();
  return (
    <span className={cn(PILL, OP_CLASS[op])}>
      {OP_ICON[op]}
      {t(`install:importpage.${OP_KEY[op]}`)}
    </span>
  );
}

function VersionCell({ item }: { item: ScriptImportItem }) {
  if (item.op === "error") return <span className="text-muted-foreground">{"—"}</span>;

  const versionLabel = item.op === "update" ? `v${item.oldVersion} → v${item.newVersion}` : `v${item.newVersion}`;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          aria-label={versionLabel}
          className="flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden font-mono text-[13px]"
        >
          {item.op === "update" ? (
            <>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{`v${item.oldVersion}`}</span>
              <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-semibold text-primary">{`v${item.newVersion}`}</span>
            </>
          ) : (
            <span className="min-w-0 max-w-full truncate rounded-md bg-muted px-2 py-0.5 text-xs text-foreground">
              {versionLabel}
            </span>
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent className="font-mono">{versionLabel}</TooltipContent>
    </Tooltip>
  );
}

export function SourceCell({ source }: { source: ImportSource }) {
  const { t } = useTranslation();
  if (source.kind === "none") return <span className="text-muted-foreground">{"—"}</span>;
  if (source.kind === "local") {
    return (
      <span className="flex items-center gap-1.5 text-[13px] text-fg-secondary">
        <Pencil className="size-3.5 shrink-0 text-muted-foreground" />
        {t("install:importpage.source_local")}
      </span>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex min-w-0 cursor-default items-center gap-1.5 text-[13px] text-fg-secondary">
          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{source.host}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-[320px] break-all">{source.full}</TooltipContent>
    </Tooltip>
  );
}

export function DataCell({ item }: { item: ScriptImportItem }) {
  const { t } = useTranslation();
  if (item.op === "error" || (item.valueCount === 0 && !item.hasResources)) {
    return <span className="text-muted-foreground">{"—"}</span>;
  }
  return (
    <span className="flex items-center gap-1.5 text-[13px] text-fg-secondary">
      <Database className="size-3.5 shrink-0 text-muted-foreground" />
      <span>
        {item.valueCount > 0
          ? t("install:importpage.data_values", { count: item.valueCount })
          : t("install:importpage.data_resources")}
      </span>
    </span>
  );
}

const STATUS_ICON: Record<ImportItemStatus, ReactNode> = {
  pending: <Timer className="size-4 text-muted-foreground" />,
  importing: <Loader2 className="size-4 animate-spin text-primary" />,
  done: <CircleCheck className="size-4 text-success" />,
  skipped: <Ban className="size-4 text-muted-foreground" />,
  warning: <TriangleAlert className="size-4 text-warning" />,
  failed: <CircleX className="size-4 text-destructive" />,
};

export function ImportStatusIcon({
  status,
  id,
  resourceErrors,
}: {
  status: ImportItemStatus;
  id: string;
  resourceErrors?: string[];
}) {
  const { t } = useTranslation();
  const icon = (
    <span
      data-testid={`status-${status}-${id}`}
      className="flex items-center justify-center"
      aria-label={t(`install:importpage.status_${status}`)}
    >
      {STATUS_ICON[status]}
    </span>
  );
  if (status === "warning" && resourceErrors?.length) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{icon}</TooltipTrigger>
        <TooltipContent>
          <p className="font-medium">{t("install:importpage.resource_import_failed")}</p>
          <ul className="list-disc pl-4">
            {resourceErrors.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </TooltipContent>
      </Tooltip>
    );
  }
  return icon;
}

/** 桌面端脚本行 */
function ScriptRow({ item, view }: { item: ScriptImportItem; view: ImportView }) {
  const { t } = useTranslation();
  const inProgress = view.phase === "importing" || view.phase === "done";
  const status: ImportItemStatus = view.importStatus[item.id] ?? "pending";
  const dim = item.op === "error" ? "opacity-60" : "";
  return (
    <div className="flex h-14 items-center gap-3.5 px-4 border-b border-border last:border-b-0 hover:bg-accent/40 transition-colors">
      <div className="flex w-9 shrink-0 items-center">
        {inProgress ? (
          <ImportStatusIcon
            status={item.importable ? status : "skipped"}
            id={item.id}
            resourceErrors={view.resourceErrors[item.id]}
          />
        ) : (
          <Checkbox
            data-testid={`script-checkbox-${item.id}`}
            checked={view.selectedScripts.has(item.id)}
            disabled={!item.importable}
            onCheckedChange={() => view.onToggleScript(item.id)}
            className={item.op === "error" ? "opacity-45" : ""}
          />
        )}
      </div>
      <div className={cn("flex flex-1 items-center gap-2.5 min-w-0", dim)}>
        <ScriptAvatar item={item} />
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-semibold text-foreground">
            {item.name || t("install:importpage.unknown_script")}
          </span>
          {item.author && <span className="truncate text-xs text-muted-foreground">{item.author}</span>}
        </div>
      </div>
      <div className={cn(COL.version, dim)}>
        <VersionCell item={item} />
      </div>
      <div className={cn(COL.source, dim)}>
        <SourceCell source={item.source} />
      </div>
      <div className={cn(COL.data, dim)}>
        <DataCell item={item} />
      </div>
      <div className={cn(COL.status, dim)}>
        <OpBadge op={item.op} />
      </div>
      <div className={cn(COL.enable, "flex justify-center")}>
        {item.op === "error" ? (
          <span className="text-muted-foreground">{"—"}</span>
        ) : (
          <Switch
            data-testid={`enable-switch-${item.id}`}
            size="sm"
            checked={item.enabled}
            disabled={inProgress}
            onCheckedChange={(v) => view.onSetEnabled(item.id, v)}
          />
        )}
      </div>
    </div>
  );
}

function ScriptTable({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  return (
    <DataPanel className="rounded-lg">
      <div className="flex h-10 items-center gap-3.5 px-4 border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
        <div className="w-9 shrink-0" />
        <div className="flex-1">{t("install:importpage.col_script")}</div>
        <div className={COL.version}>{t("install:importpage.col_version")}</div>
        <div className={COL.source}>{t("install:importpage.col_source")}</div>
        <div className={COL.data}>{t("install:importpage.col_data")}</div>
        <div className={COL.status}>{t("install:importpage.col_status")}</div>
        <div className={cn(COL.enable, "text-center")}>{t("install:importpage.col_enabled")}</div>
      </div>
      {view.scripts.map((item) => (
        <ScriptRow key={item.id} item={item} view={view} />
      ))}
    </DataPanel>
  );
}

/** 订阅行 */
function SubscribeRow({ item, view }: { item: SubscribeImportItem; view: ImportView }) {
  const { t } = useTranslation();
  const inProgress = view.phase === "importing" || view.phase === "done";
  const status: ImportItemStatus = view.importStatus[item.id] ?? "pending";
  const dim = item.op === "error" ? "opacity-60" : "";
  return (
    <div className="flex h-[54px] items-center gap-3.5 px-4 border-b border-border last:border-b-0 hover:bg-accent/40 transition-colors">
      <div className="flex w-9 shrink-0 items-center">
        {inProgress ? (
          <ImportStatusIcon
            status={item.importable ? status : "skipped"}
            id={item.id}
            resourceErrors={view.resourceErrors[item.id]}
          />
        ) : (
          <Checkbox
            data-testid={`sub-checkbox-${item.id}`}
            checked={view.selectedSubscribes.has(item.id)}
            disabled={!item.importable}
            onCheckedChange={() => view.onToggleSubscribe(item.id)}
            className={item.op === "error" ? "opacity-45" : ""}
          />
        )}
      </div>
      <div className={cn("flex flex-1 items-center gap-2.5 min-w-0", dim)}>
        <span className="flex size-[30px] shrink-0 items-center justify-center rounded-lg bg-primary-light">
          <Rss className="size-4 text-primary" />
        </span>
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-semibold text-foreground">
            {item.name || t("install:importpage.unknown_script")}
          </span>
          {item.url && <span className="truncate font-mono text-xs text-muted-foreground">{item.url}</span>}
        </div>
      </div>
      <div className={cn(COL.status, dim)}>
        <OpBadge op={item.op} />
      </div>
    </div>
  );
}

function SubscribeSection({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  if (view.subscribes.length === 0) return null;
  const importable = importableSubscribeIds(view.subscribes);
  const selectedCount = importable.filter((id) => view.selectedSubscribes.has(id)).length;
  const allSelected = importable.length > 0 && selectedCount === importable.length;
  const reviewing = view.phase === "ready";
  return (
    <div data-testid="subscribe-section" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <Rss className="size-4 text-primary" />
          <span className="text-[15px] font-semibold text-foreground">{t("install:importpage.subscribe_section")}</span>
          <span className="text-[13px] text-muted-foreground">{view.subscribes.length}</span>
        </div>
        {reviewing && (
          <div className="flex items-center gap-2.5">
            <Checkbox
              data-testid="toggle-all-subscribes"
              checked={allSelected}
              onCheckedChange={view.onToggleAllSubscribes}
            />
            <span className="text-[13px] text-fg-secondary">
              {t("install:importpage.selected_count", { selected: selectedCount, total: importable.length })}
            </span>
          </div>
        )}
      </div>
      <DataPanel className="rounded-lg">
        {view.subscribes.map((item) => (
          <SubscribeRow key={item.id} item={item} view={view} />
        ))}
      </DataPanel>
    </div>
  );
}

/** 备份来源 chip 文案:文件名 · N 脚本 · M 订阅 */
function backupSourceLabel(view: ImportView, t: TFunction): string {
  const parts = [view.filename, t("install:importpage.count_scripts", { count: view.scripts.length })];
  if (view.subscribes.length > 0)
    parts.push(t("install:importpage.count_subscribes", { count: view.subscribes.length }));
  return parts.filter(Boolean).join(" · ");
}

function ImportToolbar({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  const importable = importableScriptIds(view.scripts);
  const selectedCount = importable.filter((id) => view.selectedScripts.has(id)).length;
  const allSelected = importable.length > 0 && selectedCount === importable.length;
  const unimportable = view.scripts.length - importable.length;
  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-3">
        <Checkbox data-testid="toggle-all-scripts" checked={allSelected} onCheckedChange={view.onToggleAllScripts} />
        <span className="text-sm font-medium text-foreground">
          {t("install:importpage.selected_count", { selected: selectedCount, total: importable.length })}
        </span>
        {unimportable > 0 && (
          <>
            <span className="text-muted-foreground">{"·"}</span>
            <span className="text-[13px] text-muted-foreground">
              {t("install:importpage.unimportable_count", { count: unimportable })}
            </span>
          </>
        )}
      </div>
      <span className="inline-flex max-w-[460px] items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-fg-secondary">
        <FileArchive className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{backupSourceLabel(view, t)}</span>
      </span>
    </div>
  );
}

function ImportingToolbar({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2 text-sm">
      <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
      <span className="font-medium text-foreground">
        {t("install:importpage.importing_progress", { done: view.doneCount, total: view.totalCount })}
      </span>
      <span className="text-muted-foreground">{"·"}</span>
      <span className="text-[13px] text-muted-foreground">{t("install:importpage.importing_hint")}</span>
    </div>
  );
}

const SECTION_META: Record<SectionId, { titleKey: string; descKey: string; icon: typeof Palette; agent?: boolean }> = {
  appearance: { titleKey: "section_appearance_title", descKey: "section_appearance_desc", icon: Palette },
  update: { titleKey: "section_update_title", descKey: "section_update_desc", icon: RefreshCw },
  editor: { titleKey: "section_editor_title", descKey: "section_editor_desc", icon: Code2 },
  other: { titleKey: "section_other_title", descKey: "section_other_desc", icon: MoreHorizontal },
  models: { titleKey: "section_models_title", descKey: "section_models_desc", icon: Bot, agent: true },
  mcp: { titleKey: "section_mcp_title", descKey: "section_mcp_desc", icon: Server, agent: true },
  tasks: { titleKey: "section_tasks_title", descKey: "section_tasks_desc", icon: Timer, agent: true },
};

function sectionCountLabel(s: ConfigSection, t: TFunction): string {
  return t(`install:importpage.${s.group === "agent" ? "settings_count_units" : "settings_count_keys"}`, {
    count: s.count,
  });
}

/** 非交互复选框视觉(用于嵌套在外层 <button> 内的展示位,避免 <button> 套 <button>) */
function CheckboxGlyph({ state, className }: { state: boolean | "indeterminate"; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-sm border",
        state ? "border-primary bg-primary-background text-primary-foreground" : "border-switch-off",
        className
      )}
    >
      {state === "indeterminate" ? <Minus className="size-3" /> : state ? <Check className="size-3" /> : null}
    </span>
  );
}

/** 板块勾选清单(桌面 Popover / 移动 Sheet 共用) */
export function RestoreSettingsList({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  const total = view.configSections.length;
  const selected = view.configSections.filter((s) => view.selectedSections.has(s.id)).length;
  const allSelected = total > 0 && selected === total;
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2.5 px-3.5 py-3 border-b border-border">
        <Checkbox
          data-testid="restore-settings-master"
          checked={selected === 0 ? false : allSelected ? true : "indeterminate"}
          onCheckedChange={view.onToggleAllSections}
        />
        <span className="text-sm font-semibold text-foreground">{t("install:importpage.restore_settings_title")}</span>
        <button type="button" className="ml-auto text-xs font-medium text-primary" onClick={view.onToggleAllSections}>
          {t(`install:importpage.${allSelected ? "restore_settings_clear_all" : "restore_settings_select_all"}`)}
        </button>
      </div>
      <div className="max-h-[340px] overflow-auto scrollbar-custom p-1.5">
        {view.configSections.map((s, i) => {
          const meta = SECTION_META[s.id];
          const Icon = meta.icon;
          const header =
            i === 0 || s.group !== view.configSections[i - 1].group
              ? t(`install:importpage.settings_group_${s.group}`)
              : null;
          return (
            <div key={s.id}>
              {header && (
                <div className="px-2.5 pt-2.5 pb-1 text-[11px] font-semibold uppercase text-muted-foreground">
                  {header}
                </div>
              )}
              <button
                type="button"
                data-testid={`restore-section-${s.id}`}
                onClick={() => view.onToggleSection(s.id)}
                className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-accent"
              >
                <CheckboxGlyph state={view.selectedSections.has(s.id)} className="mt-0.5" />
                <span
                  className={cn(
                    "flex size-[26px] shrink-0 items-center justify-center rounded-md",
                    meta.agent ? "bg-skill-bg text-skill-fg" : "bg-primary-light text-primary"
                  )}
                >
                  <Icon className="size-3.5" />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
                    {t(`install:importpage.${meta.titleKey}`)}
                    <span className="rounded-full bg-muted px-1.5 text-[11px] font-medium text-muted-foreground">
                      {sectionCountLabel(s, t)}
                    </span>
                  </span>
                  <span className="text-[11.5px] text-muted-foreground">{t(`install:importpage.${meta.descKey}`)}</span>
                </span>
              </button>
            </div>
          );
        })}
      </div>
      <div className="flex items-start gap-1.5 border-t border-border px-3.5 py-2.5 text-[11.5px] text-muted-foreground">
        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning-fg" />
        <span>{t("install:importpage.restore_settings_note")}</span>
      </div>
    </div>
  );
}

/** 桌面:底部触发器 + 悬停向上弹出的板块清单 */
function RestoreSettingsControl({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const openNow = () => {
    clearTimeout(timer.current);
    setOpen(true);
  };
  const closeLater = () => {
    timer.current = setTimeout(() => setOpen(false), 200);
  };
  const total = view.configSections.length;
  const selected = view.configSections.filter((s) => view.selectedSections.has(s.id)).length;
  const master = selected === 0 ? false : selected === total ? true : "indeterminate";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <button
          type="button"
          data-testid="restore-settings-trigger"
          onMouseEnter={openNow}
          onMouseLeave={closeLater}
          onClick={view.onToggleAllSections}
          className="flex items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-[13px] text-muted-foreground hover:border-border hover:bg-accent"
        >
          <CheckboxGlyph state={master} />
          <span className="font-medium text-foreground">{t("install:importpage.include_settings")}</span>
          {selected > 0 && (
            <span className="rounded-full bg-primary-light px-1.5 text-[11px] font-semibold text-primary">{`${selected} / ${total}`}</span>
          )}
          <ChevronUp className="size-3.5 text-muted-foreground" />
        </button>
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="start"
        onMouseEnter={openNow}
        onMouseLeave={closeLater}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        className="w-[400px] p-0"
      >
        <RestoreSettingsList view={view} />
      </PopoverContent>
    </Popover>
  );
}

/** 清空本地脚本的后果,每种结局一行 */
function LocalScriptsNotice({ local: { count, replaced, recoverable } }: { local: LocalScripts }) {
  const { t } = useTranslation();
  if (!recoverable) return <span>{t("install:importpage.overwrite_local_permanent", { count })}</span>;
  return (
    <>
      {count > replaced && <span>{t("install:importpage.overwrite_local_trash", { count: count - replaced })}</span>}
      {replaced > 0 && <span>{t("install:importpage.overwrite_local_replaced", { count: replaced })}</span>}
    </>
  );
}

/** 覆盖模式选项文案;勾选后紧跟着说明会移除多少脚本、能否恢复 */
export function OverwriteLocalLabel({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  return (
    <span className="flex flex-col">
      {t("install:importpage.overwrite_local")}
      {view.overwriteLocal && !!view.localScripts?.count && (
        <span className="flex flex-col text-xs text-warning-fg">
          <LocalScriptsNotice local={view.localScripts} />
        </span>
      )}
    </span>
  );
}

/** 导入按钮(桌面/移动共用):覆盖模式会移除本地脚本时先确认 */
export function ImportButton({
  view,
  canImport,
  label,
  className,
}: {
  view: ImportView;
  canImport: boolean;
  label: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const { overwriteLocal, localScripts } = view;
  return (
    <>
      <Button
        data-testid="import-btn"
        className={className}
        disabled={!canImport || (overwriteLocal && !localScripts)}
        onClick={() => (overwriteLocal && localScripts?.count ? setConfirming(true) : void view.onImport())}
      >
        <Download />
        {label}
      </Button>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("install:importpage.overwrite_confirm_title")}</AlertDialogTitle>
            <AlertDialogDescription className="flex flex-col gap-1">
              {localScripts && <LocalScriptsNotice local={localScripts} />}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("install:importpage.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void view.onImport()}>
              {t("install:importpage.overwrite_confirm_action")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ReadyActions({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  const scriptTotal = view.selectedScripts.size + view.selectedSubscribes.size;
  const secTotal = view.configSections.length;
  const secSelected = view.configSections.filter((s) => view.selectedSections.has(s.id)).length;
  const canImport = scriptTotal > 0 || secSelected > 0;
  const importLabel =
    secSelected === 0
      ? t("install:importpage.import_selected", { count: scriptTotal })
      : secSelected === secTotal
        ? t("install:importpage.import_all_settings", { count: scriptTotal })
        : t("install:importpage.import_partial_settings", {
            count: scriptTotal,
            selected: secSelected,
            sections: secTotal,
          });
  return (
    <div className="flex items-center gap-4">
      <label className="flex cursor-pointer items-center gap-1.5 text-[13px] text-muted-foreground">
        <Checkbox
          data-testid="overwrite-local"
          checked={view.overwriteLocal}
          onCheckedChange={view.onToggleOverwrite}
        />
        <OverwriteLocalLabel view={view} />
      </label>
      {view.hasConfig && <RestoreSettingsControl view={view} />}
      <span className="hidden items-center gap-1.5 text-[13px] text-muted-foreground sm:flex">
        <ShieldCheck className="size-4 shrink-0" />
        {t("install:importpage.trust_hint")}
      </span>
      <div className="ml-auto flex items-center gap-2.5">
        <Button variant="outline" onClick={view.onClose}>
          {t("common:close")}
        </Button>
        <ImportButton view={view} canImport={canImport} label={importLabel} />
      </div>
    </div>
  );
}

function ImportingActions({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3">
      <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
      <span className="text-[13px] text-muted-foreground">{t("install:importpage.importing_actionbar_hint")}</span>
      <span className="ml-auto font-mono text-[13px] font-semibold text-fg-secondary">{`${view.doneCount} / ${view.totalCount}`}</span>
      <Button variant="outline" onClick={view.onCancel}>
        {t("install:importpage.cancel")}
      </Button>
      <Button disabled>
        <Loader2 className="animate-spin" />
        {t("install:importpage.importing_button")}
      </Button>
    </div>
  );
}

function StatChip({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1.5 text-[13px] font-medium text-foreground">
      {icon}
      {children}
    </span>
  );
}

export function ImportLoading({ filename }: { filename: string }) {
  const { t } = useTranslation();
  return (
    <StateScreen
      data-testid="import-loading"
      className="min-h-[60vh]"
      icon={Loader2}
      iconClassName="animate-spin"
      tone="primary"
      title={t("install:importpage.loading_title")}
      description={t("install:importpage.loading_desc")}
      progress={
        <>
          <Progress aria-label={t("install:importpage.loading_title")} indeterminate className="w-[300px]" />
          {filename && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1.5 text-xs text-fg-secondary">
              <FileArchive className="size-3.5 shrink-0 text-muted-foreground" />
              {filename}
            </span>
          )}
        </>
      }
    />
  );
}

export function ImportErrorScreen({
  desc,
  detail,
  onRetry,
  onClose,
}: {
  desc: string;
  detail?: string;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <StateScreen
      data-testid="import-error"
      className="min-h-[60vh]"
      icon={CloudOff}
      tone="error"
      title={t("install:importpage.error_title")}
      description={desc}
      detail={detail}
      detailTestId={detail ? "error-detail-box" : undefined}
      detailClassName="w-[440px] max-w-full"
      action={
        <div className="flex gap-3">
          <Button variant="outline" onClick={onClose} className="min-w-24">
            {t("common:close")}
          </Button>
          {onRetry && (
            <Button data-testid="retry-btn" onClick={onRetry} className="min-w-24">
              <RefreshCw />
              {t("install:importpage.retry")}
            </Button>
          )}
        </div>
      }
    />
  );
}

export function EmptyBackup({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <StateScreen
      data-testid="import-empty"
      className="min-h-[60vh]"
      icon={PackageOpen}
      title={t("install:importpage.empty_title")}
      description={t("install:importpage.empty_desc")}
      action={
        <Button onClick={onClose} className="min-w-24">
          {t("common:close")}
        </Button>
      }
    />
  );
}

/** 完成屏上需要用户知道的问题:失败项,以及已导入但缺资源的脚本 */
function ImportIssues({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  const missing = view.scripts.filter((s) => view.importStatus[s.id] === "warning");
  if (view.failures.length + missing.length === 0) return null;
  const row = "flex items-start gap-2 border-b border-border px-3 py-2 last:border-b-0";
  return (
    <ul className="scrollbar-custom max-h-60 w-[440px] max-w-full overflow-y-auto rounded-lg border border-border bg-card text-left text-[13px]">
      {view.failures.map(({ id, name, reason }) => (
        <li key={id} className={row}>
          <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
          <span className="flex min-w-0 flex-col">
            <span className="break-words">{name || t("install:importpage.restore_settings_title")}</span>
            <span className="break-words text-xs text-muted-foreground">{reason}</span>
          </span>
        </li>
      ))}
      {missing.map(({ id, name }) => (
        <li key={id} className={row}>
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <span className="flex min-w-0 flex-col">
            <span className="break-words">{name}</span>
            <span className="break-all text-xs text-muted-foreground">
              {`${t("install:importpage.resource_import_failed")} ${(view.resourceErrors[id] ?? []).join(", ")}`}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ImportComplete({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  const { summary, failures, removedLocal } = view;
  const failed = failures.length > 0;
  return (
    <StateScreen
      data-testid="import-complete"
      className="min-h-[60vh]"
      icon={failed ? TriangleAlert : CircleCheck}
      tone={failed ? "warning" : "success"}
      title={failed ? t("install:importpage.failed_title") : t("install:importpage.done_title")}
      description={failed ? t("install:importpage.failed_desc") : t("install:importpage.done_desc")}
      progress={
        <>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <StatChip icon={<FileCode className="size-3.5 shrink-0 text-fg-secondary" />}>
              {t("install:importpage.done_stat_scripts", { count: summary.scripts })}
            </StatChip>
            {summary.subscribes > 0 && (
              <StatChip icon={<Rss className="size-3.5 shrink-0 text-fg-secondary" />}>
                {t("install:importpage.done_stat_subscribes", { count: summary.subscribes })}
              </StatChip>
            )}
            {summary.values > 0 && (
              <StatChip icon={<Database className="size-3.5 shrink-0 text-fg-secondary" />}>
                {t("install:importpage.done_stat_values", { count: summary.values })}
              </StatChip>
            )}
            {removedLocal && !removedLocal.recoverable && (
              <StatChip icon={<Trash2 className="size-3.5 shrink-0 text-fg-secondary" />}>
                {t("install:importpage.done_removed_permanent", { count: removedLocal.count })}
              </StatChip>
            )}
            {removedLocal?.recoverable && removedLocal.count > removedLocal.replaced && (
              <StatChip icon={<Trash2 className="size-3.5 shrink-0 text-fg-secondary" />}>
                {t("install:importpage.done_removed_trash", { count: removedLocal.count - removedLocal.replaced })}
              </StatChip>
            )}
            {removedLocal?.recoverable && removedLocal.replaced > 0 && (
              <StatChip icon={<RefreshCw className="size-3.5 shrink-0 text-fg-secondary" />}>
                {t("install:importpage.done_replaced", { count: removedLocal.replaced })}
              </StatChip>
            )}
          </div>
          <ImportIssues view={view} />
        </>
      }
      action={
        <div className="flex flex-wrap justify-center gap-3">
          <Button variant="outline" onClick={view.onClose} className="min-w-24">
            {t("common:close")}
          </Button>
          <Button
            data-testid="view-scripts-btn"
            variant={failed ? "outline" : "default"}
            onClick={view.onOpenScriptList}
            className="min-w-24"
          >
            <List />
            {t("install:importpage.view_scripts")}
          </Button>
          {failed && (
            <Button onClick={() => void view.onRetryFailed()}>
              <RefreshCw />
              {t("install:importpage.retry_failed", { count: failures.length })}
            </Button>
          )}
        </div>
      }
    />
  );
}

/** 桌面端整页视图 */
export function DesktopView({ view }: { view: ImportView }) {
  const { t } = useTranslation();
  if (view.phase === "loading") {
    return (
      <ImportLayout phase={view.phase}>
        <ImportLoading filename={view.filename} />
      </ImportLayout>
    );
  }
  if (view.phase === "invalid") {
    return (
      <ImportLayout phase={view.phase}>
        <ImportErrorScreen desc={t("install:importpage.invalid_desc")} onClose={view.onClose} />
      </ImportLayout>
    );
  }
  if (view.phase === "error") {
    return (
      <ImportLayout phase={view.phase}>
        <ImportErrorScreen
          desc={t("install:importpage.error_desc")}
          detail={view.errorMessage}
          onRetry={view.onRetry}
          onClose={view.onClose}
        />
      </ImportLayout>
    );
  }
  if (view.phase === "empty") {
    return (
      <ImportLayout phase={view.phase}>
        <EmptyBackup onClose={view.onClose} />
      </ImportLayout>
    );
  }
  if (view.phase === "done") {
    return (
      <ImportLayout phase={view.failures.length > 0 ? "partial" : "done"}>
        <ImportComplete view={view} />
      </ImportLayout>
    );
  }

  // ready / importing
  const importing = view.phase === "importing";
  return (
    <ImportLayout
      phase={view.phase}
      progress={importing ? { done: view.doneCount, total: view.totalCount } : undefined}
      actions={importing ? <ImportingActions view={view} /> : <ReadyActions view={view} />}
    >
      {importing ? <ImportingToolbar view={view} /> : <ImportToolbar view={view} />}
      <ScriptTable view={view} />
      <SubscribeSection view={view} />
    </ImportLayout>
  );
}
