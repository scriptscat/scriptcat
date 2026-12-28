import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import chromeMock from "@Packages/chrome-extension-mock";
import { ensureBridgeKeys, readBridgeKeys } from "./bridge_key";

describe("页面消息桥密钥", () => {
  beforeEach(async () => {
    await chrome.storage.local.clear();
  });

  afterEach(() => {
    chromeMock.extension.inIncognitoContext = false;
    vi.restoreAllMocks();
  });

  it("首次需要时生成两把不同的密钥，之后一直复用", async () => {
    expect(await readBridgeKeys()).toBeUndefined();

    const keys = await ensureBridgeKeys();

    expect(keys?.main).toBeTruthy();
    expect(keys?.user).toBeTruthy();
    expect(keys?.main).not.toBe(keys?.user);
    expect(await ensureBridgeKeys()).toEqual(keys);
    expect(await readBridgeKeys()).toEqual(keys);
  });

  it("存储的是早期测试版的两把密钥时重新生成", async () => {
    await chrome.storage.local.set({ bridge_keys: { main: "old-main", user: "old-user" } });
    expect(await readBridgeKeys()).toBeUndefined();

    const keys = await ensureBridgeKeys();
    expect(new Set(Object.values(keys!)).size).toBe(3);
    expect(keys!.main).not.toBe("old-main");
    expect(await readBridgeKeys()).toEqual(keys);
  });

  it("并发获取只产生一组密钥，且与存储一致", async () => {
    const [first, second] = await Promise.all([ensureBridgeKeys(), ensureBridgeKeys()]);

    expect(first).toBeDefined();
    expect(second).toEqual(first);
    expect(await readBridgeKeys()).toEqual(first);
  });

  it("隐身 Service Worker 不生成密钥，只使用普通 Service Worker 写入的那组", async () => {
    chromeMock.extension.inIncognitoContext = true;
    expect(await ensureBridgeKeys()).toBeUndefined();
    expect(await readBridgeKeys()).toBeUndefined();

    chromeMock.extension.inIncognitoContext = false;
    const keys = await ensureBridgeKeys();
    expect(keys).toBeDefined();

    chromeMock.extension.inIncognitoContext = true;
    expect(await ensureBridgeKeys()).toEqual(keys);
  });

  it("写入失败时抛出错误，下次获取可重新生成", async () => {
    vi.spyOn(chrome.storage.local, "set").mockRejectedValueOnce(new Error("quota exceeded"));

    await expect(ensureBridgeKeys()).rejects.toThrow("quota exceeded");
    expect(await readBridgeKeys()).toBeUndefined();

    const keys = await ensureBridgeKeys();
    expect(keys).toBeDefined();
    expect(await readBridgeKeys()).toEqual(keys);
  });
});
