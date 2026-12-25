import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";
import type { EditorTabsProps } from "./EditorTabs";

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
const { getConfig, notify, requestRestoreScripts } = vi.hoisted(() => ({
  getConfig: vi.fn(),
  notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  requestRestoreScripts: vi.fn(),
}));
vi.mock("@App/pages/store/global", async () => {
  const { createGlobalStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createGlobalStoreMock({ systemConfig: { get: getConfig } });
});
vi.mock("@App/pages/components/ui/toast", () => ({ notify }));
vi.mock("@App/pages/store/features/script", () => ({
  runtimeClient: { runScript: vi.fn() },
  scriptClient: { install: vi.fn(), deletes: vi.fn(() => Promise.resolve(true)) },
  requestRestoreScripts,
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
vi.mock("./ScriptListPanel", () => ({
  default: ({ onDelete }: { onDelete: (script: Script) => void }) => (
    <button data-testid="panel-delete" onClick={() => onDelete(script)} />
  ),
}));
vi.mock("./EditorTabs", () => ({
  default: ({ tabs, onNew, onActivate, onClose, onCloseOthers, onCloseLeft, onCloseRight }: EditorTabsProps) => (
    <>
      <button data-testid="new-tab" onClick={() => onNew()} />
      {tabs.map(({ uuid }) => (
        <div key={uuid} data-testid={`tab-${uuid}`}>
          <button data-testid={`activate-${uuid}`} onClick={() => onActivate(uuid)} />
          <button data-testid={`close-${uuid}`} onClick={() => onClose(uuid)} />
          <button data-testid={`close-others-${uuid}`} onClick={() => onCloseOthers(uuid)} />
          <button data-testid={`close-left-${uuid}`} onClick={() => onCloseLeft(uuid)} />
          <button data-testid={`close-right-${uuid}`} onClick={() => onCloseRight(uuid)} />
        </div>
      ))}
    </>
  ),
}));
vi.mock("./EditorToolbar", () => ({
  default: ({
    onPreloadSubView,
    onSubView,
    saveState,
    storageUnsaved,
  }: {
    onPreloadSubView: (view: "storage") => void;
    onSubView: (view: "code" | "storage") => void;
    saveState: string;
    storageUnsaved: boolean;
  }) => (
    <>
      <button data-testid="preload-storage" onPointerEnter={() => onPreloadSubView("storage")} />
      <button data-testid="view-storage" onClick={() => onSubView("storage")} />
      <button data-testid="view-code" onClick={() => onSubView("code")} />
      <span data-testid="save-state">{saveState}</span>
      {storageUnsaved && <span data-testid="storage-unsaved" />}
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
vi.mock("./tabs/StoragePane", async () => {
  const { useEffect } = await import("react");
  return {
    default: function StoragePaneMock({
      uuid,
      onDirtyChange,
    }: {
      uuid: string;
      onDirtyChange: (dirty: boolean) => void;
    }) {
      useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
      return (
        <>
          <textarea aria-label="storage-editor" />
          <button data-testid={`storage-edit-${uuid}`} onClick={() => onDirtyChange(true)} />
        </>
      );
    },
    invalidateStoragePane,
    preloadStoragePane,
    usePreloadStoragePane,
  };
});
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
import { emptyScript } from "./editorScriptLoaders";

beforeEach(() => {
  editorValue.current = "code";
  getConfig.mockResolvedValue(true);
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

describe("ScriptEditor 确认框被另一个确认框顶掉", () => {
  const renderWithSettings = async () => {
    const router = createMemoryRouter(
      [
        { path: "/script/editor/:uuid", element: <ScriptEditor /> },
        { path: "/settings", element: <div data-testid="settings-page" /> },
      ],
      { initialEntries: ["/script/editor/u1"] }
    );
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByTestId("change"));
    return { leave: () => act(async () => void router.navigate("/settings")) };
  };

  it("保存冲突确认框被离开确认框顶掉后按取消处理，仍能再次保存", async () => {
    saveScript.mockImplementationOnce(
      async (_script: Script, _code: string, deps: { confirm: (o: { kind: "edit" }) => Promise<boolean> }) => {
        if (!(await deps.confirm({ kind: "edit" }))) throw new Error("SAVE_CANCELED");
        return { script, updated: true, updatetime: 200 };
      }
    );
    const { leave } = await renderWithSettings();
    await act(async () => fireEvent.click(screen.getByTestId("save")));
    expect(document.body).toHaveTextContent("editor:edit_conflict");
    expect(screen.getByTestId("save-state")).toHaveTextContent("saving");

    await leave();
    expect(document.body).toHaveTextContent("editor:script_modified_close_confirm");
    await act(async () => fireEvent.click(screen.getByText("editor:cancel")));
    expect(screen.getByTestId("save-state")).toHaveTextContent("unsaved");

    await act(async () => fireEvent.click(screen.getByTestId("save")));
    expect(saveScript).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("save-state")).toHaveTextContent(/^saved$/);
  });

  it("离开确认框打开时再次触发离开，确认后仍能离开编辑器", async () => {
    const { leave } = await renderWithSettings();
    await leave();
    await leave();
    await act(async () => fireEvent.click(screen.getByText("editor:confirm")));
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
    fireEvent.click(screen.getByTestId("view-storage"));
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

describe("ScriptEditor 删除脚本", () => {
  const openConfirm = async () => {
    renderEditor();
    await screen.findByTestId("save");
    await act(async () => fireEvent.click(screen.getByTestId("panel-delete")));
  };
  const confirmDelete = () => act(async () => fireEvent.click(screen.getByText("delete")));

  it("回收站开启时说明可以还原，删除后可从提示中撤销", async () => {
    requestRestoreScripts.mockResolvedValue({ restored: ["u1"], conflicts: [] });
    await openConfirm();

    expect(document.body).toHaveTextContent("script:confirm_trash_script_content");
    await confirmDelete();

    expect(notify.success).toHaveBeenCalledWith(
      "script:trash_moved_single",
      expect.objectContaining({ description: "脚本A" })
    );
    await act(async () => notify.success.mock.calls[0][1].action.onClick());
    expect(requestRestoreScripts).toHaveBeenCalledWith(["u1"]);
    expect(notify.success).toHaveBeenLastCalledWith("script:trash_undo_success");
  });

  it("回收站关闭时仍提示无法撤销，删除后不提供撤销", async () => {
    getConfig.mockResolvedValue(false);
    await openConfirm();

    expect(document.body).toHaveTextContent("script:confirm_delete_script_content");
    await confirmDelete();

    expect(notify.success).toHaveBeenCalledWith("editor:delete_success");
  });
});

// 打开 u1，再依次新建 n1、n2（新标签插在激活标签之后，顺序为 u1 n1 n2），并改动 n1、n2
const openThreeTabs = async () => {
  for (const uuid of ["n1", "n2"]) {
    vi.mocked(emptyScript).mockResolvedValueOnce({
      uuid,
      script: { ...script, uuid, name: `脚本${uuid}`, metadata: { name: [`脚本${uuid}`] } },
      code: "",
      subView: "code",
      isChanged: false,
    });
  }
  renderEditor();
  await screen.findByTestId("tab-u1");
  fireEvent.click(screen.getByTestId("new-tab"));
  await screen.findByTestId("tab-n1");
  fireEvent.click(screen.getByTestId("new-tab"));
  await screen.findByTestId("tab-n2");
  const [, n1, n2] = screen.getAllByTestId("change");
  fireEvent.click(n1);
  fireEvent.click(n2);
};

describe("ScriptEditor 批量关闭标签页", () => {
  it.each([
    ["关闭其他", "close-others-u1", ["脚本n1", "脚本n2"]],
    ["关闭右侧", "close-right-n1", ["脚本n2"]],
    ["关闭左侧", "close-left-n2", ["脚本n1"]],
  ])("%s标签页前应列出未保存的脚本，取消后保留全部标签页", async (_name, action, names) => {
    await openThreeTabs();
    fireEvent.click(screen.getByTestId(action));

    const items = await screen.findAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual(names);

    await act(async () => fireEvent.click(screen.getByText("editor:cancel")));
    for (const uuid of ["u1", "n1", "n2"]) expect(screen.getByTestId(`tab-${uuid}`)).toBeInTheDocument();
  });

  it("确认放弃后才关闭其他标签页", async () => {
    await openThreeTabs();
    fireEvent.click(screen.getByTestId("close-others-u1"));
    await act(async () => fireEvent.click(screen.getByText("editor:discard_and_close")));

    expect(screen.getByTestId("tab-u1")).toBeInTheDocument();
    expect(screen.queryByTestId("tab-n1")).toBeNull();
    expect(screen.queryByTestId("tab-n2")).toBeNull();
  });

  it("要关闭的标签页都没有改动时直接关闭", async () => {
    await openThreeTabs();
    await act(async () => fireEvent.click(screen.getByTestId("close-left-n1")));

    expect(screen.queryByTestId("tab-u1")).toBeNull();
    expect(screen.getByTestId("tab-n1")).toBeInTheDocument();
  });
});

describe("ScriptEditor 储存批量编辑未保存", () => {
  const editStorage = async () => {
    // 工具栏先于脚本加载渲染，须等标签页打开后切换子页才有效
    await screen.findByTestId("tab-u1");
    fireEvent.click(screen.getByTestId("view-storage"));
    fireEvent.click(screen.getByTestId("storage-edit-u1"));
  };

  it("切换子页前应确认，取消后留在储存页", async () => {
    renderEditor();
    await editStorage();
    fireEvent.click(screen.getByTestId("view-code"));
    expect(await screen.findByText("editor:storage_unsaved_confirm")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByText("editor:cancel")));
    expect(screen.getByTestId("storage-edit-u1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("view-code"));
    await act(async () => fireEvent.click(await screen.findByText("editor:discard_changes")));
    expect(screen.queryByTestId("storage-edit-u1")).toBeNull();
  });

  it("新建或切换标签页前应确认，取消后不切换", async () => {
    renderEditor();
    await editStorage();
    fireEvent.click(screen.getByTestId("new-tab"));
    expect(await screen.findByText("editor:storage_unsaved_confirm")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByText("editor:cancel")));
    expect(emptyScript).not.toHaveBeenCalled();
  });

  it("编辑期间告知工具栏，放弃修改后撤下", async () => {
    renderEditor();
    await screen.findByTestId("tab-u1");
    expect(screen.queryByTestId("storage-unsaved")).toBeNull();
    await editStorage();
    expect(screen.getByTestId("storage-unsaved")).toBeInTheDocument();
    expect(screen.getByTestId("save-state")).toHaveTextContent("saved");

    fireEvent.click(screen.getByTestId("view-code"));
    await act(async () => fireEvent.click(await screen.findByText("editor:discard_changes")));
    expect(screen.queryByTestId("storage-unsaved")).toBeNull();
  });

  it("关闭该标签页前应确认", async () => {
    renderEditor();
    await editStorage();
    fireEvent.click(screen.getByTestId("close-u1"));
    expect(await screen.findByText("editor:script_modified_close_confirm")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByText("editor:cancel")));
    expect(screen.getByTestId("tab-u1")).toBeInTheDocument();
  });
});
