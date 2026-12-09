import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, screen, fireEvent, within } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { t } from "@App/locales/locales";
import { mockMatchMedia } from "@Tests/mockMatchMedia";
import { renderWithRouter } from "@Tests/renderWithThemeRouter";
import { renderWithCheckUpdate } from "@Tests/checkUpdateHarness";
import { useIsMobile } from "@App/pages/components/use-is-mobile";
import ScriptListMobile from "./ScriptListMobile";
import ScriptList from "./index";

// ── Top-level mocks ──────────────────────────────────────────────────────────

vi.mock("@App/pages/components/use-is-mobile", () => ({
  useIsMobile: vi.fn(),
  MOBILE_BREAKPOINT: 768,
}));

// Stable references are critical: index.tsx puts `stats` and `scriptList` in
// useEffect dependency arrays. Returning new objects on each hook call would
// cause an infinite re-render loop.
const stableScriptList: never[] = [];
const stableSetScriptList = vi.fn();
const stableStats = { tagMap: {}, originMap: {}, counts: {} };
const stableFilterItems = { statusItems: [], typeItems: [], tagItems: [], sourceItems: [] };
const { mockTrashCount } = vi.hoisted(() => ({ mockTrashCount: { value: 0 } }));

// useTrashCount 的真实签名就是 useState 的形状，用 useState 打桩才能让组件自己的
// setTrashCount(0)（清空回收站的回报路径）真正触发重渲染；返回定值的话，React.memo
// 包裹的 ScriptListMobile 会把外部 rerender 全部挡掉，回落分支永远跑不到。
vi.mock("./hooks", async () => {
  const { useState } = await import("react");
  return {
    useScriptDataManagement: () => ({
      scriptList: stableScriptList,
      setScriptList: stableSetScriptList,
      loadingList: false,
    }),
    useScriptFilters: () => ({ stats: stableStats, filterItems: stableFilterItems }),
    useTrashCount: () => useState(mockTrashCount.value),
  };
});

vi.mock("@App/pages/store/features/script", () => ({
  scriptClient: { requestCheckUpdate: vi.fn() },
  fetchScriptList: vi.fn().mockResolvedValue([]),
  requestEnableScript: vi.fn().mockResolvedValue(undefined),
  requestRunScript: vi.fn().mockResolvedValue(undefined),
  requestStopScript: vi.fn().mockResolvedValue(undefined),
  requestDeleteScripts: vi.fn().mockResolvedValue(undefined),
  requestRestoreScripts: vi.fn().mockResolvedValue({ restored: [], conflicts: [] }),
  requestTrashScripts: vi.fn().mockResolvedValue([]),
  requestFilterResult: vi.fn().mockResolvedValue([]),
  sortScript: vi.fn().mockResolvedValue(undefined),
  pinToTop: vi.fn().mockResolvedValue(undefined),
}));

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@App/pages/store/global", async () => {
  const { createGlobalStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createGlobalStoreMock({
    systemConfig: {
      get,
      getLanguage: vi.fn().mockResolvedValue("zh-CN"),
      getFaviconService: vi.fn().mockResolvedValue("google"),
      set: vi.fn(),
    },
    messageQueue: { subscribe: vi.fn(() => vi.fn()), publish: vi.fn() },
    globalCache: new Map(),
    message: { send: vi.fn(), on: vi.fn() },
    systemClient: {},
  });
});

// 替换依赖 Radix Popper 的子树，避免 DOM 测试环境中反复更新状态。
// ScriptTable 替身需要透传 leading，因为桌面端的 tabs 只会在该槽位渲染。
vi.mock("./ScriptTable", () => ({
  default: ({ leading }: { leading?: ReactNode }) => (
    <div data-testid="view-toggle">{leading ?? <span data-testid="default-installed-title" />}</div>
  ),
}));
// 行列表替身透出筛选态与「清除筛选」回调，供空状态用例断言 ScriptListMobile 的接线
vi.mock("./ScriptRowsMobile", () => ({
  default: ({ filtered, onClearFilters }: { filtered: boolean; onClearFilters: () => void }) => (
    <div data-testid="script-rows-mobile" data-filtered={String(filtered)}>
      <button data-testid="rows-clear-filters" onClick={onClearFilters} />
    </div>
  ),
}));
vi.mock("./FilterBar", () => ({
  default: () => null,
}));
vi.mock("./CreateScriptMenu", () => ({
  CreateScriptMenu: () => null,
}));
vi.mock("./MobileSearchBar", () => ({
  MobileSearchBar: ({
    searchRequest,
    setSearchRequest,
  }: {
    searchRequest: { keyword: string; type: "auto" };
    setSearchRequest: (request: { keyword: string; type: "auto" }) => void;
  }) => (
    <button
      data-testid="mobile-search"
      data-keyword={searchRequest.keyword}
      onClick={() => setSearchRequest({ ...searchRequest, keyword: "回收站关键词" })}
    />
  ),
}));
// 两个桩都暴露一个「清空」按钮回报 onCountChange(0)：真实组件里彻底删除/清空只发生在组件内部，
// 外部只能通过这个回调感知归零，回落分支正是被它触发的。
vi.mock("./TrashTable", () => ({
  default: ({ leading, onCountChange }: { leading?: ReactNode; onCountChange?: (n: number) => void }) => (
    <div data-testid="trash-table">
      {leading}
      <button data-testid="purge-all" onClick={() => onCountChange?.(0)} />
    </div>
  ),
}));
vi.mock("./TrashListMobile", () => ({
  default: ({ onCountChange, keyword }: { onCountChange?: (n: number) => void; keyword?: string }) => (
    <div data-testid="trash-list-mobile" data-keyword={keyword}>
      <button data-testid="purge-all" onClick={() => onCountChange?.(0)} />
    </div>
  ),
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

const mockedUseIsMobile = vi.mocked(useIsMobile);

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  mockMatchMedia(false);
  mockedUseIsMobile.mockReturnValue(false);
  mockTrashCount.value = 0;
  get.mockImplementation((key: string) => Promise.resolve(key === "trash_enabled" ? true : 30));
});

afterEach(() => {
  cleanup();
  localStorage.removeItem("script-list-view-mode");
});

const props = {
  scriptList: [],
  loadingList: false,
  updateScripts: vi.fn(),
  handleDelete: vi.fn(),
  handleRunStop: vi.fn(),
  searchRequest: { keyword: "", type: "auto" as const },
  setSearchRequest: vi.fn(),
  scriptListSortOrderMove: vi.fn(),
  filterItems: stableFilterItems,
  selectedFilters: { status: null, type: null, tags: null, source: null },
  setSelectedFilters: vi.fn(),
  selectedUuids: new Set<string>(),
  toggleSelect: vi.fn(),
  toggleSelectAll: vi.fn(),
  clearSelection: vi.fn(),
  onBatchEnable: vi.fn(),
  onBatchDisable: vi.fn(),
  onBatchExport: vi.fn(),
  onBatchDelete: vi.fn(),
};

// ── Tests ────────────────────────────────────────────────────────────────────

describe("ScriptListMobile 移动版", () => {
  it("渲染移动搜索框,且不渲染表格/卡片视图切换", () => {
    const { getByTestId, queryByTestId } = renderWithCheckUpdate(<ScriptListMobile {...props} />);
    expect(getByTestId("mobile-search")).toBeInTheDocument();
    expect(queryByTestId("view-toggle")).toBeNull();
  });

  it("已安装与回收站应各自保留独立搜索关键字", () => {
    mockTrashCount.value = 1;
    const installedSearch = { keyword: "已安装关键词", type: "auto" as const };
    renderWithCheckUpdate(<ScriptListMobile {...props} searchRequest={installedSearch} />);

    expect(screen.getByTestId("mobile-search")).toHaveAttribute("data-keyword", "已安装关键词");
    fireEvent.click(screen.getByRole("button", { name: /回收站/ }));
    expect(screen.getByTestId("mobile-search")).toHaveAttribute("data-keyword", "");

    fireEvent.click(screen.getByTestId("mobile-search"));
    expect(screen.getByTestId("trash-list-mobile")).toHaveAttribute("data-keyword", "回收站关键词");

    fireEvent.click(screen.getByRole("button", { name: /已安装/ }));
    expect(screen.getByTestId("mobile-search")).toHaveAttribute("data-keyword", "已安装关键词");
  });
});

describe("ScriptList 移动/桌面分支", () => {
  it("移动端忽略 localStorage 的 table 偏好,不渲染表格视图切换", () => {
    mockedUseIsMobile.mockReturnValue(true);
    localStorage.setItem("script-list-view-mode", "table");
    const { getByTestId, queryByTestId } = renderWithRouter(<ScriptList />);
    expect(getByTestId("mobile-search")).toBeInTheDocument();
    expect(queryByTestId("view-toggle")).toBeNull();
  });

  it("桌面端渲染含视图切换的桌面布局", () => {
    mockedUseIsMobile.mockReturnValue(false);
    const { getByTestId, queryByTestId } = renderWithRouter(<ScriptList />);
    expect(getByTestId("view-toggle")).toBeInTheDocument();
    expect(queryByTestId("mobile-search")).toBeNull();
  });
});

describe("回收站 tab 显隐", () => {
  const disableTrash = () =>
    get.mockImplementation((key: string) => Promise.resolve(key === "trash_enabled" ? false : 30));

  it("回收站开启但数量为 0 时桌面端不显示回收站 tab", async () => {
    renderWithRouter(<ScriptList />);

    expect(await screen.findByTestId("default-installed-title")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已安装/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument();
  });

  it("回收站数量大于 0 时桌面端显示回收站 tab", async () => {
    mockTrashCount.value = 1;
    renderWithRouter(<ScriptList />);

    expect(await screen.findByRole("button", { name: /回收站/ })).toBeInTheDocument();
  });

  it("回收站关闭且已清空时桌面端不显示回收站 tab", async () => {
    disableTrash();
    renderWithRouter(<ScriptList />);

    expect(await screen.findByTestId("default-installed-title")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已安装/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument();
  });

  it("回收站关闭但仍有残留条目时继续显示回收站 tab", async () => {
    disableTrash();
    mockTrashCount.value = 1;
    renderWithRouter(<ScriptList />);

    expect(await screen.findByRole("button", { name: /回收站/ })).toBeInTheDocument();
  });

  it("回收站关闭且已清空时移动端同样不显示回收站 tab", async () => {
    disableTrash();
    mockedUseIsMobile.mockReturnValue(true);
    renderWithRouter(<ScriptList />);

    expect(await screen.findByTestId("mobile-search")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已安装/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument();
  });

  it("回收站开启但数量为 0 时移动端同样不显示回收站 tab", async () => {
    mockedUseIsMobile.mockReturnValue(true);
    renderWithRouter(<ScriptList />);

    expect(await screen.findByTestId("mobile-search")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已安装/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument();
  });
});

// 关闭态下停在回收站 tab 时清空最后一条：tab 当场消失，页面不能停在一个已不存在的 tab 上
describe("回收站 tab 消失时回落到已安装", () => {
  const disableTrash = () =>
    get.mockImplementation((key: string) => Promise.resolve(key === "trash_enabled" ? false : 30));

  it("桌面端清空回收站后 tab 消失并回落到已安装", async () => {
    disableTrash();
    mockTrashCount.value = 1;
    renderWithRouter(<ScriptList />);

    fireEvent.click(await screen.findByRole("button", { name: /回收站/ }));
    expect(screen.getByTestId("trash-table")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("purge-all"));

    expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("trash-table")).not.toBeInTheDocument();
    expect(screen.getByTestId("view-toggle")).toBeInTheDocument();
  });

  it("移动端清空回收站后 tab 消失并回落到已安装", async () => {
    disableTrash();
    mockedUseIsMobile.mockReturnValue(true);
    mockTrashCount.value = 1;
    renderWithRouter(<ScriptList />);

    fireEvent.click(await screen.findByRole("button", { name: /回收站/ }));
    expect(screen.getByTestId("trash-list-mobile")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("purge-all"));

    expect(screen.queryByRole("button", { name: /回收站/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("trash-list-mobile")).not.toBeInTheDocument();
    expect(screen.getByTestId("script-rows-mobile")).toBeInTheDocument();
  });
});

describe("ScriptListMobile 空状态接线", () => {
  it("有搜索关键字时按筛选态渲染行列表，清除筛选会清空关键字并重置全部筛选", () => {
    const setSearchRequest = vi.fn();
    const setSelectedFilters = vi.fn();
    renderWithRouter(
      <ScriptListMobile
        {...props}
        searchRequest={{ keyword: "GHSA", type: "auto" }}
        setSearchRequest={setSearchRequest}
        setSelectedFilters={setSelectedFilters}
      />
    );

    expect(screen.getByTestId("script-rows-mobile")).toHaveAttribute("data-filtered", "true");
    fireEvent.click(screen.getByTestId("rows-clear-filters"));

    expect(setSearchRequest).toHaveBeenCalledWith({ keyword: "", type: "auto" });
    expect(setSelectedFilters).toHaveBeenCalledWith({ status: null, type: null, tags: null, source: null });
  });

  it("没有搜索与筛选时行列表处于非筛选态", () => {
    renderWithCheckUpdate(<ScriptListMobile {...props} />);
    expect(screen.getByTestId("script-rows-mobile")).toHaveAttribute("data-filtered", "false");
  });
});

describe("移动端多选模式", () => {
  const oneScript = [{ uuid: "u1", name: "示例脚本" }] as never;

  it("顶栏入口进入多选：顶栏换成取消/已选数/全选，底部出现批量操作条", () => {
    renderWithCheckUpdate(<ScriptListMobile {...props} scriptList={oneScript} />);

    fireEvent.click(screen.getByRole("button", { name: t("script:multi_select") }));

    expect(screen.getByText(t("batch_selected", { count: 0 }))).toBeInTheDocument();
    expect(screen.getByLabelText(t("script:select_all"))).toBeInTheDocument();
    expect(screen.getByLabelText(t("editor:cancel"))).toBeInTheDocument();

    const bar = document.querySelector('[data-slot="mobile-batch-bar"]')!;
    expect(bar.textContent).toContain(t("enable"));
    expect(bar.textContent).toContain(t("disable"));
    expect(bar.textContent).toContain(t("export"));
    expect(bar.textContent).toContain(t("delete"));
  });

  it("回收站开启时，批量删除直接执行并退出多选，不弹确认", async () => {
    const onBatchDelete = vi.fn();
    renderWithCheckUpdate(<ScriptListMobile {...props} scriptList={oneScript} onBatchDelete={onBatchDelete} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: t("script:multi_select") }));

    const bar = document.querySelector<HTMLElement>('[data-slot="mobile-batch-bar"]')!;
    fireEvent.click(within(bar).getByText(t("delete")));

    expect(onBatchDelete).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-slot="mobile-batch-bar"]')).toBeNull();
  });

  it("回收站关闭时，批量删除先弹「此操作无法撤销」确认", async () => {
    get.mockImplementation((key: string) => Promise.resolve(key === "trash_enabled" ? false : 30));
    const onBatchDelete = vi.fn();
    renderWithCheckUpdate(<ScriptListMobile {...props} scriptList={oneScript} onBatchDelete={onBatchDelete} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: t("script:multi_select") }));

    const bar = document.querySelector<HTMLElement>('[data-slot="mobile-batch-bar"]')!;
    fireEvent.click(within(bar).getByText(t("delete")));

    expect(await screen.findByText(t("script:confirm_delete_scripts_content", { count: 0 }))).toBeInTheDocument();
    expect(onBatchDelete).not.toHaveBeenCalled();
  });

  it("退出多选恢复原搜索栏并清空选择", () => {
    const clearSelection = vi.fn();
    renderWithCheckUpdate(<ScriptListMobile {...props} scriptList={oneScript} clearSelection={clearSelection} />);

    fireEvent.click(screen.getByRole("button", { name: t("script:multi_select") }));
    fireEvent.click(screen.getByLabelText(t("editor:cancel")));

    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("mobile-search")).toBeInTheDocument();
    expect(document.querySelector('[data-slot="mobile-batch-bar"]')).toBeNull();
  });

  it("列表在多选期间被清空时退回普通视图，不留下悬空的批量操作条", () => {
    const { rerender } = renderWithCheckUpdate(<ScriptListMobile {...props} scriptList={oneScript} />);
    fireEvent.click(screen.getByRole("button", { name: t("script:multi_select") }));
    expect(document.querySelector('[data-slot="mobile-batch-bar"]')).not.toBeNull();

    rerender(<ScriptListMobile {...props} scriptList={[]} />);

    expect(document.querySelector('[data-slot="mobile-batch-bar"]')).toBeNull();
    expect(screen.getByTestId("mobile-search")).toBeInTheDocument();
  });

  it("空列表时多选入口不可用", () => {
    renderWithCheckUpdate(<ScriptListMobile {...props} />);

    expect(screen.getByRole("button", { name: t("script:multi_select") })).toBeDisabled();
  });
});
