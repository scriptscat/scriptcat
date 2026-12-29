import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnDemandListeners } from "./on_demand_listeners";

describe("OnDemandListeners", () => {
  const registered = new Set<number>();
  let failAt = -1;
  let listeners: OnDemandListeners;

  beforeEach(() => {
    vi.useFakeTimers();
    registered.clear();
    failAt = -1;
    listeners = new OnDemandListeners(5_000);
    for (let i = 0; i < 6; i++) {
      listeners.add(
        {
          addListener: () => {
            if (i === failAt) throw new Error("registration failed");
            registered.add(i);
          },
          removeListener: () => registered.delete(i),
        },
        () => {}
      );
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 只注册了一部分时，请求会缺少重定向、响应头等处理，且不能当作已注册而跳过下一次
  it.each([0, 2, 5])("第 %i 个监听注册失败时撤销已注册的，下次使用重新注册全部", async (index) => {
    failAt = index;
    expect(() => listeners.acquire()).toThrow("registration failed");
    expect(registered.size).toBe(0);

    failAt = -1;
    const release = listeners.acquire();
    expect(registered.size).toBe(6);
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registered.size).toBe(0);
  });

  it("重复释放只计一次，不影响其它使用者", async () => {
    const first = listeners.acquire();
    const second = listeners.acquire();
    first();
    first();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registered.size).toBe(6);

    second();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registered.size).toBe(0);
  });
});
