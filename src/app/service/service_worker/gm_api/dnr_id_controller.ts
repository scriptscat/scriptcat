let sessionRuleIdsPromise: Promise<Set<number>> | null = null;
let sessionRuleIds: Set<number> | null = null;

let SESSION_RULE_ID_BEGIN = 10000;
export const LIMIT_SESSION_RULES =
  process.env.VI_TESTING === "true" ? 1234 : chrome.declarativeNetRequest.MAX_NUMBER_OF_SESSION_RULES - 300;

type SessionRuleWaiter = {
  resolve: () => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  abort?: () => void;
};

const sessionRuleWaiters: SessionRuleWaiter[] = [];

const abortError = () => Object.assign(new Error("GM XHR was canceled"), { name: "AbortError" });

const waitForSessionRuleSlot = (signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return Promise.reject(abortError());

  return new Promise<void>((resolve, reject) => {
    const waiter: SessionRuleWaiter = { resolve, reject, signal };
    if (signal) {
      waiter.abort = () => {
        const index = sessionRuleWaiters.indexOf(waiter);
        if (index < 0) return;
        sessionRuleWaiters.splice(index, 1);
        signal.removeEventListener("abort", waiter.abort!);
        reject(abortError());
      };
      signal.addEventListener("abort", waiter.abort, { once: true });
    }
    sessionRuleWaiters.push(waiter);
  });
};

const wakeSessionRuleWaiter = () => {
  while (sessionRuleWaiters.length > 0) {
    const waiter = sessionRuleWaiters.shift()!;
    waiter.signal?.removeEventListener("abort", waiter.abort!);
    if (waiter.signal?.aborted) {
      waiter.reject(abortError());
      continue;
    }
    waiter.resolve();
    return;
  }
};

export const getSessionRuleIds = async (): Promise<Set<number>> => {
  if (!sessionRuleIdsPromise) {
    sessionRuleIdsPromise = chrome.declarativeNetRequest
      .getSessionRules()
      .then((rules) => {
        const existingRuleIds = rules.map((rule) => rule.id).filter(Boolean);
        // 根据历史 session rule 的最大 id 更新 SESSION_RULE_ID_BEGIN
        // 避免 SW 重启后从 10001 起做大量 do/while 递增扫描
        if (existingRuleIds.length > 0) {
          SESSION_RULE_ID_BEGIN = Math.max(SESSION_RULE_ID_BEGIN, ...existingRuleIds);
        }
        sessionRuleIds = new Set(existingRuleIds);
        return sessionRuleIds;
      })
      .catch((e) => {
        console.warn(e);
        sessionRuleIds = new Set<number>([]);
        return sessionRuleIds;
      });
  }
  const ruleIds = sessionRuleIds || (await sessionRuleIdsPromise);
  return ruleIds;
};

export const removeSessionRuleIdEntry = (ruleId: number, rewindCounter = true) => {
  if (ruleId <= 10000) {
    throw new Error("removeSessionRuleIdEntry cannot remove ids not created by nextSessionRuleId");
  }
  if (sessionRuleIds) {
    if (sessionRuleIds.delete(ruleId) === true) {
      if (rewindCounter && ruleId <= SESSION_RULE_ID_BEGIN + 1) {
        SESSION_RULE_ID_BEGIN = ruleId - 1;
      }
      // 只唤醒一个等待者，避免多个请求同时争抢刚释放的配额。
      wakeSessionRuleWaiter();
    }
  }
};

export const nextSessionRuleId = async (signal?: AbortSignal) => {
  const ruleIds = await getSessionRuleIds();
  if (signal?.aborted) throw abortError();
  // 用 while 循环反复判定上限: 等待者被唤醒后如果 slot 已被其他等待者抢占，会再次进入等待
  while (ruleIds.size + 1 > LIMIT_SESSION_RULES) {
    if (signal?.aborted) throw abortError();
    await waitForSessionRuleSlot(signal);
  }
  let id;
  do {
    id = ++SESSION_RULE_ID_BEGIN;
  } while (ruleIds.has(id));
  ruleIds.add(id);
  return id;
};
