import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { renderWithRouterTooltip } from "@Tests/renderWithTooltip";
import { requestDeleteScripts, requestFilterResult, scriptClient } from "@App/pages/store/features/script";
import type { ScriptLoading } from "@App/pages/store/features/script";
import { SCRIPT_RUN_STATUS_COMPLETE, SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";

// useSystemConfig("trash_enabled") 读的是这个 store；默认给回收站「开启」，
// 与关闭态相关的用例（见下方「回收站关闭」describe）再各自切到 false。
const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@App/pages/store/global", async () => {
  const { createGlobalStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createGlobalStoreMock({
    systemConfig: {
      get,
      getLanguage: vi.fn().mockResolvedValue("zh-CN"),
      set: vi.fn(),
    },
  });
});

// 列表数据 Hook 涉及 OPFS/favicon/后台消息等副作用，测试中整体打桩。
// 注意：返回值须为稳定引用，否则过滤 useEffect 依赖每次渲染都变化会触发无限重渲染。
const { mockScriptData, getScriptValue } = vi.hoisted(() => ({
  mockScriptData: {
    scriptList: [] as ScriptLoading[],
    setScriptList: vi.fn(),
    loadingList: false,
    scriptListError: undefined as unknown,
    reloadScriptList: vi.fn(),
  },
  getScriptValue: vi.fn(),
}));
vi.mock("./hooks", () => {
  const filters = { stats: { tagMap: {}, originMap: {} }, filterItems: [] };
  return {
    useScriptDataManagement: () => mockScriptData,
    useScriptFilters: () => filters,
    useTrashCount: () => [0, () => {}],
  };
});

// 业务请求打桩，重点观察 requestDeleteScripts 是否被调用
vi.mock("@App/pages/store/features/script", () => ({
  requestDeleteScripts: vi.fn(() => Promise.resolve()),
  requestRestoreScripts: vi.fn(() => Promise.resolve({ restored: [], conflicts: [] })),
  requestTrashScripts: vi.fn(() => Promise.resolve([])),
  requestEnableScript: vi.fn(),
  requestRunScript: vi.fn(),
  requestStopScript: vi.fn(),
  requestFilterResult: vi.fn(() => Promise.resolve([])),
  sortScript: vi.fn(),
  scriptClient: { requestCheckUpdate: vi.fn() },
  valueClient: { getScriptValue },
}));

// toast 仅做提示，打桩避免依赖全局 Toaster
vi.mock("@App/pages/components/ui/toast", () => ({
  notify: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    loading: vi.fn(),
    promise: vi.fn(),
    undo: vi.fn(),
    dismiss: vi.fn(),
  },
}));

// 用轻量替身替换重型子组件：暴露一个触发删除的按钮，调用容器传入的 handleDelete
const testScript = { uuid: "u1", name: "TestScript", metadata: {} } as unknown as ScriptLoading;
vi.mock("./ScriptTable", () => ({
  default: (props: {
    leading?: ReactNode;
    loadingList: boolean;
    scriptList: { uuid: string }[];
    handleDelete: (s: unknown) => void;
    toggleSelect: (uuid: string) => void;
    onBatchDelete: () => void;
    onBatchCheckUpdate: () => void;
    setViewMode: (mode: "table" | "card") => void;
    setSearchRequest: (req: { keyword: string; type: "auto" | "name" | "script_code" }) => void;
    setSelectedFilters: (updater: (prev: { status: unknown }) => { status: number }) => void;
    setSortState: (updater: (prev: { key: unknown; order: "asc" | "desc" }) => { key: "name"; order: "asc" }) => void;
  }) => (
    <>
      {props.leading}
      <output data-testid="table-state">
        {props.loadingList ? "loading" : props.scriptList.map((s) => s.uuid).join(",") || "empty"}
      </output>
      <button onClick={() => props.handleDelete(testScript)}>{"trigger-delete"}</button>
      <button onClick={() => props.toggleSelect("u1")}>{"trigger-select"}</button>
      <button onClick={() => props.onBatchDelete()}>{"trigger-batch-delete"}</button>
      <button onClick={() => ["u1", "u2", "u3"].forEach((uuid) => props.toggleSelect(uuid))}>
        {"trigger-select-3"}
      </button>
      <button onClick={() => props.onBatchCheckUpdate()}>{"trigger-batch-check-update"}</button>
      <button onClick={() => props.setSearchRequest({ keyword: "helper", type: "name" })}>{"trigger-search"}</button>
      <button onClick={() => props.setSelectedFilters((prev) => ({ ...prev, status: 1 }))}>{"trigger-filter"}</button>
      <button onClick={() => props.setSortState(() => ({ key: "name", order: "asc" }))}>{"trigger-sort"}</button>
    </>
  ),
}));
vi.mock("./ScriptListMobile", () => ({ default: () => null }));
vi.mock("@App/pages/components/use-is-mobile", () => ({ useIsMobile: () => false }));

import ScriptList from "./index";
import { invalidateUserConfig, preloadUserConfig } from "./preload";
import { DEFAULT_SCRIPT_LIST_PREFERENCES, SCRIPT_LIST_PREFERENCES_KEY } from "./preferences";
import { notify } from "@App/pages/components/ui/toast";

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  mockScriptData.scriptList = [];
  mockScriptData.setScriptList = vi.fn();
  mockScriptData.loadingList = false;
  mockScriptData.scriptListError = undefined;
  mockScriptData.reloadScriptList.mockClear();
  getScriptValue.mockReset();
  getScriptValue.mockResolvedValue({});
  localStorage.removeItem(SCRIPT_LIST_PREFERENCES_KEY);
  vi.clearAllMocks();
  get.mockImplementation((key: string) => Promise.resolve(key === "trash_enabled" ? true : 30));
});

afterEach(() => {
  cleanup();
  invalidateUserConfig();
});

describe("带着上次的搜索词打开列表", () => {
  type Hits = Awaited<ReturnType<typeof requestFilterResult>>;
  const scripts = ["u1", "u2"].map((uuid) => ({ uuid, name: uuid, metadata: {}, sort: 0 }) as unknown as ScriptLoading);
  const hit = (uuid: string) => ({ uuid, code: true, name: true, auto: true });
  const persistKeyword = (keyword: string) =>
    localStorage.setItem(
      SCRIPT_LIST_PREFERENCES_KEY,
      JSON.stringify({ ...DEFAULT_SCRIPT_LIST_PREFERENCES, searchRequest: { keyword, type: "auto" } })
    );
  const state = () => screen.getByTestId("table-state").textContent;

  it("搜索结果晚于脚本列表返回时，先显示加载中，再列出命中的脚本", async () => {
    persistKeyword("夜间模式");
    let respond!: (result: Hits) => void;
    vi.mocked(requestFilterResult).mockReturnValue(new Promise((resolve) => (respond = resolve)));
    mockScriptData.loadingList = true;
    const { rerender } = render(<ScriptList />, { wrapper: MemoryRouter });

    mockScriptData.loadingList = false;
    mockScriptData.scriptList = scripts;
    await act(async () => rerender(<ScriptList />));
    expect(state()).toBe("loading");

    await act(async () => respond([hit("u2")]));
    expect(state()).toBe("u2");
  });

  it("前一个关键词的结果迟到时，不混入当前关键词的结果", async () => {
    persistKeyword("旧词");
    mockScriptData.scriptList = scripts;
    let respondOld!: (result: Hits) => void;
    vi.mocked(requestFilterResult).mockImplementation(({ value }) =>
      value === "旧词" ? new Promise((resolve) => (respondOld = resolve)) : Promise.resolve([hit("u2")])
    );
    const { rerender } = render(<ScriptList />, { wrapper: MemoryRouter });
    await act(async () => fireEvent.click(screen.getByText("trigger-search")));
    expect(state()).toBe("u2");

    await act(async () => respondOld([hit("u1")]));
    // 列表数据刷新会按同一关键词重新过滤一次
    mockScriptData.scriptList = [...scripts];
    await act(async () => rerender(<ScriptList />));
    expect(state()).toBe("u2");
  });

  it("搜索请求失败时说明失败并显示全部脚本，而不是说没有匹配", async () => {
    persistKeyword("失败词");
    mockScriptData.scriptList = scripts;
    vi.mocked(requestFilterResult).mockRejectedValue(new Error("offline"));
    render(<ScriptList />, { wrapper: MemoryRouter });
    await act(async () => {});

    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining("offline"));
    expect(state()).toBe("u1,u2");
  });
});

// 二次确认已下沉到行内/批量栏的 Popconfirm（见 components.test / BatchActionsBar.test），
// 此处只校验容器层：handleDelete / onBatchDelete 触发后按 uuid 调用删除接口。
describe("脚本列表删除接口调用", () => {
  it("handleDelete 触发后按 uuid 调用删除接口", async () => {
    render(<ScriptList />, { wrapper: MemoryRouter });
    expect(requestDeleteScripts).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("trigger-delete"));

    expect(requestDeleteScripts).toHaveBeenCalledWith(["u1"]);
  });

  it("批量删除按选中的 uuid 调用删除接口", async () => {
    mockScriptData.scriptList = [testScript];
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-select")); // 选中 1 项
    fireEvent.click(screen.getByText("trigger-batch-delete"));

    expect(requestDeleteScripts).toHaveBeenCalledWith(["u1"]);
  });

  it("删除成功后移出选择，下一次批量删除不再带上已删除的脚本", async () => {
    mockScriptData.scriptList = [testScript, { ...testScript, uuid: "u2" }];
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-select"));
    await act(async () => fireEvent.click(screen.getByText("trigger-batch-delete")));
    vi.mocked(requestDeleteScripts).mockClear();

    fireEvent.click(screen.getByText("trigger-batch-delete"));
    expect(requestDeleteScripts).not.toHaveBeenCalled();
  });

  it("删除失败时保留选择，可直接重试", async () => {
    mockScriptData.scriptList = [testScript];
    vi.mocked(requestDeleteScripts).mockRejectedValueOnce(new Error("boom"));
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-select"));
    await act(async () => fireEvent.click(screen.getByText("trigger-batch-delete")));
    fireEvent.click(screen.getByText("trigger-batch-delete"));
    expect(requestDeleteScripts).toHaveBeenCalledTimes(2);
  });

  it("选中的脚本在别处被删除后，批量操作不再作用于它", () => {
    mockScriptData.scriptList = [testScript];
    const view = render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-select"));
    mockScriptData.scriptList = [];
    view.rerender(<ScriptList />);
    fireEvent.click(screen.getByText("trigger-batch-delete"));
    expect(requestDeleteScripts).not.toHaveBeenCalled();
  });

  it("未选中任何脚本时批量删除不调用删除接口", () => {
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-batch-delete"));
    expect(requestDeleteScripts).not.toHaveBeenCalled();
  });
});

describe("批量检查更新的反馈", () => {
  const checkUpdate = vi.mocked(scriptClient.requestCheckUpdate);
  const withUrl = (uuid: string) => ({
    uuid,
    name: `脚本${uuid}`,
    metadata: {},
    sort: 0,
    checkUpdateUrl: `https://e.com/${uuid}.meta.js`,
  });
  const selectAndCheck = () => {
    renderWithRouterTooltip(<ScriptList />);
    fireEvent.click(screen.getByText("trigger-select-3"));
    fireEvent.click(screen.getByText("trigger-batch-check-update"));
  };
  // 进度 toast 的副标题是 React 节点（文字 + 进度条），渲染出来看文字
  const lastLoadingText = () => {
    const opts = vi.mocked(notify.loading).mock.calls.at(-1)?.[1];
    return render(<>{opts?.description}</>).container.textContent;
  };
  const notFound = { status: "failed", reason: { kind: "http", status: 404, message: "fetch script info failed" } };

  beforeEach(() => {
    mockScriptData.scriptList = [
      withUrl("u1"),
      withUrl("u2"),
      { uuid: "u3", name: "u3", metadata: {}, sort: 0 },
    ] as unknown as ScriptLoading[];
    vi.mocked(notify.loading).mockReturnValue("toast-1");
  });

  it("只检查有更新地址的脚本，进度随每个结果推进，结束后报告发现的新版本数", async () => {
    checkUpdate.mockImplementation((uuid) => Promise.resolve({ status: uuid === "u1" ? "found" : "latest" }) as never);
    selectAndCheck();

    expect(checkUpdate.mock.calls.map(([uuid]) => uuid)).toEqual(["u1", "u2"]);
    expect(notify.loading).toHaveBeenCalledWith(t("script:batch_check_update_checking", { count: 2 }), {
      description: expect.anything(),
    });
    await waitFor(() =>
      expect(notify.success).toHaveBeenCalledWith(t("script:batch_check_update_found", { count: 1 }), { id: "toast-1" })
    );
    expect(lastLoadingText()).toBe(`2 / 2 · ${t("script:update_check.progress_found", { count: 1 })}`);
  });

  it("全部已是最新时报告检查了多少个脚本", async () => {
    checkUpdate.mockResolvedValue({ status: "latest" } as never);
    selectAndCheck();

    await waitFor(() =>
      expect(notify.success).toHaveBeenCalledWith(t("script:batch_check_update_latest", { count: 2 }), {
        id: "toast-1",
      })
    );
  });

  it("部分失败时只给一条汇总提示，同时报出新版本数，并可打开按原因分组的详情", async () => {
    checkUpdate.mockImplementation((uuid) => Promise.resolve(uuid === "u1" ? notFound : { status: "found" }) as never);
    selectAndCheck();

    await waitFor(() =>
      expect(notify.error).toHaveBeenCalledWith(t("script:update_check.done_failed_found", { failed: 1, found: 1 }), {
        id: "toast-1",
        description: t("script:update_check.failed_marked"),
        action: { label: t("script:update_check.view_details"), onClick: expect.any(Function) },
      })
    );
    expect(notify.success).not.toHaveBeenCalled();

    const action = vi.mocked(notify.error).mock.calls[0][1]?.action;
    act(() => action?.onClick());

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(t("script:update_check.reason.http_404.title"));
    expect(dialog).toHaveTextContent("脚本u1");
    expect(dialog).toHaveTextContent(t("script:update_check.details_summary", { total: 2, found: 1, latest: 0 }));
  });

  it("检查进行中再次点击不会重复发起检查", () => {
    checkUpdate.mockReturnValue(new Promise(() => {}) as never);
    selectAndCheck();
    fireEvent.click(screen.getByText("trigger-batch-check-update"));

    expect(checkUpdate).toHaveBeenCalledTimes(2);
  });

  it("选中的脚本都没有更新地址时直接说明，不发起检查", () => {
    mockScriptData.scriptList = [{ uuid: "u3", name: "u3", metadata: {}, sort: 0 }] as unknown as ScriptLoading[];
    selectAndCheck();

    expect(checkUpdate).not.toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalledWith(t("script:batch_check_update_none"));
  });
});

describe("脚本列表加载失败", () => {
  it("显示错误详情并允许重试", () => {
    mockScriptData.scriptListError = new Error("list failed");

    render(<ScriptList />, { wrapper: MemoryRouter });

    expect(screen.getByText("list failed")).toBeInTheDocument();
    expect(screen.queryByText("trigger-delete")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: t("editor:retry") }));

    expect(mockScriptData.reloadScriptList).toHaveBeenCalledTimes(1);
  });
});

// 回收站关闭时 requestDeleteScripts 已彻底销毁脚本（服务端不再保留可还原记录），
// 若还沿用「已移入回收站」文案 + 撤销按钮，用户点了撤销只会静默失败。
describe("回收站关闭时的删除提示", () => {
  it("删除后只提示删除成功，不出现撤销按钮", async () => {
    get.mockImplementation((key: string) => Promise.resolve(key === "trash_enabled" ? false : 30));
    // deleteScripts 在请求删除前从活跃列表里查名字做 toast 副标题，得先把它塞进去
    mockScriptData.scriptList = [
      {
        uuid: "u1",
        name: "TestScript",
        namespace: "",
        metadata: {},
        type: SCRIPT_TYPE_NORMAL,
        status: SCRIPT_STATUS_ENABLE,
        sort: 0,
        runStatus: SCRIPT_RUN_STATUS_COMPLETE,
        createtime: 0,
        checktime: 0,
      },
    ];
    render(<ScriptList />, { wrapper: MemoryRouter });
    // 「回收站」tab 在配置解析完成前默认显示（trashEnabled ?? true），消失即代表 false 已落地，
    // 否则删除会命中解析完成前的默认值，把这个用例测成假阳性
    await waitFor(() => expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument());

    fireEvent.click(screen.getByText("trigger-delete"));

    await waitFor(() => expect(notify.success).toHaveBeenCalled());
    expect(notify.success).toHaveBeenCalledWith(t("delete_success"), { description: "TestScript" });
    expect(notify.success).not.toHaveBeenCalledWith(t("script:trash_moved_single"), expect.anything());
    const call = vi.mocked(notify.success).mock.calls[0];
    expect(call[1]).not.toHaveProperty("action");
  });
});

// 配置未加载完成时（useSystemConfig 返回 undefined）无法确认回收站状态，
// 不能默认当作开启而弹出可能必然失败的撤销按钮（#1621）。
describe("回收站配置未加载完成时的删除提示", () => {
  it("只提示删除成功，不出现撤销按钮", async () => {
    get.mockImplementation((key: string) => (key === "trash_enabled" ? new Promise(() => {}) : Promise.resolve(30)));
    mockScriptData.scriptList = [
      {
        uuid: "u1",
        name: "TestScript",
        namespace: "",
        metadata: {},
        type: SCRIPT_TYPE_NORMAL,
        status: SCRIPT_STATUS_ENABLE,
        sort: 0,
        runStatus: SCRIPT_RUN_STATUS_COMPLETE,
        createtime: 0,
        checktime: 0,
      },
    ];
    render(<ScriptList />, { wrapper: MemoryRouter });

    fireEvent.click(screen.getByText("trigger-delete"));

    await waitFor(() => expect(notify.success).toHaveBeenCalled());
    expect(notify.success).toHaveBeenCalledWith(t("delete_success"), { description: "TestScript" });
    expect(notify.success).not.toHaveBeenCalledWith(t("script:trash_moved_single"), expect.anything());
  });
});

describe("脚本列表用户配置弹窗", () => {
  it("行内预加载后深链打开应复用同一份脚本值", async () => {
    mockScriptData.scriptList = [
      {
        uuid: "u1",
        name: "TestScript",
        namespace: "",
        metadata: {},
        config: { 基本设置: { apiUrl: { title: "API 地址", description: "", type: "text", index: 0 } } },
        type: SCRIPT_TYPE_NORMAL,
        status: SCRIPT_STATUS_ENABLE,
        sort: 0,
        runStatus: SCRIPT_RUN_STATUS_COMPLETE,
        createtime: 0,
        checktime: 0,
      },
    ];
    await preloadUserConfig(mockScriptData.scriptList[0]);

    render(
      <MemoryRouter initialEntries={["/?userConfig=u1"]}>
        <ScriptList />
      </MemoryRouter>
    );

    expect(await screen.findByText("TestScript")).toBeInTheDocument();
    expect(getScriptValue).toHaveBeenCalledOnce();
  });

  it("从 userConfig 深链打开后点击取消，不应因旧 URL 状态再次弹出", async () => {
    mockScriptData.scriptList = [
      {
        uuid: "u1",
        name: "TestScript",
        namespace: "",
        metadata: {},
        config: {
          基本设置: {
            apiUrl: { title: "API 地址", description: "", type: "text", index: 0 },
          },
        },
        type: SCRIPT_TYPE_NORMAL,
        status: SCRIPT_STATUS_ENABLE,
        sort: 0,
        runStatus: SCRIPT_RUN_STATUS_COMPLETE,
        createtime: 0,
        checktime: 0,
      },
    ];

    render(
      <MemoryRouter initialEntries={["/?userConfig=u1"]}>
        <ScriptList />
      </MemoryRouter>
    );

    expect(await screen.findByText("TestScript")).toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByText(t("editor:cancel"), { selector: "button" })));

    expect(screen.queryByText("TestScript")).toBeNull();
  });
});

describe("脚本列表偏好持久化", () => {
  it("更改搜索、筛选与排序后写入 localStorage，且不再写入视图模式", () => {
    render(<ScriptList />, { wrapper: MemoryRouter });

    fireEvent.click(screen.getByText("trigger-search"));
    fireEvent.click(screen.getByText("trigger-filter"));
    fireEvent.click(screen.getByText("trigger-sort"));

    expect(JSON.parse(localStorage.getItem(SCRIPT_LIST_PREFERENCES_KEY) || "{}")).toEqual({
      selectedFilters: { status: 1, type: null, tags: null, source: null },
      searchRequest: { keyword: "helper", type: "name" },
      sortState: { key: "name", order: "asc" },
    });
  });
});
