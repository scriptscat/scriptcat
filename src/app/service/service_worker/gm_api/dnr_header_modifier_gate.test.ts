import { describe, expect, it } from "vitest";
import { DNRHeaderModifierGate } from "./dnr_header_modifier_gate";

const cookie = (value: string) => ({ header: "cookie", operation: "set" as const, value });
const removeOrigin = { header: "origin", operation: "remove" as const };

const track = (lease: Promise<() => void>) => {
  const state = { acquired: false };
  void lease.then(() => {
    state.acquired = true;
  });
  return state;
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("DNRHeaderModifierGate", () => {
  it("同一 key 下请求头修改不同的请求要等前一个释放", async () => {
    const gate = new DNRHeaderModifierGate();
    const releaseA = await gate.acquire("get https://a.test/x", [removeOrigin, cookie("p=A")]);
    const leaseB = gate.acquire("get https://a.test/x", [removeOrigin, cookie("p=B")]);
    const b = track(leaseB);

    await flush();
    expect(b.acquired).toBe(false);
    releaseA();
    (await leaseB)();
    expect(b.acquired).toBe(true);
  });

  it("只多改一个请求头也算冲突：另一请求会命中这条多出来的修改", async () => {
    const gate = new DNRHeaderModifierGate();
    const releaseWithCookie = await gate.acquire("get https://a.test/x", [removeOrigin, cookie("p=A")]);
    const originOnly = track(gate.acquire("get https://a.test/x", [removeOrigin]));

    await flush();
    expect(originOnly.acquired).toBe(false);
    releaseWithCookie();
    await flush();
    expect(originOnly.acquired).toBe(true);
  });

  it("请求头修改完全相同（header 名大小写无关）的请求可以并发", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire("post https://a.test/graphql", [{ header: "Origin", operation: "remove" }]);
    const second = await gate.acquire("post https://a.test/graphql", [removeOrigin]);

    second();
    first();
  });

  it("不同 key（URL 或 method 不同）互不阻塞", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire("get https://a.test/x", [cookie("p=A")]);
    const otherUrl = await gate.acquire("get https://a.test/x?page=2", [cookie("p=B")]);
    const otherMethod = await gate.acquire("post https://a.test/x", [cookie("p=B")]);

    otherMethod();
    otherUrl();
    first();
  });

  it("按到达顺序放行：兼容当前持有者的后来者不能插队到冲突的等待者前面", async () => {
    const gate = new DNRHeaderModifierGate();
    const releaseA = await gate.acquire("get https://a.test/x", [cookie("p=A")]);
    const leaseB = gate.acquire("get https://a.test/x", [cookie("p=B")]);
    const laterA = track(gate.acquire("get https://a.test/x", [cookie("p=A")]));

    await flush();
    expect(laterA.acquired).toBe(false);
    releaseA();
    const releaseB = await leaseB;
    await flush();
    expect(laterA.acquired).toBe(false);
    releaseB();
    await flush();
    expect(laterA.acquired).toBe(true);
  });

  it("重复调用 release 不会放走其他请求的占位", async () => {
    const gate = new DNRHeaderModifierGate();
    const releaseA = await gate.acquire("get https://a.test/x", [cookie("p=A")]);
    const leaseB = gate.acquire("get https://a.test/x", [cookie("p=B")]);
    releaseA();
    const releaseB = await leaseB;
    const c = track(gate.acquire("get https://a.test/x", [cookie("p=C")]));

    releaseA();
    await flush();
    expect(c.acquired).toBe(false);
    releaseB();
    await flush();
    expect(c.acquired).toBe(true);
  });
});
