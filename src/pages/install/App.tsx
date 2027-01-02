import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, RefreshCw, Rss, HardDrive, RotateCcw, PlugZap, FileCode } from "lucide-react";
import { useIsMobile } from "@App/pages/components/use-is-mobile";
import { isPermissionOk, openInCurrentTab } from "@App/pkg/utils/utils";
import { InstallLayout, InstallSummary } from "./components/InstallLayout";
import { ScriptIdentity } from "./components/ScriptIdentity";
import { PermissionCard } from "./components/PermissionCard";
import { SubscribeScripts } from "./components/SubscribeScripts";
import { SkillInstallView } from "./components/SkillInstallView";
import { CodePreview, type CodePreviewHandle } from "./components/CodePreview";
import { InstallActions } from "./components/InstallActions";
import { InstallLoading, InstallError, InstallExpired } from "./components/InstallStates";
import { WatchingBanner } from "./components/WatchingBanner";
import { ExternalAccessBanner } from "./components/ExternalAccessBanner";
import { InstallSuccessRibbon } from "./components/InstallSuccessRibbon";
import { BackgroundPrompt, backgroundPromptShownKey, keepAlivePromptShownKey } from "./components/BackgroundPrompt";
import { useInstallData } from "./useInstallData";

const isMainFrame = () => {
  try {
    // 跨域 iframe 下访问 window.top.document 会抛 SecurityError，此时必然不是同源顶层窗口
    return window.top?.document === window.document;
  } catch {
    return false;
  }
};

type PromptPermission = "background" | "webRequestBlocking";

export default function App() {
  const { t } = useTranslation(["install", "common", "external_access"]);
  const isMobile = useIsMobile();
  const {
    state,
    outcome,
    enabled,
    setEnabled,
    localFile,
    watching,
    watchStopReason,
    watchFileName,
    lastSync,
    toggleWatch,
    install,
    close,
    closeError,
    rejectExternalAccess,
    installSkill,
    cancelSkill,
    retry,
    recheck,
    retryInstall,
  } = useInstallData();
  const [bgPrompt, setBgPrompt] = useState<{ scriptType: string; permission: PromptPermission } | null>(null);
  const codePreviewRef = useRef<CodePreviewHandle>(null);
  const installed = outcome.phase === "installed" ? outcome.result : null;
  const externalAccessFailure = state.status === "ready" && !!state.view.externalAccess;
  const failure =
    outcome.phase === "failed"
      ? { message: outcome.message, onRetry: externalAccessFailure ? undefined : retryInstall }
      : closeError
        ? {
            title: t("install:stop_check_update_failed"),
            message: closeError,
            onRetry: () => void close({ noMoreUpdates: true }),
          }
        : undefined;

  // 后台/定时脚本首次安装时,提示开启后台运行(对照 v1.4 checkBackgroundPrompt)
  const ready = state.status === "ready" ? state.view : null;
  const schedule = ready?.schedule;
  useEffect(() => {
    if (!ready || ready.isSubscribe || !schedule) return;
    let cancelled = false;
    void Promise.all([isPermissionOk("background"), isPermissionOk("webRequestBlocking")]).then(([bg, wrb]) => {
      if (cancelled) return;
      const scriptType = schedule.kind === "cron" ? t("install:scheduled_script") : t("install:background_script");
      if (bg === false && localStorage.getItem(backgroundPromptShownKey) !== "true") {
        setBgPrompt({
          scriptType,
          permission: "background",
        });
      } else if (wrb === false && localStorage.getItem(keepAlivePromptShownKey) !== "true") {
        setBgPrompt({
          scriptType,
          permission: "webRequestBlocking",
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [ready, schedule, t]);

  // 防点击劫持:安装页禁止被嵌入 iframe,须在 loading/skill/error 等所有状态渲染前拦截
  if (!isMainFrame()) {
    return (
      <InstallError
        title={t("install:frame_blocked_title")}
        message={t("install:frame_blocked_desc")}
        onClose={close}
      />
    );
  }

  if (state.status === "loading") {
    return (
      <InstallLoading source={state.source} bytesText={state.bytesText} percent={state.percent} mode={state.mode} />
    );
  }
  if (state.status === "expired") {
    return <InstallExpired onRecheck={recheck} onClose={close} />;
  }
  if (state.status === "invalid") {
    return <InstallError title={t("install:invalid_page")} message={t("install:error_invalid_desc")} onClose={close} />;
  }
  if (state.status === "error") {
    return <InstallError message={state.message} onRetry={retry} onClose={close} />;
  }
  if (state.status === "skill") {
    return (
      <SkillInstallView
        metadata={state.skill.metadata}
        prompt={state.skill.prompt}
        scripts={state.skill.scripts}
        references={state.skill.references}
        isUpdate={state.skill.isUpdate}
        installUrl={state.skill.installUrl}
        phase={outcome.phase}
        closing={installed?.closing === true}
        failure={failure}
        onInstall={installSkill}
        onCancel={cancelSkill}
      />
    );
  }

  const view = state.view;
  const baseTitle = view.isSubscribe
    ? view.isUpdate
      ? t("install:update_subscribe")
      : t("install:subscribe")
    : view.isUpdate
      ? t("install:context_update")
      : t("install:context_install");
  // 顶栏上下文 chip:监听本地文件→品牌蓝脉冲「监听中」;外部接入触发→「外部接入 · 安装/更新请求」(设计稿 QWHdI);
  // 否则按安装/更新/订阅场景。外部接入的更新档既涵盖覆盖已装脚本的安装请求,也涵盖 scripts.edit.request。
  const externalAccess = !!view.externalAccess;
  const title = watching
    ? t("install:watching_chip")
    : externalAccess
      ? view.isUpdate
        ? t("external_access:update_context_chip")
        : t("external_access:install_context_chip")
      : baseTitle;
  const titleTone = watching ? "watching" : "default";
  const note = watching
    ? t("install:action_note_watching")
    : externalAccess
      ? // 外部接入触发:提示这是可信渠道请求 + 安装即信任来源/作者(设计稿 ActionNote)
        t("external_access:install_action_note")
      : view.isUpdate
        ? t("install:action_note_update")
        : view.isSubscribe
          ? t("install:action_note_subscribe")
          : t("install:action_note_install");
  const titleIcon = externalAccess
    ? PlugZap
    : view.isSubscribe
      ? Rss
      : view.isUpdate
        ? RefreshCw
        : localFile
          ? HardDrive
          : Download;

  return (
    <>
      <InstallLayout
        title={title}
        titleIcon={titleIcon}
        titleTone={titleTone}
        closing={installed?.closing === true}
        ribbon={
          installed && !installed.closing ? (
            <InstallSuccessRibbon
              name={installed.name}
              version={installed.version}
              enabled={installed.enabled}
              kind={installed.kind}
              onOpenEditor={
                installed.editorUuid
                  ? () => void openInCurrentTab(`/src/options.html#/script/editor/${installed.editorUuid}`)
                  : undefined
              }
              onClose={() => close()}
            />
          ) : undefined
        }
        failure={failure}
        note={note}
        summary={
          <InstallSummary
            icon={
              view.iconUrl ? (
                <img src={view.iconUrl} alt="" className="size-5 rounded object-contain" />
              ) : (
                <FileCode className="size-4 text-primary" />
              )
            }
            name={view.name}
            version={view.version.kind === "install" ? view.version.version : view.version.newVersion}
          />
        }
        actions={(placement) => (
          <InstallActions
            placement={placement}
            isUpdate={view.isUpdate}
            inTrash={view.inTrash}
            versionChanged={view.version.kind === "update" && view.version.changed}
            isSubscribe={view.isSubscribe}
            primaryDisabled={watching}
            phase={outcome.phase}
            localFile={localFile}
            watching={watching}
            onInstall={install}
            onClose={close}
            onToggleWatch={toggleWatch}
            onExternalAccessReject={view.externalAccess ? rejectExternalAccess : undefined}
            onExternalAccessSessionAllow={
              view.externalAccess && view.isUpdate ? () => install({ rememberSession: true }) : undefined
            }
          />
        )}
        identity={(slots) => (
          <ScriptIdentity
            name={view.name}
            iconUrl={view.iconUrl}
            version={view.version}
            author={view.author}
            source={view.source}
            antifeatures={view.antifeatures}
            schedule={view.schedule}
            scheduleNextRun={view.scheduleNextRun}
            description={view.description}
            enabled={enabled}
            onEnabledChange={setEnabled}
            slots={slots}
          />
        )}
      >
        {view.externalAccess && (
          <ExternalAccessBanner
            contentHash={view.externalAccess.contentHash}
            source={view.source}
            isUpdate={view.isUpdate}
          />
        )}
        {watching && <WatchingBanner fileName={watchFileName || ""} lastSync={lastSync} />}
        {watchStopReason && (
          <div
            data-testid="watch-superseded"
            role="status"
            className="rounded-lg border border-border bg-muted px-4 py-3 text-sm text-foreground"
          >
            {watchStopReason === "removed" ? t("install:watch_removed") : t("install:watch_superseded")}{" "}
            {t("install:watch_stopped_actions")}
          </div>
        )}
        {view.inTrash && (
          <div
            data-testid="in-trash-banner"
            className="flex items-center gap-2.5 px-4 py-3 border rounded-lg border-border bg-muted"
          >
            <RotateCcw className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm text-muted-foreground">{t("install:in_trash_hint")}</span>
          </div>
        )}
        {view.isSubscribe ? (
          <SubscribeScripts scriptUrls={view.subscribeScripts} />
        ) : (
          <PermissionCard
            rows={view.permissions}
            baselineVersion={view.version.kind === "update" ? view.version.oldVersion : undefined}
            version={view.version.kind === "update" ? view.version.newVersion : undefined}
            compat={{ marks: view.compat, onJump: (line) => codePreviewRef.current?.jumpToLine(line) }}
          />
        )}
        <CodePreview
          ref={codePreviewRef}
          code={view.code}
          oldCode={view.oldCode}
          diffStat={view.diffStat}
          defaultCollapsed={isMobile}
        />
      </InstallLayout>
      <BackgroundPrompt
        open={!!bgPrompt}
        scriptType={bgPrompt?.scriptType || ""}
        permission={bgPrompt?.permission}
        onResult={() => setBgPrompt(null)}
      />
    </>
  );
}
