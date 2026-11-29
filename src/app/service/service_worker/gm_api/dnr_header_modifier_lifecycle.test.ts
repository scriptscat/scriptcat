import { describe, expect, it, vi } from "vitest";
import { settleDNRHeaderModifier, type DNRHeaderModifierMap } from "./dnr_header_modifier_lifecycle";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeRule = (id: number): chrome.declarativeNetRequest.Rule =>
  ({
    id,
    priority: 1_000_000,
    action: { type: "modifyHeaders", requestHeaders: [{ header: "cookie", operation: "remove" }] },
    condition: { urlFilter: "https://example.test/" },
  }) as chrome.declarativeNetRequest.Rule;

describe("settleDNRHeaderModifier", () => {
  it("joins duplicate settlement and releases only after redirect updates and browser removal finish", async () => {
    const rule = makeRule(10_001);
    let activeRules = [rule];
    const ruleUpdate = deferred<void>();
    const removal = deferred<void>();
    const removalStarted = deferred<void>();
    const releaseGate = vi.fn();
    const modifiers: DNRHeaderModifierMap = new Map([
      ["marker", { rule, redirectNotManual: true, releaseGate, ruleUpdate: ruleUpdate.promise }],
    ]);
    const dnr = {
      getSessionRules: vi.fn(async () => activeRules),
      updateSessionRules: vi.fn(async ({ removeRuleIds }: { removeRuleIds?: number[] }) => {
        removalStarted.resolve();
        await removal.promise;
        activeRules = activeRules.filter((existingRule) => !removeRuleIds?.includes(existingRule.id));
      }),
    };
    const releaseRuleId = vi.fn();
    const onUnsafeRemoval = vi.fn();

    const first = settleDNRHeaderModifier("marker", modifiers, dnr, releaseRuleId, onUnsafeRemoval);
    const duplicate = settleDNRHeaderModifier("marker", modifiers, dnr, releaseRuleId, onUnsafeRemoval);
    expect(duplicate).toBe(first);
    expect(dnr.updateSessionRules).not.toHaveBeenCalled();

    ruleUpdate.resolve();
    await removalStarted.promise;
    expect(modifiers.has("marker")).toBe(true);
    expect(releaseRuleId).not.toHaveBeenCalled();
    expect(releaseGate).not.toHaveBeenCalled();

    removal.resolve();
    await first;
    expect(modifiers.has("marker")).toBe(false);
    expect(dnr.getSessionRules).toHaveBeenCalledTimes(1);
    expect(releaseRuleId).toHaveBeenCalledExactlyOnceWith(rule.id);
    expect(releaseGate).toHaveBeenCalledExactlyOnceWith();
    expect(onUnsafeRemoval).not.toHaveBeenCalled();
  });

  it("keeps the rule owner and gate quarantined when removal cannot be confirmed", async () => {
    const rule = makeRule(10_002);
    const releaseGate = vi.fn();
    const modifiers: DNRHeaderModifierMap = new Map([
      ["marker", { rule, redirectNotManual: false, releaseGate, ruleUpdate: Promise.resolve() }],
    ]);
    const dnr = {
      getSessionRules: vi.fn(async () => [rule]),
      updateSessionRules: vi.fn().mockRejectedValue(new Error("remove denied")),
    };
    const releaseRuleId = vi.fn();
    const onUnsafeRemoval = vi.fn();

    await expect(settleDNRHeaderModifier("marker", modifiers, dnr, releaseRuleId, onUnsafeRemoval)).rejects.toThrow(
      "Could not confirm removal"
    );

    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(2);
    expect(modifiers.has("marker")).toBe(true);
    expect(releaseRuleId).not.toHaveBeenCalled();
    expect(releaseGate).not.toHaveBeenCalled();
    expect(onUnsafeRemoval).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
  });

  it("releases a request lease that did not install a rule", async () => {
    const releaseGate = vi.fn();
    const modifiers: DNRHeaderModifierMap = new Map([["marker", { redirectNotManual: false, releaseGate }]]);
    const dnr = {
      getSessionRules: vi.fn(),
      updateSessionRules: vi.fn(),
    };
    const releaseRuleId = vi.fn();

    await settleDNRHeaderModifier("marker", modifiers, dnr, releaseRuleId, vi.fn());

    expect(modifiers.has("marker")).toBe(false);
    expect(dnr.getSessionRules).not.toHaveBeenCalled();
    expect(dnr.updateSessionRules).not.toHaveBeenCalled();
    expect(releaseRuleId).not.toHaveBeenCalled();
    expect(releaseGate).toHaveBeenCalledExactlyOnceWith();
  });
});
