import React, { useEffect } from "react";
import { Code, Database, Folder, Loader2, Menu as MenuIcon, Save, SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@App/pkg/utils/cn";
import { formatShortcut, isMacOS, isModShortcut } from "@App/pkg/utils/shortcut";
import { Button } from "@App/pages/components/ui/button";
import EditorMenu, { type EditorCommand, type SubView } from "./EditorMenu";

export type { EditorCommand, SubView } from "./EditorMenu";

/** 当前脚本的保存状态；从未安装过的新脚本也算 unsaved */
export type EditorSaveState = "unsaved" | "saving" | "saved";

export interface EditorToolbarProps {
  subView: SubView;
  onSubView: (v: SubView) => void;
  hasActive: boolean;
  canRun: boolean;
  saveState: EditorSaveState;
  /** 储存批量编辑有未保存内容；它由储存页自己的按钮保存，与这里的保存按钮无关 */
  storageUnsaved?: boolean;
  onSave: () => void;
  onSaveAs: () => void;
  onRun: () => void;
  onCommand: (cmd: EditorCommand) => void;
  onPreloadSubView?: (v: SubView) => void;
  scriptListCollapsed: boolean;
  onToggleScriptList: () => void;
}

function EditorToolbar(props: EditorToolbarProps) {
  const { t } = useTranslation();
  const {
    subView,
    onSubView,
    hasActive,
    canRun,
    saveState,
    storageUnsaved,
    onSave,
    onSaveAs,
    onRun,
    onCommand,
    onPreloadSubView,
    scriptListCollapsed,
    onToggleScriptList,
  } = props;
  const mac = isMacOS();

  useEffect(() => {
    // 面板开关是全局动作，走捕获阶段：Monaco 或输入框持有焦点时也要能切换，
    // 同时阻止浏览器把 Ctrl+B 当成自己的快捷键（如 Firefox 书签栏）。
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isModShortcut(e, "B", mac)) return;
      e.preventDefault();
      if (e.repeat) return;
      onToggleScriptList();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [mac, onToggleScriptList]);

  // 空间不够时由标签文字让位（先截断，再窄只留图标），保证右侧的保存按钮始终在工具栏内
  const tabBtn = (v: SubView, label: string, Icon: typeof Code, title: string) => (
    <button
      type="button"
      title={title}
      onClick={() => onSubView(v)}
      onPointerEnter={() => onPreloadSubView?.(v)}
      onFocus={() => onPreloadSubView?.(v)}
      className={cn(
        "flex min-w-0 items-center gap-1.5 border-b-2 pt-[2px] px-2.5 text-xs",
        subView === v
          ? "border-b-primary font-medium text-primary"
          : "border-b-transparent text-muted-foreground hover:text-foreground"
      )}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate @max-[440px]/editor-toolbar:sr-only">{label}</span>
    </button>
  );

  return (
    <div className="@container/editor-toolbar flex h-10 shrink-0 items-stretch gap-1 border-b border-border bg-card px-2">
      <EditorMenu
        hover
        align="start"
        hasActive={hasActive}
        canRun={canRun}
        onSave={onSave}
        onSaveAs={onSaveAs}
        onRun={onRun}
        onCommand={onCommand}
        onSettings={() => onSubView("setting")}
        scriptListCollapsed={scriptListCollapsed}
        onToggleScriptList={onToggleScriptList}
        triggerIcon={<MenuIcon className="size-4" />}
        triggerClassName="flex relative size-7 shrink-0 items-center justify-center self-center rounded text-muted-foreground hover:bg-accent hover:text-foreground hover:z-9 disabled:opacity-40"
      />

      <div className="mx-1 h-4 w-px shrink-0 self-center bg-border" />

      {tabBtn("code", t("editor:code"), Code, t("editor:code"))}
      {tabBtn("storage", t("editor:storage"), Database, t("editor:script_storage_tooltip"))}
      {tabBtn("resource", t("editor:resource"), Folder, t("editor:script_resource_tooltip"))}
      {tabBtn("setting", t("editor:script_setting"), SlidersHorizontal, t("editor:script_setting_tooltip"))}

      <div className="ml-auto flex shrink-0 items-center gap-2 pl-2">
        {hasActive && (
          <span
            data-testid="editor-save-state"
            className="text-xs text-muted-foreground @max-[640px]/editor-toolbar:sr-only"
          >
            {saveState !== "saved"
              ? t("editor:unsaved")
              : storageUnsaved
                ? t("editor:storage_unsaved")
                : t("editor:saved")}
          </span>
        )}
        <Button
          type="button"
          size="xs"
          data-testid="editor-save"
          aria-label={t("editor:save")}
          aria-busy={saveState === "saving" || undefined}
          title={`${t("editor:save")} ${formatShortcut(["mod", "S"], mac)}`}
          disabled={!hasActive || saveState !== "unsaved"}
          onClick={onSave}
        >
          {saveState === "saving" ? <Loader2 className="animate-spin" /> : <Save />}
          <span className="@max-[640px]/editor-toolbar:hidden">
            {`${t("editor:save")} ${formatShortcut(["mod", "S"], mac)}`}
          </span>
        </Button>
      </div>
    </div>
  );
}
export default React.memo(EditorToolbar);
