import React, { createContext, useCallback, useContext, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  Bug,
  Check,
  CircleAlert,
  CircleArrowUp,
  Download,
  ExternalLink,
  GripVertical,
  House,
  Pencil,
  Play,
  RefreshCw,
  Settings2,
  Square,
  Trash2,
  UploadCloud,
} from "lucide-react";
import {
  SCRIPT_RUN_STATUS_RUNNING,
  SCRIPT_STATUS_DISABLE,
  SCRIPT_TYPE_BACKGROUND,
  SCRIPT_TYPE_CRONTAB,
  SCRIPT_TYPE_NORMAL,
} from "@App/app/repo/scripts";
import type { ScriptLoading } from "@App/pages/store/features/script";
import { requestEnableScript, synchronizeClient } from "@App/pages/store/features/script";
import { LoadingState } from "@App/pages/components/ui/loading-state";
import { Checkbox } from "@App/pages/components/ui/checkbox";
import { notify } from "@App/pages/components/ui/toast";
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
  MobileActionSheet,
  MobileActionSheetItem,
  MobileListRow,
  MobileListRowLeading,
  MobileListRowMain,
  MobileListRowTrailing,
  MobileSwipeRow,
  useLongPress,
} from "@App/pages/components/ui/mobile-list";
import { useSystemConfig } from "@App/pages/options/hooks/useSystemConfig";
import { useCheckUpdate, useCheckUpdateEntry } from "./checkUpdate";
import { i18nName } from "@App/locales/locales";
import { versionDisplay } from "@App/pages/utils";
import { toScriptSourcePage } from "@App/pkg/utils/url-utils";
import {
  EnableSwitch,
  RunStatusBadge,
  ScheduleNextRun,
  ScriptIcon,
  getScriptHomePage,
  getScriptSupportUrl,
  openExternalUrl,
  ScriptListEmpty,
  scriptTypeLabel,
  SourceSiteIcon,
} from "./components";

import type { DragEndEvent } from "@dnd-kit/core";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

// ========== 拖拽上下文 ==========
type DragCtx = Pick<ReturnType<typeof useSortable>, "listeners" | "setActivatorNodeRef"> | null;
const SortableDragCtx = createContext<DragCtx>(null);

function DraggableRow({ id, children }: { id: string; children: React.ReactNode }) {
  const { setNodeRef, transform, transition, listeners, setActivatorNodeRef, isDragging, attributes } = useSortable({
    id,
  });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  const ctxValue = useMemo(() => ({ listeners, setActivatorNodeRef }), [listeners, setActivatorNodeRef]);

  return (
    <SortableDragCtx.Provider value={ctxValue}>
      <div ref={setNodeRef} style={style} {...attributes}>
        {children}
      </div>
    </SortableDragCtx.Provider>
  );
}

function DragHandle() {
  const sortable = useContext(SortableDragCtx);
  if (!sortable) return null;
  const { setActivatorNodeRef, listeners } = sortable;
  return (
    <span ref={setActivatorNodeRef} {...listeners} className="flex size-5 touch-none items-center justify-center">
      <GripVertical className="size-4 text-muted-foreground" />
    </span>
  );
}

export interface ScriptRowsMobileProps {
  scriptList: ScriptLoading[];
  loadingList: boolean;
  updateScripts: (uuids: string[], data: Partial<ScriptLoading>) => void;
  handleDelete: (script: ScriptLoading) => void;
  handleRunStop: (script: ScriptLoading) => void;
  scriptListSortOrderMove: (params: { active: string; over: string }) => void;
  selectionMode: boolean;
  selectedUuids: Set<string>;
  toggleSelect: (uuid: string) => void;
  onEnterSelectionMode: (uuid: string) => void;
  /** 当前是否有搜索/筛选条件，决定空列表给「清除筛选」还是「新建脚本」 */
  filtered: boolean;
  onClearFilters: () => void;
}

export default function ScriptRowsMobile({
  scriptList,
  loadingList,
  updateScripts,
  handleDelete,
  handleRunStop,
  scriptListSortOrderMove,
  selectionMode,
  selectedUuids,
  toggleSelect,
  onEnterSelectionMode,
  filtered,
  onClearFilters,
}: ScriptRowsMobileProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [sheetUuid, setSheetUuid] = useState<string | null>(null);
  // 同时只允许一行滑开：否则多行会各自挂着「删除」块，误触面积成倍增加
  const [swipeOpenUuid, setSwipeOpenUuid] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ScriptLoading | null>(null);
  const [trashEnabled] = useSystemConfig("trash_enabled");
  // 回收站开启时删除可由撤销 toast 和回收站找回，不再二次确认；关闭或配置尚未读到时按不可撤销处理，先确认
  const requestDelete = (item: ScriptLoading) => (trashEnabled === true ? handleDelete(item) : setPendingDelete(item));

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 3 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const sortableIds = useMemo(() => scriptList.map((s) => s.uuid), [scriptList]);
  const a11y = useMemo(() => ({ container: document.body }), []);
  const handleSwipeOpenChange = useCallback(
    (uuid: string, open: boolean) => setSwipeOpenUuid((prev) => (open ? uuid : prev === uuid ? null : prev)),
    []
  );

  const handleDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (over && active.id !== over.id) {
        scriptListSortOrderMove({ active: `${active.id}`, over: `${over.id}` });
      }
    },
    [scriptListSortOrderMove]
  );

  const handleEnable = useCallback(
    (script: ScriptLoading, checked: boolean) => {
      updateScripts([script.uuid], { enableLoading: true });
      requestEnableScript({ uuid: script.uuid, enable: checked }).catch(() => {
        updateScripts([script.uuid], { enableLoading: false });
      });
    },
    [updateScripts]
  );

  const sheetScript = sheetUuid ? (scriptList.find((s) => s.uuid === sheetUuid) ?? null) : null;

  if (loadingList) {
    return (
      <div className="flex-1 overflow-y-auto">
        <LoadingState label={t("loading")} />
      </div>
    );
  }

  if (scriptList.length === 0) {
    return (
      <div className="flex-1 overflow-y-auto">
        <ScriptListEmpty filtered={filtered} onClearFilters={onClearFilters} navigate={navigate} />
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto" data-tour="m-script-list">
      <DndContext
        sensors={sensors}
        onDragEnd={handleDragEnd}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        accessibility={a11y}
      >
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
          {scriptList.map((script) => (
            <DraggableRow key={script.uuid} id={script.uuid}>
              <ScriptRowMobile
                script={script}
                swipeOpen={swipeOpenUuid === script.uuid}
                onSwipeOpenChange={handleSwipeOpenChange}
                selectionMode={selectionMode}
                selected={selectedUuids.has(script.uuid)}
                onEnable={handleEnable}
                onOpenActions={setSheetUuid}
                onToggleSelect={toggleSelect}
                onEnterSelectionMode={onEnterSelectionMode}
                onDelete={requestDelete}
                navigate={navigate}
              />
            </DraggableRow>
          ))}
        </SortableContext>
      </DndContext>

      {sheetScript && (
        <ScriptActionSheet
          script={sheetScript}
          onOpenChange={(open) => !open && setSheetUuid(null)}
          navigate={navigate}
          onRunStop={handleRunStop}
          onDelete={requestDelete}
        />
      )}

      <AlertDialog open={!!pendingDelete} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete")}</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete && t("script:confirm_delete_script_content", { name: i18nName(pendingDelete) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("editor:cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingDelete) handleDelete(pendingDelete);
                setPendingDelete(null);
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ========== 单行 ==========
interface ScriptRowMobileProps {
  script: ScriptLoading;
  swipeOpen: boolean;
  onSwipeOpenChange: (uuid: string, open: boolean) => void;
  selectionMode: boolean;
  selected: boolean;
  onEnable: (script: ScriptLoading, checked: boolean) => void;
  onOpenActions: (uuid: string) => void;
  onToggleSelect: (uuid: string) => void;
  onEnterSelectionMode: (uuid: string) => void;
  onDelete: (script: ScriptLoading) => void;
  navigate: ReturnType<typeof useNavigate>;
}

const ScriptRowMobile = React.memo(
  ({
    script,
    swipeOpen,
    onSwipeOpenChange,
    selectionMode,
    selected,
    onEnable,
    onOpenActions,
    onToggleSelect,
    onEnterSelectionMode,
    onDelete,
    navigate,
  }: ScriptRowMobileProps) => {
    const { t } = useTranslation();
    const name = i18nName(script);
    const isBackground = script.type === SCRIPT_TYPE_BACKGROUND || script.type === SCRIPT_TYPE_CRONTAB;
    // favorite 由站点图标分批异步填充：未到达时是 undefined，此时不显示站点数，否则每行都会先闪一下「0 个站点」
    const meta = [
      versionDisplay(script.metadata?.version?.[0]),
      scriptTypeLabel(script.type, t),
      script.type === SCRIPT_TYPE_NORMAL && script.favorite
        ? t("script:site_count", { count: script.favorite.length })
        : "",
    ]
      .filter(Boolean)
      .join(" · ");

    const longPress = useLongPress(
      useCallback(() => onEnterSelectionMode(script.uuid), [onEnterSelectionMode, script])
    );

    return (
      <MobileSwipeRow
        open={swipeOpen}
        onOpenChange={(open) => onSwipeOpenChange(script.uuid, open)}
        {...(selectionMode ? {} : longPress)}
        actions={
          <>
            <button
              type="button"
              onClick={() => navigate(`/script/editor/${script.uuid}`)}
              className="flex w-16 items-center justify-center bg-primary text-xs font-medium text-primary-foreground"
            >
              {t("edit")}
            </button>
            <button
              type="button"
              onClick={() => onDelete(script)}
              className="flex w-16 items-center justify-center bg-destructive text-xs font-medium text-destructive-foreground"
            >
              {t("delete")}
            </button>
          </>
        }
      >
        <MobileListRow selected={selected} disabled={script.status === SCRIPT_STATUS_DISABLE}>
          <MobileListRowLeading className="gap-2">
            {selectionMode ? (
              <Checkbox
                aria-label={name}
                checked={selected}
                onCheckedChange={() => onToggleSelect(script.uuid)}
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <DragHandle />
            )}
            <ScriptIcon name={name} metadata={script.metadata} />
          </MobileListRowLeading>

          <MobileListRowMain onClick={() => (selectionMode ? onToggleSelect(script.uuid) : onOpenActions(script.uuid))}>
            <span className="w-full truncate text-sm font-medium">{name}</span>
            {/* 窄屏放不下时按顺序裁切而不是折行：行高固定，折行会把次行挤出行外 */}
            <span className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
              <span className="truncate text-[11px] text-muted-foreground">{meta}</span>
              {isBackground && (
                <span className="shrink-0">
                  <RunStatusBadge runStatus={script.runStatus} />
                </span>
              )}
              <ScheduleNextRun script={script} className="shrink-0" />
              <CheckUpdateBadge uuid={script.uuid} />
            </span>
          </MobileListRowMain>

          {!selectionMode && (
            <MobileListRowTrailing>
              <EnableSwitch
                status={script.status}
                enableLoading={script.enableLoading}
                onCheckedChange={(checked) => onEnable(script, checked)}
              />
            </MobileListRowTrailing>
          )}
        </MobileListRow>
      </MobileSwipeRow>
    );
  },
  // 与桌面行同理（见 ScriptTable.tsx 的 ScriptRow）：store 对任一字段变更都会为该行生成新对象引用，
  // 逐字段比较会漏掉 name/metadata/selfMetadata 等，导致行显示过期的名称或版本。
  (prev, next) =>
    prev.script === next.script &&
    prev.selectionMode === next.selectionMode &&
    prev.selected === next.selected &&
    prev.swipeOpen === next.swipeOpen
);
ScriptRowMobile.displayName = "ScriptRowMobile";

// ========== 底部操作面板 ==========
function ScriptActionSheet({
  script,
  onOpenChange,
  navigate,
  onRunStop,
  onDelete,
}: {
  script: ScriptLoading;
  onOpenChange: (open: boolean) => void;
  navigate: ReturnType<typeof useNavigate>;
  onRunStop: (script: ScriptLoading) => void;
  onDelete: (script: ScriptLoading) => void;
}) {
  const { t } = useTranslation();
  const name = i18nName(script);
  const home = getScriptHomePage(script.metadata);
  const support = getScriptSupportUrl(script.metadata);
  const sourcePage = toScriptSourcePage(script.origin);
  const isBackground = script.type !== SCRIPT_TYPE_NORMAL;
  const isRunning = script.runStatus === SCRIPT_RUN_STATUS_RUNNING;
  const { checkOne, openDetails } = useCheckUpdate();
  const checkFailed = useCheckUpdateEntry(script.uuid)?.phase === "failed";

  return (
    <MobileActionSheet
      open
      onOpenChange={onOpenChange}
      title={name}
      description={[versionDisplay(script.metadata?.version?.[0]), scriptTypeLabel(script.type, t)]
        .filter(Boolean)
        .join(" · ")}
      icon={<ScriptIcon name={name} metadata={script.metadata} />}
    >
      <MobileActionSheetItem onSelect={() => navigate(`/script/editor/${script.uuid}`)}>
        <Pencil />
        {t("edit")}
      </MobileActionSheetItem>
      {script.config && (
        <MobileActionSheetItem onSelect={() => navigate(`/?userConfig=${script.uuid}`)}>
          <Settings2 />
          {t("editor:user_config")}
        </MobileActionSheetItem>
      )}
      {script.metadata?.cloudcat && (
        <MobileActionSheetItem onSelect={() => navigate(`/?cloud=${script.uuid}`)}>
          <UploadCloud />
          {t("editor:upload_to_cloud")}
        </MobileActionSheetItem>
      )}
      {sourcePage && (
        <MobileActionSheetItem onSelect={() => openExternalUrl(sourcePage.url)}>
          <SourceSiteIcon site={sourcePage.site} className="size-4" fallback={<ExternalLink />} />
          {t("script:view_on_site", { site: sourcePage.site })}
        </MobileActionSheetItem>
      )}
      {home && (
        <MobileActionSheetItem onSelect={() => openExternalUrl(home)}>
          <House />
          {t("script:homepage")}
        </MobileActionSheetItem>
      )}
      {support && (
        <MobileActionSheetItem onSelect={() => openExternalUrl(support)}>
          <Bug />
          {t("script:support")}
        </MobileActionSheetItem>
      )}
      {isBackground && (
        <MobileActionSheetItem onSelect={() => onRunStop(script)}>
          {isRunning ? <Square /> : <Play />}
          {isRunning ? t("stop") : t("editor:run")}
        </MobileActionSheetItem>
      )}
      {checkFailed && (
        <MobileActionSheetItem onSelect={() => openDetails({ focusUuid: script.uuid })}>
          <CircleAlert />
          {t("script:update_check.view_failure")}
        </MobileActionSheetItem>
      )}
      <MobileActionSheetItem onSelect={() => checkOne(script.uuid)}>
        <RefreshCw />
        {t("check_update")}
      </MobileActionSheetItem>
      <MobileActionSheetItem
        onSelect={() => {
          const id = notify.loading(t("editor:exporting"));
          void synchronizeClient.export([script.uuid]).then(() => notify.success(t("settings:export_success"), { id }));
        }}
      >
        <Download />
        {t("export")}
      </MobileActionSheetItem>
      <MobileActionSheetItem destructive onSelect={() => onDelete(script)}>
        <Trash2 />
        {t("delete")}
      </MobileActionSheetItem>
    </MobileActionSheet>
  );
}

// 卡片次行末尾的检查更新状态；单独订阅，避免状态变化穿透行的 memo 比较
function CheckUpdateBadge({ uuid }: { uuid: string }) {
  const { t } = useTranslation();
  const phase = useCheckUpdateEntry(uuid)?.phase;
  if (phase === "failed") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-destructive">
        <CircleAlert className="size-3" />
        {t("script:update_check.failed")}
      </span>
    );
  }
  if (phase === "found") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary">
        <CircleArrowUp className="size-3" />
        {t("script:new_version_available")}
      </span>
    );
  }
  if (phase === "latest") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-success">
        <Check className="size-3" />
        {t("script:latest_version")}
      </span>
    );
  }
  if (phase === "checking") {
    return (
      <span role="status" className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
        <RefreshCw className="size-3 animate-spin" />
        {t("script:update_check.checking")}
      </span>
    );
  }
  return null;
}
