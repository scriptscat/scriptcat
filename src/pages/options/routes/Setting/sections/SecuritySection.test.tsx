import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";

const { get, set } = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@App/pages/store/global", async () => {
  const { createGlobalStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createGlobalStoreMock({ systemConfig: { get, set } });
});

import { SecuritySection } from "./SecuritySection";

beforeAll(() => initTestLanguage("zh-CN"));
beforeEach(() => {
  get.mockReset().mockResolvedValue("");
  set.mockClear();
});
afterEach(cleanup);

const renderSection = () => {
  render(<SecuritySection register={() => () => {}} />);
  return screen.getByTestId("blacklist_textarea") as HTMLTextAreaElement;
};

const fill = (textarea: HTMLTextAreaElement, value: string) => {
  fireEvent.change(textarea, { target: { value } });
  fireEvent.blur(textarea);
};

describe("安全分区的黑名单", () => {
  it("保存后明确显示已保存", () => {
    const textarea = renderSection();
    fill(textarea, "https://*.example.com/*");

    expect(set).toHaveBeenCalledWith("blacklist", "https://*.example.com/*");
    expect(screen.getByRole("status")).toHaveTextContent("保存成功");
  });

  it("照旧保存只写了域名的行，但指出是第几行，点一下即改成整站写法并保存", () => {
    const textarea = renderSection();
    fill(textarea, "https://ok.example.com/*\nhttps://*.example.org");
    expect(set).toHaveBeenLastCalledWith("blacklist", "https://ok.example.com/*\nhttps://*.example.org");
    expect(screen.getByText(/第 2 行/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "改为 https://*.example.org/*" }));
    expect(textarea).toHaveValue("https://ok.example.com/*\nhttps://*.example.org/*");
    expect(set).toHaveBeenLastCalledWith("blacklist", "https://ok.example.com/*\nhttps://*.example.org/*");
    expect(screen.queryByText(/第 2 行/)).toBeNull();
  });

  it("已保存的无效行在打开页面时就提示", async () => {
    get.mockResolvedValue("https://*.example.com");
    renderSection();
    expect(await screen.findByText(/第 1 行/)).toBeInTheDocument();
  });

  it("输入过程中不提示，失焦后才提示；提示出现后随修改即时消失", () => {
    const textarea = renderSection();
    fireEvent.change(textarea, { target: { value: "https://*.exam" } });
    expect(screen.queryByText(/第 1 行/)).toBeNull();
    fireEvent.blur(textarea);
    expect(screen.getByText(/第 1 行/)).toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: "https://*.exam/*" } });
    expect(screen.queryByText(/第 1 行/)).toBeNull();
  });

  it("格式错误时原因留在输入框下并标出行，不写入配置", () => {
    const textarea = renderSection();
    fill(textarea, "https://ok.example.com/*\n/example\\.com/");

    expect(set).not.toHaveBeenCalled();
    expect(textarea).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("第 2 行");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
