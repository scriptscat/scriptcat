import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { ScriptIdentity } from "./ScriptIdentity";

const base = {
  name: "全网每日签到助手",
  source: "example.com",
  author: "scriptcat",
  description: "一个示例脚本",
  antifeatures: [] as never[],
  schedule: null,
  enabled: true,
  onEnabledChange: () => {},
};

beforeAll(() => initTestLanguage("zh-CN"));

afterEach(cleanup);

describe("ScriptIdentity 身份卡", () => {
  it("渲染名称、作者、来源与描述", () => {
    render(<ScriptIdentity {...base} version={{ kind: "install", version: "2.3.1" }} />);
    expect(screen.getByText("全网每日签到助手")).toBeInTheDocument();
    expect(screen.getByText("scriptcat")).toBeInTheDocument();
    expect(screen.getByText("example.com")).toBeInTheDocument();
    expect(screen.getByText("一个示例脚本")).toBeInTheDocument();
  });

  it("全新安装显示单枚版本徽章", () => {
    render(<ScriptIdentity {...base} version={{ kind: "install", version: "2.3.1" }} />);
    expect(screen.getByTestId("version-single")).toHaveTextContent("2.3.1");
    expect(screen.queryByTestId("version-old")).not.toBeInTheDocument();
  });

  it("更新显示 旧→新 版本徽章", () => {
    render(
      <ScriptIdentity {...base} version={{ kind: "update", oldVersion: "2.1.0", newVersion: "2.3.1", changed: true }} />
    );
    expect(screen.getByTestId("version-old")).toHaveTextContent("2.1.0");
    expect(screen.getByTestId("version-new")).toHaveTextContent("2.3.1");
  });

  it("重新安装相同版本时只显示一个版本号", () => {
    render(
      <ScriptIdentity
        {...base}
        version={{ kind: "update", oldVersion: "2.3.1", newVersion: "2.3.1", changed: false }}
      />
    );
    expect(screen.getByTestId("version-single")).toHaveTextContent("v2.3.1");
    expect(screen.queryByTestId("version-old")).not.toBeInTheDocument();
    expect(screen.queryByTestId("version-new")).not.toBeInTheDocument();
  });

  it("反特性渲染为警示徽章", () => {
    render(
      <ScriptIdentity {...base} antifeatures={["referral-link"]} version={{ kind: "install", version: "1.0.0" }} />
    );
    expect(screen.getByText("推荐链接")).toBeInTheDocument();
  });

  it("反特性徽章应通过 title 展示风险描述", () => {
    render(<ScriptIdentity {...base} antifeatures={["miner"]} version={{ kind: "install", version: "1.0.0" }} />);
    expect(screen.getByText("挖矿")).toHaveAttribute("title", "该脚本存在挖矿行为");
  });

  it("定时脚本显示 cron 信息条与下次运行", () => {
    render(
      <ScriptIdentity
        {...base}
        schedule={{ kind: "cron", expression: "0 8 * * *" }}
        scheduleNextRun="明天 08:00"
        version={{ kind: "install", version: "1.0.0" }}
      />
    );
    expect(screen.getByText("0 8 * * *")).toBeInTheDocument();
    expect(screen.getByText("明天 08:00")).toBeInTheDocument();
    expect(screen.getByText("定时")).toBeInTheDocument();
  });

  it("后台脚本显示后台运行说明与后台徽章", () => {
    render(
      <ScriptIdentity {...base} schedule={{ kind: "background" }} version={{ kind: "install", version: "1.0.0" }} />
    );
    expect(screen.getByText("浏览器开启时自动运行")).toBeInTheDocument();
    expect(screen.getByText("后台")).toBeInTheDocument();
  });

  it("切换启用开关触发回调", () => {
    const onEnabledChange = vi.fn();
    render(
      <ScriptIdentity
        {...base}
        enabled={true}
        onEnabledChange={onEnabledChange}
        version={{ kind: "install", version: "1.0.0" }}
      />
    );
    fireEvent.click(document.querySelector('[role="switch"]')!);
    expect(onEnabledChange).toHaveBeenCalledWith(false);
  });
});

describe("ScriptIdentity 桌面端插槽", () => {
  const slots = {
    actions: <button>{"安装脚本"}</button>,
    alert: <div role="alert">{"安装失败"}</div>,
    note: <p>{"信任提示"}</p>,
  };

  it("传入插槽时渲染操作组、失败条与说明，启用开关仍可切换", () => {
    const onEnabledChange = vi.fn();
    render(
      <ScriptIdentity
        {...base}
        version={{ kind: "install", version: "2.3.1" }}
        onEnabledChange={onEnabledChange}
        slots={slots}
      />
    );
    const card = screen.getByTestId("script-identity");
    expect(within(card).getByRole("button", { name: "安装脚本" })).toBeInTheDocument();
    expect(within(card).getByRole("alert")).toHaveTextContent("安装失败");
    expect(within(card).getByText("信任提示")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("switch"));
    expect(onEnabledChange).toHaveBeenCalledWith(false);
  });
});
