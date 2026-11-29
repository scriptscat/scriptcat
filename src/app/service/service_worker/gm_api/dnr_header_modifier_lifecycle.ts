export type DNRHeaderModifier = {
  rule?: chrome.declarativeNetRequest.Rule;
  redirectNotManual: boolean;
  releaseGate: () => void;
  ruleUpdate?: Promise<void>;
  settlement?: Promise<void>;
};

export type DNRHeaderModifierMap = Map<string, DNRHeaderModifier>;

export const settleDNRHeaderModifier = (
  markerID: string,
  modifiers: DNRHeaderModifierMap,
  dnr: Pick<typeof chrome.declarativeNetRequest, "getSessionRules" | "updateSessionRules">,
  releaseRuleId: (ruleId: number) => void,
  onUnsafeRemoval: (error: Error) => void
): Promise<void> => {
  const modifier = modifiers.get(markerID);
  if (!modifier) return Promise.resolve();
  if (modifier.settlement) return modifier.settlement;

  const settlement = (async () => {
    const rule = modifier.rule;
    if (!rule) {
      if (modifiers.get(markerID) === modifier) modifiers.delete(markerID);
      modifier.releaseGate();
      return;
    }

    let failure: unknown;
    try {
      await modifier.ruleUpdate;
    } catch (error) {
      failure = error;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await dnr.updateSessionRules({ removeRuleIds: [rule.id] });
      } catch (error) {
        failure = error;
      }

      let rules: chrome.declarativeNetRequest.Rule[];
      try {
        rules = await dnr.getSessionRules();
      } catch (error) {
        failure = error;
        break;
      }
      if (!rules.some((existingRule) => existingRule.id === rule.id)) {
        if (modifiers.get(markerID) === modifier) modifiers.delete(markerID);
        releaseRuleId(rule.id);
        modifier.releaseGate();
        return;
      }
    }

    const error = new Error("Could not confirm removal of a GM XHR DNR rule", { cause: failure });
    onUnsafeRemoval(error);
    throw error;
  })();
  modifier.settlement = settlement;
  return settlement;
};
