import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { act, cleanup, screen, fireEvent, within } from "@testing-library/react";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { renderWithTooltip as render } from "@Tests/renderWithTooltip";

// 储存数据走后台消息，统一打桩；用 hoisted 以便在 vi.mock 工厂内引用
const { fetchScript, getScriptValue, setScriptValue, setScriptValues } = vi.hoisted(() => ({
  fetchScript: vi.fn(),
  getScriptValue: vi.fn(),
  setScriptValue: vi.fn(),
  setScriptValues: vi.fn(),
}));
vi.mock("@App/pages/store/features/script", () => ({
  fetchScript,
  valueClient: { getScriptValue, setScriptValue, setScriptValues },
}));
// 储存变更来自 chrome.storage.onChanged；这里直接触发订阅回调
const valueChange = vi.hoisted(() => ({ emit: () => {}, unsubscribe: vi.fn() }));
vi.mock("@App/pages/store/features/value_change", () => ({
  subscribeScriptValueChange: (_storageName: string, cb: () => void) => {
    valueChange.emit = cb;
    return valueChange.unsubscribe;
  },
}));
vi.mock("@App/pages/components/ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./StorageValueEditor", () => ({
  StorageValueEditor: ({
    id,
    value,
    language,
    ariaLabel,
    onChange,
  }: {
    id: string;
    value: string;
    language: string;
    ariaLabel: string;
    onChange: (value: string) => void;
  }) => (
    <textarea
      aria-label={ariaLabel}
      data-testid={
        id.startsWith("storage-batch-editor-") ? "storage-batch-monaco-editor" : "storage-value-monaco-editor"
      }
      data-language={language}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
    />
  ),
}));

import { notify } from "@App/pages/components/ui/toast";
import { R_UNDEFINED } from "@App/pkg/utils/message_value";
import StoragePane, { invalidateStoragePane, preloadStoragePane } from "./StoragePane";

const sampleValues = () => ({ token: "abc", count: 42, enabled: true, config: { a: 1 } });

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  vi.clearAllMocks();
  fetchScript.mockResolvedValue({ uuid: "u1", name: "脚本A" });
  getScriptValue.mockResolvedValue(sampleValues());
  setScriptValue.mockResolvedValue(undefined);
  setScriptValues.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  invalidateStoragePane();
});

describe("StoragePane 储存面板", () => {
  it("未保存脚本不存在时应返回空结果且不读取储存值", async () => {
    fetchScript.mockResolvedValue(null);

    await expect(preloadStoragePane("new-script")).resolves.toEqual([]);

    expect(getScriptValue).not.toHaveBeenCalled();
  });

  it("读取脚本失败时应向调用方传播错误", async () => {
    fetchScript.mockRejectedValue(new Error("boom"));

    await expect(preloadStoragePane("u1")).rejects.toThrow("boom");
  });

  it("预加载后挂载应复用同一份储存数据", async () => {
    await preloadStoragePane("u1");
    render(<StoragePane uuid="u1" storageName="u1" />);

    expect(screen.getByText("token")).toBeInTheDocument();
    expect(fetchScript).toHaveBeenCalledOnce();
    expect(getScriptValue).toHaveBeenCalledOnce();
  });

  it("卸载后应清除缓存以避免复用外部脚本修改前的数据", async () => {
    const first = render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    first.unmount();
    getScriptValue.mockResolvedValue({});

    render(<StoragePane uuid="u1" storageName="u1" />);

    expect(await screen.findByText(t("no_data"))).toBeInTheDocument();
    expect(getScriptValue).toHaveBeenCalledTimes(2);
  });

  it("应加载并展示 key / value / 类型", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    expect(await screen.findByText("token")).toBeInTheDocument();
    expect(screen.getByText("count")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
    // 类型列：每个值类型各一次
    expect(screen.getByText("number")).toBeInTheDocument();
    expect(screen.getByText("boolean")).toBeInTheDocument();
    expect(screen.getByText("object")).toBeInTheDocument();
  });

  it("类型徽章应按值类型着色（string/number/boolean/object 各异）", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    // 每种值类型对应设计稿独立的胶囊配色令牌
    expect(screen.getByText("string")).toHaveClass("text-type-string-fg");
    expect(screen.getByText("number")).toHaveClass("text-type-number-fg");
    expect(screen.getByText("boolean")).toHaveClass("text-type-boolean-fg");
    expect(screen.getByText("object")).toHaveClass("text-type-object-fg");
  });

  it("删除应以 undefined 调用 setScriptValue 并移除该行", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    await act(async () => fireEvent.click(screen.getAllByLabelText(t("delete"))[0]));
    expect(setScriptValue).toHaveBeenCalledWith(expect.objectContaining({ key: "token", value: undefined }));
    expect(screen.queryByText("token")).toBeNull();
  });

  it("添加：填写 key/value 后保存应调用 setScriptValue 并新增行", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    fireEvent.click(screen.getByText(t("add"), { selector: "button" }));
    fireEvent.change(screen.getByPlaceholderText(t("editor:key_placeholder")), { target: { value: "newKey" } });
    fireEvent.change(screen.getByLabelText(t("editor:value_placeholder")), { target: { value: "hello" } });
    await act(async () => fireEvent.click(screen.getByText(t("save"), { selector: "button" })));
    expect(setScriptValue).toHaveBeenCalledWith(expect.objectContaining({ key: "newKey", value: "hello" }));
    expect(await screen.findByText("newKey")).toBeInTheDocument();
  });

  it("编辑数字类型：保存应把字符串转换为 number 再 setScriptValue", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("count");
    // count 行的编辑按钮（第二行）
    fireEvent.click(screen.getAllByLabelText(t("edit"))[1]);
    const valueBox = screen.getByLabelText(t("editor:value_placeholder"));
    fireEvent.change(valueBox, { target: { value: "100" } });
    await act(async () => fireEvent.click(screen.getByText(t("save"), { selector: "button" })));
    expect(setScriptValue).toHaveBeenCalledWith(expect.objectContaining({ key: "count", value: 100 }));
  });

  it("单独编辑应使用 Monaco 编辑器并按对象类型启用 JSON 语言", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("config");

    fireEvent.click(screen.getAllByLabelText(t("edit"))[3]);

    const editor = screen.getByTestId("storage-value-monaco-editor");
    expect(editor).toHaveAttribute("data-language", "json");
    expect((editor as HTMLTextAreaElement).value).toContain('"a": 1');
  });

  it("清空应以 isReplace 空键值对调用 setScriptValues 并清空列表", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    fireEvent.click(screen.getByText(t("clear"), { selector: "button" }));
    await act(async () => fireEvent.click(screen.getByText(t("confirm"), { selector: "button" })));
    expect(setScriptValues).toHaveBeenCalledWith(expect.objectContaining({ isReplace: true, keyValuePairs: [] }));
    expect(screen.getByText(t("no_data"))).toBeInTheDocument();
  });

  it("批量编辑：进入 JSON 模式展示数据，保存只提交改动过的键，删掉的键写为 undefined", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    fireEvent.click(screen.getByText(t("editor:batch_edit"), { selector: "button" }));
    const editor = screen.getByTestId("storage-batch-monaco-editor");
    expect(editor).toHaveAttribute("data-language", "json");
    expect((editor as HTMLTextAreaElement).value).toContain("token");
    fireEvent.change(editor, { target: { value: '{"count": 43, "enabled": true, "config": {"a": 1}, "onlyKey": 1}' } });
    await act(async () => fireEvent.click(screen.getByText(t("save"), { selector: "button" })));
    expect(setScriptValues).toHaveBeenCalledWith(
      expect.objectContaining({
        isReplace: false,
        keyValuePairs: [
          ["count", [0, 43]],
          ["onlyKey", [0, 1]],
          ["token", R_UNDEFINED],
        ],
      })
    );
  });

  it("无数据时也应允许进入批量编辑并从空对象新增储存值", async () => {
    getScriptValue.mockResolvedValue({});
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText(t("no_data"));

    fireEvent.click(screen.getByText(t("editor:batch_edit"), { selector: "button" }));
    const editor = screen.getByTestId("storage-batch-monaco-editor");
    expect((editor as HTMLTextAreaElement).value).toBe("{}");

    fireEvent.change(editor, { target: { value: '{"newKey": "hello"}' } });
    await act(async () => fireEvent.click(screen.getByText(t("save"), { selector: "button" })));

    expect(setScriptValues).toHaveBeenCalledWith(
      expect.objectContaining({
        isReplace: false,
        keyValuePairs: [["newKey", [0, "hello"]]],
      })
    );
    expect(await screen.findByText("newKey")).toBeInTheDocument();
  });
});

describe("StoragePane 批量编辑期间的改动保护", () => {
  const onDirtyChange = vi.fn();
  const confirmDiscard = vi.fn();
  const editorOf = () => screen.getByTestId("storage-batch-monaco-editor") as HTMLTextAreaElement;
  const enterBatch = async () => {
    const view = render(
      <StoragePane uuid="u1" storageName="u1" onDirtyChange={onDirtyChange} confirmDiscard={confirmDiscard} />
    );
    await screen.findByText("token");
    fireEvent.click(screen.getByText(t("editor:batch_edit"), { selector: "button" }));
    return view;
  };
  const editToken = (value: string) =>
    fireEvent.change(editorOf(), { target: { value: JSON.stringify({ ...sampleValues(), token: value }) } });
  const save = () => act(async () => fireEvent.click(screen.getByText(t("save"), { selector: "button" })));

  it("没有改动时保存不写入，直接回到列表", async () => {
    await enterBatch();
    await save();
    expect(setScriptValues).not.toHaveBeenCalled();
    expect(screen.queryByTestId("storage-batch-monaco-editor")).toBeNull();
  });

  it("脚本写入新值时提示有更新的键，载入后保留用户自己的改动", async () => {
    await enterBatch();
    editToken("mine");
    getScriptValue.mockResolvedValue({ ...sampleValues(), count: 99 });
    act(() => valueChange.emit());

    expect(await screen.findByText(t("editor:storage_changed_by_script", { keys: "count" }))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: t("editor:storage_load_latest") }));

    expect(JSON.parse(editorOf().value)).toEqual({ ...sampleValues(), count: 99, token: "mine" });
    expect(screen.queryByRole("button", { name: t("editor:storage_load_latest") })).toBeNull();
    await save();
    expect(setScriptValues).toHaveBeenCalledWith(
      expect.objectContaining({ isReplace: false, keyValuePairs: [["token", [0, "mine"]]] })
    );
  });

  it("写入失败时保留编辑内容并提示原因，不提示成功", async () => {
    setScriptValues.mockRejectedValue("script not found");
    await enterBatch();
    editToken("mine");
    await save();
    expect(JSON.parse(editorOf().value).token).toBe("mine");
    expect(notify.error).toHaveBeenCalledWith(`${t("editor:save_failed")}: script not found`);
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("内容不是 JSON 对象时拒绝保存", async () => {
    await enterBatch();
    fireEvent.change(editorOf(), { target: { value: "[1, 2]" } });
    await save();
    expect(notify.error).toHaveBeenCalledWith(t("editor:storage_batch_not_object"));
    expect(setScriptValues).not.toHaveBeenCalled();
  });

  it("上报未保存状态：编辑后为 true，保存后为 false", async () => {
    await enterBatch();
    editToken("mine");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await save();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("带着未保存内容卸载后不再上报为未保存", async () => {
    const view = await enterBatch();
    editToken("mine");
    view.unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("切回单独编辑前先确认，拒绝则留在批量编辑", async () => {
    confirmDiscard.mockResolvedValue(false);
    await enterBatch();
    editToken("mine");
    await act(async () => fireEvent.click(screen.getByText(t("editor:individual_edit"), { selector: "button" })));
    expect(confirmDiscard).toHaveBeenCalledOnce();
    expect(JSON.parse(editorOf().value).token).toBe("mine");
  });
});

describe("StoragePane 写入结果", () => {
  it("添加失败时保留对话框与内容，不新增行也不提示成功", async () => {
    setScriptValue.mockRejectedValue("script not found");
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("token");
    fireEvent.click(screen.getByText(t("add"), { selector: "button" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText(t("editor:key_placeholder")), { target: { value: "newKey" } });
    await act(async () => fireEvent.click(within(dialog).getByText(t("save"), { selector: "button" })));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByText("newKey")).toBeNull();
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith(`${t("editor:save_failed")}: script not found`);
  });

  it("脚本在别处写入新值后，列表显示最新值", async () => {
    render(<StoragePane uuid="u1" storageName="u1" />);
    await screen.findByText("42");
    getScriptValue.mockResolvedValue({ ...sampleValues(), count: 99 });
    act(() => valueChange.emit());
    expect(await screen.findByText("99")).toBeInTheDocument();
  });

  it("脚本尚未保存时说明需要先保存，不提供写入入口", () => {
    render(<StoragePane uuid="new" storageName="new" unsavedScript />);
    expect(screen.getByText(t("editor:storage_save_script_first"))).toBeInTheDocument();
    expect(screen.queryByText(t("add"), { selector: "button" })).toBeNull();
  });
});
