import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { act, cleanup, screen, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { notify } from "@App/pages/components/ui/toast";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { renderWithTooltip as render } from "@Tests/renderWithTooltip";

// 资源数据走后台消息，统一打桩；用 hoisted 以便在 vi.mock 工厂内引用
const { fetchScript, getScriptResources, getResourceChunk, deleteResource } = vi.hoisted(() => ({
  fetchScript: vi.fn(),
  getScriptResources: vi.fn(),
  getResourceChunk: vi.fn(),
  deleteResource: vi.fn(),
}));
vi.mock("@App/pages/store/features/script", () => ({
  fetchScript,
  resourceClient: { getScriptResources, getResourceChunk, deleteResource },
}));
vi.mock("./ResourceCodeViewer", () => ({
  ResourceCodeViewer: ({ value }: { value: string }) => <pre>{value}</pre>,
}));

import ResourcePane, { invalidateResourcePane, usePreloadResourcePane } from "./ResourcePane";

const sampleResources = () => [
  {
    key: "https://cdn.test/jquery.min.js",
    url: "https://cdn.test/jquery.min.js",
    type: "require",
    contentType: "application/javascript",
    byteSize: 8,
  },
  {
    key: "ThemeStyles",
    url: "https://cdn.test/theme.css",
    type: "resource",
    contentType: "text/css",
    byteSize: 6,
  },
];

const samplePage = () => ({ items: sampleResources(), offset: 0, limit: 100, total: 2 });

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  vi.clearAllMocks();
  fetchScript.mockResolvedValue({ uuid: "u1", name: "脚本A" });
  getScriptResources.mockResolvedValue(samplePage());
  getResourceChunk.mockResolvedValue({
    url: "https://cdn.test/jquery.min.js",
    offset: 0,
    length: 8,
    total: 8,
    base64: "dmFyIGE9MTs=",
  });
  deleteResource.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  invalidateResourcePane();
  vi.restoreAllMocks();
});

describe("ResourcePane 资源面板", () => {
  it("应按资源类型展示主标识，并同时显示实际来源 URL", async () => {
    render(<ResourcePane uuid="u1" />);
    expect(await screen.findByText("jquery.min.js")).toBeInTheDocument();
    expect(screen.getByTitle("https://cdn.test/jquery.min.js")).toHaveTextContent("https://cdn.test/jquery.min.js");
    expect(screen.getByText("ThemeStyles")).toBeInTheDocument();
    expect(screen.getByTitle("https://cdn.test/theme.css")).toHaveTextContent("https://cdn.test/theme.css");
    expect(screen.getByText("@require")).toBeInTheDocument();
    expect(screen.getByText("@resource")).toBeInTheDocument();
    expect(screen.getByText("application/javascript")).toBeInTheDocument();
  });

  it("两个同名 require 文件应通过各自的完整来源 URL 区分", async () => {
    const resources = [
      {
        ...sampleResources()[0],
        key: "https://cdn.jsdelivr.net/gh/WhiteSevs/cover@abc123/index.js",
        url: "https://cdn.jsdelivr.net/gh/WhiteSevs/cover@abc123/index.js",
      },
      {
        ...sampleResources()[0],
        key: "https://fastly.jsdelivr.net/npm/cover@1.2.3/index.js",
        url: "https://fastly.jsdelivr.net/npm/cover@1.2.3/index.js",
      },
    ];
    getScriptResources.mockResolvedValue({ items: resources, offset: 0, limit: 100, total: 2 });

    render(<ResourcePane uuid="u1" />);

    expect(await screen.findAllByText("index.js")).toHaveLength(2);
    for (const resource of resources) {
      expect(screen.getByTitle(resource.url)).toHaveTextContent(resource.url);
    }
  });

  it("初始资源列表只加载元数据，点击 View 后才读取选中资源的缓存内容", async () => {
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");

    expect(getResourceChunk).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByLabelText(t("editor:view_resource"))[0]);

    expect(await screen.findByText("var a=1;")).toBeInTheDocument();
    expect(getResourceChunk).toHaveBeenCalledWith({
      uuid: "u1",
      url: "https://cdn.test/jquery.min.js",
      offset: 0,
      length: 8,
    });
  });

  it("搜索应匹配来源 URL", async () => {
    const resources = [
      {
        ...sampleResources()[0],
        key: "https://cdn.jsdelivr.net/gh/WhiteSevs/cover@abc123/index.js",
        url: "https://cdn.jsdelivr.net/gh/WhiteSevs/cover@abc123/index.js",
      },
      sampleResources()[1],
    ];
    getScriptResources.mockResolvedValue({ items: resources, offset: 0, limit: 100, total: 2 });
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("index.js");

    fireEvent.change(screen.getByPlaceholderText(t("editor:search_resource")), { target: { value: "WhiteSevs" } });

    expect(screen.getByText("index.js")).toBeInTheDocument();
    expect(screen.queryByText("ThemeStyles")).toBeNull();
  });

  it("资源操作应提供可访问的 View、Download 和 Delete 名称", async () => {
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");

    expect(screen.getAllByLabelText(t("editor:view_resource"))).toHaveLength(2);
    expect(screen.getAllByLabelText(t("download"))).toHaveLength(2);
    expect(screen.getAllByLabelText(t("delete"))).toHaveLength(2);
  });

  it("下载应按元数据请求脚本绑定的资源块", async () => {
    const downloadSpy = vi.spyOn(chrome.downloads, "download").mockResolvedValue(undefined);
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");

    fireEvent.click(screen.getAllByLabelText(t("download"))[0]);

    await waitFor(() =>
      expect(getResourceChunk).toHaveBeenCalledWith({
        uuid: "u1",
        url: "https://cdn.test/jquery.min.js",
        offset: 0,
        length: 8,
      })
    );
    expect(downloadSpy).toHaveBeenCalledWith(expect.objectContaining({ filename: "jquery.min.js", saveAs: true }));
  });

  it("资源大于单块时应按 offset 续取并拼回完整内容", async () => {
    // 服务端按块回传，客户端必须用 chunk.length 推进 offset，否则下载到的文件会截断或重复
    getResourceChunk.mockImplementation(({ offset }: { offset: number }) =>
      Promise.resolve({
        url: "https://cdn.test/jquery.min.js",
        offset,
        length: 4,
        total: 8,
        base64: offset === 0 ? "dmFyIA==" : "YT0xOw==",
      })
    );
    vi.spyOn(chrome.downloads, "download").mockResolvedValue(undefined);
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:resource-pane");
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");

    fireEvent.click(screen.getAllByLabelText(t("download"))[0]);

    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    expect(getResourceChunk.mock.calls.map(([params]) => params.offset)).toEqual([0, 4]);
    const blobs = createObjectURL.mock.calls
      .map(([value]) => value)
      .filter((value): value is Blob => value instanceof Blob);
    expect(blobs).toHaveLength(1);
    await expect(blobs[0].text()).resolves.toBe("var a=1;");
  });

  it("资源块与列表元数据不一致时应报错且不触发下载", async () => {
    getResourceChunk.mockResolvedValue({
      url: "https://cdn.test/jquery.min.js",
      offset: 0,
      length: 4,
      total: 4, // 与列表里的 byteSize: 8 不一致，说明资源在两次请求之间被改写
      base64: "dmFyIA==",
    });
    const downloadSpy = vi.spyOn(chrome.downloads, "download").mockResolvedValue(undefined);
    const toastError = vi.spyOn(notify, "error");
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");

    fireEvent.click(screen.getAllByLabelText(t("download"))[0]);

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it("列表分页应按 nextOffset 续取并合并展示", async () => {
    getScriptResources
      .mockResolvedValueOnce({ items: [sampleResources()[0]], offset: 0, limit: 1, total: 2, nextOffset: 1 })
      .mockResolvedValueOnce({ items: [sampleResources()[1]], offset: 1, limit: 1, total: 2 });

    render(<ResourcePane uuid="u1" />);

    expect(await screen.findByText("jquery.min.js")).toBeInTheDocument();
    expect(await screen.findByText("ThemeStyles")).toBeInTheDocument();
    expect(getScriptResources.mock.calls.map(([, offset]) => offset)).toEqual([0, 1]);
  });

  it("行内删除应二次确认后才调用 deleteResource 并移除该行", async () => {
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");
    const delButtons = screen.getAllByLabelText(t("delete"));
    fireEvent.click(delButtons[0]);
    // 点击删除按钮仅弹出确认气泡，未确认前不应删除
    expect(deleteResource).not.toHaveBeenCalled();
    expect(screen.getByText(t("confirm_delete_resource"))).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByTestId("popconfirm-confirm")));
    expect(deleteResource).toHaveBeenCalledWith("https://cdn.test/jquery.min.js");
    expect(screen.queryByText("jquery.min.js")).toBeNull();
  });

  it("清空应对每个资源调用删除并清空列表", async () => {
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");
    fireEvent.click(screen.getByText(t("clear"), { selector: "button" }));
    await act(async () => fireEvent.click(screen.getByText(t("confirm"), { selector: "button" })));
    expect(deleteResource).toHaveBeenCalledTimes(2);
    expect(screen.getByText(t("no_data"))).toBeInTheDocument();
  });

  // 资源记录按 URL 共用：第一次删除后记录已不存在，再删一次会报错，使清空显示为失败
  it("同一 URL 同时以 @require 与 @resource 声明时，清空只删除一次", async () => {
    const [required, named] = sampleResources();
    getScriptResources.mockResolvedValue({
      ...samplePage(),
      items: [required, { ...named, url: required.url }],
    });
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");
    fireEvent.click(screen.getByText(t("clear"), { selector: "button" }));
    await act(async () => fireEvent.click(screen.getByText(t("confirm"), { selector: "button" })));
    expect(deleteResource.mock.calls).toEqual([[required.url]]);
    expect(screen.getByText(t("no_data"))).toBeInTheDocument();
  });

  it("搜索应按资源名称过滤资源", async () => {
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");
    fireEvent.change(screen.getByPlaceholderText(t("editor:search_resource")), { target: { value: "theme" } });
    expect(screen.queryByText("jquery.min.js")).toBeNull();
    expect(screen.getByText("ThemeStyles")).toBeInTheDocument();
  });

  it("无资源时应展示空状态", async () => {
    getScriptResources.mockResolvedValue({ items: [], offset: 0, limit: 100, total: 0 });
    render(<ResourcePane uuid="u1" />);
    expect(await screen.findByText(t("no_data"))).toBeInTheDocument();
  });

  it("卸载后重挂载同一脚本应复用预加载资源", async () => {
    const first = render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");
    first.unmount();
    render(<ResourcePane uuid="u1" />);

    expect(screen.getByText("jquery.min.js")).toBeInTheDocument();
    expect(getScriptResources).toHaveBeenCalledOnce();
  });

  it("缓存失效后应重新加载同一脚本的资源", async () => {
    render(<ResourcePane uuid="u1" />);
    await screen.findByText("jquery.min.js");
    getScriptResources.mockResolvedValue({ items: [], offset: 0, limit: 100, total: 0 });

    invalidateResourcePane("u1");

    expect(await screen.findByText(t("no_data"))).toBeInTheDocument();
    expect(getScriptResources).toHaveBeenCalledTimes(2);
  });

  it("预加载切换脚本不应在渲染阶段更新订阅", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    function Shell({ uuid }: { uuid: string }) {
      usePreloadResourcePane(uuid);
      return <ResourcePane uuid={uuid} />;
    }

    const view = render(<Shell uuid="u1" />);
    await screen.findByText("jquery.min.js");
    view.rerender(<Shell uuid="u2" />);
    await waitFor(() => expect(getScriptResources).toHaveBeenCalledTimes(2));

    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("预加载失败应展示错误而不是产生未处理拒绝", async () => {
    const toastError = vi.spyOn(notify, "error");
    fetchScript.mockRejectedValue(new Error("boom"));

    renderHook(() => usePreloadResourcePane("u1"));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining("boom")));
  });

  it("未保存脚本不存在时不应读取资源或展示错误", async () => {
    const toastError = vi.spyOn(notify, "error");
    fetchScript.mockResolvedValue(null);

    renderHook(() => usePreloadResourcePane("new-script"));

    await waitFor(() => expect(fetchScript).toHaveBeenCalledWith("new-script"));
    expect(getScriptResources).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("预加载取消不应展示错误", async () => {
    let resolveFirst!: (resources: ReturnType<typeof samplePage>) => void;
    getScriptResources
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce(samplePage());
    const toastError = vi.spyOn(notify, "error");

    const { rerender } = renderHook(({ uuid }) => usePreloadResourcePane(uuid), {
      initialProps: { uuid: "u1" },
    });
    await waitFor(() => expect(getScriptResources).toHaveBeenCalledTimes(1));
    rerender({ uuid: "u2" });
    await waitFor(() => expect(getScriptResources).toHaveBeenCalledTimes(2));
    await act(async () => resolveFirst(samplePage()));

    expect(toastError).not.toHaveBeenCalled();
  });

  it("预加载器卸载后应清除同一脚本的缓存", async () => {
    const preloader = renderHook(() => usePreloadResourcePane("u1"));
    await waitFor(() => expect(getScriptResources).toHaveBeenCalledTimes(1));
    preloader.unmount();
    getScriptResources.mockResolvedValue({ items: [], offset: 0, limit: 100, total: 0 });

    render(<ResourcePane uuid="u1" />);

    expect(await screen.findByText(t("no_data"))).toBeInTheDocument();
    expect(getScriptResources).toHaveBeenCalledTimes(2);
  });
});
