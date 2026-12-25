import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { mockMatchMedia } from "@Tests/mockMatchMedia";
import { renderWithThemeRouter } from "@Tests/renderWithThemeRouter";
import { TooltipProvider } from "@App/pages/components/ui/tooltip";
import { useLocation } from "react-router-dom";
import Sidebar from "./Sidebar";

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

const start = vi.fn();
vi.mock("../onboarding/OnboardingProvider", () => ({
  useOnboarding: () => ({ start }),
}));

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  localStorage.clear();
  mockMatchMedia();
  start.mockReset();
});

afterEach(cleanup);

function renderSidebar(initialPath = "/") {
  return renderWithThemeRouter(
    <TooltipProvider>
      <Sidebar />
    </TooltipProvider>,
    { initialEntries: [initialPath] }
  );
}

const subLabels = () => [
  t("agent:chat"),
  t("agent:provider"),
  t("agent:skills"),
  t("agent:mcp"),
  t("agent:tasks"),
  t("agent:opfs"),
  t("agent:settings"),
];

describe("Sidebar 侧边栏 AI Agent 菜单", () => {
  it("默认折叠,点击 AI Agent 后展开显示 7 个子项", () => {
    const { getByText, queryByTestId, getByTestId } = renderSidebar();
    expect(queryByTestId("sidebar-agent-submenu")).toBeNull();
    fireEvent.click(getByText(t("agent:title")));
    const submenu = getByTestId("sidebar-agent-submenu");
    for (const label of subLabels()) {
      expect(within(submenu).getByText(label)).toBeInTheDocument();
    }
  });

  it("处于 /agent 路由时自动展开且对应子项为激活态", () => {
    const { getByText } = renderSidebar("/agent/skills");
    const link = getByText(t("agent:skills")).closest("a");
    expect(link).toHaveAttribute("aria-current", "page");
  });
});

describe("Sidebar 帮助中心", () => {
  it("悬浮帮助中心后点「新手引导」应调用 start", () => {
    const { getByText } = renderSidebar();
    // 帮助中心为 hover 触发的二级菜单（useHoverMenu），用 mouseEnter 打开
    fireEvent.mouseEnter(getByText(t("helpcenter")).closest("button")!);
    fireEvent.click(getByText(t("guide:title")).closest('[role="menuitem"]')!);
    expect(start).toHaveBeenCalled();
  });

  it("帮助中心里的「关于脚本猫」进入设置的关于分区", () => {
    const { getByText } = renderWithThemeRouter(
      <TooltipProvider>
        <Sidebar />
        <LocationProbe />
      </TooltipProvider>
    );
    fireEvent.mouseEnter(getByText(t("helpcenter")).closest("button")!);
    fireEvent.click(getByText(t("about_scriptcat")).closest('[role="menuitem"]')!);
    expect(getByText("/settings?section=about")).toBeInTheDocument();
  });
});

describe("Sidebar 收起后的图标名称", () => {
  beforeEach(() => localStorage.setItem("scriptcat-sidebar-collapsed", "1"));

  it("每个图标入口都有可读名称", () => {
    renderSidebar();
    for (const name of [t("script:installed_scripts"), t("script:subscribe"), t("logs"), t("tools"), t("settings")]) {
      expect(screen.getByRole("link", { name })).toBeInTheDocument();
    }
    for (const name of [t("agent:title"), t("change_theme"), t("helpcenter"), t("show_main_sidebar")]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it.each([
    ["链接", () => screen.getByRole("link", { name: t("logs") }), () => t("logs")],
    ["带菜单的按钮", () => screen.getByRole("button", { name: t("helpcenter") }), () => t("helpcenter")],
  ])("键盘聚焦%s时显示名称提示", async (_n, getTarget, name) => {
    renderSidebar();
    await act(async () => getTarget().focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(name());
  });

  it("悬浮带菜单的图标时，展开的菜单标明所属入口", () => {
    renderSidebar();
    fireEvent.mouseEnter(screen.getByRole("button", { name: t("agent:title") }));
    expect(within(screen.getByRole("menu")).getByText(t("agent:title"))).toBeInTheDocument();
  });

  it("当前页的链接仍保持激活态", () => {
    renderSidebar("/logs");
    expect(screen.getByRole("link", { name: t("logs") })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: t("logs") }).className).toContain("text-sidebar-primary");
    expect(screen.getByRole("link", { name: t("tools") }).className).not.toContain("text-sidebar-primary");
  });
});

describe("Sidebar 展开时", () => {
  it("文字已可见，聚焦不再弹出重复提示", async () => {
    renderSidebar();
    await act(async () => screen.getByRole("link", { name: t("logs") }).focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
