import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ValueDAO } from "@App/app/repo/value";
import { subscribeScriptValueChange } from "./value_change";

type Listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;

describe("脚本储存变更订阅 subscribeScriptValueChange", () => {
  const listeners = new Set<Listener>();
  // 用 ValueDAO 真实写入的键触发变更，避免订阅的键与落盘的键各写一份而脱节
  const saveAndEmit = async (storageName: string) => {
    await chrome.storage.local.clear();
    await new ValueDAO().save(storageName, { uuid: "u1", data: { a: 1 }, createtime: 1, updatetime: 1 });
    const changes = Object.fromEntries(
      Object.entries(await chrome.storage.local.get(null)).map(([key, newValue]) => [key, { newValue }])
    );
    for (const listener of listeners) listener(changes, "local");
  };

  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    Object.assign(chrome.storage, {
      onChanged: {
        addListener: (listener: Listener) => listeners.add(listener),
        removeListener: (listener: Listener) => listeners.delete(listener),
      },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(chrome.storage, "onChanged");
  });

  it("连续写入同一储存空间只通知一次，其他储存空间不通知", async () => {
    const cb = vi.fn();
    subscribeScriptValueChange("shared", cb);
    await saveAndEmit("other");
    vi.runAllTimers();
    expect(cb).not.toHaveBeenCalled();

    await saveAndEmit("shared");
    await saveAndEmit("shared");
    vi.runAllTimers();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["首次分片", 1],
    ["重排过", 2],
  ])("%s的储存空间只改动分片内容、不改变头记录的写入也会通知，名称相近的储存空间不会", async (_name, saves) => {
    const dao = new ValueDAO();
    const data = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, 1]));
    await chrome.storage.local.clear();
    for (let i = 0; i < saves; i++) {
      await dao.save("a:shared", { uuid: "u1", data, createtime: 1, updatetime: 1 });
    }
    const before = await chrome.storage.local.get(null);
    await dao.commit("a:shared", (await dao.open("a:shared"))!, new Map([["k0", 2]]));
    const after = await chrome.storage.local.get(null);
    // 与浏览器一致：内容没有变化的键不在 changes 里
    const changed = Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]));
    expect(changed).toHaveLength(1);
    expect(changed).not.toContain("value:a:shared");

    const cb = vi.fn();
    const others = vi.fn();
    subscribeScriptValueChange("a:shared", cb);
    subscribeScriptValueChange("shared", others);
    for (const listener of listeners) listener({ [changed[0]]: { newValue: after[changed[0]] } }, "local");
    vi.runAllTimers();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(others).not.toHaveBeenCalled();
  });

  it("脚本不停写入时仍会定期通知，不必等到写入停下", async () => {
    const cb = vi.fn();
    subscribeScriptValueChange("shared", cb);
    for (let i = 0; i < 10; i++) {
      await saveAndEmit("shared");
      vi.advanceTimersByTime(100);
    }
    expect(cb.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("取消订阅后不再通知，包括已在等待的那次", async () => {
    const cb = vi.fn();
    const unsubscribe = subscribeScriptValueChange("shared", cb);
    await saveAndEmit("shared");
    unsubscribe();
    vi.runAllTimers();
    expect(cb).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});
