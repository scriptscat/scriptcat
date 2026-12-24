import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { act, render, cleanup, screen, fireEvent } from "@testing-library/react";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";

const { setScriptValues } = vi.hoisted(() => ({ setScriptValues: vi.fn() }));
vi.mock("@App/pages/store/features/script", () => ({
  valueClient: { setScriptValues },
}));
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

import UserConfigPanel, { resolveConfigType } from "./index";
import { notify } from "@App/pages/components/ui/toast";
import { R_UNDEFINED } from "@App/pkg/utils/message_value";

const base = { title: "", description: "", index: 0 };

describe("用户配置项类型推断 resolveConfigType", () => {
  it("显式 type 优先", () => {
    expect(resolveConfigType({ ...base, type: "select", values: [] })).toBe("select");
    expect(resolveConfigType({ ...base, type: "textarea" })).toBe("textarea");
  });

  it("default 为布尔时推断为 checkbox", () => {
    expect(resolveConfigType({ ...base, default: true })).toBe("checkbox");
  });

  it("default 为数字时推断为 number", () => {
    expect(resolveConfigType({ ...base, default: 5 })).toBe("number");
  });

  it("无 type/values/default 时回退为 text", () => {
    expect(resolveConfigType({ ...base })).toBe("text");
    expect(resolveConfigType({ ...base, default: "abc" })).toBe("text");
  });
});

const script = { uuid: "u1", name: "夜间模式增强" } as never;
const userConfig = {
  "#options": { sort: ["基本设置", "通知"] },
  基本设置: {
    apiUrl: { title: "API 地址", type: "text", default: "" },
  },
  通知: {
    enabled: { title: "启用", type: "switch", default: false },
  },
} as never;
const values = { "基本设置.apiUrl": "https://api.example.com" };

const renderPanel = (onOpenChange = vi.fn()) => {
  render(<UserConfigPanel open onOpenChange={onOpenChange} script={script} userConfig={userConfig} values={values} />);
  return onOpenChange;
};

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

describe("UserConfigPanel 用户配置面板（对齐设计稿）", () => {
  it("标题区为脚本名 + 「用户配置」副标题（堆叠展示）", () => {
    renderPanel();
    expect(screen.getByText("夜间模式增强")).toBeInTheDocument();
    expect(screen.getByText(t("editor:user_config"))).toBeInTheDocument();
  });

  it("渲染分组 Tab 与配置项标题", () => {
    renderPanel();
    expect(screen.getByText("基本设置").closest('[role="tab"]')).toBeInTheDocument();
    expect(screen.getByText("通知").closest('[role="tab"]')).toBeInTheDocument();
    expect(screen.getByText("API 地址")).toBeInTheDocument();
  });

  it("底部按钮为「取消 / 保存」，取消仅关闭、不写值", () => {
    const onOpenChange = renderPanel();
    expect(screen.getByText(t("save"), { selector: "button" })).toBeInTheDocument();
    fireEvent.click(screen.getByText(t("editor:cancel"), { selector: "button" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(setScriptValues).not.toHaveBeenCalled();
  });

  const save = () => act(async () => fireEvent.click(screen.getByText(t("save"), { selector: "button" })));
  const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name: new RegExp(name) }));
  const editApiUrl = (value: string) =>
    fireEvent.change(screen.getByDisplayValue("https://api.example.com"), { target: { value } });

  it("保存写入当前分组的值并关闭", async () => {
    const onOpenChange = renderPanel();
    await save();
    expect(setScriptValues).toHaveBeenCalledTimes(1);
    expect(setScriptValues.mock.calls[0][0]).toMatchObject({ uuid: "u1", isReplace: false });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("在一个分组修改后切到另一个分组再保存，两个分组的修改都写入", async () => {
    renderPanel();
    editApiUrl("https://new.example.com");
    openTab("通知");
    fireEvent.click(screen.getByRole("switch"));
    await save();
    expect(setScriptValues).toHaveBeenCalledTimes(1);
    expect(setScriptValues.mock.calls[0][0].keyValuePairs).toEqual(
      expect.arrayContaining([
        ["基本设置.apiUrl", [0, "https://new.example.com"]],
        ["通知.enabled", [0, true]],
      ])
    );
  });

  it("标出有修改的分组与数量，改回原值后消失", () => {
    renderPanel();
    expect(screen.queryByText(t("editor:config_changed_groups", { count: 1 }))).toBeNull();
    editApiUrl("https://new.example.com");
    expect(screen.getByText(t("editor:config_changed_groups", { count: 1 }))).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /基本设置/ })).toHaveAccessibleName(
      `基本设置 ${t("settings:unsaved_changes")}`
    );
    fireEvent.change(screen.getByDisplayValue("https://new.example.com"), {
      target: { value: "https://api.example.com" },
    });
    expect(screen.queryByText(t("editor:config_changed_groups", { count: 1 }))).toBeNull();
  });

  it("写入失败时保留弹窗与内容并提示原因，不提示成功", async () => {
    setScriptValues.mockRejectedValueOnce("script not found");
    const onOpenChange = renderPanel();
    editApiUrl("https://new.example.com");
    await save();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("https://new.example.com")).toBeInTheDocument();
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith(`${t("editor:save_failed")}: script not found`);
  });

  it("清空数字项后保存会移除已存的值，而不是悄悄保留旧值", async () => {
    render(
      <UserConfigPanel
        open
        onOpenChange={vi.fn()}
        script={script}
        userConfig={{ 限制: { max: { title: "上限", type: "number" } } } as never}
        values={{ "限制.max": 5 }}
      />
    );
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "" } });
    await save();
    expect(setScriptValues.mock.calls[0][0].keyValuePairs).toEqual([["限制.max", R_UNDEFINED]]);
  });
});
