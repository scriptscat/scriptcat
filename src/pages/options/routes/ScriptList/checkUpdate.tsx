import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { TCheckUpdateFailure, TCheckUpdateResult } from "@App/app/service/service_worker/script";
import { scriptClient } from "@App/pages/store/features/script";
import { notify } from "@App/pages/components/ui/toast";
import { Progress } from "@App/pages/components/ui/progress";

export type CheckUpdateEntry =
  | { phase: "checking"; prevReason?: TCheckUpdateFailure }
  | { phase: "latest" }
  | { phase: "found" }
  | { phase: "failed"; reason: TCheckUpdateFailure };

export type CheckUpdateFailureItem = { uuid: string; reason: TCheckUpdateFailure; retrying: boolean };

export type BatchCheckProgress = { done: number; total: number };

// 「已是最新」只是一次性确认，短暂停留后恢复显示更新时间
const LATEST_HINT_MS = 2000;

/**
 * 脚本列表页的检查更新状态（仅存在于本页内存，刷新或再次检查即清除）。
 * 行、卡片、选择栏、详情框各自按需订阅，进度变化不会重绘整张列表。
 */
export class CheckUpdateStore {
  private entries = new Map<string, CheckUpdateEntry>();
  private listeners = new Set<() => void>();
  private failures: CheckUpdateFailureItem[] = [];
  private batch: BatchCheckProgress | null = null;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get = (uuid: string) => this.entries.get(uuid);

  getFailures = () => this.failures;

  getBatch = () => this.batch;

  setBatch(batch: BatchCheckProgress | null) {
    this.batch = batch;
    this.emit();
  }

  async check(uuid: string): Promise<TCheckUpdateResult> {
    const prev = this.entries.get(uuid);
    // 重试中的失败项仍留在详情框原分组里，直到拿到新结果
    const prevReason =
      prev?.phase === "failed" ? prev.reason : prev?.phase === "checking" ? prev.prevReason : undefined;
    this.set(uuid, { phase: "checking", prevReason });
    let result: TCheckUpdateResult;
    try {
      result = (await scriptClient.requestCheckUpdate(uuid)) ?? {
        status: "failed",
        reason: { kind: "unknown", message: "empty response" },
      };
    } catch (e) {
      // 消息通道本身失败（如 Service Worker 不可达）：同样是一次检查失败，交给用户看到并重试
      result = { status: "failed", reason: { kind: "unknown", message: e instanceof Error ? e.message : String(e) } };
    }
    if (result.status === "failed") {
      this.set(uuid, { phase: "failed", reason: result.reason });
    } else if (result.status === "found") {
      this.set(uuid, { phase: "found" });
    } else {
      const latest: CheckUpdateEntry = { phase: "latest" };
      this.set(uuid, latest);
      setTimeout(() => {
        // 期间又发起了检查则保留新状态
        if (this.entries.get(uuid) === latest) this.set(uuid, undefined);
      }, LATEST_HINT_MS);
    }
    return result;
  }

  private set(uuid: string, entry: CheckUpdateEntry | undefined) {
    if (entry) this.entries.set(uuid, entry);
    else this.entries.delete(uuid);
    const failures: CheckUpdateFailureItem[] = [];
    for (const [id, e] of this.entries) {
      if (e.phase === "failed") failures.push({ uuid: id, reason: e.reason, retrying: false });
      else if (e.phase === "checking" && e.prevReason)
        failures.push({ uuid: id, reason: e.prevReason, retrying: true });
    }
    this.failures = failures;
    this.emit();
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

export type CheckUpdateSummary = { total: number; found: number; latest: number };

export type CheckUpdateDetailsState = {
  open: boolean;
  focusUuid?: string;
  summary?: CheckUpdateSummary;
};

export interface CheckUpdateController {
  store: CheckUpdateStore;
  /** 单个脚本检查：失败时弹出带「查看详情」的提示 */
  checkOne: (uuid: string) => void;
  openDetails: (opts?: { focusUuid?: string; summary?: CheckUpdateSummary }) => void;
}

export const CheckUpdateContext = createContext<CheckUpdateController | null>(null);

export function useCheckUpdate(): CheckUpdateController {
  const controller = useContext(CheckUpdateContext);
  if (!controller) throw new Error("useCheckUpdate must be used within CheckUpdateContext");
  return controller;
}

export function useCheckUpdateEntry(uuid: string) {
  const { store } = useCheckUpdate();
  return useSyncExternalStore(store.subscribe, () => store.get(uuid));
}

export function useCheckUpdateFailures() {
  const { store } = useCheckUpdate();
  return useSyncExternalStore(store.subscribe, store.getFailures);
}

export function useBatchCheckProgress() {
  const { store } = useCheckUpdate();
  return useSyncExternalStore(store.subscribe, store.getBatch);
}

export type FailureGroupKey = "network" | "http_404" | `http_${number}` | "html" | "invalid" | "unknown";

export type FailureCopy = {
  group: FailureGroupKey;
  title: string;
  hint: string;
  /** 该原因下最可能有用的单项操作，详情框里高亮 */
  emphasis?: "edit" | "open";
  /** 重试本身就可能解决（网络、服务器错误），提供整组重试 */
  bulkRetry: boolean;
};

export function describeFailure(reason: TCheckUpdateFailure, t: TFunction): FailureCopy {
  switch (reason.kind) {
    case "network":
      return {
        group: "network",
        title: t("script:update_check.reason.network.title"),
        hint: t("script:update_check.reason.network.hint"),
        bulkRetry: true,
      };
    case "http":
      return reason.status === 404
        ? {
            group: "http_404",
            title: t("script:update_check.reason.http_404.title"),
            hint: t("script:update_check.reason.http_404.hint"),
            emphasis: "edit",
            bulkRetry: false,
          }
        : {
            group: `http_${reason.status}`,
            title: t("script:update_check.reason.http.title", { status: reason.status }),
            hint: t("script:update_check.reason.http.hint"),
            bulkRetry: true,
          };
    case "html":
      return {
        group: "html",
        title: t("script:update_check.reason.html.title"),
        hint: t("script:update_check.reason.html.hint"),
        emphasis: "open",
        bulkRetry: false,
      };
    case "invalid":
      return {
        group: "invalid",
        title: t("script:update_check.reason.invalid.title"),
        hint: t("script:update_check.reason.invalid.hint"),
        emphasis: "edit",
        bulkRetry: false,
      };
    case "unknown":
      return {
        group: "unknown",
        title: t("script:update_check.reason.unknown.title"),
        hint: t("script:update_check.reason.unknown.hint"),
        bulkRetry: true,
      };
  }
}

function BatchProgressDescription({ text, done, total }: { text: string; done: number; total: number }) {
  return (
    <span className="flex flex-col gap-2">
      <span>{text}</span>
      <Progress value={done} max={total} />
    </span>
  );
}

/**
 * 创建本页的检查更新控制器：状态仓库、单个 / 批量检查流程与详情框开关。
 * 返回的 controller 引用稳定，可直接作为 Context 值。
 */
export function useCheckUpdateController() {
  const { t } = useTranslation();
  const [store] = useState(() => new CheckUpdateStore());
  const [details, setDetails] = useState<CheckUpdateDetailsState>({ open: false });

  const openDetails = useCallback<CheckUpdateController["openDetails"]>(
    (opts) => setDetails({ open: true, focusUuid: opts?.focusUuid, summary: opts?.summary }),
    []
  );
  const closeDetails = useCallback(() => setDetails((prev) => ({ ...prev, open: false })), []);

  const checkOne = useCallback(
    (uuid: string) => {
      if (store.get(uuid)?.phase === "checking") return;
      void store.check(uuid).then((result) => {
        if (result.status !== "failed") return;
        notify.error(t("script:update_check_failed"), {
          description: describeFailure(result.reason, t).title,
          action: { label: t("script:update_check.view_details"), onClick: () => openDetails({ focusUuid: uuid }) },
        });
      });
    },
    [store, t, openDetails]
  );

  const runBatch = useCallback(
    async (uuids: string[]) => {
      if (store.getBatch()) return;
      const total = uuids.length;
      let done = 0;
      let found = 0;
      let failed = 0;
      const title = t("script:batch_check_update_checking", { count: total });
      const description = () => {
        const parts = [`${done} / ${total}`];
        if (found > 0) parts.push(t("script:update_check.progress_found", { count: found }));
        if (failed > 0) parts.push(t("script:update_check.progress_failed", { count: failed }));
        return <BatchProgressDescription text={parts.join(" · ")} done={done} total={total} />;
      };
      store.setBatch({ done, total });
      const id = notify.loading(title, { description: description() });
      await Promise.all(
        uuids.map((uuid) =>
          store.check(uuid).then((result) => {
            done += 1;
            if (result.status === "found") found += 1;
            else if (result.status === "failed") failed += 1;
            store.setBatch({ done, total });
            notify.loading(title, { id, description: description() });
          })
        )
      );
      store.setBatch(null);
      if (failed > 0) {
        const summary = { total, found, latest: total - found - failed };
        notify.error(
          found > 0
            ? t("script:update_check.done_failed_found", { failed, found })
            : t("script:update_check.done_failed", { failed }),
          {
            id,
            description: t("script:update_check.failed_marked"),
            action: { label: t("script:update_check.view_details"), onClick: () => openDetails({ summary }) },
          }
        );
      } else if (found > 0) {
        notify.success(t("script:batch_check_update_found", { count: found }), { id });
      } else {
        notify.success(t("script:batch_check_update_latest", { count: total }), { id });
      }
    },
    [store, t, openDetails]
  );

  const controller = useMemo<CheckUpdateController>(
    () => ({ store, checkOne, openDetails }),
    [store, checkOne, openDetails]
  );

  return { controller, runBatch, details, closeDetails };
}
