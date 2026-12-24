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
vi.mock("./tabs/CodePane", () => ({
  CodePane: ({
    onChange,
    onSave,
    tab,
  }: {
    onChange: (code: string) => void;
    onSave: (script: Script, editor: { getValue: () => string }) => void;
    tab: { script: Script };
  }) => (
    <>
      <button data-testid="change" onClick={() => onChange("changed code")} />
      <button data-testid="save" onClick={() => onSave(tab.script, { getValue: () => "updated code" })} />
    </>
  ),
}));
vi.mock("./ScriptListPanel", () => ({
  default: ({ onDelete }: { onDelete: (script: Script) => void }) => (
    <button data-testid="panel-delete" onClick={() => onDelete(script)} />
  ),
}));
vi.mock("./EditorTabs", () => ({ default: () => null }));
vi.mock("./EditorToolbar", () => ({
  default: ({ onPreloadSubView }: { onPreloadSubView: (view: "storage") => void }) => (
    <button data-testid="preload-storage" onPointerEnter={() => onPreloadSubView("storage")} />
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
  default: () => null,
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
