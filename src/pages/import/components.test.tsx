import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, screen, fireEvent, within } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { renderWithTooltip } from "@Tests/renderWithTooltip";
import { DesktopView, type ImportView } from "./components";
import { MobileView } from "./mobile";
import type { ScriptImportItem, SubscribeImportItem } from "./logic";

function mkScriptItem(p: Partial<ScriptImportItem> = {}): ScriptImportItem {
  return {
    id: "u1",
    uuid: "u1",
    name: "示例脚本",
    author: "CodFrm",
    iconUrl: "",
    op: "add",
    oldVersion: "",
    newVersion: "1.2.0",
    source: { kind: "url", host: "example.com", full: "https://example.com/a.user.js" },
    valueCount: 0,
    hasResources: false,
    enabled: true,
    importable: true,
    ...p,
  };
}

function mkSubItem(p: Partial<SubscribeImportItem> = {}): SubscribeImportItem {
  return {
    id: "s1",
    url: "https://example.com/a.sub.js",
    name: "示例订阅",
    op: "add",
    importable: true,
    ...p,
  };
}

function mkView(p: Partial<ImportView> = {}): ImportView {
  return {
    phase: "ready",
    filename: "backup-20260617.zip",
    errorMessage: "",
    scripts: [],
    subscribes: [],
    selectedScripts: new Set(),
    selectedSubscribes: new Set(),
    importStatus: {},
    resourceErrors: {},
    overwriteLocal: false,
    hasConfig: false,
    configSections: [],
    selectedSections: new Set(),
    onToggleSection: () => {},
    onToggleAllSections: () => {},
    onToggleOverwrite: () => {},
    doneCount: 0,
    totalCount: 0,
    summary: { scripts: 0, subscribes: 0, values: 0 },
    failures: [],
    onToggleScript: () => {},
    onToggleAllScripts: () => {},
    onToggleSubscribe: () => {},
    onToggleAllSubscribes: () => {},
    onSetEnabled: () => {},
    onImport: () => {},
    onCancel: () => {},
    onClose: () => {},
    onRetry: () => {},
    onRetryFailed: () => {},
    onOpenScriptList: () => {},
    ...p,
  };
}

const renderDesktop = (p: Partial<ImportView>) => renderWithTooltip(<DesktopView view={mkView(p)} />);

beforeAll(() => initTestLanguage("zh-CN"));
afterEach(cleanup);

describe("导入桌面视图 脚本表格", () => {
  it("新增脚本显示「新增」徽章与单版本", () => {
    const { container } = renderDesktop({ scripts: [mkScriptItem({ op: "add", newVersion: "3.2.1" })] });
    expect(container.querySelector('[data-slot="data-panel"]')).toBeInTheDocument();
    expect(screen.getByText("示例脚本")).toBeTruthy();
    expect(screen.getByText("新增")).toBeTruthy();
    expect(screen.getByText("v3.2.1")).toBeTruthy();
  });

  it("更新脚本显示「更新」徽章与旧→新版本", () => {
    renderDesktop({ scripts: [mkScriptItem({ op: "update", oldVersion: "1.0.0", newVersion: "2.0.0" })] });
    expect(screen.getByText("更新")).toBeTruthy();
    expect(screen.getByText("v1.0.0")).toBeTruthy();
    expect(screen.getByText("v2.0.0")).toBeTruthy();
  });

  it("长版本号限制在版本列内并可悬浮查看完整版本", () => {
    const oldVersion = "1.32.7.113-20261114";
    const newVersion = "1.32.7.113-20261114-hotfix";
    renderDesktop({ scripts: [mkScriptItem({ op: "update", oldVersion, newVersion })] });

    const trigger = screen.getByLabelText(`v${oldVersion} → v${newVersion}`);
    expect(trigger.className).toContain("overflow-hidden");
    expect(trigger.className).toContain("min-w-0");
    expect(trigger.querySelectorAll(".truncate")).toHaveLength(2);
  });

  it("解析失败脚本显示「解析失败」徽章、复选框禁用、无启用开关", () => {
    renderDesktop({
      scripts: [mkScriptItem({ id: "e1", op: "error", importable: false, enabled: false, error: "boom" })],
    });
    expect(screen.getByText("解析失败")).toBeTruthy();
    expect(screen.queryByTestId("enable-switch-e1")).toBeNull();
    const cb = screen.getByTestId("script-checkbox-e1") as HTMLButtonElement;
    expect(cb.getAttribute("disabled") !== null || cb.getAttribute("data-disabled") !== null).toBe(true);
  });

  it("含 values 的脚本数据列显示条数", () => {
    renderDesktop({ scripts: [mkScriptItem({ valueCount: 3 })] });
    expect(screen.getByText("3 项")).toBeTruthy();
  });

  it("本地创建脚本来源显示「本地创建」", () => {
    renderDesktop({ scripts: [mkScriptItem({ source: { kind: "local" } })] });
    expect(screen.getByText("本地创建")).toBeTruthy();
  });
});

describe("导入桌面视图 订阅分区", () => {
  it("无订阅时不渲染订阅分区", () => {
    renderDesktop({ scripts: [mkScriptItem()] });
    expect(screen.queryByTestId("subscribe-section")).toBeNull();
  });

  it("有订阅时渲染订阅分区与订阅行", () => {
    const { container } = renderDesktop({ scripts: [mkScriptItem()], subscribes: [mkSubItem({ name: "我的订阅" })] });
    expect(screen.getByTestId("subscribe-section")).toBeTruthy();
    expect(screen.getByText("我的订阅")).toBeTruthy();
    expect(container.querySelectorAll('[data-slot="data-panel"]')).toHaveLength(2);
  });
});

describe("导入桌面视图 交互", () => {
  it("点击导入按钮触发 onImport", () => {
    const onImport = vi.fn();
    renderDesktop({ scripts: [mkScriptItem()], selectedScripts: new Set(["u1"]), onImport });
    fireEvent.click(screen.getByTestId("import-btn"));
    expect(onImport).toHaveBeenCalledTimes(1);
  });

  it("无勾选项时导入按钮禁用", () => {
    renderDesktop({ scripts: [mkScriptItem()], selectedScripts: new Set() });
    expect((screen.getByTestId("import-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("有选中设置板块时导入按钮可用", () => {
    renderDesktop({
      hasConfig: true,
      configSections: [{ id: "appearance", group: "app", count: 3 }],
      selectedSections: new Set(["appearance"]),
    });
    expect((screen.getByTestId("import-btn") as HTMLButtonElement).disabled).toBe(false);
  });

  it("有设置板块时渲染还原设置触发器,点击触发 onToggleAllSections", () => {
    const onToggleAllSections = vi.fn();
    renderDesktop({
      hasConfig: true,
      configSections: [{ id: "appearance", group: "app", count: 3 }],
      selectedSections: new Set(),
      onToggleAllSections,
    });
    fireEvent.click(screen.getByTestId("restore-settings-trigger"));
    expect(onToggleAllSections).toHaveBeenCalledTimes(1);
  });

  it("点击全选触发 onToggleAllScripts", () => {
    const onToggleAllScripts = vi.fn();
    renderDesktop({ scripts: [mkScriptItem()], onToggleAllScripts });
    fireEvent.click(screen.getByTestId("toggle-all-scripts"));
    expect(onToggleAllScripts).toHaveBeenCalledTimes(1);
  });

  it("点击行复选框触发 onToggleScript", () => {
    const onToggleScript = vi.fn();
    renderDesktop({ scripts: [mkScriptItem({ id: "u9", uuid: "u9" })], onToggleScript });
    fireEvent.click(screen.getByTestId("script-checkbox-u9"));
    expect(onToggleScript).toHaveBeenCalledWith("u9");
  });

  it("切换启用开关触发 onSetEnabled", () => {
    const onSetEnabled = vi.fn();
    renderDesktop({ scripts: [mkScriptItem({ id: "u1", enabled: true })], onSetEnabled });
    fireEvent.click(screen.getByTestId("enable-switch-u1"));
    expect(onSetEnabled).toHaveBeenCalledWith("u1", false);
  });
});

describe("导入桌面视图 状态屏", () => {
  it("loading 阶段显示解析中标题", () => {
    renderDesktop({ phase: "loading" });
    expect(screen.getByTestId("import-loading")).toBeTruthy();
    expect(screen.getByText("正在解析备份文件")).toBeTruthy();
  });

  it("error 阶段显示错误标题与信息,点击重试触发 onRetry", () => {
    const onRetry = vi.fn();
    renderDesktop({ phase: "error", errorMessage: "Error: failed to parse zip", onRetry });
    expect(screen.getByTestId("import-error")).toBeTruthy();
    expect(screen.getByText("Error: failed to parse zip")).toBeTruthy();
    fireEvent.click(screen.getByTestId("retry-btn"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("error 阶段原始错误置于等宽固定宽度等宽字体框内(对照设计稿 §9 错误模式)", () => {
    renderDesktop({ phase: "error", errorMessage: "Error: corrupted central directory" });
    const box = screen.getByTestId("error-detail-box");
    // 固定等宽框:固定宽度 + 等宽字体
    expect(box.className).toContain("w-[440px]");
    expect(box.className).toContain("font-mono");
    expect(within(box).getByText("Error: corrupted central directory")).toBeTruthy();
  });

  it("invalid 阶段显示错误屏且无重试按钮、无原始错误框", () => {
    renderDesktop({ phase: "invalid" });
    expect(screen.getByTestId("import-error")).toBeTruthy();
    expect(screen.queryByTestId("retry-btn")).toBeNull();
    expect(screen.queryByTestId("error-detail-box")).toBeNull();
  });

  it("empty 阶段显示空备份屏", () => {
    renderDesktop({ phase: "empty" });
    expect(screen.getByTestId("import-empty")).toBeTruthy();
  });

  it("importing 阶段显示顶部进度条与 N/M 进度,行内状态取代复选框", () => {
    renderDesktop({
      phase: "importing",
      scripts: [mkScriptItem({ id: "u1" })],
      selectedScripts: new Set(["u1"]),
      importStatus: { u1: "done" },
      doneCount: 1,
      totalCount: 2,
    });
    expect(document.querySelector('[role="progressbar"]')).toBeTruthy();
    expect(screen.getByTestId("status-done-u1")).toBeTruthy();
    expect(screen.queryByTestId("script-checkbox-u1")).toBeNull();
  });

  it("done 阶段显示完成屏与统计,点击查看脚本列表触发 onOpenScriptList", () => {
    const onOpenScriptList = vi.fn();
    renderDesktop({
      phase: "done",
      summary: { scripts: 4, subscribes: 1, values: 12 },
      onOpenScriptList,
    });
    const complete = screen.getByTestId("import-complete");
    expect(within(complete).getByText("导入完成")).toBeTruthy();
    fireEvent.click(screen.getByTestId("view-scripts-btn"));
    expect(onOpenScriptList).toHaveBeenCalledTimes(1);
  });

  it("有失败项时不显示导入完成，列出名称与原因，并可只重试失败项", () => {
    const onRetryFailed = vi.fn();
    renderDesktop({
      phase: "done",
      summary: { scripts: 2, subscribes: 0, values: 0 },
      failures: [{ id: "b", name: "夜间模式", reason: "write failed" }],
      onRetryFailed,
    });
    const complete = screen.getByTestId("import-complete");
    // 顶栏状态与完成屏一致，不能一处说完成、一处说失败
    expect(screen.queryByText("导入完成")).toBeNull();
    expect(within(complete).getByText("部分导入失败")).toBeInTheDocument();
    expect(within(complete).getByText("夜间模式")).toBeInTheDocument();
    expect(within(complete).getByText("write failed")).toBeInTheDocument();
    fireEvent.click(within(complete).getByRole("button", { name: "重试失败项 (1)" }));
    expect(onRetryFailed).toHaveBeenCalledOnce();
  });

  it("脚本已导入但资源失败时，完成屏仍列出缺失的资源", () => {
    renderDesktop({
      phase: "done",
      scripts: [mkScriptItem({ id: "u1", name: "带资源脚本" })],
      importStatus: { u1: "warning" },
      resourceErrors: { u1: ["https://example.com/lib.js"] },
      summary: { scripts: 1, subscribes: 0, values: 0 },
    });
    expect(screen.getByText("带资源脚本")).toBeInTheDocument();
    expect(screen.getByText(/lib\.js/)).toBeInTheDocument();
  });

  it("完成屏写明移除的本地脚本数量", () => {
    renderDesktop({ phase: "done", removedLocal: { count: 14, replaced: 0, recoverable: true } });
    expect(screen.getByText("14 个本地脚本已移入回收站")).toBeInTheDocument();
  });

  it("完成屏把被备份版本覆盖的脚本与移入回收站的分开写", () => {
    renderDesktop({ phase: "done", removedLocal: { count: 14, replaced: 10, recoverable: true } });
    expect(screen.getByText("4 个本地脚本已移入回收站")).toBeInTheDocument();
    expect(screen.getByText("10 个本地脚本已被备份中的版本覆盖")).toBeInTheDocument();
  });
});

describe.each([
  ["桌面端", (p: Partial<ImportView>) => renderDesktop(p)],
  ["移动端", (p: Partial<ImportView>) => renderWithTooltip(<MobileView view={mkView(p)} />)],
])("%s导入前清空本地脚本的确认", (_name, renderView) => {
  const armed = (p: Partial<ImportView> = {}) =>
    renderView({
      scripts: [mkScriptItem()],
      selectedScripts: new Set(["u1"]),
      overwriteLocal: true,
      localScripts: { count: 14, replaced: 0, recoverable: true },
      ...p,
    });

  it("写明将移除的数量，确认后才开始导入", () => {
    const onImport = vi.fn();
    armed({ onImport });
    expect(screen.getByText("将移除 14 个本地脚本，可从回收站恢复")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("import-btn"));
    expect(onImport).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "移除并导入" }));
    expect(onImport).toHaveBeenCalledOnce();
  });

  it("备份中也有的脚本写明会被覆盖且无法恢复，不算进可恢复的数量", () => {
    armed({ localScripts: { count: 14, replaced: 10, recoverable: true } });
    fireEvent.click(screen.getByTestId("import-btn"));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText("将移除 4 个本地脚本，可从回收站恢复")).toBeInTheDocument();
    expect(dialog.getByText("10 个本地脚本会被备份中的版本覆盖，无法恢复")).toBeInTheDocument();
  });

  it("本地脚本全部会被覆盖时，不提可从回收站恢复", () => {
    armed({ localScripts: { count: 14, replaced: 14, recoverable: true } });
    expect(screen.getByText("14 个本地脚本会被备份中的版本覆盖，无法恢复")).toBeInTheDocument();
    expect(screen.queryByText(/可从回收站恢复/)).not.toBeInTheDocument();
  });

  it("回收站关闭时说明无法恢复", () => {
    armed({ localScripts: { count: 14, replaced: 0, recoverable: false } });
    expect(screen.getByText("将永久删除 14 个本地脚本，无法恢复")).toBeInTheDocument();
  });

  it("本地没有脚本时无需确认", () => {
    const onImport = vi.fn();
    armed({ onImport, localScripts: { count: 0, replaced: 0, recoverable: true } });
    fireEvent.click(screen.getByTestId("import-btn"));
    expect(onImport).toHaveBeenCalledOnce();
  });

  it("尚未读到本地脚本数量时不能导入", () => {
    armed({ localScripts: undefined });
    expect(screen.getByTestId("import-btn")).toBeDisabled();
  });
});
