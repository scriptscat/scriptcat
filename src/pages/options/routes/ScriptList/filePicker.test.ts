import { describe, it, expect, vi, afterEach } from "vitest";
import { pickScriptFiles } from "./filePicker";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("filePicker", () => {
  it("有 showOpenFilePicker 时返回带 handle 的项", async () => {
    const file = new File(["// ==UserScript=="], "a.user.js");
    const handle = { kind: "file", getFile: async () => file };
    vi.stubGlobal(
      "showOpenFilePicker",
      vi.fn(async () => [handle])
    );
    const items = await pickScriptFiles();
    expect(items).toHaveLength(1);
    expect(items[0].handle).toBe(handle);
    expect(items[0].file).toBe(file);
  });

  it("用户取消选择返回空数组", async () => {
    vi.stubGlobal(
      "showOpenFilePicker",
      vi.fn(async () => {
        throw new DOMException("abort", "AbortError");
      })
    );
    const items = await pickScriptFiles();
    expect(items).toEqual([]);
  });

  // Firefox 没有 showOpenFilePicker
  const openFileInput = () => {
    let input!: HTMLInputElement;
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      input = this;
    });
    const picked = pickScriptFiles();
    return { input, picked };
  };

  it("窗口重获焦点很久之后才收到选择结果时，仍返回所选文件", async () => {
    vi.useFakeTimers();
    const { input, picked } = openFileInput();
    const file = new File(["// ==UserScript=="], "a.user.js");

    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(10_000);
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change"));

    expect(await picked).toEqual([{ file, handle: null }]);
  });

  it("文件框取消选择时返回空数组", async () => {
    vi.useFakeTimers();
    const { input, picked } = openFileInput();
    input.dispatchEvent(new Event("cancel"));
    expect(await picked).toEqual([]);
  });
});
