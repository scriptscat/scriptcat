import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { act, render, screen, fireEvent, cleanup } from "@testing-library/react";

const { connectVSCode } = vi.hoisted(() => ({ connectVSCode: vi.fn((): Promise<void> => Promise.resolve()) }));
vi.mock("@App/app/service/service_worker/client", () => ({
  SystemClient: class {
    connectVSCode = connectVSCode;
  },
}));

const { get, set } = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@App/pages/store/global", () => ({ systemConfig: { get, set }, message: {} }));

import { DevToolsSection } from "./DevToolsSection";
import { notify } from "@App/pages/components/ui/toast";
import { initTestLanguage } from "@Tests/initTestLanguage";

beforeAll(() => initTestLanguage("zh-CN"));
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  get.mockReset();
  set.mockReset();
  connectVSCode.mockReset().mockResolvedValue(undefined);
});

const mockConfig = (reconnect: boolean) =>
  get.mockImplementation((key: string) => {
    if (key === "vscode_url") return Promise.resolve("ws://localhost:8642");
    if (key === "vscode_reconnect") return Promise.resolve(reconnect);
    return Promise.resolve("");
  });

describe("开发工具分区", () => {
  it("等待连接期间显示连接中并挡住重复点击，连上后才提示成功", async () => {
    mockConfig(false);
    const success = vi.spyOn(notify, "success").mockReturnValue("");
    let resolve!: () => void;
    connectVSCode.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)));
    render(<DevToolsSection register={() => () => {}} />);
    await screen.findByDisplayValue("ws://localhost:8642");

    fireEvent.click(screen.getByTestId("vscode_connect"));
    expect(screen.getByTestId("vscode_connect")).toBeDisabled();
    expect(screen.getByTestId("vscode_connect")).toHaveTextContent("连接中");
    expect(success).not.toHaveBeenCalled();

    await act(async () => resolve());
    expect(success).toHaveBeenCalledWith("连接成功");
    expect(screen.getByTestId("vscode_connect")).toBeEnabled();
  });

  it("连不上时在地址旁说明，改地址后说明消失", async () => {
    mockConfig(false);
    const success = vi.spyOn(notify, "success").mockReturnValue("");
    connectVSCode.mockRejectedValueOnce("WebSocket connection failed");
    render(<DevToolsSection register={() => () => {}} />);
    const input = await screen.findByDisplayValue("ws://localhost:8642");
    await act(async () => fireEvent.click(screen.getByTestId("vscode_connect")));

    expect(success).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("ws://localhost:8642");

    fireEvent.change(input, { target: { value: "ws://localhost:9000" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { reconnect: true, retrying: true },
    { reconnect: false, retrying: false },
  ])(
    "是否说明后台会重试，取决于发起连接时的自动连接（$reconnect），之后再切换不影响",
    async ({ reconnect, retrying }) => {
      mockConfig(reconnect);
      connectVSCode.mockRejectedValueOnce("WebSocket connection failed");
      render(<DevToolsSection register={() => () => {}} />);
      await screen.findByDisplayValue("ws://localhost:8642");
      await act(async () => fireEvent.click(screen.getByTestId("vscode_connect")));
      const mentionsRetry = () => screen.getByRole("alert").textContent!.includes("后台继续重试");
      expect(mentionsRetry()).toBe(retrying);

      fireEvent.click(screen.getByTestId("vscode_reconnect"));
      expect(connectVSCode).toHaveBeenCalledTimes(1);
      expect(mentionsRetry()).toBe(retrying);
    }
  );

  it("勾选自动连接立即保存，不必再点连接", async () => {
    mockConfig(true);
    render(<DevToolsSection register={() => () => {}} />);
    await screen.findByDisplayValue("ws://localhost:8642");
    fireEvent.click(screen.getByTestId("vscode_reconnect"));

    expect(set).toHaveBeenCalledWith("vscode_reconnect", false);
    expect(connectVSCode).not.toHaveBeenCalled();
  });

  it("点击连接写入配置并连接 VSCode 服务", async () => {
    get.mockImplementation((key: string) => {
      if (key === "vscode_url") return Promise.resolve("ws://localhost:8642");
      if (key === "vscode_reconnect") return Promise.resolve(true);
      return Promise.resolve("");
    });
    render(<DevToolsSection register={() => () => {}} />);
    expect(await screen.findByDisplayValue("ws://localhost:8642")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByTestId("vscode_connect")));
    expect(set).toHaveBeenCalledWith("vscode_url", "ws://localhost:8642");
    expect(set).toHaveBeenCalledWith("vscode_reconnect", true);
    expect(connectVSCode).toHaveBeenCalledWith({ url: "ws://localhost:8642", reconnect: true });
  });
});
