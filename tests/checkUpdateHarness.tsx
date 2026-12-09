import type { PropsWithChildren, ReactElement } from "react";
import { render, type RenderResult } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TooltipProvider } from "@App/pages/components/ui/tooltip";
import type { ScriptLoading } from "@App/pages/store/features/script";
import { CheckUpdateContext, useCheckUpdateController } from "@App/pages/options/routes/ScriptList/checkUpdate";
import CheckUpdateDetails from "@App/pages/options/routes/ScriptList/CheckUpdateDetails";

/**
 * 脚本列表的行、卡片、选择栏都从检查更新 Context 读取状态；单独渲染它们时用它提供与页面相同的控制器与详情框。
 * 详情框依赖路由与 Tooltip，调用方需在 Router + TooltipProvider 内渲染（如 renderWithRouterTooltip）。
 */
export function CheckUpdateHarness({ scripts = [], children }: PropsWithChildren<{ scripts?: ScriptLoading[] }>) {
  const { controller, details, closeDetails } = useCheckUpdateController();
  return (
    <CheckUpdateContext value={controller}>
      {children}
      <CheckUpdateDetails state={details} scripts={scripts} onClose={closeDetails} />
    </CheckUpdateContext>
  );
}

/** 在 Router + TooltipProvider + CheckUpdateHarness 内渲染；rerender 时同样保留这些外层 */
export function renderWithCheckUpdate(ui: ReactElement, options: { scripts?: ScriptLoading[] } = {}): RenderResult {
  const Wrapper = ({ children }: PropsWithChildren) => (
    <MemoryRouter>
      <TooltipProvider>
        <CheckUpdateHarness scripts={options.scripts}>{children}</CheckUpdateHarness>
      </TooltipProvider>
    </MemoryRouter>
  );
  return render(ui, { wrapper: Wrapper });
}
