import { describe, expect, it } from "vitest";
import { DNRHeaderModifierGate } from "./dnr_header_modifier_gate";

describe("DNRHeaderModifierGate", () => {
  it("waits for conflicting same-method changes while allowing disjoint and identical actions", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire([{ header: "Cookie", operation: "set", value: "probe=A" }], "get");
    const identical = await gate.acquire([{ header: "cookie", operation: "set", value: "probe=A" }], "get");
    const conflicting = gate.acquire([{ header: "cookie", operation: "set", value: "probe=B" }], "get");
    let conflictingAcquired = false;
    void conflicting.then(() => {
      conflictingAcquired = true;
    });
    const disjoint = await gate.acquire(
      [{ header: "Referer", operation: "set", value: "https://example.test/" }],
      "get"
    );
    const otherMethod = await gate.acquire([{ header: "cookie", operation: "set", value: "probe=B" }], "post");

    expect(conflictingAcquired).toBe(false);
    identical();
    disjoint();
    otherMethod();
    first();
    const releaseConflicting = await conflicting;
    expect(conflictingAcquired).toBe(true);
    releaseConflicting();
  });

  it("treats header names case-insensitively and allows identical removals", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire([{ header: "Origin", operation: "remove" }], "get");
    const second = await gate.acquire([{ header: "origin", operation: "remove" }], "get");

    second();
    first();
  });

  it("serializes identical append actions because both rules would append", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire([{ header: "X-Probe", operation: "append", value: "A" }], "get");
    const next = gate.acquire([{ header: "x-probe", operation: "append", value: "A" }], "get");
    let acquired = false;
    void next.then(() => {
      acquired = true;
    });

    await Promise.resolve();
    expect(acquired).toBe(false);
    first();
    const releaseNext = await next;
    releaseNext();
  });

  it("protects requests without a DNR rule from matching another request's transient rule", async () => {
    const gate = new DNRHeaderModifierGate();
    const noRule = await gate.acquire([], "get");
    const withRule = gate.acquire([{ header: "Cookie", operation: "set", value: "probe=A" }], "get");
    let withRuleAcquired = false;
    void withRule.then(() => {
      withRuleAcquired = true;
    });
    await Promise.resolve();
    expect(withRuleAcquired).toBe(false);
    noRule();
    const releaseWithRule = await withRule;

    const waitingNoRule = gate.acquire([], "get");
    let noRuleAcquired = false;
    void waitingNoRule.then(() => {
      noRuleAcquired = true;
    });
    await Promise.resolve();
    expect(noRuleAcquired).toBe(false);
    releaseWithRule();
    const releaseNoRule = await waitingNoRule;
    releaseNoRule();
  });

  it("keeps conflicting same-method changes queued until the owner releases its lease", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire([{ header: "Cookie", operation: "set", value: "probe=A" }], "get");
    const next = gate.acquire([{ header: "cookie", operation: "set", value: "probe=B" }], "get");
    let acquired = false;
    void next.then(() => {
      acquired = true;
    });

    expect(acquired).toBe(false);
    first();
    const releaseNext = await next;
    releaseNext();
  });

  it("removes an aborted waiter without blocking later requests", async () => {
    const gate = new DNRHeaderModifierGate();
    const first = await gate.acquire([{ header: "Cookie", operation: "remove" }], "get");
    const controller = new AbortController();
    const waiting = gate.acquire([{ header: "Cookie", operation: "set", value: "probe=A" }], "get", controller.signal);
    controller.abort();

    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    first();
    const next = await gate.acquire([{ header: "Cookie", operation: "set", value: "probe=B" }], "get");
    next();
  });

  it("rejects waiters after the browser rule state becomes unsafe", async () => {
    const gate = new DNRHeaderModifierGate();
    const release = await gate.acquire([{ header: "Cookie", operation: "remove" }], "get");
    const waiting = gate.acquire([{ header: "Cookie", operation: "set", value: "probe=A" }], "get");

    gate.poison(new Error("rule removal failed"));

    await expect(waiting).rejects.toThrow("rule removal failed");
    await expect(gate.acquire([{ header: "Referer", operation: "remove" }], "get")).rejects.toThrow(
      "rule removal failed"
    );
    release();
  });
});
