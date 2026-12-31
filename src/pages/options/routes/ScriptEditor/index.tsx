import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useBlocker, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { RefreshCw, TriangleAlert } from "lucide-react";
import type { editor } from "monaco-editor";
import type { Script } from "@App/app/repo/scripts";
import { ScriptDAO, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";
import { i18nName } from "@App/locales/locales";
import { prepareScriptByCode } from "@App/pkg/utils/script";
import { getStorageName, makeBlobURL } from "@App/pkg/utils/utils";
import { isModShortcut } from "@App/pkg/utils/shortcut";
import { runtimeClient, scriptClient } from "@App/pages/store/features/script";
import { useScriptDataManagement } from "@App/pages/options/routes/ScriptList/hooks";
import { notifyMovedToTrash } from "@App/pages/options/routes/ScriptList/notifyMovedToTrash";
import { useSystemConfig } from "@App/pages/options/hooks/useSystemConfig";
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
import { ConfirmNameList } from "@App/pages/components/ConfirmNameList";
import { notify } from "@App/pages/components/ui/toast";
import { LoadingState } from "@App/pages/components/ui/loading-state";
import { StateScreen } from "@App/pages/components/ui/state-screen";
import { Button } from "@App/pages/components/ui/button";
import { useIsMobile } from "@App/pages/components/use-is-mobile";
import {
  editorTabsReducer,
  initialEditorTabsState,
  isUnsaved,
  type EditorTab,
  type EditorTabsAction,
} from "./useEditorTabs";
import { useActiveEditorFocus } from "./useActiveEditorFocus";
import { emptyScript, loadScriptCode } from "./editorScriptLoaders";
import { saveScript, SAVE_CANCELED, SAVE_EMPTY_NAME } from "./saveScript";
import ScriptListPanel from "./ScriptListPanel";
import EditorTabs from "./EditorTabs";
import EditorToolbar, { type EditorCommand, type EditorSaveState, type SubView } from "./EditorToolbar";
import EditorStatusBar from "./EditorStatusBar";
import MobileEditor from "./MobileEditor";
import { CodePane, type EditorStatus } from "./tabs/CodePane";
import SettingsPane, { invalidateSettingsPane, preloadSettingsPane, usePreloadSettingsPane } from "./tabs/SettingsPane";
import StoragePane, { invalidateStoragePane, preloadStoragePane, usePreloadStoragePane } from "./tabs/StoragePane";
import ResourcePane, { invalidateResourcePane, usePreloadResourcePane } from "./tabs/ResourcePane";

const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable='true'], .monaco-editor";
// 限定 Radix 的 data-state：Monaco 的查找框同样是 role="dialog"，且关闭后仍留在 DOM 里
const DIALOG_SELECTOR = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

interface ConfirmState {
  title: string;
  description?: string;
  items?: string[];
  confirmText?: string;
  destructive?: boolean;
  resolve: (ok: boolean) => void;
}

const SCRIPT_LIST_COLLAPSED_KEY = "scriptcat-editor-script-list-collapsed";

export default function ScriptEditor() {
  const { t } = useTranslation();
  const params = useParams<{ uuid?: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const isMobile = useIsMobile();

  const { scriptList, setScriptList, loadingList, scriptListError, reloadScriptList } = useScriptDataManagement();
  const [state, dispatch] = useReducer(editorTabsReducer, initialEditorTabsState);
  const [status, setStatus] = useState<EditorStatus | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  // 当前标签页的储存批量编辑是否有未保存内容；储存页同一时刻只挂载激活标签的一份
  const [storageDirty, setStorageDirty] = useState(false);
  const [scriptListCollapsed, setScriptListCollapsed] = useState(
    () => localStorage.getItem(SCRIPT_LIST_COLLAPSED_KEY) === "1"
  );

  const toggleScriptList = useCallback(() => {
    setScriptListCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem(SCRIPT_LIST_COLLAPSED_KEY, next ? "1" : "0");
      return next;
    });
  }, []);

  const scriptDAO = useMemo(() => new ScriptDAO(), []);
  const editorsRef = useRef(new Map<string, editor.IStandaloneCodeEditor>());
  const pendingSavesRef = useRef(new Map<string, Promise<Script | undefined>>());
  const [savingUuids, setSavingUuids] = useState<ReadonlySet<string>>(() => new Set());

  // refs 避免 stale closure
  const stateRef = useRef(state);
  const scriptListRef = useRef(scriptList);
  const storageDirtyRef = useRef(storageDirty);
  // 每次渲染提交后同步最新值到 ref(供回调/effect 读取),避免在渲染期写 ref。
  // 用 useLayoutEffect 在提交阶段同步写入,保持与原渲染期赋值一致的可见时机。
  useLayoutEffect(() => {
    stateRef.current = state;
    scriptListRef.current = scriptList;
    storageDirtyRef.current = storageDirty;
  });
  const templateRef = useRef(searchParams.get("template") || undefined);
  const targetRef = useRef(searchParams.get("target") || undefined);

  // 确认框只有一个，新的会顶掉旧的；旧的按取消了结，否则等它的一方（如保存）会一直挂起
  const settleConfirmRef = useRef<((ok: boolean) => void) | null>(null);
  const confirm = useCallback(
    (o: Omit<ConfirmState, "resolve">) =>
      new Promise<boolean>((resolve) => {
        settleConfirmRef.current?.(false);
        settleConfirmRef.current = resolve;
        setConfirmState({ ...o, resolve });
      }),
    []
  );

  // saveScript 仍以 { kind } 形式回调，这里适配成通用确认框
  const askConfirm = useCallback(
    ({ kind }: { kind: "name" | "edit" | "trash" }) =>
      confirm(
        kind === "trash"
          ? {
              title: t("editor:trash_restore_save_prompt_title"),
              description: t("editor:trash_restore_save_prompt_description"),
              confirmText: t("editor:trash_restore_save_prompt_confirm"),
            }
          : kind === "edit"
            ? { title: t("editor:edit_conflict"), description: t("editor:confirm_override_when_edit_conflict") }
            : { title: t("editor:scriptname_conflict"), description: t("editor:confirm_save_when_scriptname_conflict") }
      ),
    [confirm, t]
  );

  const openScript = useCallback(
    async (uuid?: string, template?: string, target?: string) => {
      if (uuid) {
        if (stateRef.current.tabs.some((x) => x.uuid === uuid)) {
          dispatch({ type: "activate", uuid });
          return;
        }
        const script = scriptListRef.current.find((s) => s.uuid === uuid);
        if (!script) {
          notify.error(t("editor:script_not_found"));
          return;
        }
        const code = await loadScriptCode(uuid);
        const requestedView = searchParams.get("view");
        const subView: SubView = requestedView === "setting" ? "setting" : "code";
        dispatch({ type: "open", tab: { uuid, script, code, subView, isChanged: false } });
      } else {
        const tab = await emptyScript(template || "", target);
        dispatch({ type: "open", tab });
      }
    },
    [searchParams, t]
  );

  // 初始化：列表就绪后根据 URL uuid 打开
  useEffect(() => {
    if (loadingList || scriptListError) return;
    const uuid = params.uuid;
    if (uuid) {
      if (uuid === stateRef.current.activeUuid) return;
      const known =
        stateRef.current.tabs.some((x) => x.uuid === uuid) || scriptListRef.current.some((s) => s.uuid === uuid);
      if (known) {
        void openScript(uuid, templateRef.current, targetRef.current);
      } else if (stateRef.current.tabs.length === 0) {
        void openScript(undefined, templateRef.current, targetRef.current);
      } else {
        notify.error(t("editor:script_not_found"));
      }
    } else if (stateRef.current.tabs.length === 0) {
      void openScript(undefined, templateRef.current, targetRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingList, scriptListError, params.uuid]);

  const activeTab = useMemo(() => state.tabs.find((x) => x.uuid === state.activeUuid), [state.tabs, state.activeUuid]);
  const activeTabScriptName = activeTab?.script && i18nName(activeTab.script);

  // 激活标签或其脚本数据变化(如保存后改名) → 同步 URL + 标题
  useEffect(() => {
    if (!state.activeUuid) return;
    if (params.uuid !== state.activeUuid) {
      void navigate(`/script/editor/${state.activeUuid}`, { replace: true });
    }
    if (activeTabScriptName) document.title = `${activeTabScriptName} - Script Editor`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeUuid, activeTabScriptName]);

  // 切换标签后把焦点恢复到对应编辑器(各标签实例常驻,仅丢失键盘焦点)
  useActiveEditorFocus(state.activeUuid, editorsRef);

  useEffect(() => () => void (document.title = "ScriptCat"), []);

  // 离开未保存提醒
  const anyChanged = storageDirty || state.tabs.some((x) => x.isChanged);
  const navigationBlocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      anyChanged &&
      currentLocation.pathname.startsWith("/script/editor") &&
      !nextLocation.pathname.startsWith("/script/editor")
  );
  useEffect(() => {
    if (!anyChanged) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [anyChanged]);

  useEffect(() => {
    if (navigationBlocker.state !== "blocked") return;
    // 确认期间再次离开会换成新的拦截，旧确认框的结果不能再去操作它
    let superseded = false;
    void confirm({ title: t("editor:script_modified_close_confirm"), destructive: true }).then((ok) => {
      if (superseded) return;
      if (ok) navigationBlocker.proceed();
      else navigationBlocker.reset();
    });
    return () => {
      superseded = true;
    };
  }, [confirm, navigationBlocker, t]);

  const subView = activeTab?.subView ?? "code";
  // 仅后台/定时脚本可运行；普通脚本隐藏「运行」入口（与脚本列表/弹窗一致）
  const canRun = !!activeTab && activeTab.script.type !== SCRIPT_TYPE_NORMAL;
  const saveState: EditorSaveState =
    activeTab && savingUuids.has(activeTab.uuid) ? "saving" : activeTab && isUnsaved(activeTab) ? "unsaved" : "saved";
  usePreloadResourcePane(activeTab?.uuid);
  usePreloadSettingsPane(activeTab?.uuid);
  usePreloadStoragePane(activeTab?.uuid);

  const preloadSubView = useCallback(
    (view: SubView) => {
      const uuid = stateRef.current.activeUuid;
      if (!uuid) return;
      const request =
        view === "storage" ? preloadStoragePane(uuid) : view === "setting" ? preloadSettingsPane(uuid) : null;
      void request?.catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        notify.error(`${t("script:operation_failed")}: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
    [t]
  );

  // 离开储存页会卸载它，未保存的批量编辑随之丢失，先征得同意
  const confirmLeaveStorage = useCallback(
    async () =>
      !storageDirtyRef.current ||
      (await confirm({
        title: t("editor:storage_unsaved_confirm"),
        confirmText: t("editor:discard_changes"),
        destructive: true,
      })),
    [confirm, t]
  );

  const selectSubView = useCallback(
    async (view: SubView) => {
      const uuid = stateRef.current.activeUuid;
      if (!uuid) return;
      if (view !== "storage" && !(await confirmLeaveStorage())) return;
      preloadSubView(view);
      dispatch({ type: "setSubView", uuid, subView: view });
    },
    [confirmLeaveStorage, preloadSubView]
  );

  // ---- 标签操作 ----
  const hasUnsaved = useCallback(
    (tab: EditorTab) => tab.isChanged || (storageDirtyRef.current && tab.uuid === stateRef.current.activeUuid),
    []
  );

  const closeTab = useCallback(
    async (uuid: string, skipConfirm = false) => {
      const tab = stateRef.current.tabs.find((x) => x.uuid === uuid);
      if (!skipConfirm && tab && hasUnsaved(tab)) {
        const ok = await confirm({ title: t("editor:script_modified_close_confirm"), destructive: true });
        if (!ok) return;
      }
      const wasLast = stateRef.current.tabs.length === 1;
      editorsRef.current.delete(uuid);
      dispatch({ type: "close", uuid });
      if (wasLast) void openScript(undefined, templateRef.current, targetRef.current);
    },
    [confirm, hasUnsaved, openScript, t]
  );

  const closeTabs = useCallback(
    async (action: Extract<EditorTabsAction, { type: "closeOthers" | "closeLeft" | "closeRight" }>) => {
      const kept = new Set(editorTabsReducer(stateRef.current, action).tabs.map((x) => x.uuid));
      const closing = stateRef.current.tabs.filter((x) => !kept.has(x.uuid));
      const unsaved = closing.filter(hasUnsaved);
      if (unsaved.length) {
        const ok = await confirm({
          title: t("editor:close_unsaved_tabs_title"),
          description: t("editor:close_unsaved_tabs_description"),
          items: unsaved.map((x) => i18nName(x.script)),
          confirmText: t("editor:discard_and_close"),
          destructive: true,
        });
        if (!ok) return;
      }
      for (const { uuid } of closing) editorsRef.current.delete(uuid);
      dispatch(action);
    },
    [confirm, hasUnsaved, t]
  );

  // ---- 保存 / 另存为 / 运行 ----
  const performSave = useCallback(
    async (script: Script, e: editor.ICodeEditor): Promise<Script | undefined> => {
      const code = e.getValue();
      try {
        const res = await saveScript(script, code, {
          prepareScript: (c, o, u) => prepareScriptByCode(c, o, u, false, scriptDAO, { byEditor: true }),
          findByNameAndNamespace: (n, ns) => scriptDAO.findByNameAndNamespace(n, ns),
          install: (p) => scriptClient.install(p),
          confirm: askConfirm,
        });
        invalidateResourcePane(res.script.uuid);
        invalidateSettingsPane(res.script.uuid);
        invalidateStoragePane(res.script.uuid);
        dispatch({ type: "commitSaved", uuid: res.script.uuid, code, script: res.script });
        // 保存是异步的，期间继续输入的内容并没有落盘，不能跟着一起标成已保存
        const latest = e.getValue();
        if (latest !== code) dispatch({ type: "markChanged", uuid: res.script.uuid, code: latest });
        setScriptList((prev) => {
          if (prev.some((s) => s.uuid === res.script.uuid)) {
            return prev.map((s) =>
              s.uuid === res.script.uuid
                ? { ...s, name: res.script.name, updatetime: res.updatetime ?? s.updatetime }
                : s
            );
          }
          return [{ ...res.script } as (typeof prev)[number], ...prev];
        });
        notify.success(res.updated ? t("editor:save_success") : t("editor:create_success_note"));
        return res.script;
      } catch (err) {
        if (err instanceof Error && err.message === SAVE_CANCELED) return undefined;
        if (err instanceof Error && err.message === SAVE_EMPTY_NAME) {
          notify.error(t("editor:script_name_cannot_be_set_to_empty"));
          return undefined;
        }
        notify.error(`${t("editor:save_failed")}: ${err}`);
        return undefined;
      }
    },
    [askConfirm, scriptDAO, setScriptList, t]
  );

  // 同一脚本同时只保存一次：并发保存会各自拿旧的 updatetime 去比对，后一次会误报编辑冲突
  const doSave = useCallback(
    (script: Script, e: editor.ICodeEditor): Promise<Script | undefined> => {
      const { uuid } = script;
      const pending = pendingSavesRef.current.get(uuid);
      if (pending) return pending;
      const task = performSave(script, e).finally(() => {
        pendingSavesRef.current.delete(uuid);
        setSavingUuids(new Set(pendingSavesRef.current.keys()));
      });
      pendingSavesRef.current.set(uuid, task);
      setSavingUuids(new Set(pendingSavesRef.current.keys()));
      return task;
    },
    [performSave]
  );

  const doSaveAs = useCallback(
    (script: Script, e: editor.ICodeEditor) => {
      chrome.downloads.download(
        {
          url: makeBlobURL({
            blob: new Blob([e.getValue()], { type: "text/javascript" }),
            persistence: false,
          }) as string,
          saveAs: true,
          filename: `${script.name}.user.js`,
        },
        () => {
          if (chrome.runtime.lastError) {
            notify.error(`${t("editor:save_as_failed")}: ${chrome.runtime.lastError.message}`);
          } else {
            notify.success(t("editor:save_as_success"));
          }
        }
      );
    },
    [t]
  );

  const doRun = useCallback(
    async (script: Script, e: editor.ICodeEditor) => {
      const saved = await doSave(script, e);
      if (!saved) return;
      if (saved.type === SCRIPT_TYPE_NORMAL) {
        notify.error(t("editor:only_background_scheduled_can_run"));
        return;
      }
      runtimeClient
        .runScript(saved.uuid)
        .then(() => notify.success(t("editor:build_success_message")))
        .catch((err) => notify.error(`${t("editor:build_failed")}: ${err}`));
    },
    [doSave, t]
  );

  const onCommand = useCallback(
    (cmd: EditorCommand) => {
      const e = state.activeUuid ? editorsRef.current.get(state.activeUuid) : undefined;
      if (!e) return;
      e.focus();
      switch (cmd) {
        case "undo":
          e.trigger("menu", "undo", null);
          break;
        case "redo":
          e.trigger("menu", "redo", null);
          break;
        case "cut":
          e.trigger("menu", "editor.action.clipboardCutAction", null);
          break;
        case "copy":
          e.trigger("menu", "editor.action.clipboardCopyAction", null);
          break;
        case "paste":
          e.trigger("menu", "editor.action.clipboardPasteAction", null);
          break;
        case "find":
          void e.getAction("actions.find")?.run();
          break;
        case "replace":
          void e.getAction("editor.action.startFindReplaceAction")?.run();
          break;
        case "selectAll":
          e.trigger("menu", "editor.action.selectAll", null);
          break;
        case "format": {
          const sel = e.getSelection();
          const id = sel && !sel.isEmpty() ? "editor.action.formatSelection" : "editor.action.formatDocument";
          void e.getAction(id)?.run();
          break;
        }
      }
    },
    [state.activeUuid]
  );

  const [trashEnabled] = useSystemConfig("trash_enabled");
  const onDelete = useCallback(
    async (script: Script) => {
      const name = i18nName(script);
      // 配置尚未读到（undefined）时不承诺可以还原
      const toTrash = trashEnabled === true;
      const ok = await confirm({
        title: t("editor:confirm_delete_script", { name }),
        description: toTrash
          ? t("script:confirm_trash_script_content", { name })
          : t("script:confirm_delete_script_content", { name }),
        destructive: true,
        confirmText: t("delete"),
      });
      if (!ok) return;
      try {
        await scriptClient.deletes([script.uuid]);
        if (stateRef.current.tabs.some((x) => x.uuid === script.uuid)) void closeTab(script.uuid, true);
        if (toTrash) notifyMovedToTrash(t, [script.uuid], name);
        else notify.success(t("editor:delete_success"));
      } catch (err) {
        notify.error(`${t("editor:delete_failed")}: ${err}`);
      }
    },
    [confirm, closeTab, t, trashEnabled]
  );

  const onActivateTab = useCallback(
    async (uuid: string) => {
      if (uuid === stateRef.current.activeUuid || !(await confirmLeaveStorage())) return;
      dispatch({ type: "activate", uuid });
    },
    [confirmLeaveStorage]
  );
  const onCloseOthersTab = useCallback((uuid: string) => closeTabs({ type: "closeOthers", uuid }), [closeTabs]);
  const onCloseLeftTab = useCallback((uuid: string) => closeTabs({ type: "closeLeft", uuid }), [closeTabs]);
  const onCloseRightTab = useCallback((uuid: string) => closeTabs({ type: "closeRight", uuid }), [closeTabs]);
  // template 未传时沿用 URL 默认模板；「＋」菜单显式选择类型时以所选为准
  const onNewTab = useCallback(
    async (template?: string) => {
      if (await confirmLeaveStorage()) await openScript(undefined, template ?? templateRef.current, targetRef.current);
    },
    [confirmLeaveStorage, openScript]
  );
  const onOpenScript = useCallback(
    async (uuid: string) => {
      if (uuid === stateRef.current.activeUuid || (await confirmLeaveStorage())) await openScript(uuid);
    },
    [confirmLeaveStorage, openScript]
  );
  const onBack = useCallback(() => navigate("/"), [navigate]);

  const openUuids = useMemo(() => new Set(state.tabs.map((x) => x.uuid)), [state.tabs]);
  const changedUuids = useMemo(() => new Set(state.tabs.filter((x) => x.isChanged).map((x) => x.uuid)), [state.tabs]);

  // 针对当前激活标签的动作（桌面工具栏 / 移动端共用）
  // 读取 stateRef 而非直接用 activeTab，避免对 activeTab 产生依赖，使这三个回调仅在操作函数本身变化时才更新
  const handleSaveActive = useCallback(() => {
    const uuid = stateRef.current.activeUuid;
    const e = uuid ? editorsRef.current.get(uuid) : undefined;
    const tab = stateRef.current.tabs.find((x) => x.uuid === uuid);
    if (e && tab) void doSave(tab.script, e);
  }, [doSave]);

  useEffect(() => {
    // 走冒泡阶段：Monaco 持有焦点时由它自己的 action 保存并 preventDefault，这里只补上焦点在别处的情况
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isModShortcut(e, "S")) return;
      e.preventDefault();
      if (e.repeat || document.querySelector(DIALOG_SELECTOR)) return;
      const tab = stateRef.current.tabs.find((x) => x.uuid === stateRef.current.activeUuid);
      if (!tab || !isUnsaved(tab)) return;
      // 子页输入框里的内容不归脚本代码管，此时保存代码并提示「保存成功」会让人误以为子页也存了
      if (tab.subView !== "code" && e.target instanceof Element && e.target.closest(EDITABLE_SELECTOR)) return;
      handleSaveActive();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSaveActive]);

  const handleSaveAsActive = useCallback(() => {
    const uuid = stateRef.current.activeUuid;
    const e = uuid ? editorsRef.current.get(uuid) : undefined;
    const tab = stateRef.current.tabs.find((x) => x.uuid === uuid);
    if (e && tab) doSaveAs(tab.script, e);
  }, [doSaveAs]);

  const handleRunActive = useCallback(() => {
    const uuid = stateRef.current.activeUuid;
    const e = uuid ? editorsRef.current.get(uuid) : undefined;
    const tab = stateRef.current.tabs.find((x) => x.uuid === uuid);
    if (e && tab) void doRun(tab.script, e);
  }, [doRun]);

  // 编辑区：所有标签常驻挂载，非激活隐藏以保留 Monaco 状态（桌面/移动共用）
  // useMemo 保证 children 引用稳定，使 MobileEditor 的 React.memo 能有效跳过渲染
  const editorArea = useMemo(
    () => (
      <div className="relative min-h-0 flex-1">
        {/* 列表就绪前还打不开 URL 指定的脚本，编辑区不能留白 */}
        {scriptListError && state.tabs.length === 0 ? (
          <StateScreen
            icon={TriangleAlert}
            tone="error"
            compact
            title={t("script:operation_failed")}
            detail={scriptListError instanceof Error ? scriptListError.message : String(scriptListError)}
            action={
              <Button onClick={reloadScriptList}>
                <RefreshCw />
                {t("editor:retry")}
              </Button>
            }
          />
        ) : (
          loadingList && state.tabs.length === 0 && <LoadingState label={t("loading")} className="h-full" />
        )}
        {state.tabs.map((tab) => (
          <div
            key={tab.uuid}
            className="absolute inset-0"
            style={{ display: tab.uuid === state.activeUuid && subView === "code" ? "block" : "none" }}
          >
            <CodePane
              tab={tab}
              getScript={() => stateRef.current.tabs.find((x) => x.uuid === tab.uuid)?.script ?? tab.script}
              onChange={(code) => dispatch({ type: "markChanged", uuid: tab.uuid, code })}
              onSave={doSave}
              onSaveAs={doSaveAs}
              onRun={doRun}
              onStatus={setStatus}
              onMount={(e) => editorsRef.current.set(tab.uuid, e)}
            />
          </div>
        ))}
        {activeTab && subView === "storage" && (
          <div className="absolute inset-0">
            <StoragePane
              key={activeTab.uuid}
              uuid={activeTab.uuid}
              storageName={getStorageName(activeTab.script)}
              unsavedScript={activeTab.script.createtime === 0}
              onDirtyChange={setStorageDirty}
              confirmDiscard={confirmLeaveStorage}
            />
          </div>
        )}
        {activeTab && subView === "resource" && (
          <div className="absolute inset-0">
            <ResourcePane uuid={activeTab.uuid} />
          </div>
        )}
        {activeTab && subView === "setting" && (
          <div className="absolute inset-0">
            <SettingsPane uuid={activeTab.uuid} />
          </div>
        )}
      </div>
    ),
    [
      loadingList,
      scriptListError,
      reloadScriptList,
      t,
      state.tabs,
      state.activeUuid,
      subView,
      activeTab,
      doSave,
      doSaveAs,
      doRun,
      confirmLeaveStorage,
    ]
  );

  return (
    <>
      {isMobile ? (
        <MobileEditor
          title={activeTab ? i18nName(activeTab.script) : t("editor:script_list")}
          subView={subView}
          onSubView={selectSubView}
          onPreloadSubView={preloadSubView}
          hasActive={!!activeTab}
          canRun={canRun}
          onBack={onBack}
          onSave={handleSaveActive}
          onSaveAs={handleSaveAsActive}
          onRun={handleRunActive}
          onCommand={onCommand}
        >
          {editorArea}
        </MobileEditor>
      ) : (
        <div className="relative flex h-full min-h-0 overflow-hidden overscroll-none">
          <ScriptListPanel
            scripts={scriptList}
            activeUuid={state.activeUuid}
            openUuids={openUuids}
            changedUuids={changedUuids}
            scriptListCollapsed={scriptListCollapsed}
            onOpen={onOpenScript}
            onDelete={onDelete}
          />

          <div className="flex min-w-0 flex-1 flex-col">
            <EditorTabs
              tabs={state.tabs}
              activeUuid={state.activeUuid}
              onActivate={onActivateTab}
              onClose={closeTab}
              onCloseOthers={onCloseOthersTab}
              onCloseLeft={onCloseLeftTab}
              onCloseRight={onCloseRightTab}
              onNew={onNewTab}
            />

            <EditorToolbar
              subView={subView}
              onSubView={selectSubView}
              onPreloadSubView={preloadSubView}
              hasActive={!!activeTab}
              canRun={canRun}
              saveState={saveState}
              storageUnsaved={storageDirty}
              scriptListCollapsed={scriptListCollapsed}
              onSave={handleSaveActive}
              onSaveAs={handleSaveAsActive}
              onRun={handleRunActive}
              onCommand={onCommand}
              onToggleScriptList={toggleScriptList}
            />

            {editorArea}

            <EditorStatusBar status={subView === "code" ? status : null} />
          </div>
        </div>
      )}

      {/* 二次确认（保存冲突 / 删除 / 关闭未保存标签） */}
      <AlertDialog
        open={!!confirmState}
        onOpenChange={(open) => {
          if (!open && confirmState) {
            confirmState.resolve(false);
            setConfirmState(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmState?.title}</AlertDialogTitle>
            {confirmState?.description && <AlertDialogDescription>{confirmState.description}</AlertDialogDescription>}
          </AlertDialogHeader>
          {confirmState?.items && <ConfirmNameList names={confirmState.items} />}
          <AlertDialogFooter>
            <AlertDialogCancel
              onClick={() => {
                confirmState?.resolve(false);
                setConfirmState(null);
              }}
            >
              {t("editor:cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant={confirmState?.destructive ? "destructive" : "default"}
              onClick={() => {
                confirmState?.resolve(true);
                setConfirmState(null);
              }}
            >
              {confirmState?.confirmText ?? t("editor:confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
