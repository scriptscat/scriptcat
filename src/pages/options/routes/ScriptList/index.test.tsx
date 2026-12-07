import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { requestDeleteScripts, scriptClient } from "@App/pages/store/features/script";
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
  scriptClient: { requestCheckUpdate: vi.fn(), openBatchUpdatePage: vi.fn(), checkScriptUpdate: vi.fn() },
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
const testScript = { uuid: "u1", name: "TestScript", metadata: {} };
vi.mock("./ScriptTable", () => ({
  default: (props: {
    leading?: ReactNode;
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
import { SCRIPT_LIST_PREFERENCES_KEY } from "./preferences";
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
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-select")); // 选中 1 项
    fireEvent.click(screen.getByText("trigger-batch-delete"));

    expect(requestDeleteScripts).toHaveBeenCalledWith(["u1"]);
  });

  it("未选中任何脚本时批量删除不调用删除接口", () => {
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-batch-delete"));
    expect(requestDeleteScripts).not.toHaveBeenCalled();
  });
});

describe("批量检查更新", () => {
  const checkUpdate = vi.mocked(scriptClient.requestCheckUpdate);
  const openBatchUpdatePage = vi.mocked(scriptClient.openBatchUpdatePage);
  const checkScriptUpdate = vi.mocked(scriptClient.checkScriptUpdate);
  const withUrl = (uuid: string) => ({
    uuid,
    name: uuid,
    metadata: {},
    sort: 0,
    checkUpdateUrl: `https://e.com/${uuid}.js`,
  });
  const selectAndCheck = () => {
    render(<ScriptList />, { wrapper: MemoryRouter });
    fireEvent.click(screen.getByText("trigger-select-3"));
    fireEvent.click(screen.getByText("trigger-batch-check-update"));
  };

  beforeEach(() => {
    mockScriptData.scriptList = [
      withUrl("u1"),
      withUrl("u2"),
      { uuid: "u3", name: "u3", metadata: {}, sort: 0 },
    ] as unknown as ScriptLoading[];
    openBatchUpdatePage.mockResolvedValue(true);
    checkScriptUpdate.mockResolvedValue({ ok: true, targetSites: [], fresh: true, checktime: 1 });
  });

  // #1878：逐个检查时每个有新版本的脚本都会各开一个安装页
  it("只打开一个批量更新页并限定为有更新地址的选中脚本，随后强制重新检查，不再逐个打开安装页", async () => {
    selectAndCheck();

    await waitFor(() => expect(checkScriptUpdate).toHaveBeenCalledWith({ checkType: "user" }));
    expect(openBatchUpdatePage).toHaveBeenCalledTimes(1);
    expect(openBatchUpdatePage).toHaveBeenCalledWith({ q: "", dontCheckNow: true, uuids: ["u1", "u2"] });
    expect(checkUpdate).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("检查失败时提示失败，而不是让用户对着没有变化的更新页", async () => {
    checkScriptUpdate.mockResolvedValue({ ok: false, err: "network" });
    selectAndCheck();

    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(t("install:updatepage.check_failed")));
  });

  it("已有检查在进行时不算失败：那次检查完成后更新页会自行刷新", async () => {
    checkScriptUpdate.mockResolvedValue({ ok: false, reason: "busy", err: "busy" });
    selectAndCheck();

    await waitFor(() => expect(checkScriptUpdate).toHaveBeenCalled());
    await act(async () => {});
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("更新页没能打开时提示失败且不发起检查", async () => {
    openBatchUpdatePage.mockRejectedValue(new Error("tab"));
    selectAndCheck();

    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(`${t("install:updatepage.check_failed")}: tab`));
    expect(checkScriptUpdate).not.toHaveBeenCalled();
  });

  it("选中的脚本都没有更新地址时直接说明，不打开更新页", () => {
    mockScriptData.scriptList = [{ uuid: "u3", name: "u3", metadata: {}, sort: 0 }] as unknown as ScriptLoading[];
    selectAndCheck();

    expect(openBatchUpdatePage).not.toHaveBeenCalled();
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
