import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, act } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { t } from "@App/locales/locales";
import { ExtVersion } from "@App/app/const";
import { makeSponsor } from "@Tests/mocks/sponsors";

// 警告区依赖 chrome.action / permissions，与本测试无关，置空以隔离
vi.mock("./PopupWarnings", () => ({ default: () => null }));

// 以 mock 形式注入 usePopupData，保留其余实导出（getVisibleMenuItems 等）
let mockData: any;
vi.mock("./usePopupData", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, usePopupData: () => mockData };
});

// happy-dom 下 DOMPurify 不能正确清洗（<img onerror>、<script> 原样保留），清洗规则本身无法在此环境验证；
// 这里只约束面板渲染的是清洗函数的输出而不是存储原文
const mockSanitizeHTML = vi.hoisted(() => vi.fn((html: string) => html));
vi.mock("@App/pkg/utils/sanitize", () => ({ sanitizeHTML: mockSanitizeHTML }));

import App from "./App";

function makeData(overrides: Record<string, any> = {}) {
  return {
    loading: false,
    pageStatus: "ok",
    host: "example.com",
    scriptList: [],
    backScriptList: [],
    allScripts: [],
    fullScriptCount: 0,
    fullBackScriptCount: 0,
    remainingCurrentCount: 0,
    remainingBackCount: 0,
    canExpandCurrent: false,
    canExpandBack: false,
    isCurrentExpanded: false,
    isBackExpanded: false,
    totalScriptCount: 0,
    backRunningCount: 0,
    enabledScriptCount: 0,
    enabledBackScriptCount: 0,
    errorMessage: "",
    showSearch: false,
    searchQuery: "",
    isEnableScript: true,
    checkUpdate: { notice: "", version: "0.0.0", isRead: true },
    checkUpdateStatus: 0,
    showAlert: false,
    menuExpandNum: 5,
    popupCompactLayout: false,
    defaultScriptProvider: "scriptcat",
    currentUrl: "https://example.com",
    handleToggleScript: vi.fn(),
    handleDeleteScript: vi.fn(),
    handleOpenEditor: vi.fn(),
    handleOpenScriptSettings: vi.fn(),
    handleOpenUserConfig: vi.fn(),
    handleExcludeFromMatch: vi.fn(),
    handleOnlyRunOnUrl: vi.fn(),
    handleAllowUrl: vi.fn(),
    handleMenuClick: vi.fn(),
    handleRunScript: vi.fn(),
    handleStopScript: vi.fn(),
    handleCreateScript: vi.fn(),
    handleOpenSettings: vi.fn(),
    handleToggleEnableScript: vi.fn(),
    handleNotificationClick: vi.fn(),
    handleVersionClick: vi.fn(),
    handleMenuCheckUpdate: vi.fn(),
    handleHideSponsor: vi.fn(),
    handleGetMoreScript: vi.fn(),
    handleSearch: vi.fn(),
    handleToggleExpand: vi.fn(),
    ...overrides,
  };
}

const cls = (el: Element | null) => el?.getAttribute("class") || "";

// 构造一个最小可用的 ScriptMenu，便于在列表/快捷键测试中复用
function makeScriptMenu(overrides: Record<string, any> = {}) {
  return {
    uuid: "u1",
    name: "Script A",
    storageName: "",
    enable: true,
    updatetime: 0,
    hasUserConfig: false,
    icon: undefined,
    runStatus: undefined,
    runNum: 1,
    runNumByIframe: 0,
    menus: [],
    isEffective: null,
    hasMatchOverride: false,
    ...overrides,
  };
}

beforeAll(() => initTestLanguage("zh-CN"));

afterEach(cleanup);

describe("Popup 更多菜单焦点行为", () => {
  it("Firefox 瞬时焦点移出时保持开启，Escape 和菜单项仍可关闭", async () => {
    const handleCreateScript = vi.fn();
    mockData = makeData({ handleCreateScript });
    render(<App />);

    const trigger = screen.getByRole("button", { name: t("more_menu") });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    await act(async () => {
      outside.focus();
    });
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(outside);
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: t("script:create_script") }));
    expect(handleCreateScript).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    trigger.focus();
    outside.remove();
  });
});

describe("Popup 更多菜单撑高窗口", () => {
  it("内容很短时打开菜单把文档撑到菜单底边以下，关闭时过渡回原高度后撤掉，窗口不会把菜单截掉", () => {
    mockData = makeData({ pageStatus: "restricted" });
    // jsdom 不做布局：给触发按钮和菜单一个真实 popup 里量到的尺寸（#1881 的截图：按钮底边约 70px、菜单高 252px）
    const realRect = Element.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.getAttribute("aria-label") === t("more_menu")) return new DOMRect(320, 42, 28, 28);
      return realRect.call(this);
    });
    const heightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement
    ) {
      return this.dataset.slot === "dropdown-menu-content" ? 252 : 0;
    });
    const scrollSpy = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this === document.documentElement ? 238 : 0;
    });
    render(<App />);

    const trigger = screen.getByRole("button", { name: t("more_menu") });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // 按钮底边 70 + 菜单与按钮的间距 4 + 菜单高 252 + 底部留白 8
    expect(document.documentElement.style.minHeight).toBe("334px");

    // 关闭时先过渡回打开前的高度，窗口随之平滑缩回；子元素冒上来的 transitionend 不算
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.documentElement.style.minHeight).toBe("238px");
    fireEvent.transitionEnd(trigger);
    expect(document.documentElement.style.minHeight).toBe("238px");
    fireEvent.transitionEnd(document.documentElement);
    expect(document.documentElement.style.minHeight).toBe("");

    rectSpy.mockRestore();
    heightSpy.mockRestore();
    scrollSpy.mockRestore();
  });
});

describe("Popup 紧凑布局", () => {
  it("启用后应缩小分组标题与脚本行间距", () => {
    const script = makeScriptMenu();
    mockData = makeData({
      popupCompactLayout: true,
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
    });

    render(<App />);

    expect(screen.getByText(new RegExp(t("popup:current_page_scripts"))).closest("button")).toHaveClass("h-8", "px-3");
    expect(screen.getByText("Script A").closest("button")?.parentElement).toHaveClass("h-9", "px-3", "gap-2");
  });
});

describe("Popup 当前页状态提示（脚本猫触及不到的页面）", () => {
  it.each([
    ["restricted", "浏览器不允许扩展在此页面运行脚本"],
    ["blacklist", "当前页面在黑名单中，无法使用脚本"],
    ["file-access-denied", "要在本地文件上运行脚本，请在扩展详情页开启「允许访问文件网址」"],
    ["not-injected", "脚本尚未在此页面运行，刷新页面后生效"],
    ["site-access-denied", "浏览器未允许脚本猫访问本站，请在浏览器的扩展菜单中允许其在此站点运行"],
    ["scripts-disabled", "脚本已全局关闭，开启上方开关并刷新页面后生效"],
    ["userscripts-unavailable", "浏览器的用户脚本功能未启用，脚本无法在此页面运行"],
  ])("pageStatus=%s 时说明本页不运行脚本的原因", (pageStatus, message) => {
    mockData = makeData({ pageStatus, scriptList: [], fullScriptCount: 0 });
    render(<App />);

    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it("pageStatus=ok 时不显示任何状态提示", () => {
    mockData = makeData({ scriptList: [makeScriptMenu()], fullScriptCount: 1 });
    render(<App />);

    expect(screen.queryByText(/浏览器不允许|黑名单|允许访问文件网址|刷新页面后生效/)).not.toBeInTheDocument();
  });
});

describe("Popup 脚本快捷设置与站点范围操作", () => {
  it("S1 全局生效时显示带确认的仅运行在与互斥排除", async () => {
    const handleOnlyRunOnUrl = vi.fn();
    const handleExcludeFromMatch = vi.fn();
    mockData = makeData({
      scriptList: [makeScriptMenu({ isEffective: true, hasMatchOverride: false })],
      fullScriptCount: 1,
      handleOnlyRunOnUrl,
      handleExcludeFromMatch,
    });
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Script A/ }));

    const onlyButton = screen.getByRole("button", { name: "仅在 example.com 执行" });
    expect(onlyButton).toHaveClass("text-primary");
    expect(screen.getByRole("button", { name: "排除在 example.com 上执行" })).toHaveClass("text-type-orange");

    fireEvent.click(onlyButton);
    expect(handleOnlyRunOnUrl).not.toHaveBeenCalled();
    expect(await screen.findByText("将清空脚本原有的网站匹配规则，确认仅在此网站运行？")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("popconfirm-confirm"));
    expect(handleOnlyRunOnUrl).toHaveBeenCalledWith("u1");

    fireEvent.click(screen.getByRole("button", { name: "排除在 example.com 上执行" }));
    expect(handleExcludeFromMatch).toHaveBeenCalledWith("u1");
  });

  it("S3 已包含时只显示排除并调用匹配覆盖操作", () => {
    const handleExcludeFromMatch = vi.fn();
    mockData = makeData({
      scriptList: [makeScriptMenu({ isEffective: true, hasMatchOverride: true })],
      fullScriptCount: 1,
      handleExcludeFromMatch,
    });
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Script A/ }));

    expect(screen.queryByRole("button", { name: "仅在 example.com 执行" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "允许在 example.com 执行" })).not.toBeInTheDocument();
    const excludeButton = screen.getByRole("button", { name: "排除在 example.com 上执行" });
    expect(excludeButton).toHaveClass("text-type-orange");
    fireEvent.click(excludeButton);
    expect(handleExcludeFromMatch).toHaveBeenCalledWith("u1");
  });

  it.each([false, true])("S2/S4 本站不生效时只显示包含动作（hasMatchOverride=%s）", (hasMatchOverride) => {
    const handleAllowUrl = vi.fn();
    mockData = makeData({
      scriptList: [makeScriptMenu({ isEffective: false, hasMatchOverride })],
      fullScriptCount: 1,
      handleAllowUrl,
    });
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Script A/ }));

    const allowButton = screen.getByRole("button", { name: "允许在 example.com 执行" });
    expect(allowButton).toHaveClass("text-primary");
    expect(screen.queryByRole("button", { name: "仅在 example.com 执行" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "排除在 example.com 上执行" })).not.toBeInTheDocument();
    fireEvent.click(allowButton);
    expect(handleAllowUrl).toHaveBeenCalledWith("u1");
  });

  it("只匹配到 iframe 的脚本隐藏站点范围动作（规则按顶层 host 生成，对它不成立）", () => {
    mockData = makeData({
      scriptList: [makeScriptMenu({ isEffective: true, hasMatchOverride: false, matchesTopFrame: false })],
      fullScriptCount: 1,
    });
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Script A/ }));

    expect(screen.getByRole("button", { name: "脚本设置" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "仅在 example.com 执行" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "允许在 example.com 执行" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "排除在 example.com 上执行" })).not.toBeInTheDocument();
  });
});

describe("Popup 脚本列表展开/收起", () => {
  it("当前页脚本超过展示上限且已展开时，应显示「收起」按钮并可再次折叠", () => {
    const handleToggleExpand = vi.fn();
    mockData = makeData({
      fullScriptCount: 17,
      canExpandCurrent: true,
      isCurrentExpanded: true,
      remainingCurrentCount: 0,
      handleToggleExpand,
    });

    render(<App />);

    const collapseBtn = screen.getByText(/收起/).closest("button")!;
    expect(collapseBtn).toBeInTheDocument();

    fireEvent.click(collapseBtn);
    expect(handleToggleExpand).toHaveBeenCalledWith("current");
  });

  it("当前页脚本未展开时显示「显示更多」按钮，且不显示「收起」", () => {
    mockData = makeData({
      fullScriptCount: 17,
      canExpandCurrent: true,
      isCurrentExpanded: false,
      remainingCurrentCount: 12,
    });

    render(<App />);

    expect(screen.getByText(/12/)).toBeInTheDocument();
    expect(screen.queryByText(/收起/)).not.toBeInTheDocument();
  });

  it("当前页脚本不超过上限时，不显示展开/收起按钮", () => {
    mockData = makeData({
      fullScriptCount: 3,
      canExpandCurrent: false,
      isCurrentExpanded: false,
      remainingCurrentCount: 0,
    });

    render(<App />);

    expect(screen.queryByText(/收起/)).not.toBeInTheDocument();
  });
});

describe("Popup accessKey 菜单快捷键", () => {
  it("即使脚本未在展示列表中（被截断或搜索过滤），其菜单 accessKey 仍应触发", () => {
    const handleMenuClick = vi.fn();
    const menu = { key: "k1", name: "命令", groupKey: "g1", options: { accessKey: "k" } };
    const hiddenScript = makeScriptMenu({ uuid: "uuid-hidden", menus: [menu] });
    // 展示列表为空（脚本超过上限被截断 / 被搜索过滤），但 allScripts 含全部脚本
    mockData = makeData({
      scriptList: [],
      backScriptList: [],
      allScripts: [hiddenScript],
      handleMenuClick,
    });

    render(<App />);
    document.dispatchEvent(new KeyboardEvent("keypress", { key: "k" }));

    expect(handleMenuClick).toHaveBeenCalledWith("uuid-hidden", [menu], undefined, expect.anything());
  });

  it("当焦点在输入框（input/textarea/可编辑元素）中时，快捷键不应触发菜单（避免打字误触）", () => {
    const handleMenuClick = vi.fn();
    const menu = { key: "k1", name: "命令", groupKey: "g1", options: { accessKey: "k" } };
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      handleMenuClick,
    });

    render(<App />);

    // 模拟用户在输入框中打字：事件源是 input
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keypress", { key: "k", bubbles: true }));
    expect(handleMenuClick).not.toHaveBeenCalled();

    // 对照：焦点不在输入框时（事件源为 document.body）仍正常触发
    document.body.dispatchEvent(new KeyboardEvent("keypress", { key: "k", bubbles: true }));
    expect(handleMenuClick).toHaveBeenCalledWith("u1", [menu], undefined, expect.anything());

    input.remove();
  });
});

describe("Popup 菜单点击事件 (#1443)", () => {
  it("点击普通菜单项应把鼠标事件快照传给 handleMenuClick", () => {
    const handleMenuClick = vi.fn();
    const menu = { key: "k1", name: "命令", groupKey: "g1", options: {} };
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({ scriptList: [script], allScripts: [script], handleMenuClick });

    render(<App />);
    fireEvent.click(screen.getByText("命令").closest("button")!, { ctrlKey: true });

    expect(handleMenuClick).toHaveBeenCalledWith(
      "u1",
      [menu],
      undefined,
      expect.objectContaining({ type: "click", ctrlKey: true })
    );
  });

  it("accessKey 快捷键触发时应传键盘事件快照", () => {
    const handleMenuClick = vi.fn();
    const menu = { key: "k1", name: "命令", groupKey: "g1", options: { accessKey: "k" } };
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({ scriptList: [script], allScripts: [script], handleMenuClick });

    render(<App />);
    document.dispatchEvent(new KeyboardEvent("keypress", { key: "k" }));

    expect(handleMenuClick).toHaveBeenCalledWith(
      "u1",
      [menu],
      undefined,
      expect.objectContaining({ type: "keypress", key: "k" })
    );
  });

  it("输入型菜单通过 accessKey 触发时不应透传键盘事件快照", () => {
    const handleMenuClick = vi.fn();
    const inputMenu = {
      key: "k1",
      name: "输入项",
      groupKey: "g1",
      options: { inputType: "text" as const, accessKey: "i" },
    };
    const script = makeScriptMenu({ uuid: "u1", menus: [inputMenu] });
    mockData = makeData({ scriptList: [script], allScripts: [script], handleMenuClick });

    render(<App />);
    document.dispatchEvent(new KeyboardEvent("keypress", { key: "i" }));

    expect(handleMenuClick).toHaveBeenCalledWith("u1", [inputMenu], undefined, undefined);
  });
});

describe("Popup GM 菜单项 tooltip", () => {
  it("菜单命令应将 options.title 作为按钮 title（tooltip）", () => {
    const menu = { key: "k1", name: "菜单命令", groupKey: "g1", options: { title: "这是提示" } };
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
    });

    render(<App />);

    const btn = screen.getByText("菜单命令").closest("button")!;
    expect(btn).toHaveAttribute("title", "这是提示");
  });
});

describe("Popup 禁用脚本操作项样式", () => {
  it("禁用脚本的用户配置按钮应显示为 muted 颜色", () => {
    const script = makeScriptMenu({ uuid: "u1", enable: false, hasUserConfig: true });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
    });

    render(<App />);

    const btn = screen.getByText("用户配置").closest("button")!;
    expect(cls(btn)).toMatch(/\btext-muted-foreground\b/);
  });
});

describe("Popup 输入型 GM 菜单（对齐 v1.4：菜单名按钮即提交）", () => {
  it("文本输入菜单：点击菜单名按钮以当前输入值提交", () => {
    const handleMenuClick = vi.fn();
    const menu = {
      key: "k1",
      name: "输入命令",
      groupKey: "g1",
      options: { inputType: "text", inputDefaultValue: "默认值" },
    };
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
      handleMenuClick,
    });

    render(<App />);
    fireEvent.click(screen.getByText("输入命令").closest("button")!);

    expect(handleMenuClick).toHaveBeenCalledWith("u1", [menu], "默认值");
  });

  it("布尔输入菜单：切换开关不立即提交，点击菜单名按钮才提交切换后的布尔值", () => {
    const handleMenuClick = vi.fn();
    const menu = {
      key: "k1",
      name: "开关命令",
      groupKey: "g1",
      options: { inputType: "boolean", inputDefaultValue: false },
    };
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
      handleMenuClick,
    });

    render(<App />);
    // 行内有「脚本启用开关」与「布尔菜单开关」，后者位于菜单区（DOM 中靠后）
    const switches = document.querySelectorAll<HTMLElement>('[role="switch"]');
    fireEvent.click(switches[switches.length - 1]);
    expect(handleMenuClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("开关命令").closest("button")!);
    expect(handleMenuClick).toHaveBeenCalledTimes(1);
    expect(handleMenuClick).toHaveBeenCalledWith("u1", [menu], true);
  });
});

describe("Popup 菜单展开数量为 0 时的菜单位置", () => {
  const menu = { key: "k1", name: "菜单命令", groupKey: "g1" };

  function buttonTexts() {
    return Array.from(document.querySelectorAll("button")).map((b) => b.textContent || "");
  }

  it("菜单展开数量为 0：展开脚本后，菜单排在「编辑」「脚本设置」之前", () => {
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
      menuExpandNum: 0,
    });

    render(<App />);
    // 未展开时不显示菜单
    expect(screen.queryByText("菜单命令")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Script A").closest("button")!);

    const texts = buttonTexts();
    const menuIndex = texts.findIndex((s) => s.includes("菜单命令"));
    const editIndex = texts.findIndex((s) => s.includes(t("edit")));
    const settingIndex = texts.findIndex((s) => s.includes(t("editor:script_setting")));
    expect(menuIndex).toBeGreaterThanOrEqual(0);
    expect(menuIndex).toBeLessThan(editIndex);
    expect(menuIndex).toBeLessThan(settingIndex);
  });

  it("菜单展开数量大于 0：菜单仍常驻在折叠区之外，位于「编辑」「脚本设置」之后", () => {
    const script = makeScriptMenu({ uuid: "u1", menus: [menu] });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
      menuExpandNum: 5,
    });

    render(<App />);
    expect(screen.getByText("菜单命令")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Script A").closest("button")!);

    const texts = buttonTexts();
    const menuIndex = texts.findIndex((s) => s.includes("菜单命令"));
    const settingIndex = texts.findIndex((s) => s.includes(t("editor:script_setting")));
    expect(settingIndex).toBeGreaterThanOrEqual(0);
    expect(menuIndex).toBeGreaterThan(settingIndex);
  });

  it("负数菜单展开数量：保留原有行为显示全部菜单", () => {
    const menus = [
      { key: "k1", name: "菜单命令 1", groupKey: "g1" },
      { key: "k2", name: "菜单命令 2", groupKey: "g2" },
    ];
    const script = makeScriptMenu({ uuid: "u1", menus });
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
      menuExpandNum: -1,
    });

    render(<App />);

    expect(screen.getByText("菜单命令 1")).toBeInTheDocument();
    expect(screen.getByText("菜单命令 2")).toBeInTheDocument();
  });
});

describe("Popup 通知公告面板", () => {
  it("没有公告时不显示铃铛按钮 (#1625)", () => {
    mockData = makeData({ checkUpdate: { notice: "", version: "0.0.0", isRead: true } });
    render(<App />);
    expect(screen.queryByRole("button", { name: t("notifications") })).toBeNull();
  });

  it("有公告时显示铃铛，点击触发 handleNotificationClick", () => {
    const handleNotificationClick = vi.fn();
    mockData = makeData({
      checkUpdate: { notice: "<p>公告</p>", version: "0.0.0", isRead: false },
      handleNotificationClick,
    });
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: t("notifications") }));
    expect(handleNotificationClick).toHaveBeenCalledTimes(1);
  });

  it("存储中的通知原文经 sanitizeHTML 清洗后才渲染", () => {
    mockSanitizeHTML.mockReturnValueOnce("<strong>清洗后</strong>");
    const notice = '<p>原文</p><img src="x" onerror="alert(1)">';
    mockData = makeData({ showAlert: true, checkUpdate: { notice, version: "0.0.0", isRead: true } });

    const { container } = render(<App />);
    expect(mockSanitizeHTML).toHaveBeenCalledWith(notice);
    expect(screen.getByText("清洗后").tagName).toBe("STRONG");
    expect(screen.queryByText("原文")).toBeNull();
    expect(container.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("Popup 页脚版本号可达性", () => {
  it("无新版本且检查状态空闲时，版本号是可键盘聚焦的按钮（非 span），点击触发检查更新", () => {
    const handleVersionClick = vi.fn();
    mockData = makeData({
      checkUpdate: { notice: "", version: "0.0.0", isRead: true },
      checkUpdateStatus: 0,
      handleVersionClick,
    });

    render(<App />);
    const btn = screen.getByText(/^v/).closest("button")!;
    expect(btn.tagName).toBe("BUTTON");
    expect(cls(btn)).toMatch(/focus-visible:ring-2/);

    fireEvent.click(btn);
    expect(handleVersionClick).toHaveBeenCalledTimes(1);
  });

  it("有新版本时，版本号渲染为按钮且带 focus ring", () => {
    mockData = makeData({
      checkUpdate: { notice: "", version: "99.0.0", isRead: true },
      checkUpdateStatus: 0,
    });

    render(<App />);
    const btn = screen.getByText(/^v/).closest("button")!;
    expect(btn.tagName).toBe("BUTTON");
    expect(cls(btn)).toMatch(/focus-visible:ring-2/);
  });

  it("已是最新版本时，版本号文案为按钮且可键盘聚焦", () => {
    const handleVersionClick = vi.fn();
    mockData = makeData({
      checkUpdate: { notice: "", version: "0.0.0", isRead: true },
      checkUpdateStatus: 2,
      handleVersionClick,
    });

    render(<App />);
    const btn = screen.getByText(t("script:latest_version")).closest("button")!;
    expect(btn.tagName).toBe("BUTTON");
    expect(cls(btn)).toMatch(/focus-visible:ring-2/);

    fireEvent.click(btn);
    expect(handleVersionClick).toHaveBeenCalledTimes(1);
  });
});

describe("Popup 反馈问题链接", () => {
  async function openFeedback(userAgent: string, highEntropy?: Record<string, unknown>) {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const uaSpy = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    if (highEntropy) {
      Object.defineProperty(navigator, "userAgentData", {
        value: { getHighEntropyValues: () => Promise.resolve(highEntropy) },
        configurable: true,
      });
    }
    mockData = makeData();
    // client hints 是挂载后异步取的，要等这次微任务落地才反映到链接上
    await act(async () => {
      render(<App />);
    });

    const trigger = screen.getByRole("button", { name: t("more_menu") });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: t("report_issue") }));

    const href = open.mock.calls[0][0] as string;
    open.mockRestore();
    uaSpy.mockRestore();
    if (highEntropy) Reflect.deleteProperty(navigator, "userAgentData");
    return new URL(href);
  }

  const CHROME_MAC =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

  it("落到模板选择页，而不是替用户选定某个模板", async () => {
    const url = await openFeedback(CHROME_MAC);

    expect(url.origin + url.pathname).toBe("https://github.com/scriptscat/scriptcat/issues/new/choose");
    // 不再按界面语言分叉到 01_bug_report / 11_bug_report_en：模板由用户在 choose 页自己挑
    expect(url.searchParams.get("template")).toBeNull();
    expect(url.search).not.toMatch(/bug_report/);
  });

  it("带上模板能认的参数名，且 browser 是人话而不是整条 UA", async () => {
    const url = await openFeedback(CHROME_MAC);

    // 参数名必须与 .github/ISSUE_TEMPLATE 里的字段 id 一致，对不上 GitHub 会静默丢弃
    expect(url.searchParams.get("scriptcat-version")).toBe(ExtVersion);
    expect(url.searchParams.get("browser")).toBe("macOS + Chrome 143");
  });

  it("认不出的 UA 原样带上，不丢信息", async () => {
    const url = await openFeedback("SomeBrandNewAgent/1.0");

    expect(url.searchParams.get("browser")).toBe("SomeBrandNewAgent/1.0");
  });

  it("能拿到 client hints 时补出真实系统版本、构建号与架构", async () => {
    // Chromium 的 UA 被 UA reduction 冻结，这些细节只有 client hints 有
    const url = await openFeedback(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
      {
        platform: "Windows",
        platformVersion: "15.0.0",
        fullVersionList: [
          { brand: "Not(A:Brand", version: "99.0.0.0" },
          { brand: "Google Chrome", version: "143.0.7499.96" },
        ],
        architecture: "arm",
        bitness: "64",
      }
    );

    expect(url.searchParams.get("browser")).toBe("Windows 11 + Chrome 143.0.7499.96 (arm64)");
  });
});

describe("Popup 删除脚本的确认文案", () => {
  const openDeleteConfirm = async (trashEnabled: boolean | undefined) => {
    const script = makeScriptMenu();
    const handleDeleteScript = vi.fn();
    mockData = makeData({
      scriptList: [script],
      allScripts: [script],
      fullScriptCount: 1,
      enabledScriptCount: 1,
      trashEnabled,
      handleDeleteScript,
    });
    render(<App />);
    fireEvent.click(screen.getByText("Script A").closest("button")!);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t("delete") }));
    });
    return handleDeleteScript;
  };

  it("回收站开启时说明脚本会移入回收站、可以还原，不再称无法撤销", async () => {
    await openDeleteConfirm(true);

    expect(screen.getByText(t("script:confirm_trash_script_content", { name: "Script A" }))).toBeInTheDocument();
    expect(screen.queryByText(t("script:confirm_delete_script_content", { name: "Script A" }))).not.toBeInTheDocument();
  });

  it.each([
    ["回收站关闭", false],
    ["回收站开关尚未读到", undefined],
  ])("%s时仍提示无法撤销", async (_label, trashEnabled) => {
    await openDeleteConfirm(trashEnabled);

    expect(screen.getByText(t("script:confirm_delete_script_content", { name: "Script A" }))).toBeInTheDocument();
  });
});

describe("Popup 页脚赞助位", () => {
  const latest = { notice: "", version: ExtVersion, isRead: true };

  it("空闲时展示赞助商，点隐藏交给上层处理", () => {
    const handleHideSponsor = vi.fn();
    mockData = makeData({ checkUpdate: latest, sponsor: makeSponsor("Alpha"), handleHideSponsor });
    render(<App />);
    expect(screen.getByRole("link", { name: /Alpha/ })).toHaveTextContent("赞助");
    fireEvent.click(screen.getByRole("button", { name: "隐藏赞助商" }));
    expect(handleHideSponsor).toHaveBeenCalledOnce();
  });

  it.each([
    ["有新版本", { checkUpdate: { ...latest, version: "999.0.0" } }],
    ["正在检查更新", { checkUpdate: latest, checkUpdateStatus: 1 }],
  ])("%s 时让位给版本信息", (_, overrides) => {
    mockData = makeData({ ...overrides, sponsor: makeSponsor("Alpha") });
    render(<App />);
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
  });
});
