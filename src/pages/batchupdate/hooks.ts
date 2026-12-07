import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { notify } from "@App/pages/components/ui/toast";
import type { TBatchUpdateRecord, TBatchUpdateResult } from "@App/app/service/service_worker/types";
import { BatchUpdateListActionCode, UpdateStatusCode } from "@App/app/service/service_worker/types";
import { openInCurrentTab } from "@App/pkg/utils/utils";
import {
  requestBatchUpdateListAction,
  requestCheckScriptUpdate,
  requestOpenUpdatePageByUUID,
  scriptClient,
} from "@App/pages/store/features/script";
import { subscribeMessage } from "@App/pages/store/global";
import {
  assembleRecord,
  categorize,
  isRowInFlight,
  toggleGroup,
  type BatchProgress,
  type RowState,
  type UpdateItem,
} from "./logic";
import type { BatchUpdateViewProps } from "./components";

/** 服务端 onScriptUpdateCheck 广播的消息体 */
interface UpdateCheckMessage {
  status?: number;
  checktime?: number;
  refreshRecord?: boolean;
}

/** 成功后停留展示「已更新 vX」的时长：让用户确认是自己点的那一行成功了，再收拢退场 */
const SUCCESS_HOLD_MS = 450;
/** 退场动画（animate-collapse-bar，200ms）走完后再摘除节点 */
const ROW_EXIT_MS = 220;
/** 批量汇总条在结束后的驻留时长 */
const SUMMARY_LINGER_MS = 5000;

/** options 页脚本列表；脚本列表的排序状态存在 localStorage 里，URL 无法表达，因此只跳转不带排序 */
const SCRIPT_LIST_URL = "/src/options.html#/";

/** 解析 URL 上的 site 参数（触发更新页的当前网址域名）；命中该站点的更新会优先靠前 */
function parseSite(): string {
  return new URLSearchParams(window.location.search).get("site") || "";
}

/**
 * 解析 URL hash 上的 uuids 参数（从脚本列表勾选后打开时带上）：只展示这些脚本的结果，null 为不限。
 * 用 hash 而不是 query：页面全局复用同一个标签页，换范围只改 hash，不能刷新页面。
 */
function parseScope(): Set<string> | null {
  const uuids = new URLSearchParams(window.location.hash.slice(1)).get("uuids");
  return uuids ? new Set(uuids.split(",")) : null;
}

/** 批量更新页面的数据与交互逻辑 */
export function useBatchUpdate(): BatchUpdateViewProps {
  const { t } = useTranslation();
  const [records, setRecords] = useState<TBatchUpdateRecord[]>([]);
  const [checktime, setChecktime] = useState(0);
  const [checking, setChecking] = useState(false);
  const [loading, setLoading] = useState(true);
  // 记录取数失败的原因；非 null 时整页落到错误终态，不再冒充「均为最新」
  const [loadError, setLoadError] = useState<string | null>(null);
  // 点了「检查更新」但服务端广播还没回来的那段空窗期：本地先接管忙态，否则期间可以连点
  const [pendingCheck, setPendingCheck] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // 触发本次更新页的当前网址：命中该站点的更新在列表中优先靠前。整页生命周期内不变。
  const [site] = useState(parseSite);
  const [scope, setScope] = useState(parseScope);
  // applyReload 的完成提示要按当前范围计数，但不能因范围变化重建订阅
  const scopeRef = useRef(scope);

  const [rowStates, setRowStates] = useState<Record<string, RowState>>({});
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [recordExpired, setRecordExpired] = useState(false);
  // 已播完退场动画、等待下一次全量刷新兜底的行
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  // 正在打开更新详情页的行；ref 与 state 同步，前者用于同步挡住连点，后者驱动行内转圈
  const [opening, setOpening] = useState<Set<string>>(() => new Set());
  const openingRef = useRef<Set<string>>(new Set());

  const loadingRef = useRef(false);
  // 标记本次检查由用户主动发起（点击「检查更新」），用于在检查完成后弹出反馈 toast
  const userCheckPendingRef = useRef(false);
  // rowStates 的同步镜像：更新流程在 async 循环里推进，需要读到最新值而不是闭包里的快照
  const rowStatesRef = useRef<Record<string, RowState>>({});
  // 更新过程中收到的 refreshRecord 广播：先记下，等行状态全部落地后再补做，避免全量刷新冲掉乐观 UI
  const deferredReloadRef = useRef<{ finished: boolean } | null>(null);
  const timersRef = useRef<Set<number>>(new Set());
  // 批量是否正在进行；ref 而非 state，因为互斥判定要在同一个事件里立即生效
  const batchRunningRef = useRef(false);
  // 按 uuid 索引当前列表项，供打开详情等异步回调取用而不必把整张列表塞进依赖
  const itemsRef = useRef<Map<string, UpdateItem>>(new Map());

  const loadRecord = useCallback(async (): Promise<TBatchUpdateRecord[] | null> => {
    if (loadingRef.current) return null;
    loadingRef.current = true;
    try {
      const obj = await assembleRecord((i) => scriptClient.getBatchUpdateRecordLite(i));
      const list = obj?.list ?? [];
      setRecords(list);
      if (typeof obj?.checktime === "number") setChecktime(obj.checktime);
      setLoadError(null);
      return list;
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, []);

  /**
   * 取数的唯一入口。失败时记录仍是空的，不落错误态就会被渲染成「所有脚本均为最新」
   * 这条与事实相反的成功终态；错误收在这里而不是 loadRecord 内部，是因为在 async 函数里
   * catch 到的 setState 无法被证明发生在 await 之后（同步抛出时就是同步 setState）。
   */
  const loadRecordSafely = useCallback(
    () =>
      loadRecord().catch((e: unknown) => {
        setLoadError(e instanceof Error ? e.message : String(e));
        return null;
      }),
    [loadRecord]
  );

  const onRetryLoad = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    void loadRecordSafely();
  }, [loadRecordSafely]);

  const setTimer = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
  }, []);

  const applyReload = useCallback(
    (finished: boolean) => {
      void loadRecordSafely().then((list) => {
        // list 为 null 表示这次刷新被并发的加载挡掉了，记录并未更新，此时不能清掉已退场的行
        if (list) setDismissed((prev) => (prev.size === 0 ? prev : new Set()));
        // 仅对用户主动发起的检查在完成后给出 toast 反馈（后台/系统检查不打扰）
        if (finished && userCheckPendingRef.current && list) {
          userCheckPendingRef.current = false;
          const inScope = scopeRef.current;
          const { updates } = categorize(inScope ? list.filter((r) => inScope.has(r.uuid)) : list);
          notify.success(
            updates.length > 0
              ? t("install:updatepage.toast_found", { count: updates.length })
              : t("install:updatepage.toast_uptodate")
          );
        }
      });
    },
    [loadRecordSafely, t]
  );

  /** 行状态全部落地（只剩 fail 或为空）时，补做被推迟的全量刷新 */
  const flushDeferredReload = useCallback(() => {
    if (Object.values(rowStatesRef.current).some(isRowInFlight)) return;
    const deferred = deferredReloadRef.current;
    if (!deferred) return;
    deferredReloadRef.current = null;
    applyReload(deferred.finished);
  }, [applyReload]);

  const markOpening = useCallback((uuid: string, busy: boolean) => {
    if (busy) openingRef.current.add(uuid);
    else openingRef.current.delete(uuid);
    setOpening(new Set(openingRef.current));
  }, []);

  const commitRows = useCallback((mutate: (draft: Record<string, RowState>) => void) => {
    const next = { ...rowStatesRef.current };
    mutate(next);
    rowStatesRef.current = next;
    setRowStates(next);
  }, []);

  // 初始化：订阅状态广播、上报页面已打开、拉取当前状态与记录
  useEffect(() => {
    const unsub = subscribeMessage<UpdateCheckMessage>("onScriptUpdateCheck", (msg) => {
      if (typeof msg.status === "number") {
        setChecking((msg.status & UpdateStatusCode.CHECKING_UPDATE) !== 0);
      }
      if (typeof msg.checktime === "number") setChecktime(msg.checktime);
      const finished = typeof msg.status === "number" && (msg.status & UpdateStatusCode.CHECKING_UPDATE) === 0;
      if (msg.refreshRecord || finished) {
        if (Object.values(rowStatesRef.current).some(isRowInFlight)) {
          deferredReloadRef.current = { finished: finished || (deferredReloadRef.current?.finished ?? false) };
          return;
        }
        applyReload(finished);
      }
    });
    void scriptClient.fetchCheckUpdateStatus();
    void scriptClient.sendUpdatePageOpened();
    void loadRecordSafely();
    return unsub;
  }, [applyReload, loadRecordSafely]);

  // 行状态推进用的定时器只在卸载时清理：不能挂在订阅那个 effect 上，
  // 否则运行时切语言（t 变化导致 effect 重跑）会把正在进行的展示/退场计时一并砍掉
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

  useEffect(() => {
    const onHashChange = () => setScope(parseScope());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const scopedRecords = useMemo(
    () => (scope ? records.filter((record) => scope.has(record.uuid)) : records),
    [records, scope]
  );

  const { updates, ignored } = useMemo(() => {
    const grouped = categorize(scopedRecords, site);
    if (dismissed.size === 0) return grouped;
    return {
      updates: grouped.updates.filter((u) => !dismissed.has(u.uuid)),
      ignored: grouped.ignored.filter((u) => !dismissed.has(u.uuid)),
    };
  }, [scopedRecords, site, dismissed]);

  useEffect(() => {
    itemsRef.current = new Map([...updates, ...ignored].map((item) => [item.uuid, item]));
  }, [updates, ignored]);

  /** 成功的行：停留展示 → 收拢退场 → 摘除节点 */
  const scheduleRowExit = useCallback(
    (uuid: string) => {
      setTimer(() => {
        commitRows((draft) => {
          if (draft[uuid]) draft[uuid] = { phase: "exiting" };
        });
        setTimer(() => {
          commitRows((draft) => delete draft[uuid]);
          setDismissed((prev) => new Set(prev).add(uuid));
          flushDeferredReload();
        }, ROW_EXIT_MS);
      }, SUCCESS_HOLD_MS);
    },
    [commitRows, flushDeferredReload, setTimer]
  );

  /**
   * 服务端的检查结果只存在 Service Worker 内存里，SW 被回收、或脚本在别处被装过，
   * 整批更新就会以 record_expired 失败——页面开着不动很容易撞上。
   * 因此先自动重查一次，再把仍然有更新的条目接着做完；重查后已是最新的条目直接出队，不算失败。
   */
  const refreshPending = useCallback(
    async (pending: UpdateItem[]): Promise<UpdateItem[]> => {
      await requestCheckScriptUpdate({ checkType: "user" });
      const list = await loadRecord();
      // list 为 null 表示这次刷新被并发的加载挡掉了，无从判断谁还需要更新，整批照原样重试
      if (!list) return pending;
      const alive = new Set(list.filter((record) => record.checkUpdate).map((record) => record.uuid));
      return pending.filter((item) => alive.has(item.uuid));
    },
    [loadRecord]
  );

  /**
   * 逐条发起更新：页面自己串行推进，进度即「已回报条数 / 目标条数」。
   * 之所以不让服务端广播增量进度：广播是全局的，多个更新页会互相看到对方的进度，
   * 而单条请求的返回值天然只属于发起它的这一行。
   */
  const runUpdates = useCallback(
    async (items: UpdateItem[], batch: boolean) => {
      // 一批还没跑完就再起一批，两个循环会同时推同一条进度：先到的 done 被后到的覆盖，
      // 进度条来回跳、收尾 toast 也会出两条
      if (batch && batchRunningRef.current) return;
      const targets = items.filter((item) => !isRowInFlight(rowStatesRef.current[item.uuid]));
      if (targets.length === 0) return;
      setRecordExpired(false);
      commitRows((draft) => {
        for (const item of targets) draft[item.uuid] = { phase: batch ? "queued" : "working" };
      });
      if (batch) {
        batchRunningRef.current = true;
        setBatchProgress({ done: 0, total: targets.length, failed: 0, finished: false });
      }

      let failed = 0;
      // 重查会改变待办条目，队列与下标因此是可变的：失效重来时下标停在原地，队列换成重查后的剩余项
      let queue = targets;
      let index = 0;
      let rechecked = false;
      try {
        while (index < queue.length) {
          const item = queue[index];
          commitRows((draft) => {
            draft[item.uuid] = { phase: "working" };
          });
          const res: TBatchUpdateResult | undefined = await requestBatchUpdateListAction({
            actionCode: BatchUpdateListActionCode.UPDATE,
            actionPayload: [{ uuid: item.uuid }],
          });
          if (res && !res.ok) {
            if (rechecked) {
              // 重查过一次仍然失效，问题不在缓存新鲜度上：回到初始态，把决定权交回用户。
              // 已经装好的那几条是真的装好了，汇总必须留着如实交代，不能连同进度一起抹掉
              commitRows((draft) => {
                for (const rest of queue.slice(index)) delete draft[rest.uuid];
              });
              setRecordExpired(true);
              setBatchProgress(
                batch ? { done: index, total: queue.length, failed, finished: true, interrupted: true } : null
              );
              flushDeferredReload();
              return;
            }
            rechecked = true;
            const pending = queue.slice(index);
            const alive = await refreshPending(pending);
            const aliveUuids = new Set(alive.map((entry) => entry.uuid));
            commitRows((draft) => {
              for (const entry of pending) if (!aliveUuids.has(entry.uuid)) delete draft[entry.uuid];
            });
            queue = [...queue.slice(0, index), ...alive];
            if (batch) setBatchProgress({ done: index, total: queue.length, failed, finished: false });
            continue;
          }
          const result = res?.items.find((entry) => entry.uuid === item.uuid);
          if (result?.success) {
            commitRows((draft) => {
              draft[item.uuid] = { phase: "success" };
            });
            scheduleRowExit(item.uuid);
          } else {
            failed += 1;
            commitRows((draft) => {
              draft[item.uuid] = { phase: "fail", error: result?.error ?? "" };
            });
          }
          index += 1;
          if (batch) {
            setBatchProgress({ done: index, total: queue.length, failed, finished: index === queue.length });
          }
        }
      } finally {
        batchRunningRef.current = false;
      }

      if (batch) {
        if (queue.length === 0) {
          // 重查后整批都已是最新，一条都没动过，没有可汇报的结果
          setBatchProgress(null);
        } else {
          const updated = queue.length - failed;
          // 汇总条驻留几秒后自动收起；按对象身份比对，避免收掉的是下一批的进度
          const summary: BatchProgress = { done: queue.length, total: queue.length, failed, finished: true };
          setBatchProgress(summary);
          setTimer(() => setBatchProgress((p) => (p === summary ? null : p)), SUMMARY_LINGER_MS);
          if (failed > 0) {
            notify.warning(t("install:updatepage.batch_done_partial", { updated, failed }));
          } else {
            notify.success(t("install:updatepage.batch_done", { count: updated }));
          }
        }
      }
      flushDeferredReload();
    },
    [commitRows, flushDeferredReload, refreshPending, scheduleRowExit, setTimer, t]
  );

  const onUpdate = useCallback(
    (item: UpdateItem) => {
      void runUpdates([item], false);
    },
    [runUpdates]
  );

  /**
   * 忽略同样是一次跨进程往返，fire-and-forget 时用户只会以为没点上并反复点击。
   * 因此复用与更新完全相同的行级阶段（working → success → 退场），只换文案。
   */
  const runIgnores = useCallback(
    async (items: UpdateItem[]) => {
      const targets = items.filter((item) => !isRowInFlight(rowStatesRef.current[item.uuid]));
      if (targets.length === 0) return;
      commitRows((draft) => {
        for (const item of targets) draft[item.uuid] = { phase: "working", kind: "ignore" };
      });
      const res = await requestBatchUpdateListAction({
        actionCode: BatchUpdateListActionCode.IGNORE,
        actionPayload: targets.map((item) => ({ uuid: item.uuid, ignoreVersion: item.newVersion })),
      });
      for (const item of targets) {
        const result = res?.items.find((entry) => entry.uuid === item.uuid);
        if (result?.success) {
          commitRows((draft) => {
            draft[item.uuid] = { phase: "success", kind: "ignore" };
          });
          scheduleRowExit(item.uuid);
        } else {
          commitRows((draft) => {
            draft[item.uuid] = { phase: "fail", kind: "ignore", error: result?.error ?? "" };
          });
        }
      }
      flushDeferredReload();
    },
    [commitRows, flushDeferredReload, scheduleRowExit]
  );

  const onIgnore = useCallback(
    (item: UpdateItem) => {
      void runIgnores([item]);
    },
    [runIgnores]
  );

  const onUpdateSelected = useCallback(() => {
    const targets = updates.filter((u) => selected.has(u.uuid));
    setSelected(new Set());
    void runUpdates(targets, true);
  }, [updates, selected, runUpdates]);

  const onIgnoreSelected = useCallback(() => {
    const targets = updates.filter((u) => selected.has(u.uuid));
    setSelected(new Set());
    void runIgnores(targets);
  }, [updates, selected, runIgnores]);

  const onRestoreAll = useCallback(() => {
    void runUpdates(ignored, true);
  }, [ignored, runUpdates]);

  /**
   * 主动检查更新。checking 只跟随服务端广播，往返回来之前页面没有任何忙态，
   * 因此本地先接管；服务端「正忙」「结果够新已跳过」两条回执也必须说出来，
   * 否则用户点完看到的是一个完全静止的页面。
   */
  const runCheckNow = useCallback(async () => {
    setRecordExpired(false);
    // 中断汇总是上一轮的结论，重新检查即作废；正常跑完的汇总由驻留计时自己收
    setBatchProgress((p) => (p?.interrupted ? null : p));
    userCheckPendingRef.current = true;
    setPendingCheck(true);
    try {
      const res = await requestCheckScriptUpdate({ checkType: "user" });
      if (res?.ok && res.fresh) return;
      // 没有真的发起检查，就不会有「检查完成」的广播，待反馈标记必须就地清掉，
      // 否则会在下一次后台检查完成时冒出一条用户没点过的 toast
      userCheckPendingRef.current = false;
      if (res?.ok) notify.success(t("install:updatepage.check_skipped"));
      else if (res?.reason === "busy") notify.warning(t("install:updatepage.check_busy"));
      else notify.error(t("install:updatepage.check_failed"));
    } catch (e) {
      // 消息通道本身失败（Service Worker 未就绪等）同样没有广播可等
      userCheckPendingRef.current = false;
      notify.error(`${t("install:updatepage.check_failed")}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setPendingCheck(false);
    }
  }, [t]);

  const onCheckNow = useCallback(() => {
    void runCheckNow();
  }, [runCheckNow]);

  const onToggle = useCallback((uuid: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(uuid)) next.delete(uuid);
      else next.add(uuid);
      return next;
    });
  }, []);

  const onToggleGroup = useCallback((uuids: string[]) => {
    setSelected((prev) => toggleGroup(prev, uuids));
  }, []);

  const onToggleAll = useCallback(() => onToggleGroup(updates.map((u) => u.uuid)), [updates, onToggleGroup]);

  /**
   * 打开更新详情：服务端要先备好待安装代码才会开出安装页，这段等待期间必须挡住重复点击，
   * 否则连点几下就会开出好几个安装标签页。
   */
  const onOpen = useCallback(
    (uuid: string) => {
      if (openingRef.current.has(uuid)) return;
      markOpening(uuid, true);
      void (async () => {
        try {
          const res = await requestOpenUpdatePageByUUID(uuid);
          if (res === "silent") {
            // 服务端判定可以静默更新：不会开出安装页，页面上什么都不会发生，
            // 必须自己把这一行结掉并给出反馈，否则用户只看到转了一圈
            commitRows((draft) => {
              draft[uuid] = { phase: "success" };
            });
            scheduleRowExit(uuid);
            notify.success(
              t("install:updatepage.silent_updated", { version: itemsRef.current.get(uuid)?.newVersion ?? "" })
            );
          } else if (res !== "opened") {
            notify.error(t("install:updatepage.open_failed"));
          }
        } catch (e) {
          // 消息通道本身失败（Service Worker 未就绪等）也要落到同一条反馈上，不能让这行一直转圈
          notify.error(`${t("install:updatepage.open_failed")}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          markOpening(uuid, false);
        }
      })();
    },
    [commitRows, markOpening, scheduleRowExit, t]
  );

  const onOpenScriptList = useCallback(() => {
    void openInCurrentTab(SCRIPT_LIST_URL);
  }, []);

  return {
    site,
    updates,
    ignored,
    totalChecked: scopedRecords.length,
    checktime,
    // 本地空窗期与服务端广播的检查中状态对页面是同一件事，合成一个对外的忙态
    checking: checking || pendingCheck,
    loading,
    loadError,
    batchBusy: batchProgress !== null && !batchProgress.finished,
    selected,
    rowStates,
    opening,
    batchProgress,
    recordExpired,
    onToggle,
    onToggleAll,
    onToggleGroup,
    onUpdate,
    onIgnore,
    onRestore: onUpdate,
    onUpdateSelected,
    onIgnoreSelected,
    onRestoreAll,
    onCheckNow,
    onRetryLoad,
    onOpen,
    onOpenScriptList,
  };
}
