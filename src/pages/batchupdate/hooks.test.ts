import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import type {
  TBatchUpdateCheckSummary,
  TBatchUpdateRecord,
  TBatchUpdateRecordObject,
  TBatchUpdateResult,
  TCheckScriptUpdateResult,
  TOpenUpdatePageResult,
} from "@App/app/service/service_worker/types";
import type { TCheckUpdateFailure } from "@App/app/service/service_worker/script";
import type * as Utils from "@App/pkg/utils/utils";

// useBatchUpdate 通过消息总线订阅检查状态、拉取记录并发起动作；这里整体打桩，
// 只验证「用户主动点检查更新 → 完成后弹 toast」的反馈逻辑。
const freshResult: TCheckScriptUpdateResult = { ok: true, targetSites: [], fresh: true, checktime: 200 };

const h = vi.hoisted(() => ({
  record: { checktime: 0, list: [] } as TBatchUpdateRecordObject,
  handlers: {} as Record<string, (msg: unknown) => void>,
  getBatchUpdateRecordLite: vi.fn(),
  fetchCheckUpdateStatus: vi.fn(() => Promise.resolve()),
  sendUpdatePageOpened: vi.fn(() => Promise.resolve()),
  requestCheckScriptUpdate: vi.fn(
    (): Promise<TCheckScriptUpdateResult> => Promise.resolve({ ok: true, targetSites: [], fresh: true, checktime: 200 })
  ),
  requestBatchUpdateListAction: vi.fn((): Promise<TBatchUpdateResult | undefined> => Promise.resolve(undefined)),
  requestOpenUpdatePageByUUID: vi.fn((): Promise<TOpenUpdatePageResult> => Promise.resolve("opened")),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  openInCurrentTab: vi.fn(() => Promise.resolve()),
}));

h.getBatchUpdateRecordLite.mockImplementation((i: number) =>
  Promise.resolve({ chunk: i === 0 ? JSON.stringify(h.record) : "", ended: true })
);

vi.mock("@App/pages/store/features/script", () => ({
  scriptClient: {
    getBatchUpdateRecordLite: h.getBatchUpdateRecordLite,
    fetchCheckUpdateStatus: h.fetchCheckUpdateStatus,
    sendUpdatePageOpened: h.sendUpdatePageOpened,
  },
  requestCheckScriptUpdate: h.requestCheckScriptUpdate,
  requestBatchUpdateListAction: h.requestBatchUpdateListAction,
  requestOpenUpdatePageByUUID: h.requestOpenUpdatePageByUUID,
}));

vi.mock("@App/pages/store/global", () => ({
  subscribeMessage: (name: string, cb: (msg: unknown) => void) => {
    h.handlers[name] = cb;
    return () => delete h.handlers[name];
  },
}));

vi.mock("@App/pages/components/ui/toast", () => ({
  notify: {
    success: h.toastSuccess,
    error: h.toastError,
    info: h.toastInfo,
    warning: h.toastWarning,
    loading: vi.fn(),
    promise: vi.fn(),
    undo: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("@App/pkg/utils/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof Utils>()),
  openInCurrentTab: h.openInCurrentTab,
}));

import { useBatchUpdate } from "./hooks";

function mkRecord(uuid: string, newVersion = "1.1.0", sites: string[] = []): TBatchUpdateRecord {
  return {
    uuid,
    checkUpdate: true,
    oldCode: "",
    newCode: "",
    codeSimilarity: 0.9,
    newMeta: { version: [newVersion], connect: [] },
    script: {
      uuid,
      name: "脚本",
      status: 1,
      metadata: { version: ["1.0.0"], connect: [] },
      downloadUrl: "https://example.com/s.user.js",
    },
    sites,
    withNewConnect: false,
  } as unknown as TBatchUpdateRecord;
}

/** 发起一次检查：emit 检查中状态 → 设置新记录 → emit 完成状态 */
async function runCheck(
  records: TBatchUpdateRecord[],
  summary: TBatchUpdateCheckSummary = { total: records.length, failures: [] }
) {
  act(() => h.handlers.onScriptUpdateCheck({ status: 1 }));
  h.record = { checktime: 200, list: records, summary };
  await act(async () => {
    h.handlers.onScriptUpdateCheck({ status: 0, checktime: 200 });
  });
}

const networkFailure: TCheckUpdateFailure = { kind: "network", message: "Failed to fetch" };

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  h.record = { checktime: 0, list: [] };
  h.handlers = {};
  vi.clearAllMocks();
});

describe("批量更新 Hook useBatchUpdate 检查完成反馈", () => {
  it("用户主动检查后有更新时弹出包含数量的 toast", async () => {
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    act(() => result.current.onCheckNow());
    expect(h.requestCheckScriptUpdate).toHaveBeenCalledWith({ checkType: "user" });

    await runCheck([mkRecord("a")]);

    expect(h.toastSuccess).toHaveBeenCalledTimes(1);
    expect(h.toastSuccess.mock.calls[0][0]).toContain("1");
    expect(h.toastSuccess.mock.calls[0][0]).toBe(t("install:updatepage.toast_found", { count: 1 }));
  });

  it("用户主动检查后无更新时弹出「均为最新」toast", async () => {
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    act(() => result.current.onCheckNow());
    await runCheck([], { total: 3, failures: [] });

    expect(h.toastSuccess).toHaveBeenCalledTimes(1);
    expect(h.toastSuccess.mock.calls[0][0]).toBe(t("install:updatepage.toast_uptodate"));
  });

  it("没有可检查的脚本时提示没有检查任何脚本，而不是「均为最新」", async () => {
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    act(() => result.current.onCheckNow());
    await runCheck([], { total: 0, failures: [] });

    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastInfo).toHaveBeenCalledWith(t("install:updatepage.empty_none_title"));
  });

  it("检查全部失败时提示失败数量，而不是「均为最新」", async () => {
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    act(() => result.current.onCheckNow());
    await runCheck([], { total: 2, failures: [networkFailure, networkFailure] });

    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledWith(t("install:updatepage.check_failed_count", { count: 2 }));
    expect(result.current.checkSummary).toEqual({ total: 2, failures: [networkFailure, networkFailure] });
  });

  it("检查中途出错、没有产生新结果时不声称均为最新", async () => {
    h.record = { checktime: 100, list: [], summary: { total: 3, failures: [] } };
    let reply!: (res: TCheckScriptUpdateResult) => void;
    h.requestCheckScriptUpdate.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    // 后台先广播「检查结束」，之后回执才到：记录仍是上一次的
    act(() => result.current.onCheckNow());
    await act(async () => h.handlers.onScriptUpdateCheck({ status: 0, checktime: 100 }));
    await act(async () => reply({ ok: false, err: "boom" }));

    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledWith(t("install:updatepage.check_failed"));
  });

  it("后台没有检查记录时汇总为空，不当作已检查", async () => {
    h.getBatchUpdateRecordLite.mockResolvedValueOnce({ chunk: "", ended: true });
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    expect(result.current.checkSummary).toBeNull();
  });

  it("非用户发起的后台检查完成时不弹 toast", async () => {
    renderHook(() => useBatchUpdate());
    await act(async () => {});

    await runCheck([mkRecord("a")]);
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });
});

describe("批量更新 Hook useBatchUpdate 站点优先级(?site=)", () => {
  it("URL 带 site 时把命中该站点的更新排到列表最前", async () => {
    window.history.replaceState({}, "", "/?site=example.com");

    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    await runCheck([
      mkRecord("a", "1.1.0", ["other.com"]),
      mkRecord("b", "1.1.0", ["example.com"]),
      mkRecord("c", "1.1.0", []),
    ]);

    await waitFor(() => expect(result.current.updates).toHaveLength(3));
    expect(result.current.updates.map((u) => u.uuid)).toEqual(["b", "a", "c"]);
    expect(result.current.updates.find((u) => u.uuid === "b")?.siteMatch).toBe(true);
    expect(result.current.updates.find((u) => u.uuid === "a")?.siteMatch).toBe(false);

    window.history.replaceState({}, "", "/");
  });

  it("URL 无 site 时保持记录原有顺序且均不标记 siteMatch", async () => {
    window.history.replaceState({}, "", "/");

    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    await runCheck([mkRecord("a", "1.1.0", ["x.com"]), mkRecord("b", "1.1.0", ["y.com"])]);

    await waitFor(() => expect(result.current.updates).toHaveLength(2));
    expect(result.current.updates.map((u) => u.uuid)).toEqual(["a", "b"]);
    expect(result.current.updates.every((u) => u.siteMatch === false)).toBe(true);
    expect(result.current.site).toBe("");
  });

  it("把 site 交给视图，组头切换只增删本组的选择", async () => {
    window.history.replaceState({}, "", "/?site=example.com");

    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});
    await runCheck([
      mkRecord("a", "1.1.0", ["example.com"]),
      mkRecord("b", "1.1.0", ["example.com"]),
      mkRecord("c", "1.1.0", ["other.com"]),
    ]);
    await waitFor(() => expect(result.current.updates).toHaveLength(3));
    expect(result.current.site).toBe("example.com");

    act(() => result.current.onToggle("c"));
    act(() => result.current.onToggleGroup(["a", "b"]));
    expect([...result.current.selected].sort()).toEqual(["a", "b", "c"]);

    act(() => result.current.onToggleGroup(["a", "b"]));
    expect([...result.current.selected]).toEqual(["c"]);

    window.history.replaceState({}, "", "/");
  });
});

/** 渲染 hook 并灌入一批待更新记录 */
async function setup(records: TBatchUpdateRecord[]) {
  const view = renderHook(() => useBatchUpdate());
  await act(async () => {});
  await runCheck(records);
  await waitFor(() => expect(view.result.current.updates).toHaveLength(records.length));
  return view;
}

const okItem = (uuid: string): TBatchUpdateResult => ({ ok: true, items: [{ uuid, success: true }] });

describe("批量更新 Hook useBatchUpdate 行级状态", () => {
  it("点击行内更新后该行立刻进入 working，不等服务端返回", async () => {
    let resolveAction!: (value: unknown) => void;
    h.requestBatchUpdateListAction.mockImplementationOnce(
      () => new Promise((resolve) => (resolveAction = resolve as (value: unknown) => void))
    );
    const { result } = await setup([mkRecord("a")]);

    act(() => result.current.onUpdate(result.current.updates[0]));

    expect(result.current.rowStates.a).toEqual({ phase: "working" });
    expect(result.current.batchProgress).toBeNull();

    await act(async () => resolveAction(okItem("a")));
    expect(result.current.rowStates.a.phase).toBe("success");
  });

  it("单行更新不占用顶部批量进度条", async () => {
    h.requestBatchUpdateListAction.mockResolvedValueOnce(okItem("a"));
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onUpdate(result.current.updates[0]));

    expect(result.current.batchProgress).toBeNull();
  });

  it("服务端返回失败时该行停在 fail 并带上原因，重试可再次发起", async () => {
    h.requestBatchUpdateListAction.mockResolvedValueOnce({
      ok: true,
      items: [{ uuid: "a", success: false, error: "下载新版本失败" }],
    });
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onUpdate(result.current.updates[0]));

    expect(result.current.rowStates.a).toEqual({ phase: "fail", error: "下载新版本失败" });
    expect(result.current.updates).toHaveLength(1);

    h.requestBatchUpdateListAction.mockResolvedValueOnce(okItem("a"));
    await act(async () => result.current.onUpdate(result.current.updates[0]));

    expect(result.current.rowStates.a.phase).toBe("success");
  });

  it("更新成功的行先停留展示，再退场并从列表移除", async () => {
    h.requestBatchUpdateListAction.mockResolvedValueOnce(okItem("a"));
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);

    vi.useFakeTimers();
    try {
      await act(async () => result.current.onUpdate(result.current.updates[0]));

      expect(result.current.rowStates.a.phase).toBe("success");
      expect(result.current.updates.map((u) => u.uuid)).toEqual(["a", "b"]);

      await act(async () => vi.advanceTimersByTimeAsync(450));
      expect(result.current.rowStates.a?.phase).toBe("exiting");

      await act(async () => vi.advanceTimersByTimeAsync(220));
      expect(result.current.rowStates.a).toBeUndefined();
      expect(result.current.updates.map((u) => u.uuid)).toEqual(["b"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("批量更新 Hook useBatchUpdate 批量进度", () => {
  it("批量更新先把选中行全部置为排队，再按序推进并汇总", async () => {
    let resolveFirst!: (value: unknown) => void;
    h.requestBatchUpdateListAction
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve as (value: unknown) => void)))
      .mockResolvedValueOnce({ ok: true, items: [{ uuid: "b", success: false, error: "boom" }] });
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);

    act(() => {
      result.current.onToggle("a");
      result.current.onToggle("b");
    });
    act(() => result.current.onUpdateSelected());

    expect(result.current.rowStates.a.phase).toBe("working");
    expect(result.current.rowStates.b.phase).toBe("queued");
    expect(result.current.batchProgress).toEqual({ done: 0, total: 2, failed: 0, finished: false });

    await act(async () => resolveFirst(okItem("a")));

    await waitFor(() => expect(result.current.batchProgress?.finished).toBe(true), { timeout: 3000 });
    expect(result.current.batchProgress).toEqual({ done: 2, total: 2, failed: 1, finished: true });
    expect(h.toastWarning).toHaveBeenCalledWith(t("install:updatepage.batch_done_partial", { updated: 1, failed: 1 }));
  });

  it("批量全部成功时汇总 toast 只弹一次", async () => {
    h.requestBatchUpdateListAction.mockResolvedValueOnce(okItem("a")).mockResolvedValueOnce(okItem("b"));
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);

    act(() => result.current.onToggleAll());
    await act(async () => result.current.onUpdateSelected());

    await waitFor(() => expect(result.current.batchProgress?.finished).toBe(true), { timeout: 3000 });
    expect(h.toastSuccess).toHaveBeenCalledTimes(1);
    expect(h.toastSuccess).toHaveBeenCalledWith(t("install:updatepage.batch_done", { count: 2 }));
  });

  it("更新过程中的 refreshRecord 广播不会冲掉行状态", async () => {
    let resolveFirst!: (value: unknown) => void;
    h.requestBatchUpdateListAction.mockImplementationOnce(
      () => new Promise((resolve) => (resolveFirst = resolve as (value: unknown) => void))
    );
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);

    vi.useFakeTimers();
    try {
      act(() => result.current.onUpdate(result.current.updates[0]));

      // 服务端装完即广播刷新；此时页面仍在展示 a 的进行中状态，不能被全量刷新冲掉
      h.record = { checktime: 300, list: [mkRecord("b")] };
      await act(async () => h.handlers.onScriptUpdateCheck({ refreshRecord: true }));

      expect(result.current.rowStates.a.phase).toBe("working");
      expect(result.current.updates.map((u) => u.uuid)).toEqual(["a", "b"]);

      await act(async () => resolveFirst(okItem("a")));
      expect(result.current.rowStates.a.phase).toBe("success");

      // 行退场后才补做那次被推迟的全量刷新
      await act(async () => vi.runAllTimersAsync());
      expect(result.current.updates.map((u) => u.uuid)).toEqual(["b"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("批量更新 Hook useBatchUpdate 更新数据过期", () => {
  /** 让下一次重新检查产出指定记录，模拟服务端重新检查后的新快照 */
  function recheckYields(records: TBatchUpdateRecord[]) {
    h.requestCheckScriptUpdate.mockImplementationOnce(() => {
      h.record = { checktime: 400, list: records };
      return Promise.resolve({ ...freshResult, checktime: 400 });
    });
  }

  it("服务端回报缓存失效时自动重新检查一次并续做剩余更新", async () => {
    h.requestBatchUpdateListAction
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] })
      .mockResolvedValueOnce(okItem("a"));
    const { result } = await setup([mkRecord("a")]);
    recheckYields([mkRecord("a")]);

    await act(async () => result.current.onUpdate(result.current.updates[0]));

    await waitFor(() => expect(result.current.rowStates.a?.phase).toBe("success"));
    expect(h.requestCheckScriptUpdate).toHaveBeenCalledWith({ checkType: "user" });
    expect(h.requestBatchUpdateListAction).toHaveBeenCalledTimes(2);
    expect(result.current.recordExpired).toBe(false);
  });

  it("重新检查后已不需要更新的条目静默出队，不计为失败", async () => {
    h.requestBatchUpdateListAction.mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] });
    const { result } = await setup([mkRecord("a")]);
    recheckYields([]);

    await act(async () => result.current.onUpdate(result.current.updates[0]));

    await waitFor(() => expect(result.current.updates).toHaveLength(0));
    expect(h.requestBatchUpdateListAction).toHaveBeenCalledTimes(1);
    expect(result.current.recordExpired).toBe(false);
    expect(result.current.rowStates.a).toBeUndefined();
  });

  it("批量更新中途失效时重新检查并接着推进剩余条目", async () => {
    h.requestBatchUpdateListAction
      .mockResolvedValueOnce(okItem("a"))
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] })
      .mockResolvedValueOnce(okItem("b"));
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);
    recheckYields([mkRecord("b")]);

    act(() => result.current.onToggleAll());
    await act(async () => result.current.onUpdateSelected());

    await waitFor(() => expect(result.current.batchProgress?.finished).toBe(true), { timeout: 3000 });
    expect(result.current.batchProgress).toEqual({ done: 2, total: 2, failed: 0, finished: true });
    expect(h.toastSuccess).toHaveBeenCalledWith(t("install:updatepage.batch_done", { count: 2 }));
    expect(result.current.recordExpired).toBe(false);
  });

  it("重新检查后仍然失效才提示过期且不留下行状态", async () => {
    h.requestBatchUpdateListAction
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] })
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] });
    const { result } = await setup([mkRecord("a")]);
    recheckYields([mkRecord("a")]);

    await act(async () => result.current.onUpdate(result.current.updates[0]));

    await waitFor(() => expect(result.current.recordExpired).toBe(true));
    expect(result.current.rowStates.a).toBeUndefined();
    expect(result.current.updates).toHaveLength(1);
  });

  it("重新检查更新后清除过期提示", async () => {
    h.requestBatchUpdateListAction
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] })
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] });
    const { result } = await setup([mkRecord("a")]);
    recheckYields([mkRecord("a")]);
    await act(async () => result.current.onUpdate(result.current.updates[0]));
    await waitFor(() => expect(result.current.recordExpired).toBe(true));

    act(() => result.current.onCheckNow());

    expect(result.current.recordExpired).toBe(false);
  });
});

describe("批量更新 Hook useBatchUpdate 不再自动关闭页面", () => {
  // 旧版本的更新页会在 autoclose 秒后自行关闭，用户读不完就没了(#1715)。
  // 参数可能残留在被恢复的标签页里，因此这里断言的是「带着参数也不关」。
  it("URL 仍带 autoclose 参数时也不会自行关闭", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?autoclose=1");
    try {
      renderHook(() => useBatchUpdate());
      await act(async () => {});

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });

      expect(close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      window.history.replaceState({}, "", "/");
      close.mockRestore();
    }
  });
});

describe("批量更新 Hook useBatchUpdate 查看更新的脚本", () => {
  it("跳转到 options 脚本列表", async () => {
    const { result } = await setup([mkRecord("a")]);

    act(() => result.current.onOpenScriptList());

    expect(h.openInCurrentTab).toHaveBeenCalledWith("/src/options.html#/");
  });
});

describe("批量更新 Hook useBatchUpdate 打开更新详情", () => {
  it("打开过程中标记该行为进行中，重复点击不再重复发起", async () => {
    let resolveOpen!: (value: TOpenUpdatePageResult) => void;
    h.requestOpenUpdatePageByUUID.mockImplementationOnce(
      () => new Promise<TOpenUpdatePageResult>((resolve) => (resolveOpen = resolve))
    );
    const { result } = await setup([mkRecord("a")]);

    await act(async () => {
      void result.current.onOpen("a");
    });
    expect(result.current.opening.has("a")).toBe(true);

    await act(async () => {
      void result.current.onOpen("a");
    });
    expect(h.requestOpenUpdatePageByUUID).toHaveBeenCalledTimes(1);

    await act(async () => resolveOpen("opened"));

    expect(result.current.opening.has("a")).toBe(false);
  });

  it("打开失败时提示用户并解除进行中标记", async () => {
    h.requestOpenUpdatePageByUUID.mockResolvedValueOnce("failed");
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onOpen("a"));

    expect(h.toastError).toHaveBeenCalledWith(t("install:updatepage.open_failed"));
    expect(result.current.opening.has("a")).toBe(false);
  });

  it("请求本身报错时同样给出失败反馈而不是一直转圈", async () => {
    h.requestOpenUpdatePageByUUID.mockRejectedValueOnce(new Error("boom"));
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onOpen("a"));

    expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining(t("install:updatepage.open_failed")));
    expect(h.toastError.mock.calls[0][0]).toContain("boom");
    expect(result.current.opening.has("a")).toBe(false);
  });

  it("服务端判定可静默更新时给出成功反馈，而不是转一圈什么都没发生", async () => {
    h.requestOpenUpdatePageByUUID.mockResolvedValueOnce("silent");
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onOpen("a"));

    expect(h.toastError).not.toHaveBeenCalled();
    expect(h.toastSuccess).toHaveBeenCalledWith(t("install:updatepage.silent_updated", { version: "1.1.0" }));
    expect(result.current.rowStates.a.phase).toBe("success");
  });
});

describe("批量更新 Hook useBatchUpdate 记录加载失败", () => {
  it("取数失败时给出错误终态，而不是渲染成「所有脚本均为最新」", async () => {
    h.getBatchUpdateRecordLite.mockRejectedValueOnce(new Error("message channel closed"));

    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});

    await waitFor(() => expect(result.current.loadError).toBe("message channel closed"));
    expect(result.current.loading).toBe(false);
  });

  it("重试加载成功后清除错误态", async () => {
    h.getBatchUpdateRecordLite.mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useBatchUpdate());
    await act(async () => {});
    await waitFor(() => expect(result.current.loadError).toBe("boom"));

    h.record = { checktime: 200, list: [mkRecord("a")] };
    await act(async () => result.current.onRetryLoad());

    expect(result.current.loadError).toBeNull();
    expect(result.current.updates).toHaveLength(1);
  });
});

describe("批量更新 Hook useBatchUpdate 主动检查的空窗期", () => {
  it("点击后立刻进入检查中，不等服务端广播回来", async () => {
    let finishCheck!: (value: TCheckScriptUpdateResult) => void;
    h.requestCheckScriptUpdate.mockImplementationOnce(
      () => new Promise<TCheckScriptUpdateResult>((resolve) => (finishCheck = resolve))
    );
    const { result } = await setup([mkRecord("a")]);

    act(() => result.current.onCheckNow());

    expect(result.current.checking).toBe(true);

    await act(async () => finishCheck(freshResult));
  });

  it("服务端回报正忙时提示用户并解除本地检查中状态", async () => {
    h.requestCheckScriptUpdate.mockResolvedValueOnce({ ok: false, reason: "busy", err: "checkScriptUpdate is busy" });
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onCheckNow());

    await waitFor(() => expect(h.toastWarning).toHaveBeenCalledWith(t("install:updatepage.check_busy")));
    expect(result.current.checking).toBe(false);
  });

  it("检查请求本身报错时给出失败反馈，并解除本地检查中状态", async () => {
    h.requestCheckScriptUpdate.mockRejectedValueOnce(new Error("channel closed"));
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onCheckNow());

    await waitFor(() =>
      expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining(t("install:updatepage.check_failed")))
    );
    expect(h.toastError.mock.calls[0][0]).toContain("channel closed");
    expect(result.current.checking).toBe(false);
  });

  it("结果够新被跳过时告知用户，且不再在下次后台检查完成时冒出用户没点过的 toast", async () => {
    h.requestCheckScriptUpdate.mockResolvedValueOnce({ ...freshResult, fresh: false });
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onCheckNow());

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith(t("install:updatepage.check_skipped")));
    expect(result.current.checking).toBe(false);

    h.toastSuccess.mockClear();
    await runCheck([mkRecord("a")]);
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });
});

describe("批量更新 Hook useBatchUpdate 忽略更新", () => {
  it("忽略时行内先进入进行中，服务端确认后落到已忽略", async () => {
    let resolveIgnore!: (value: TBatchUpdateResult) => void;
    h.requestBatchUpdateListAction.mockImplementationOnce(
      () => new Promise<TBatchUpdateResult>((resolve) => (resolveIgnore = resolve))
    );
    const { result } = await setup([mkRecord("a")]);

    act(() => result.current.onIgnore(result.current.updates[0]));

    expect(result.current.rowStates.a).toEqual({ phase: "working", kind: "ignore" });

    await act(async () => resolveIgnore(okItem("a")));

    // 退场与摘除的时序由更新路径的用例覆盖，这里只认「忽略走的是同一套阶段」
    expect(result.current.rowStates.a).toEqual({ phase: "success", kind: "ignore" });
  });

  it("忽略失败时行停在失败态并保留重试入口，而不是无声无息", async () => {
    h.requestBatchUpdateListAction.mockResolvedValueOnce({
      ok: true,
      items: [{ uuid: "a", success: false, error: "script not found" }],
    });
    const { result } = await setup([mkRecord("a")]);

    await act(async () => result.current.onIgnore(result.current.updates[0]));

    expect(result.current.rowStates.a).toEqual({ phase: "fail", kind: "ignore", error: "script not found" });
    expect(result.current.updates).toHaveLength(1);
  });
});

describe("批量更新 Hook useBatchUpdate 批量互斥与中断", () => {
  it("批量进行中不接受第二次批量，避免两条进度互相覆盖", async () => {
    let resolveFirst!: (value: TBatchUpdateResult) => void;
    h.requestBatchUpdateListAction.mockImplementationOnce(
      () => new Promise<TBatchUpdateResult>((resolve) => (resolveFirst = resolve))
    );
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);

    act(() => result.current.onToggle("a"));
    act(() => result.current.onUpdateSelected());
    expect(result.current.batchBusy).toBe(true);

    act(() => result.current.onToggle("b"));
    act(() => result.current.onUpdateSelected());

    expect(h.requestBatchUpdateListAction).toHaveBeenCalledTimes(1);
    expect(result.current.batchProgress).toEqual({ done: 0, total: 1, failed: 0, finished: false });

    await act(async () => resolveFirst(okItem("a")));
    await waitFor(() => expect(result.current.batchBusy).toBe(false), { timeout: 3000 });
  });

  it("重新检查后仍然失效而中断时保留已完成的条数，不把汇总抹掉", async () => {
    h.requestBatchUpdateListAction
      .mockResolvedValueOnce(okItem("a"))
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] })
      .mockResolvedValueOnce({ ok: false, reason: "record_expired", items: [] });
    const { result } = await setup([mkRecord("a"), mkRecord("b")]);

    act(() => result.current.onToggleAll());
    await act(async () => result.current.onUpdateSelected());

    await waitFor(() => expect(result.current.recordExpired).toBe(true));
    expect(result.current.batchProgress).toEqual({ done: 1, total: 2, failed: 0, finished: true, interrupted: true });
    expect(result.current.rowStates.b).toBeUndefined();
  });
});
