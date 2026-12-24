import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { Logger } from "@App/app/repo/logger";
import { systemConfig } from "@App/pages/store/global";
import { fetchLogs, requestClearLogs, requestDeleteLogs } from "@App/pages/store/features/log";
import {
  presetRange,
  REFRESH_INTERVAL_MS,
  type LogCondition,
  type LogQuery,
  type RefreshInterval,
  type TimePreset,
} from "./logic";

const DEFAULT_PRESET: TimePreset = "24h";

/** 解析脚本「查看日志」深链携带的 query 参数为初始标签过滤条件 */
function parseInitialQueries(raw: string | null): LogQuery[] {
  if (!raw) return [];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (q): q is { key: string; condition?: string; value?: unknown } => !!q && typeof q.key === "string" && !!q.key
      )
      .map((q) => ({ key: q.key, condition: (q.condition as LogCondition) || "=", value: `${q.value ?? ""}` }));
  } catch {
    return [];
  }
}

export interface LogRange {
  start: number;
  end: number;
}

/** 日志页面数据管理：按时间范围加载日志、读写清理周期、删除/清空 */
export function useLogger() {
  const [searchParams] = useSearchParams();
  const initialQueries = useMemo(() => parseInitialQueries(searchParams.get("query")), [searchParams]);

  const [preset, setPreset] = useState<TimePreset | null>(DEFAULT_PRESET);
  const [range, setRange] = useState<LogRange>(() => presetRange(DEFAULT_PRESET, Date.now()));
  // endTime 是否锁定为「至今」
  const [isNow, setIsNow] = useState(true);
  const [logs, setLogs] = useState<Logger[]>([]);
  const [loading, setLoading] = useState(true);
  const [cleanCycle, setCleanCycleState] = useState(7);
  // 自动刷新间隔；off 为关闭
  const [refreshInterval, setRefreshInterval] = useState<RefreshInterval>("off");

  // 已有日志时的重新查询：旧列表留在原处，由页面用细进度条表示，避免滚动位置和展开项被重建冲掉
  const [refreshing, setRefreshing] = useState(false);
  // 刷新与改选范围可能重叠，只采用最后一次查询的结果
  const querySeq = useRef(0);

  const query = useCallback((r: LogRange) => {
    const seq = ++querySeq.current;
    return fetchLogs(r.start, r.end)
      .then((list) => {
        if (seq !== querySeq.current) return;
        setLogs(list);
        setLoading(false);
      })
      .finally(() => {
        if (seq === querySeq.current) setRefreshing(false);
      });
  }, []);

  // 按当前范围加载日志：挂载与 range 变化时触发。setState 只发生在异步回调中，避免 effect 体内同步 setState。
  useEffect(() => {
    void query(range);
  }, [range, query]);

  // 用户改选范围：旧列表不属于新范围，回到加载态而不是继续展示
  const selectRange = useCallback((next: LogRange) => {
    setLoading(true);
    setRange(next);
  }, []);

  useEffect(() => {
    void systemConfig.getLogCleanCycle().then((v) => setCleanCycleState(v));
  }, []);

  // 刷新：锁定「至今」时把结束时间推进到当前再查询，否则按当前范围重查
  const reload = useCallback(() => {
    setRefreshing(true);
    if (isNow && preset) {
      setRange(presetRange(preset, Date.now()));
    } else {
      void query(range);
    }
  }, [isNow, preset, range, query]);

  // 自动刷新：按所选间隔重新拉取日志（锁定「至今」时把结束时间推进到当前）
  useEffect(() => {
    if (refreshInterval === "off") return undefined;
    const timer = setInterval(reload, REFRESH_INTERVAL_MS[refreshInterval]);
    return () => clearInterval(timer);
  }, [refreshInterval, reload]);

  const clearLogs = useCallback(async () => {
    await requestClearLogs();
    setLogs([]);
  }, []);

  const deleteLogs = useCallback(async (ids: number[]) => {
    await requestDeleteLogs(ids);
    const set = new Set(ids);
    setLogs((prev) => prev.filter((l) => !set.has(l.id)));
  }, []);

  const setCleanCycle = useCallback((val: number) => {
    setCleanCycleState(val);
    systemConfig.setLogCleanCycle(val);
  }, []);

  return {
    logs,
    loading,
    refreshing,
    reload,
    clearLogs,
    deleteLogs,
    cleanCycle,
    setCleanCycle,
    refreshInterval,
    setRefreshInterval,
    preset,
    setPreset,
    range,
    setRange: selectRange,
    isNow,
    setIsNow,
    initialQueries,
  };
}
