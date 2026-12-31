import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { SettingCard } from "../../../components/SettingCard";
import FileSystemParams from "../../../components/FileSystemParams";
import { Button } from "@App/pages/components/ui/button";
import { Popconfirm } from "@App/pages/components/ui/popconfirm";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@App/pages/components/ui/sheet";
import { systemConfig } from "@App/pages/store/global";
import { synchronizeClient } from "@App/pages/store/features/script";
import FileSystemFactory, { type FileSystemType } from "@Packages/filesystem/factory";
import { MANUAL_MAX_RETRIES } from "@Packages/filesystem/limiter";
import type { CloudBackupProgress } from "@App/app/service/service_worker/synchronize";
import type { FileInfo, FileReader } from "@Packages/filesystem/filesystem";
import { formatUnixTime } from "@App/pkg/utils/day_format";
import { openImportWindow } from "../openImportWindow";
import { useTranslation } from "react-i18next";
import { notify } from "@App/pages/components/ui/toast";

type BackupConfig = { filesystem: FileSystemType; params: { [key: string]: any } };

export function CloudBackupSection({ register }: { register: (id: string) => (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<BackupConfig | undefined>(undefined);
  const [busy, setBusy] = useState<"backup" | "list" | null>(null);
  const [progress, setProgress] = useState<CloudBackupProgress | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const [backupFileList, setBackupFileList] = useState<FileInfo[]>([]);

  useEffect(() => {
    void Promise.resolve(systemConfig.get("backup")).then((v) => setDraft(v as BackupConfig));
  }, []);

  const currentParams = () => draft!.params[draft!.filesystem];

  const saveDraft = (nextDraft: BackupConfig) => {
    setDraft(nextDraft);
    systemConfig.set("backup", nextDraft);
  };

  /** 执行一个用户正在等待的云端操作：期间显示进展，可取消 */
  const run = async (kind: "backup" | "list", failedText: string, task: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    controllerRef.current = controller;
    setBusy(kind);
    setProgress(null);
    try {
      await task(controller.signal);
    } catch (e) {
      if (controller.signal.aborted) notify.info(t("settings:cloud_operation_canceled"));
      else notify.error(`${failedText}: ${e instanceof Error ? e.message : e}`);
    } finally {
      // 取消后可以立即开始下一次操作，迟到的收尾不能清掉新操作的状态
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setBusy(null);
        setProgress(null);
      }
    }
  };

  const saveAndBackup = () => {
    if (!draft) return;
    systemConfig.set("backup", draft);
    void run("backup", t("settings:backup_failed"), async (signal) => {
      await synchronizeClient.backupToCloud(draft.filesystem, currentParams(), { signal, onProgress: setProgress });
      notify.success(t("settings:backup_success"));
    });
  };

  const listBackups = () => {
    if (!draft) return;
    void run("list", t("settings:get_backup_files_failed"), async (signal) => {
      const load = async () => {
        const root = await FileSystemFactory.create(draft.filesystem, currentParams(), {
          maxRetries: MANUAL_MAX_RETRIES,
          signal,
          onRetry: (info) => setProgress({ stage: "retrying", ...info }),
        });
        return (await root.openDir("ScriptCat")).list();
      };
      // 已发出的请求无法中断，取消时不等它返回
      const canceled = new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
      const list = (await Promise.race([load(), canceled]))
        .filter((file) => file.name.endsWith(".zip"))
        .sort((a, b) => b.updatetime - a.updatetime);
      if (list.length === 0) notify.info(t("settings:no_backup_files"));
      else setBackupFileList(list);
    });
  };

  const progressText =
    progress?.stage === "retrying"
      ? t("settings:cloud_retrying", {
          reason: progress.status ? `HTTP ${progress.status}` : progress.message,
          attempt: progress.attempt,
          max: progress.maxRetries,
        })
      : progress?.stage === "uploading"
        ? t("settings:uploading_backup")
        : busy === "backup"
          ? t("settings:preparing_backup")
          : t("settings:loading_backup_list");

  const openBackupDir = async () => {
    if (!draft) return;
    try {
      let fs = await FileSystemFactory.create(draft.filesystem, currentParams(), {
        maxRetries: MANUAL_MAX_RETRIES,
      });
      fs = await fs.openDir("ScriptCat");
      const url = await fs.getDirUrl();
      if (url) window.open(url, "_blank");
    } catch (e) {
      notify.error(`${t("settings:get_backup_dir_url_failed")}: ${e}`);
    }
  };

  const restore = async (item: FileInfo) => {
    if (!draft) return;
    notify.info(t("tools:pulling_data_from_cloud"));
    let fs = await FileSystemFactory.create(draft.filesystem, currentParams(), {
      maxRetries: MANUAL_MAX_RETRIES,
    });
    let file: FileReader;
    let data: Blob;
    try {
      fs = await fs.openDir("ScriptCat");
      file = await fs.open(item);
      data = (await file.read("blob")) as Blob;
    } catch (e) {
      notify.error(`${t("tools:pull_failed")}: ${e}`);
      return;
    }
    try {
      await openImportWindow(item.name, data);
      notify.success(t("tools:select_import_script"));
    } catch (e) {
      notify.error(`${t("tools:import_error")}: ${e}`);
    }
  };

  const deleteBackup = async (item: FileInfo) => {
    if (!draft) return;
    let fs = await FileSystemFactory.create(draft.filesystem, currentParams(), {
      maxRetries: MANUAL_MAX_RETRIES,
    });
    try {
      fs = await fs.openDir("ScriptCat");
      await fs.delete(item.name);
      setBackupFileList((prev) => prev.filter((i) => i.name !== item.name));
      notify.success(t("editor:delete_success"));
    } catch (e) {
      notify.error(`${t("script:delete_failed")}: ${e}`);
    }
  };

  return (
    <SettingCard
      id="cloud-backup"
      title={t("tools:cloud_backup")}
      description={t("tools:cloud_backup_desc")}
      register={register}
    >
      {draft && (
        <FileSystemParams
          headerContent={<span className="text-sm text-muted-foreground">{t("settings:backup_to")}</span>}
          fileSystemType={draft.filesystem}
          fileSystemParams={draft.params[draft.filesystem] || {}}
          onChangeFileSystemType={(type) => saveDraft({ ...draft, filesystem: type })}
          onChangeFileSystemParams={(params) =>
            saveDraft({ ...draft, params: { ...draft.params, [draft.filesystem]: params } })
          }
        >
          <Button data-testid="tools_backup" size="sm" disabled={busy !== null} onClick={saveAndBackup}>
            {busy === "backup" && <Loader2 className="animate-spin" />}
            {busy === "backup" ? t("settings:backing_up") : t("settings:backup")}
          </Button>
          <Button
            data-testid="tools_backup_list"
            size="sm"
            variant="secondary"
            disabled={busy !== null}
            onClick={listBackups}
          >
            {busy === "list" && <Loader2 className="animate-spin" />}
            {t("settings:backup_list")}
          </Button>
          {busy !== null && progress?.stage !== "uploading" && (
            <Button size="sm" variant="ghost" onClick={() => controllerRef.current?.abort()}>
              {t("common:cancel")}
            </Button>
          )}
        </FileSystemParams>
      )}
      {busy !== null && (
        <p role="status" className="text-xs break-words text-muted-foreground">
          {progressText}
        </p>
      )}

      <Sheet open={backupFileList.length > 0} onOpenChange={(open) => !open && setBackupFileList([])}>
        <SheetContent className="w-[400px] sm:max-w-[400px]">
          <SheetHeader>
            <div className="flex items-center justify-between gap-4 pr-6">
              <SheetTitle>{t("settings:backup_list")}</SheetTitle>
              <Button size="xs" variant="outline" onClick={openBackupDir}>
                {t("settings:open_backup_dir")}
              </Button>
            </div>
            <SheetDescription className="sr-only">{t("tools:cloud_backup")}</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col divide-y divide-border overflow-y-auto px-4">
            {backupFileList.map((item) => (
              <div key={`${item.name}_${item.updatetime}`} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="truncate text-sm text-foreground">{item.name}</div>
                  <div className="text-xs text-muted-foreground">{formatUnixTime(item.updatetime / 1000)}</div>
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button data-testid="tools_restore" size="xs" onClick={() => restore(item)}>
                    {t("tools:restore")}
                  </Button>
                  <Popconfirm
                    description={`${t("settings:confirm_delete_backup_file")} ${item.name}?`}
                    confirmText={t("confirm")}
                    cancelText={t("editor:cancel")}
                    destructive
                    onConfirm={() => deleteBackup(item)}
                  >
                    <Button data-testid="tools_delete" size="xs" variant="destructive">
                      {t("common:delete")}
                    </Button>
                  </Popconfirm>
                </div>
              </div>
            ))}
          </div>
        </SheetContent>
      </Sheet>
    </SettingCard>
  );
}
