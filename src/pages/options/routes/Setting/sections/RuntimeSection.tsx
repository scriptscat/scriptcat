import { useEffect, useState } from "react";
import { SettingCard } from "../../../components/SettingCard";
import { SettingRow } from "../../../components/SettingRow";
import { Switch } from "@App/pages/components/ui/switch";
import { Button } from "@App/pages/components/ui/button";
import FileSystemParams from "../../../components/FileSystemParams";
import { systemConfig } from "@App/pages/store/global";
import FileSystemFactory from "@Packages/filesystem/factory";
import { isPermissionOk, isFirefox } from "@App/pkg/utils/utils";
import { useTranslation } from "react-i18next";
import { Popconfirm } from "@App/pages/components/ui/popconfirm";
import { notify } from "@App/pages/components/ui/toast";
import type { CATFileStorage } from "@App/pkg/config/config";

const STORAGE_EXAMPLE_URL = "https://github.com/scriptscat/scriptcat/blob/main/example/cat_file_storage.js";

const boolFirefox = isFirefox();

export function RuntimeSection({ register }: { register: (id: string) => (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const [bg, setBg] = useState(false);
  const [chromeKeepAlive, setChromeKeepAlive] = useState(false);
  const [keepAlive, setKeepAlive] = useState<boolean | null>(null);
  const [storage, setStorage] = useState<CATFileStorage | undefined>(undefined);

  useEffect(() => {
    if (!boolFirefox) {
      void isPermissionOk("background").then((r) => {
        if (r !== null) setBg(r);
      });
      void Promise.resolve(systemConfig.get("keep_ext_background_alive")).then((r) => setChromeKeepAlive(Boolean(r)));
    }
    if (boolFirefox) {
      void Promise.all([
        Promise.resolve(systemConfig.get("keep_ext_background_alive")),
        isPermissionOk("webRequestBlocking"),
      ]).then(([enabled, permission]) => {
        setKeepAlive(permission === null ? null : Boolean(enabled) && permission);
      });
    }
    void Promise.resolve(systemConfig.get("cat_file_storage")).then((v) => setStorage(v as CATFileStorage));
  }, []);

  const toggleBg = (enable: boolean) => {
    if (enable) {
      chrome.permissions.request({ permissions: ["background"] }, (granted) => {
        if (chrome.runtime.lastError) {
          notify.error(t("settings:enable_background.enable_failed")!);
          return;
        }
        setBg(granted);
        if (granted) {
          notify.success(t("settings:enable_background.enable_success")!);
        }
      });
    } else {
      chrome.permissions.remove({ permissions: ["background"] }, (removed) => {
        if (chrome.runtime.lastError) {
          notify.error(t("settings:enable_background.disable_failed")!);
          return;
        }
        if (removed) {
          setBg(false);
          notify.success(t("settings:enable_background.disable_success")!);
        } else {
          void isPermissionOk("background").then((r) => {
            if (r !== null) setBg(r);
          });
        }
      });
    }
  };

  const toggleChromeKeepAlive = (enable: boolean) => {
    setChromeKeepAlive(enable);
    systemConfig.set("keep_ext_background_alive", enable);
  };

  const toggleKeepAlive = (enable: boolean) => {
    if (enable) {
      chrome.permissions.request({ permissions: ["webRequestBlocking"] }, (granted) => {
        if (chrome.runtime.lastError) {
          notify.error(t("settings:keep_scripts_alive.enable_failed")!);
          return;
        }
        if (granted) {
          setKeepAlive(true);
          systemConfig.set("keep_ext_background_alive", true);
          notify.success(t("settings:keep_scripts_alive.enable_success")!);
        } else {
          setKeepAlive(false);
        }
      });
    } else {
      systemConfig.set("keep_ext_background_alive", false);
      chrome.permissions.remove({ permissions: ["webRequestBlocking"] }, (removed) => {
        if (chrome.runtime.lastError) {
          notify.error(t("settings:keep_scripts_alive.disable_failed")!);
          return;
        }
        setKeepAlive(false);
        if (removed) notify.success(t("settings:keep_scripts_alive.disable_success")!);
      });
    }
  };

  const storageStatusLabel =
    storage?.status === "success"
      ? t("editor:in_use")
      : storage?.status === "error"
        ? t("editor:storage_error")
        : t("editor:not_set");

  const saveStorage = async () => {
    if (!storage) return;
    try {
      await FileSystemFactory.create(storage.filesystem, storage.params[storage.filesystem]);
    } catch (e) {
      notify.error(`${t("editor:account_validation_failed")}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const next: CATFileStorage = { ...storage, status: "success" };
    setStorage(next);
    systemConfig.set("cat_file_storage", next);
    notify.success(t("save_success"));
  };

  const resetStorage = () => {
    const next: CATFileStorage = { status: "unset", filesystem: "webdav", params: {} };
    setStorage(next);
    systemConfig.set("cat_file_storage", next);
  };

  const openDirectory = async () => {
    if (!storage) return;
    try {
      let fs = await FileSystemFactory.create(storage.filesystem, storage.params[storage.filesystem]);
      fs = await fs.openDir("ScriptCat/app");
      window.open(await fs.getDirUrl(), "_blank");
    } catch (e) {
      notify.error(`${t("editor:account_validation_failed")}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <SettingCard id="runtime" title={t("logs:runtime")} register={register}>
      {!boolFirefox && (
        <>
          <SettingRow
            label={t("settings:enable_background.title")}
            description={t("settings:enable_background.description")}
          >
            <Switch checked={bg} onCheckedChange={toggleBg} />
          </SettingRow>
          <SettingRow
            label={t("settings:keep_scripts_alive.title")}
            description={t("settings:keep_scripts_alive.description")}
          >
            <Switch data-testid="keep-alive-switch" checked={chromeKeepAlive} onCheckedChange={toggleChromeKeepAlive} />
          </SettingRow>
        </>
      )}

      {boolFirefox && keepAlive !== null && (
        <SettingRow
          label={t("settings:keep_scripts_alive.title")}
          description={t("settings:keep_scripts_alive.description")}
        >
          <Switch data-testid="keep-alive-switch" checked={keepAlive} onCheckedChange={toggleKeepAlive} />
        </SettingRow>
      )}

      {storage && (
        <div className="flex flex-col gap-3 pt-2">
          <div className="text-[13px] font-semibold text-foreground">{t("editor:storage_api")}</div>
          <FileSystemParams
            headerContent={
              <span className="text-sm text-muted-foreground">
                {t("editor:settings")}{" "}
                <a className="text-primary hover:underline" href={STORAGE_EXAMPLE_URL} target="_blank" rel="noreferrer">
                  {"CAT_fileStorage"}
                </a>{" "}
                {t("editor:use_file_system")}
              </span>
            }
            fileSystemType={storage.filesystem}
            fileSystemParams={storage.params[storage.filesystem] || {}}
            onChangeFileSystemType={(type) => setStorage((s) => (s ? { ...s, filesystem: type } : s))}
            onChangeFileSystemParams={(params) =>
              setStorage((s) => (s ? { ...s, params: { ...s.params, [s.filesystem]: params } } : s))
            }
          >
            <Button data-testid="cat_storage_save" size="sm" onClick={saveStorage}>
              {t("save")}
            </Button>
            <Popconfirm
              description={t("settings:storage_api_reset_confirm")}
              destructive
              confirmText={t("reset")}
              onConfirm={resetStorage}
            >
              <Button data-testid="cat_storage_reset" size="sm" variant="destructive">
                {t("reset")}
              </Button>
            </Popconfirm>
            <Button data-testid="cat_storage_open" size="sm" variant="secondary" onClick={openDirectory}>
              {t("editor:open_directory")}
            </Button>
          </FileSystemParams>
          <span
            className={
              storage.status === "success"
                ? "text-xs text-success-fg"
                : storage.status === "error"
                  ? "text-xs text-destructive"
                  : "text-xs text-muted-foreground"
            }
          >
            {storageStatusLabel}
          </span>
        </div>
      )}
    </SettingCard>
  );
}
