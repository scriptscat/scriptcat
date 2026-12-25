import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

// useLogger 通过消息总线读取日志、读写清理周期；测试中整体打桩，只验证自动刷新的定时行为。
const { fetchLogs, requestClearLogs, requestDeleteLogs, getLogCleanCycle, setLogCleanCycle } = vi.hoisted(() => ({
  fetchLogs: vi.fn(() => Promise.resolve([])),
  requestClearLogs: vi.fn(() => Promise.resolve()),
  requestDeleteLogs: vi.fn(() => Promise.resolve()),
  getLogCleanCycle: vi.fn(() => Promise.resolve(7)),
  setLogCleanCycle: vi.fn(),
}));

vi.mock("@App/pages/store/features/log", () => ({ fetchLogs, requestClearLogs, requestDeleteLogs }));
vi.mock("@App/pages/store/global", () => ({ systemConfig: { getLogCleanCycle, setLogCleanCycle } }));

import { useLogger } from "./hooks";

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("日志数据 Hook useLogger 自动刷新", () => {
  it("挂载时按当前范围拉取一次日志", async () => {
    renderHook(() => useLogger(), { wrapper: MemoryRouter });
    await act(async () => {});
    expect(fetchLogs).toHaveBeenCalledTimes(1);
  });

  it("开启自动刷新后每个间隔重新拉取，关闭后停止", async () => {
    const { result } = renderHook(() => useLogger(), { wrapper: MemoryRouter });
    await act(async () => {});
    expect(fetchLogs).toHaveBeenCalledTimes(1);

    act(() => result.current.setRefreshInterval("5s"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchLogs).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchLogs).toHaveBeenCalledTimes(3);

    act(() => result.current.setRefreshInterval("off"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(fetchLogs).toHaveBeenCalledTimes(3);
  });
});

describe("日志数据 Hook useLogger 刷新时保留已有内容", () => {
  const list = (id: number) => [{ id }] as never;
  const mount = async () => {
    fetchLogs.mockResolvedValueOnce(list(1));
    const hook = renderHook(() => useLogger(), { wrapper: MemoryRouter });
    expect(hook.result.current.loading).toBe(true);
    await act(async () => {});
    expect(hook.result.current.loading).toBe(false);
    return hook;
  };
  const deferred = () => {
    let resolve!: (v: never) => void;
    let reject!: (e: Error) => void;
    fetchLogs.mockReturnValueOnce(new Promise<never>((res, rej) => ((resolve = res), (reject = rej))));
    return { resolve, reject };
  };

  it("自动刷新期间不回到首次加载态，旧日志保留到新结果返回", async () => {
    const { result } = await mount();
    const next = deferred();
    act(() => result.current.setRefreshInterval("5s"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));

    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(true);
    expect(result.current.logs).toEqual([{ id: 1 }]);

    await act(async () => next.resolve(list(2)));
    expect(result.current.refreshing).toBe(false);
    expect(result.current.logs).toEqual([{ id: 2 }]);
  });

  it("固定时间范围下手动刷新同样保留旧日志", async () => {
    const { result } = await mount();
    act(() => result.current.setIsNow(false));
    const next = deferred();
    act(() => result.current.reload());
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(true);
    await act(async () => next.resolve(list(2)));
    expect(result.current.logs).toEqual([{ id: 2 }]);
  });

  it("用户改选时间范围仍走加载态，不把旧范围的日志当成新范围的结果", async () => {
    const { result } = await mount();
    const next = deferred();
    act(() => result.current.setRange({ start: 0, end: 1 }));
    expect(result.current.loading).toBe(true);
    await act(async () => next.resolve(list(3)));
    expect(result.current.loading).toBe(false);
    expect(result.current.logs).toEqual([{ id: 3 }]);
  });

  it("较早的刷新晚返回时不覆盖较新的结果", async () => {
    const { result } = await mount();
    const older = deferred();
    act(() => result.current.reload());
    const newer = deferred();
    act(() => result.current.setRange({ start: 0, end: 1 }));
    await act(async () => newer.resolve(list(3)));
    await act(async () => older.resolve(list(2)));
    expect(result.current.logs).toEqual([{ id: 3 }]);
    expect(result.current.refreshing).toBe(false);
  });
});
