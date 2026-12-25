import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_STATUS_ENABLE, SCRIPT_STATUS_DISABLE, ScriptDAO } from "@App/app/repo/scripts";
import type { ScriptData, SubscribeData } from "@App/pkg/backup/struct";
import type { ConfigBundle } from "@App/pkg/backup/config_bundle";
import {
  listConfigSections,
  filterConfigBundle,
  type ConfigSection,
  type SectionId,
} from "@App/pkg/backup/config_sections";
import { cacheInstance } from "@App/app/cache";
import { CACHE_KEY_IMPORT_FILE } from "@App/app/cache_key";
import { loadAsyncJSZip } from "@App/pkg/utils/jszip-x";
import { parseBackupZipFile } from "@App/pkg/backup/utils";
import { prepareScriptByCode, prepareSubscribeByCode } from "@App/pkg/utils/script";
import { encodeRValue, type TKeyValuePair } from "@App/pkg/utils/message_value";
import { notify } from "@App/pages/components/ui/toast";
import { systemConfig } from "@App/pages/store/global";
import { scriptClient, synchronizeClient, valueClient, subscribeClient } from "@App/pages/store/features/script";
import {
  deriveSelfMetadata,
  hasResources,
  importableScriptIds,
  importableSubscribeIds,
  sortByName,
  summarize,
  toScriptImportItem,
  toSubscribeImportItem,
  type PreparedSubscribe,
} from "./logic";
import type { ImportItemStatus, ImportPhase, ImportView, LocalScripts } from "./components";

/** 「还原设置」在失败清单中的 id */
const SETTINGS_ID = "settings";

/** 清空前读到的本地脚本 */
interface LocalSnapshot {
  uuids: string[];
  recoverable: boolean;
}

const summarizeLocal = (local: LocalSnapshot | undefined, imported: ReadonlySet<string>): LocalScripts | undefined =>
  local && {
    count: local.uuids.length,
    replaced: local.uuids.filter((uuid) => imported.has(uuid)).length,
    recoverable: local.recoverable,
  };

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 解析脚本启用态(对照 v1.4-agent:item.enabled / options.settings.enabled / background|crontab 推断) */
function resolveEnabled(item: ScriptData, script: Script): boolean {
  if (item.enabled === false) return false;
  const settingsEnabled = item.options?.settings.enabled;
  if (typeof settingsEnabled === "boolean") return settingsEnabled;
  return !(script.metadata.background || script.metadata.crontab);
}

/** 备份数据导入页面的数据与交互逻辑 */
export function useImport(): ImportView {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<ImportPhase>("loading");
  const [filename, setFilename] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  // 已 prepare 的脚本/订阅(可变源:启用开关改 script.status)
  const [scriptData, setScriptData] = useState<ScriptData[]>([]);
  const [subData, setSubData] = useState<PreparedSubscribe[]>([]);
  const [selectedScripts, setSelectedScripts] = useState<Set<string>>(() => new Set());
  const [selectedSubscribes, setSelectedSubscribes] = useState<Set<string>>(() => new Set());
  const [importStatus, setImportStatus] = useState<Record<string, ImportItemStatus>>({});
  // 导入后各脚本导入失败的资源名(uuid → 资源名列表),用于结果页逐项回显
  const [resourceErrors, setResourceErrors] = useState<Record<string, string[]>>({});
  // 覆盖模式:导入前删除所有本地脚本(#841)
  const [overwriteLocal, setOverwriteLocal] = useState(false);
  // 备份包内的 ScriptCat 设置 bundle(#1533)及已勾选还原的设置板块
  const [configBundle, setConfigBundle] = useState<ConfigBundle | undefined>(undefined);
  const [selectedSections, setSelectedSections] = useState<Set<SectionId>>(() => new Set());
  const [doneCount, setDoneCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  // 导入失败的原因(脚本 uuid / 订阅 url / SETTINGS_ID → 原因)
  const [failReasons, setFailReasons] = useState<Record<string, string>>({});
  const [localSnapshot, setLocalSnapshot] = useState<LocalSnapshot | undefined>(undefined);
  const [removedSnapshot, setRemovedSnapshot] = useState<LocalSnapshot | undefined>(undefined);
  // 已写入本地的脚本；之后的资源或数据步骤失败也算，因为回收站里的同 uuid 条目此时已被删除
  const [installedScripts, setInstalledScripts] = useState<Set<string>>(() => new Set());
  // 重试时自增以重跑装配 effect(对照 install useInstallData 的 reloadKey)
  const [reloadKey, setReloadKey] = useState(0);

  const loadingRef = useRef(false);

  useEffect(() => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    void (async () => {
      try {
        const uuid = new URLSearchParams(location.search).get("uuid") || "";
        const cached = await cacheInstance.get<{ filename: string; url: string }>(CACHE_KEY_IMPORT_FILE + uuid);
        if (!cached) {
          setPhase("invalid");
          return;
        }
        setFilename(cached.filename || "");
        const blob = await fetch(cached.url).then((r) => r.blob());
        const zip = await loadAsyncJSZip(blob);
        const backData = await parseBackupZipFile(zip);
        setConfigBundle(backData.config);

        const dao = new ScriptDAO();
        dao.enableCache();

        const scripts: ScriptData[] = [];
        for (const item of backData.script as ScriptData[]) {
          try {
            const prepared = await prepareScriptByCode(
              item.code,
              item.options?.meta.file_url || "",
              item.options?.meta.sc_uuid || undefined,
              true,
              dao
            );
            item.script = prepared;
            prepared.script.status = resolveEnabled(item, prepared.script)
              ? SCRIPT_STATUS_ENABLE
              : SCRIPT_STATUS_DISABLE;
            // 还原备份中的列表排序位置(对照 v1.4-agent)
            const position = item.options?.settings.position;
            if (typeof position === "number") prepared.script.sort = position;
            // 还原检查更新开关(VM config.shouldUpdate;仅在备份显式携带时覆盖,旧备份无此字段则保持默认)
            const checkUpdate = item.options?.settings.checkUpdate;
            if (typeof checkUpdate === "boolean") prepared.script.checkUpdate = checkUpdate;
            // 还原脚本自定义配置(自定义 match/exclude/run-at 等):SC 用 selfMeta,TM 从 override 推导,VM 已预置
            const selfMeta = deriveSelfMetadata(item, prepared.script.metadata);
            if (selfMeta) prepared.script.selfMetadata = selfMeta;
            item.install = true;
          } catch (e) {
            item.error = (e as Error)?.message || String(e);
          }
          scripts.push(item);
        }

        const subs: PreparedSubscribe[] = [];
        for (const sub of backData.subscribe as SubscribeData[]) {
          try {
            const { subscribe, oldSubscribe } = await prepareSubscribeByCode(sub.source, sub.options?.meta.url || "");
            sub.subscribe = subscribe;
            subs.push({ data: sub, subscribe, oldExists: !!oldSubscribe });
          } catch (e) {
            subs.push({ data: sub, error: (e as Error)?.message || String(e) });
          }
        }

        if (scripts.length === 0 && subs.length === 0 && !backData.config) {
          setPhase("empty");
          return;
        }

        setScriptData(scripts);
        setSubData(subs);
        setSelectedScripts(new Set(scripts.filter((d) => !d.error && d.script).map((d) => d.script!.script.uuid)));
        setSelectedSubscribes(new Set(subs.filter((p) => !p.error && p.subscribe).map((p) => p.subscribe!.url)));
        setPhase("ready");
      } catch (e) {
        setErrorMessage((e as Error)?.message || String(e));
        setPhase("error");
      } finally {
        loadingRef.current = false;
      }
    })();
  }, [reloadKey]);

  const scripts = useMemo(() => sortByName(scriptData.map(toScriptImportItem)), [scriptData]);
  const subscribes = useMemo(() => sortByName(subData.map(toSubscribeImportItem)), [subData]);
  const configSections: ConfigSection[] = useMemo(
    () => (configBundle ? listConfigSections(configBundle) : []),
    [configBundle]
  );

  const onToggleScript = useCallback((id: string) => {
    setSelectedScripts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const onToggleAllScripts = useCallback(() => {
    const ids = importableScriptIds(scripts);
    setSelectedScripts((prev) => (ids.length > 0 && ids.every((id) => prev.has(id)) ? new Set() : new Set(ids)));
  }, [scripts]);

  const onToggleSubscribe = useCallback((id: string) => {
    setSelectedSubscribes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const onToggleAllSubscribes = useCallback(() => {
    const ids = importableSubscribeIds(subscribes);
    setSelectedSubscribes((prev) => (ids.length > 0 && ids.every((id) => prev.has(id)) ? new Set() : new Set(ids)));
  }, [subscribes]);

  const onSetEnabled = useCallback((id: string, enabled: boolean) => {
    setScriptData((prev) =>
      prev.map((d) =>
        d.script?.script.uuid === id
          ? {
              ...d,
              script: {
                ...d.script,
                script: { ...d.script.script, status: enabled ? SCRIPT_STATUS_ENABLE : SCRIPT_STATUS_DISABLE },
              },
            }
          : d
      )
    );
  }, []);

  /** 逐项导入；重试时只传失败的那部分，已成功项的状态保持不变 */
  const runImport = useCallback(
    async (scriptIds: Set<string>, subscribeIds: Set<string>, restoreSettings: boolean) => {
      const pickedScripts = scriptData.filter((d) => d.script && !d.error && scriptIds.has(d.script.script.uuid));
      const pickedSubs = subData.filter((p) => p.subscribe && !p.error && subscribeIds.has(p.subscribe.url));

      setImportStatus((prev) => {
        const next = { ...prev };
        for (const item of scripts) {
          if (item.importable && scriptIds.has(item.id)) next[item.id] = "pending";
          else next[item.id] ??= "skipped";
        }
        for (const item of subscribes) {
          if (item.importable && subscribeIds.has(item.id)) next[item.id] = "pending";
          else next[item.id] ??= "skipped";
        }
        return next;
      });
      setFailReasons({});
      setTotalCount(pickedScripts.length + pickedSubs.length);
      setDoneCount(0);
      setPhase("importing");

      const mark = (id: string, status: ImportItemStatus) => setImportStatus((prev) => ({ ...prev, [id]: status }));
      const fail = (id: string, e: unknown) => setFailReasons((prev) => ({ ...prev, [id]: errorText(e) }));
      const bump = () => setDoneCount((n) => n + 1);

      await Promise.all(
        pickedScripts.map(async (d) => {
          const s = d.script!.script;
          mark(s.uuid, "importing");
          try {
            if (s.ignoreVersion) s.ignoreVersion = "";
            await scriptClient.install({
              script: s,
              code: d.code,
              createtime: d.lastModificationDate,
              updatetime: d.lastModificationDate,
              overwriteSelfMetadata: true,
            });
            setInstalledScripts((prev) => new Set(prev).add(s.uuid));
            let failedResources: string[] = [];
            if (hasResources(d)) {
              // 资源逐项导入，单个资源失败不影响脚本本体已安装；失败清单逐项回显而非只落后台 log(#1150)
              failedResources =
                (await synchronizeClient.importResources(s.uuid, d.requires, d.resources, d.requiresCss)) || [];
            }
            const entries = Object.entries(d.storage?.data || {});
            if (entries.length > 0) {
              const keyValuePairs: TKeyValuePair[] = entries.map(([k, v]) => [k, encodeRValue(v)]);
              await valueClient.setScriptValues({
                uuid: s.uuid,
                keyValuePairs,
                isReplace: false,
                ts: d.storage.ts || 0,
              });
            }
            setResourceErrors((prev) => ({ ...prev, [s.uuid]: failedResources }));
            mark(s.uuid, failedResources.length > 0 ? "warning" : "done");
          } catch (e) {
            mark(s.uuid, "failed");
            fail(s.uuid, e);
          }
          bump();
        })
      );

      await Promise.all(
        pickedSubs.map(async (p) => {
          const sub = p.subscribe!;
          mark(sub.url, "importing");
          try {
            await subscribeClient.install(sub);
            mark(sub.url, "done");
          } catch (e) {
            mark(sub.url, "failed");
            fail(sub.url, e);
          }
          bump();
        })
      );

      // 应用备份包内选中的 ScriptCat 设置板块(#1533)
      if (restoreSettings && selectedSections.size > 0 && configBundle) {
        try {
          await synchronizeClient.restoreConfigBundle(filterConfigBundle(configBundle, selectedSections));
        } catch (e) {
          fail(SETTINGS_ID, e);
        }
      }

      setPhase("done");
    },
    [scriptData, subData, scripts, subscribes, selectedSections, configBundle]
  );

  const onImport = useCallback(async () => {
    setPhase("importing");
    // 覆盖模式(#841)：导入前清空本地全部脚本，避免与云端精简过的共存
    if (overwriteLocal) {
      try {
        const all = await scriptClient.getAllScripts();
        const recoverable = await systemConfig.getTrashEnabled();
        if (all.length > 0) {
          const uuids = all.map((s) => s.uuid);
          await scriptClient.deletes(uuids);
          setRemovedSnapshot({ uuids, recoverable });
        }
      } catch (e) {
        notify.error(`${t("install:importpage.overwrite_failed")}: ${errorText(e)}`);
        setPhase("ready");
        return;
      }
    }
    await runImport(selectedScripts, selectedSubscribes, true);
  }, [overwriteLocal, runImport, selectedScripts, selectedSubscribes, t]);

  const onRetryFailed = useCallback(() => {
    const failed = new Set(Object.keys(failReasons));
    return runImport(failed, failed, failed.has(SETTINGS_ID));
  }, [failReasons, runImport]);

  const summary = useMemo(() => {
    const imported = new Set(
      Object.keys(importStatus).filter((id) => importStatus[id] === "done" || importStatus[id] === "warning")
    );
    return summarize(scripts, subscribes, imported, imported);
  }, [importStatus, scripts, subscribes]);

  const failures = useMemo(() => {
    const names = new Map([...scripts, ...subscribes].map((item) => [item.id, item.name]));
    return Object.entries(failReasons).map(([id, reason]) => ({ id, name: names.get(id) ?? "", reason }));
  }, [failReasons, scripts, subscribes]);

  const localScripts = useMemo(() => summarizeLocal(localSnapshot, selectedScripts), [localSnapshot, selectedScripts]);
  const removedLocal = useMemo(
    () => summarizeLocal(removedSnapshot, installedScripts),
    [removedSnapshot, installedScripts]
  );

  // 勾选时就读出会移除多少脚本、能否找回，让用户在点导入前看到后果
  const onToggleOverwrite = useCallback(async () => {
    const next = !overwriteLocal;
    setOverwriteLocal(next);
    setLocalSnapshot(undefined);
    if (!next) return;
    try {
      const [all, recoverable] = await Promise.all([scriptClient.getAllScripts(), systemConfig.getTrashEnabled()]);
      setLocalSnapshot({ uuids: all.map((s) => s.uuid), recoverable });
    } catch (e) {
      setOverwriteLocal(false);
      notify.error(errorText(e));
    }
  }, [overwriteLocal]);
  const onToggleSection = useCallback((id: SectionId) => {
    setSelectedSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const onToggleAllSections = useCallback(() => {
    const ids = configSections.map((s) => s.id);
    setSelectedSections((prev) => (ids.length > 0 && ids.every((id) => prev.has(id)) ? new Set() : new Set(ids)));
  }, [configSections]);
  const onClose = useCallback(() => window.close(), []);
  const onCancel = useCallback(() => window.close(), []);
  const onRetry = useCallback(() => {
    // 重试:重置为加载态并自增 reloadKey 触发 effect 重跑(初次挂载由 useState 初值 "loading" 覆盖)
    setPhase("loading");
    setReloadKey((n) => n + 1);
  }, []);
  const onOpenScriptList = useCallback(() => {
    window.location.href = chrome.runtime.getURL("src/options.html");
  }, []);

  return {
    phase,
    filename,
    errorMessage,
    scripts,
    subscribes,
    selectedScripts,
    selectedSubscribes,
    importStatus,
    resourceErrors,
    overwriteLocal,
    hasConfig: configSections.length > 0,
    configSections,
    selectedSections,
    doneCount,
    totalCount,
    summary,
    failures,
    localScripts,
    removedLocal,
    onToggleOverwrite,
    onToggleSection,
    onToggleAllSections,
    onToggleScript,
    onToggleAllScripts,
    onToggleSubscribe,
    onToggleAllSubscribes,
    onSetEnabled,
    onImport,
    onCancel,
    onClose,
    onRetry,
    onRetryFailed,
    onOpenScriptList,
  };
}
