import { useCallback, useEffect, useState, memo, useMemo, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { arrayMove } from "@dnd-kit/sortable";
import {
  SCRIPT_STATUS_ENABLE,
  SCRIPT_STATUS_DISABLE,
  SCRIPT_RUN_STATUS_RUNNING,
  SCRIPT_TYPE_BACKGROUND,
  SCRIPT_TYPE_CRONTAB,
  SCRIPT_TYPE_NORMAL,
} from "@App/app/repo/scripts";
import {
  requestDeleteScripts,
  requestRestoreScripts,
  requestEnableScript,
  requestRunScript,
  requestStopScript,
  synchronizeClient,
  pinToTop,
  sortScript,
} from "@App/pages/store/features/script";
import type { ScriptLoading } from "@App/pages/store/features/script";
import { useSearchParams } from "react-router-dom";
import type { Script } from "@App/app/repo/scripts";
import UserConfigPanel from "@App/pages/components/UserConfigPanel";
import CloudScriptPlan from "@App/pages/components/CloudScriptPlan";

import ScriptTable from "./ScriptTable";
import type { ScriptTableProps } from "./ScriptTable";
import { SearchFilter, type SearchFilterRequest } from "./SearchFilter";
import { type TSelectFilter, useScriptDataManagement, useScriptFilters, useTrashCount } from "./hooks";
import type { FilterBarProps } from "./FilterBar";
import type { BatchActionsBarProps } from "./BatchActionsBar";
import { useIsMobile } from "@App/pages/components/use-is-mobile";
import { useSystemConfig } from "@App/pages/options/hooks/useSystemConfig";
import ScriptListMobile from "./ScriptListMobile";
import TrashTable from "./TrashTable";
import { notify } from "@App/pages/components/ui/toast";
import { Button } from "@App/pages/components/ui/button";
import { StateScreen } from "@App/pages/components/ui/state-screen";
import { useUserConfigPreload } from "./preload";
import { reindexScriptList } from "./sort";
import { keepVisible, toggleAllVisible } from "./selection";
import type { SortState } from "./sort";
import { type ScriptListPreferences, readScriptListPreferences, writeScriptListPreferences } from "./preferences";
import { useOnboardingDemoActive } from "@App/pages/options/onboarding/OnboardingProvider";
import { getDemoScripts } from "@App/pages/options/onboarding/demo-scripts";
import { CheckUpdateContext, useCheckUpdateController } from "./checkUpdate";
import CheckUpdateDetails from "./CheckUpdateDetails";

type SelectionProps = {
  selectedUuids: Set<string>;
  toggleSelect: (uuid: string) => void;
  toggleSelectAll: () => void;
  deselectHidden: () => void;
  clearSelection: () => void;
};

type BatchProps = Pick<
  BatchActionsBarProps,
  "onBatchEnable" | "onBatchDisable" | "onBatchExport" | "onBatchDelete" | "onBatchPinTop" | "onBatchCheckUpdate"
>;

type ContentProps = ScriptTableProps & FilterBarProps & SelectionProps & BatchProps;

/**
 * 子组件: 内容区域（memo 防止弹窗状态引起列表重绘）
 */
const MainContent = memo((props: ContentProps) => <ScriptTable {...props} />);
MainContent.displayName = "MainContent";

function PreloadedUserConfigPanel({ script, onClose }: { script: Script; onClose: () => void }) {
  const { t } = useTranslation();
  const query = useUserConfigPreload(script);

  useEffect(() => {
    if (!query.isError) return;
    notify.error(
      `${t("script:operation_failed")}: ${query.error instanceof Error ? query.error.message : query.error}`
    );
  }, [query.error, query.isError, t]);

  if (!query.data) return null;
  return (
    <UserConfigPanel
      open
      onOpenChange={(open) => !open && onClose()}
      script={query.data.script}
      userConfig={query.data.userConfig}
      values={query.data.values}
    />
  );
}

/**
 * 脚本列表主组件
 */
export default function ScriptList() {
  const { t } = useTranslation();
  const [preferences, setPreferences] = useState<ScriptListPreferences>(readScriptListPreferences);
  // 1. UI 状态
  const { selectedFilters, searchRequest, sortState } = preferences;

  const updatePreferences = useCallback((updater: (prev: ScriptListPreferences) => ScriptListPreferences) => {
    setPreferences((prev) => {
      const next = updater(prev);
      writeScriptListPreferences(next);
      return next;
    });
  }, []);

  // 2. 数据 Hook
  const { scriptList, setScriptList, loadingList, scriptListError, reloadScriptList } = useScriptDataManagement();
  const isMobile = useIsMobile();
  const { stats, filterItems } = useScriptFilters(scriptList, selectedFilters, searchRequest);
  const [filterScriptList, setFilterScriptList] = useState<ScriptLoading[]>([]);
  const [activeTab, setActiveTab] = useState<"installed" | "trash">("installed");

  const demoActive = useOnboardingDemoActive();
  const demoScripts = useMemo(() => getDemoScripts(t), [t]);
  const displayScripts = demoActive ? demoScripts : filterScriptList;

  const handleSetSelectedFilters = useCallback(
    (updater: SetStateAction<TSelectFilter>) => {
      updatePreferences((prev) => ({
        ...prev,
        selectedFilters: typeof updater === "function" ? updater(prev.selectedFilters) : updater,
      }));
    },
    [updatePreferences]
  );

  const handleSetSearchRequest = useCallback(
    (req: SearchFilterRequest) => updatePreferences((prev) => ({ ...prev, searchRequest: req })),
    [updatePreferences]
  );

  const handleSetSortState = useCallback(
    (updater: SetStateAction<SortState>) => {
      updatePreferences((prev) => ({
        ...prev,
        sortState: typeof updater === "function" ? updater(prev.sortState) : updater,
      }));
    },
    [updatePreferences]
  );

  // 4. 更新脚本（useCallback 保证引用稳定）
  const updateScripts = useCallback(
    (uuids: string[], data: Partial<ScriptLoading>) => {
      const set = new Set(uuids);
      setScriptList((list) => {
        let changed = false;
        const newList = list.map((s) => {
          if (set.has(s.uuid)) {
            let hasDiff = false;
            const next = { ...s };
            for (const [k, v] of Object.entries(data)) {
              if ((s as unknown as Record<string, unknown>)[k] !== v) {
                hasDiff = true;
                (next as unknown as Record<string, unknown>)[k] = v;
              }
            }
            if (hasDiff) {
              changed = true;
              return next;
            }
          }
          return s;
        });
        return changed ? newList : list;
      });
    },
    [setScriptList]
  );

  // 5. 选择状态
  const [selection, setSelection] = useState<Set<string>>(new Set());
  // 脚本可能在别处（其他窗口、同步）被删除，批量操作只作用于仍然存在的脚本
  const knownScripts = demoActive ? demoScripts : scriptList;
  const selectedUuids = useMemo(
    () => new Set(knownScripts.filter((s) => selection.has(s.uuid)).map((s) => s.uuid)),
    [knownScripts, selection]
  );
  const visibleUuids = useMemo(() => displayScripts.map((s) => s.uuid), [displayScripts]);

  const toggleSelect = useCallback((uuid: string) => {
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(uuid)) next.delete(uuid);
      else next.add(uuid);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(
    () => setSelection((prev) => toggleAllVisible(prev, visibleUuids)),
    [visibleUuids]
  );

  const deselectHidden = useCallback(() => setSelection((prev) => keepVisible(prev, visibleUuids)), [visibleUuids]);

  const clearSelection = useCallback(() => setSelection(new Set()), []);

  // 回收站开关：决定删除后是「移入回收站可撤销」还是「彻底销毁不可撤销」，deleteScripts 需要提前拿到它
  const [trashEnabled] = useSystemConfig("trash_enabled");

  // 6. 业务操作
  // 删除脚本（二次确认由行内 / 批量栏的 Popconfirm 气泡完成，此处直接执行删除）
  const deleteScripts = useCallback(
    async (uuids: string[]) => {
      // 名字必须在删除前抓：删完脚本已不在活跃表，toast 副标题就查不到了
      const firstName = uuids.length === 1 ? scriptList.find((s) => s.uuid === uuids[0])?.name : undefined;
      updateScripts(uuids, { actionLoading: true });
      try {
        await requestDeleteScripts(uuids);
        setSelection((prev) => new Set([...prev].filter((uuid) => !uuids.includes(uuid))));
        // 回收站关闭时 requestDeleteScripts 已彻底销毁脚本，不能再提供撤销入口；
        // 配置尚未加载完成（undefined）时无法确认回收站状态，同样不承诺撤销，与行内/批量删除的确认逻辑一致
        if (trashEnabled !== true) {
          notify.success(t("delete_success"), { description: firstName });
          return;
        }
        const undo = async () => {
          try {
            const ret = await requestRestoreScripts(uuids);
            if (ret?.restored.length) {
              // 还原会广播 installScript，列表经 hooks 的订阅自动刷新，无需手动 reload
              notify.success(t("script:trash_undo_success"));
            } else {
              notify.error(t("script:trash_undo_failed"));
            }
          } catch {
            notify.error(t("script:trash_undo_failed"));
          }
        };
        notify.success(
          uuids.length === 1 ? t("script:trash_moved_single") : t("script:trash_moved_batch", { count: uuids.length }),
          {
            description: firstName,
            action: { label: t("script:trash_undo"), onClick: () => void undo() },
          }
        );
      } catch (e) {
        updateScripts(uuids, { actionLoading: false });
        notify.error(`${t("script:delete_failed")}: ${e}`);
      }
    },
    [updateScripts, t, scriptList, trashEnabled]
  );

  const handleDelete = useCallback((item: ScriptLoading) => deleteScripts([item.uuid]), [deleteScripts]);

  const handleRunStop = useCallback(
    async (item: ScriptLoading) => {
      const isRunning = item.runStatus === SCRIPT_RUN_STATUS_RUNNING;
      updateScripts([item.uuid], { actionLoading: true });
      try {
        if (isRunning) await requestStopScript(item.uuid);
        else await requestRunScript(item.uuid);
      } catch (e) {
        notify.error(`${t("script:operation_failed")}: ${e}`);
      } finally {
        updateScripts([item.uuid], { actionLoading: false });
      }
    },
    [updateScripts, t]
  );

  // 7. 批量操作（除删除外，操作后保留选中状态）
  const handleBatchEnable = useCallback(() => {
    selectedUuids.forEach((uuid) => void requestEnableScript({ uuid, enable: true }));
  }, [selectedUuids]);

  const handleBatchDisable = useCallback(() => {
    selectedUuids.forEach((uuid) => void requestEnableScript({ uuid, enable: false }));
  }, [selectedUuids]);

  const handleBatchDelete = useCallback(() => {
    if (selectedUuids.size === 0) return;
    void deleteScripts([...selectedUuids]);
  }, [selectedUuids, deleteScripts]);

  const { controller: checkUpdate, runBatch, details, closeDetails } = useCheckUpdateController();
  const handleBatchCheckUpdate = useCallback(() => {
    // 没有更新地址的脚本服务端会直接跳过；先在这里筛掉，提示里的数量才是真正检查的数量
    const uuids = scriptList.filter((s) => selectedUuids.has(s.uuid) && s.checkUpdateUrl).map((s) => s.uuid);
    if (uuids.length === 0) {
      notify.info(t("script:batch_check_update_none"));
      return;
    }
    void runBatch(uuids);
  }, [scriptList, selectedUuids, t, runBatch]);

  // 按列表中的 sort 升序取出选中脚本的 uuid（导出/置顶均需保持显示顺序）
  const selectedUuidsBySort = useCallback(() => {
    return scriptList
      .filter((s) => selectedUuids.has(s.uuid))
      .sort((a, b) => a.sort - b.sort)
      .map((s) => s.uuid);
  }, [scriptList, selectedUuids]);

  // 用户配置面板：通过 ?userConfig=<uuid> 打开（菜单项 navigate 到该地址，外部也可深链）
  const [usp, setUsp] = useSearchParams();
  const userConfigUuid = usp.get("userConfig");
  const userConfigScript = userConfigUuid ? scriptList.find((script) => script.uuid === userConfigUuid) : undefined;

  const closeUserConfig = useCallback(() => {
    if (userConfigUuid) {
      const next = new URLSearchParams(usp);
      next.delete("userConfig");
      setUsp(next, { replace: true });
    }
  }, [usp, setUsp, userConfigUuid]);

  // 云端面板：通过 ?cloud=<uuid> 打开（即「上传到云端」，与脚本同步功能无关）。
  // 与 userConfig 面板一致，直接由 URL 参数 + 列表渲染期派生，不引入额外 state/effect。
  const cloudUuid = usp.get("cloud");
  const cloudScript = cloudUuid ? (scriptList.find((s) => s.uuid === cloudUuid) ?? null) : null;

  const closeCloud = useCallback(() => {
    if (usp.get("cloud")) {
      const next = new URLSearchParams(usp);
      next.delete("cloud");
      setUsp(next, { replace: true });
    }
  }, [usp, setUsp]);

  const handleBatchExport = useCallback(() => {
    const uuids = selectedUuidsBySort();
    if (uuids.length === 0) return;
    const id = notify.loading(t("editor:exporting"));
    void synchronizeClient.export(uuids).then(() => {
      notify.success(t("settings:export_success"), { id });
    });
  }, [selectedUuidsBySort, t]);

  const handleBatchPinTop = useCallback(() => {
    const uuids = selectedUuidsBySort();
    if (uuids.length === 0) return;
    void pinToTop(uuids).then(() => {
      notify.success(t("script:scripts_pinned_to_top"));
    });
  }, [selectedUuidsBySort, t]);

  // 6. 拖拽排序
  const scriptListSortOrderMove = useCallback(
    ({ active, over }: { active: string; over: string }) => {
      setFilterScriptList((prev) => {
        const before = prev.map((s) => s.uuid);
        const oldIdx = before.indexOf(active);
        const newIdx = before.indexOf(over);
        if (oldIdx === -1 || newIdx === -1) return prev;
        const next = arrayMove(prev, oldIdx, newIdx);
        const after = next.map((s) => s.uuid);
        void sortScript({ before, after });
        return reindexScriptList(next);
      });
    },
    [setFilterScriptList]
  );

  // 7. 过滤逻辑
  useEffect(() => {
    const { status, type, tags, source } = selectedFilters;

    const list = scriptList.filter((s) => {
      if (status !== null) {
        if (status === SCRIPT_STATUS_ENABLE || status === SCRIPT_STATUS_DISABLE) {
          if (s.status !== status) return false;
        } else if (s.type === SCRIPT_TYPE_NORMAL || s.runStatus !== status) return false;
      }
      if (type !== null) {
        if (type === SCRIPT_TYPE_NORMAL) {
          if (s.type !== SCRIPT_TYPE_NORMAL) return false;
        } else if (type === SCRIPT_TYPE_BACKGROUND) {
          if (s.type !== SCRIPT_TYPE_BACKGROUND && s.type !== SCRIPT_TYPE_CRONTAB) return false;
        } else if (s.type !== SCRIPT_TYPE_CRONTAB) return false;
      }
      if (tags !== null && !stats.tagMap[tags as string]?.has(s.uuid)) return false;
      if (source !== null && !stats.originMap[source as string]?.has(s.uuid)) return false;
      return true;
    });

    // 统一走 requestFilterResult 的异步回调里 setState：无关键字时它会清空缓存并立即 resolve，
    // 有关键字时再按命中结果过滤。避免在 effect 体内同步 setState 触发级联渲染。
    const hasKeyword = Boolean(searchRequest.keyword);
    let alive = true;
    void SearchFilter.requestFilterResult(searchRequest).then(() => {
      if (!alive) return;
      setFilterScriptList(hasKeyword ? list.filter((s) => SearchFilter.checkByUUID(s.uuid)) : list);
    });
    return () => {
      alive = false;
    };
  }, [scriptList, selectedFilters, stats, searchRequest]);

  // 用户配置面板（桌面端 / 移动端共用）
  const userConfigDialog = userConfigScript?.config && (
    <PreloadedUserConfigPanel script={userConfigScript} onClose={closeUserConfig} />
  );

  // 云端面板（桌面端 / 移动端共用）
  const cloudDialog = cloudScript && (
    <CloudScriptPlan open onOpenChange={(o) => !o && closeCloud()} script={cloudScript} />
  );

  // 已安装 / 回收站切换。占据顶栏最左侧（取代「已安装脚本 + 数量」标题槽位，数量改由 tab 上的角标承载）。
  const [trashCount, setTrashCount] = useTrashCount();
  // 空回收站不占用标签位；无论功能开关状态如何，只要仍有条目就允许进入清理。
  const showTrashTab = trashCount > 0;

  // 回落：showTrashTab 转 false 时若仍停留在 trash tab，跳回 installed。用「渲染期比较」模式
  // 而非 effect 内同步 setState，避免级联渲染告警。
  const [lastShowTrashTab, setLastShowTrashTab] = useState(showTrashTab);
  if (lastShowTrashTab !== showTrashTab) {
    setLastShowTrashTab(showTrashTab);
    if (!showTrashTab && activeTab === "trash") setActiveTab("installed");
  }

  const tabs = (
    // 顶栏极窄且语言较长时由标签让位（截断并保留 title），保证搜索框仍可输入
    <div className="flex min-w-0 items-center gap-0.5 p-[3px] rounded-md bg-muted">
      {(showTrashTab ? (["installed", "trash"] as const) : (["installed"] as const)).map((tab) => {
        const active = activeTab === tab;
        const count = tab === "installed" ? scriptList.length : trashCount;
        return (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            title={tab === "installed" ? t("script:tab_installed") : t("script:trash_tab")}
            className={`flex min-w-0 items-center gap-1.5 h-7 px-3 rounded-md text-[13px] ${
              active ? "bg-card font-semibold text-foreground" : "text-muted-foreground"
            }`}
          >
            <span className="truncate">{tab === "installed" ? t("script:tab_installed") : t("script:trash_tab")}</span>
            <span
              className={`shrink-0 rounded-full px-1.5 text-[11px] font-medium tabular-nums ${
                active ? "bg-primary/10 text-primary" : "text-muted-foreground"
              }`}
            >
              {count}
            </span>
          </button>
        );
      })}
    </div>
  );

  if (scriptListError) {
    return (
      <div className="flex h-full flex-col">
        <StateScreen
          icon={TriangleAlert}
          tone="error"
          title={t("script:operation_failed")}
          detail={scriptListError instanceof Error ? scriptListError.message : String(scriptListError)}
          action={
            <Button onClick={reloadScriptList}>
              <RefreshCw />
              {t("editor:retry")}
            </Button>
          }
        />
        {userConfigDialog}
        {cloudDialog}
      </div>
    );
  }

  const checkUpdateDetails = <CheckUpdateDetails state={details} scripts={scriptList} onClose={closeDetails} />;
  if (isMobile) {
    return (
      <CheckUpdateContext value={checkUpdate}>
        <div className="flex flex-col h-full">
          <ScriptListMobile
            scriptList={displayScripts}
            loadingList={loadingList}
            updateScripts={updateScripts}
            handleDelete={handleDelete}
            handleRunStop={handleRunStop}
            searchRequest={searchRequest}
            setSearchRequest={handleSetSearchRequest}
            scriptListSortOrderMove={scriptListSortOrderMove}
            filterItems={filterItems}
            selectedFilters={selectedFilters}
            setSelectedFilters={handleSetSelectedFilters}
            selectedUuids={selectedUuids}
            toggleSelect={toggleSelect}
            toggleSelectAll={toggleSelectAll}
            clearSelection={clearSelection}
            onBatchEnable={handleBatchEnable}
            onBatchDisable={handleBatchDisable}
            onBatchExport={handleBatchExport}
            onBatchDelete={handleBatchDelete}
          />
          {userConfigDialog}
          {cloudDialog}
          {checkUpdateDetails}
        </div>
      </CheckUpdateContext>
    );
  }

  return (
    <CheckUpdateContext value={checkUpdate}>
      <div className="flex flex-col h-full">
        {activeTab === "trash" ? (
          <TrashTable leading={tabs} onCountChange={setTrashCount} />
        ) : (
          <MainContent
            leading={showTrashTab ? tabs : undefined}
            scriptList={displayScripts}
            loadingList={loadingList}
            updateScripts={updateScripts}
            handleDelete={handleDelete}
            handleRunStop={handleRunStop}
            searchRequest={searchRequest}
            setSearchRequest={handleSetSearchRequest}
            totalCount={demoActive ? demoScripts.length : scriptList.length}
            scriptListSortOrderMove={scriptListSortOrderMove}
            filterItems={filterItems}
            selectedFilters={selectedFilters}
            setSelectedFilters={handleSetSelectedFilters}
            sortState={sortState}
            setSortState={handleSetSortState}
            selectedUuids={selectedUuids}
            toggleSelect={toggleSelect}
            toggleSelectAll={toggleSelectAll}
            deselectHidden={deselectHidden}
            clearSelection={clearSelection}
            onBatchEnable={handleBatchEnable}
            onBatchDisable={handleBatchDisable}
            onBatchExport={handleBatchExport}
            onBatchDelete={handleBatchDelete}
            onBatchPinTop={handleBatchPinTop}
            onBatchCheckUpdate={handleBatchCheckUpdate}
          />
        )}
        {userConfigDialog}
        {cloudDialog}
        {checkUpdateDetails}
      </div>
    </CheckUpdateContext>
  );
}
