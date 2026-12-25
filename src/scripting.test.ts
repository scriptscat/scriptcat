import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureBridgeKeys } from "@Packages/message/bridge_key";
import type { TMessage } from "@Packages/message/types";

const startScripting = async () => {
  vi.resetModules();
  const sent: TMessage[] = [];
  vi.spyOn(chrome.runtime, "sendMessage").mockImplementation(((message: TMessage, callback?: (resp: any) => void) => {
    sent.push(message);
    callback?.({ code: 0, data: { ok: false } });
  }) as typeof chrome.runtime.sendMessage);
  await import("./scripting.js");
  // 与刚加载的 scripting.js 使用同一份模块实例，两端才在同一个事件目标上通信
  const { CustomEventMessage } = await import("@Packages/message/custom_event_message.js");
  return { sent, CustomEventMessage };
};

describe("scripting.js 启动", () => {
  // 首次加载要转换整个依赖图，不计入单个用例的时间
  beforeAll(startScripting);

  beforeEach(async () => {
    await chrome.storage.local.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("以存储中的两把密钥分别与 inject 和 content 建立通道", async () => {
    const keys = await ensureBridgeKeys();
    const { CustomEventMessage } = await startScripting();

    await vi.waitFor(() => expect(new CustomEventMessage(keys!.main, false, "it").readyWrap.isReady).toBe(true));
    expect(new CustomEventMessage(keys!.user, false, "ct").readyWrap.isReady).toBe(true);
    expect(new CustomEventMessage(keys!.main, false, "ct").readyWrap.isReady).toBe(false);
    expect(new CustomEventMessage(keys!.user, false, "it").readyWrap.isReady).toBe(false);
  });

  it.each([
    [true, [true, true]],
    [false, [false, false]],
  ])(
    "inIncognitoContext 为 %s 时，读取密钥之前即可应答是否隐身，每个环境只应答一次",
    async (inIncognitoContext, expected) => {
      vi.spyOn(chrome.storage.local, "get").mockImplementation(() => new Promise(() => {}));
      vi.spyOn(chrome.extension, "inIncognitoContext", "get").mockReturnValue(inIncognitoContext);
      await startScripting();

      const { queryIncognito } = await import("@Packages/message/incognito_query.js");
      expect([queryIncognito("it"), queryIncognito("ct")]).toEqual(expected);
      expect([queryIncognito("it"), queryIncognito("ct")]).toEqual([false, false]);
    }
  );

  it.each([
    ["尚未生成", () => {}, "bridge keys not found"],
    [
      "读取失败",
      () => vi.spyOn(chrome.storage.local, "get").mockImplementation(() => Promise.reject(new Error("read failed"))),
      "read failed",
    ],
  ])("密钥%s时上报错误", async (_, arrange, message) => {
    arrange();
    const { sent } = await startScripting();

    await vi.waitFor(() =>
      expect(sent).toContainEqual({
        action: "serviceWorker/logger",
        data: expect.objectContaining({ level: "error", label: expect.objectContaining({ error: message }) }),
      })
    );
  });
});
