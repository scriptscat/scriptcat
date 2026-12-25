import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { Script } from "@App/app/repo/scripts";

const { getScriptValue } = vi.hoisted(() => ({ getScriptValue: vi.fn() }));
vi.mock("@App/pages/store/features/script", () => ({ valueClient: { getScriptValue } }));

import { invalidateUserConfig, useUserConfigPreload } from "./preload";

const script = { uuid: "u1", updatetime: 1, config: { 基础: {} } } as unknown as Script;

describe("用户配置预加载 useUserConfigPreload", () => {
  beforeEach(() => {
    getScriptValue.mockReset().mockResolvedValue({ "基础.city": "示例市" });
  });
  afterEach(() => {
    cleanup();
    invalidateUserConfig();
  });

  const renderLoaded = async () => {
    const view = renderHook(({ s }) => useUserConfigPreload(s), { initialProps: { s: script } });
    await act(async () => {});
    return view;
  };

  // 列表刷新（图标加载、运行状态变化）会换新的脚本对象；此时清掉数据会让已打开的弹窗重建、丢掉用户输入
  it("列表刷新只换了脚本对象引用时，保留同一份数据而不重新读取", async () => {
    const { result, rerender } = await renderLoaded();
    const loaded = result.current.data;
    expect(loaded).toBeTruthy();

    rerender({ s: { ...script } });
    await act(async () => {});

    expect(result.current.data).toBe(loaded);
    expect(getScriptValue).toHaveBeenCalledTimes(1);
  });

  it("脚本更新后重新读取，卸载后再打开也重新读取", async () => {
    const { rerender, unmount } = await renderLoaded();
    rerender({ s: { ...script, updatetime: 2 } });
    await act(async () => {});
    expect(getScriptValue).toHaveBeenCalledTimes(2);

    unmount();
    await renderLoaded();
    expect(getScriptValue).toHaveBeenCalledTimes(3);
  });
});
