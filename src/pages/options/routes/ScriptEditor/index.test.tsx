import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";

const {
  invalidateResourcePane,
  invalidateSettingsPane,
  invalidateStoragePane,
  preloadSettingsPane,
  preloadStoragePane,
  usePreloadSettingsPane,
  usePreloadStoragePane,
  saveScript,
} = vi.hoisted(() => ({
  invalidateResourcePane: vi.fn(),
  invalidateSettingsPane: vi.fn(),
  invalidateStoragePane: vi.fn(),
  preloadSettingsPane: vi.fn(() => Promise.resolve()),
  preloadStoragePane: vi.fn(() => Promise.resolve()),
  usePreloadStoragePane: vi.fn(() => Promise.resolve()),
  usePreloadSettingsPane: vi.fn(),
  saveScript: vi.fn(),
}));

const script = {
  uuid: "u1",
  name: "脚本A",
  namespace: "ns",
  metadata: { name: ["脚本A"] },
  type: SCRIPT_TYPE_NORMAL,
  status: SCRIPT_STATUS_ENABLE,
  sort: 0,
  runStatus: "complete",
  createtime: 100,
  updatetime: 100,
  checktime: 0,
} as unknown as Script;

const scriptData = vi.hoisted(() => ({
  loadingList: false,
  scriptListError: undefined as unknown,
  reloadScriptList: vi.fn(),
}));

vi.mock("@App/pages/options/routes/ScriptList/hooks", () => ({
  useScriptDataManagement: () => ({
    scriptList: [script],
    setScriptList: vi.fn(),
    loadingList: scriptData.loadingList,
    scriptListError: scriptData.scriptListError,
    reloadScriptList: scriptData.reloadScriptList,
  }),
}));

vi.mock("@App/pages/components/use-is-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@App/pages/store/features/script", () => ({
  runtimeClient: { runScript: vi.fn() },
  scriptClient: { install: vi.fn(), deletes: vi.fn() },
}));
vi.mock("./editorScriptLoaders", () => ({
  emptyScript: vi.fn(),
  loadScriptCode: vi.fn(async () => "code"),
}));
vi.mock("./saveScript", () => ({ saveScript, SAVE_CANCELED: "SAVE_CANCELED", SAVE_EMPTY_NAME: "SAVE_EMPTY_NAME" }));
vi.mock("./useActiveEditorFocus", () => ({ useActiveEditorFocus: vi.fn() }));
vi.mock("./tabs/ResourcePane", () => ({
  default: () => null,
  invalidateResourcePane,
  usePreloadResourcePane: vi.fn(),
}));
// 编辑器内容的替身：change 改它，保存读它，与真实 Monaco 的 getValue 同源
const editorValue = vi.hoisted(() => ({ current: "code" }));
vi.mock("./tabs/CodePane", async () => {
  const { useEffect } = await import("react");
  const fakeEditor = { getValue: () => editorValue.current };
  return {
    CodePane: function CodePaneMock({
      onChange,
      onSave,
      onMount,
      tab,
    }: {
      onChange: (code: string) => void;
      onSave: (script: Script, editor: { getValue: () => string }) => void;
      onMount: (editor: { getValue: () => string }) => void;
      tab: { script: Script };
    }) {
      useEffect(() => {
        onMount(fakeEditor);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      const change = (code: string) => {
        editorValue.current = code;
        onChange(code);
      };
      return (
        <>
          <button data-testid="change" onClick={() => change("changed code")} />
          <button data-testid="change-again" onClick={() => change("changed again")} />
          <button data-testid="save" onClick={() => onSave(tab.script, fakeEditor)} />
        </>
      );
    },
  };
});
vi.mock("./ScriptListPanel", () => ({ default: () => null }));
vi.mock("./EditorTabs", () => ({ default: () => null }));
vi.mock("./EditorToolbar", () => ({
  default: ({
    onPreloadSubView,
    onSubView,
    saveState,
  }: {
    onPreloadSubView: (view: "storage") => void;
    onSubView: (view: "storage") => void;
    saveState: string;
  }) => (
    <>
      <button data-testid="preload-storage" onPointerEnter={() => onPreloadSubView("storage")} />
      <button data-testid="open-storage" onClick={() => onSubView("storage")} />
      <span data-testid="save-state">{saveState}</span>
    </>
  ),
}));
vi.mock("./EditorStatusBar", () => ({ default: () => null }));
vi.mock("./MobileEditor", () => ({ default: () => null }));
vi.mock("./tabs/SettingsPane", () => ({
  default: () => null,
  invalidateSettingsPane,
  preloadSettingsPane,
  usePreloadSettingsPane,
}));
vi.mock("./tabs/StoragePane", () => ({
  default: () => <textarea aria-label="storage-editor" />,
  invalidateStoragePane,
  preloadStoragePane,
  usePreloadStoragePane,
}));
vi.mock("@App/pages/components/ui/alert-dialog", () => ({
  AlertDialog: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogAction: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
  AlertDialogCancel: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => children,
}));

import ScriptEditor from "./index";

beforeEach(() => {
  editorValue.current = "code";
  saveScript.mockResolvedValue({ script, updated: true, updatetime: 200 });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  scriptData.loadingList = false;
  scriptData.scriptListError = undefined;
});

const renderEditor = () => {
  const router = createMemoryRouter([{ path: "/script/editor/:uuid", element: <ScriptEditor /> }], {
    initialEntries: ["/script/editor/u1"],
  });
  return render(<RouterProvider router={router} />);
};

describe("ScriptEditor 延迟面板缓存", () => {
  it("保存成功后应使当前脚本的资源、设置与储存缓存失效", async () => {
    renderEditor();
    const save = await screen.findByTestId("save");
    await act(async () => fireEvent.click(save));

    expect(invalidateResourcePane).toHaveBeenCalledWith("u1");
    expect(invalidateSettingsPane).toHaveBeenCalledWith("u1");
    expect(invalidateStoragePane).toHaveBeenCalledWith("u1");
  });

  it("保存失败时不应使资源缓存失效", async () => {
    saveScript.mockRejectedValue(new Error("boom"));
    renderEditor();
    const save = await screen.findByTestId("save");
    await act(async () => fireEvent.click(save));

    expect(saveScript).toHaveBeenCalledOnce();
    expect(invalidateResourcePane).not.toHaveBeenCalled();
    expect(invalidateSettingsPane).not.toHaveBeenCalled();
    expect(invalidateStoragePane).not.toHaveBeenCalled();
  });

  it("悬浮储存标签时应以当前脚本 UUID 启动预加载", async () => {
    renderEditor();
    // 工具栏（preload-storage）先于脚本异步加载渲染；须等 tab 就绪（save 出现）后 activeUuid 才是 u1
    await screen.findByTestId("save");

    fireEvent.pointerEnter(await screen.findByTestId("preload-storage"));

    expect(preloadStoragePane).toHaveBeenCalledWith("u1");
  });
});

describe("ScriptEditor 未保存导航保护", () => {
  it("脚本有改动时应阻止页内导航，确认后才离开编辑器", async () => {
    const router = createMemoryRouter(
      [
        { path: "/script/editor/:uuid", element: <ScriptEditor /> },
        { path: "/settings", element: <div data-testid="settings-page" /> },
      ],
      { initialEntries: ["/script/editor/u1"] }
    );
    render(<RouterProvider router={router} />);

    fireEvent.click(await screen.findByTestId("change"));
    await act(async () => void router.navigate("/settings"));

    expect(router.state.location.pathname).toBe("/script/editor/u1");
    expect(screen.getByText("editor:script_modified_close_confirm")).toBeInTheDocument();

    fireEvent.click(screen.getByText("editor:confirm"));

    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
  });
});

describe("ScriptEditor 脚本列表加载", () => {
  it("列表未返回前编辑区应显示加载状态而不是空白", async () => {
    scriptData.loadingList = true;
    renderEditor();

    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.queryByTestId("save")).not.toBeInTheDocument();
  });

  it("列表读取失败时应显示错误并允许重试", async () => {
    scriptData.loadingList = false;
    scriptData.scriptListError = new Error("list failed");
    renderEditor();

    expect(await screen.findByText("list failed")).toBeInTheDocument();
    expect(screen.queryByTestId("save")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "editor:retry" }));

    expect(scriptData.reloadScriptList).toHaveBeenCalledTimes(1);
  });
});

describe("ScriptEditor 全局保存快捷键与保存状态", () => {
  const pressSave = (target: Element | Window = window, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(target, { key: "s", code: "KeyS", ctrlKey: true, ...init });

  it("焦点不在代码区时 Ctrl+S 保存改动，并阻止浏览器弹出保存网页", async () => {
    renderEditor();
    fireEvent.click(await screen.findByTestId("change"));
    expect(screen.getByTestId("save-state")).toHaveTextContent("unsaved");

    let notPrevented = true;
    await act(async () => {
      notPrevented = pressSave();
    });

    expect(notPrevented).toBe(false);
    expect(saveScript).toHaveBeenCalledOnce();
    expect(saveScript.mock.calls[0][1]).toBe("changed code");
    expect(screen.getByTestId("save-state")).toHaveTextContent("saved");
  });

  it("没有改动时不重复安装脚本，但仍阻止浏览器默认行为", async () => {
    renderEditor();
    await screen.findByTestId("save");
    expect(pressSave()).toBe(false);
    expect(saveScript).not.toHaveBeenCalled();
  });

  it("代码编辑器已处理过的按键不再保存第二次", async () => {
    renderEditor();
    fireEvent.click(await screen.findByTestId("change"));
    const editorNode = screen.getByTestId("change");
    editorNode.addEventListener("keydown", (e) => e.preventDefault());
    await act(async () => void pressSave(editorNode));
    expect(saveScript).not.toHaveBeenCalled();
  });

  it("保存未完成时再次触发不会并发保存，期间的新改动仍标为未保存", async () => {
    let finish!: (v: unknown) => void;
    saveScript.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderEditor();
    fireEvent.click(await screen.findByTestId("change"));
    await act(async () => void pressSave());
    expect(screen.getByTestId("save-state")).toHaveTextContent("saving");
    fireEvent.click(screen.getByTestId("change-again"));
    await act(async () => void pressSave());
    fireEvent.click(screen.getByTestId("save"));
    expect(saveScript).toHaveBeenCalledOnce();

    await act(async () => finish({ script, updated: true, updatetime: 200 }));
    expect(screen.getByTestId("save-state")).toHaveTextContent("unsaved");
  });

  it("子页的输入框里按 Ctrl+S 不会顺带保存代码", async () => {
    renderEditor();
    fireEvent.click(await screen.findByTestId("change"));
    fireEvent.click(screen.getByTestId("open-storage"));
    const input = await screen.findByLabelText("storage-editor");
    expect(pressSave(input)).toBe(false);
    expect(saveScript).not.toHaveBeenCalled();

    await act(async () => void pressSave());
    expect(saveScript).toHaveBeenCalledOnce();
  });

  it("弹窗打开时不在背后保存", async () => {
    renderEditor();
    fireEvent.click(await screen.findByTestId("change"));
    render(<div role="alertdialog" data-state="open" />);
    expect(pressSave()).toBe(false);
    expect(saveScript).not.toHaveBeenCalled();
  });

  it("编辑器自带的查找框不算弹窗，不妨碍保存", async () => {
    renderEditor();
    fireEvent.click(await screen.findByTestId("change"));
    // Monaco 的查找框以 role="dialog" 常驻 DOM，关闭后也不移除
    render(<div role="dialog" className="find-widget" aria-hidden="true" />);
    await act(async () => void pressSave());
    expect(saveScript).toHaveBeenCalledOnce();
  });
});
