import { raceWithAbort, throwIfAborted } from "./abort_utils";

// 浏览器可能改写协议（升级到 https）或查询参数（去除跟踪参数），只比较其余部分
const isSamePage = (a: string, b: string) => {
  const [x, y] = [new URL(a), new URL(b)];
  return x.host ? x.host === y.host && x.pathname === y.pathname : x.href === y.href;
};

/**
 * 导航到 url 并等待新页面加载完成。
 *
 * tabs.onUpdated 不说明事件属于哪次导航，旧页面的 loading 与 complete 常在发起导航之后才送达，
 * 所以先由 webNavigation 确认新导航已经开始：两种浏览器中，旧页面的事件都在它之前。
 */
export async function navigateAndWait(
  url: string,
  navigate: () => Promise<chrome.tabs.Tab | undefined>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ tabId: number; loaded: boolean }> {
  const target = new URL(url).href;
  const started = new Set<number>();
  const restored = new Set<number>();
  const completed = new Set<number>();
  let tabId: number | undefined;
  let onLoaded = () => {};
  const complete = (id: number) => {
    completed.add(id);
    if (id === tabId) onLoaded();
  };

  const onBeforeNavigate = (details: { tabId: number; frameId: number; url: string }) => {
    if (details.frameId === 0 && isSamePage(details.url, target)) started.add(details.tabId);
  };
  const onUpdated = (id: number, change: { status?: string; discarded?: boolean }, tab: chrome.tabs.Tab) => {
    if (change.discarded === false) restored.add(id);
    if (change.status !== "complete") return;
    // 停留在同一文档时（只改 hash 等）没有 onBeforeNavigate，以网址判断。
    // 恢复已丢弃的标签页时，Firefox 会先为旧页面补发一次 complete，网址也相同，不能算
    if (started.has(id) || (tab.url === target && !restored.has(id))) complete(id);
  };
  const onErrorOccurred = async (details: { tabId: number; frameId: number }) => {
    if (details.frameId !== 0 || !started.has(details.tabId)) return;
    // Chrome 中返回 204 或触发下载的导航不会再有 complete，标签页停在原页面
    const tab = await chrome.tabs.get(details.tabId).catch(() => undefined);
    if (tab?.status === "complete") complete(details.tabId);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  chrome.webNavigation.onBeforeNavigate.addListener(onBeforeNavigate);
  chrome.webNavigation.onErrorOccurred.addListener(onErrorOccurred);
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    const id = (tabId = (await navigate())!.id!);
    throwIfAborted(signal);
    const loaded =
      completed.has(id) ||
      (await raceWithAbort(
        new Promise<boolean>((resolve) => {
          onLoaded = () => resolve(true);
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
        signal
      )) ||
      (await chrome.tabs.get(id)).status === "complete";
    throwIfAborted(signal);
    return { tabId: id, loaded };
  } finally {
    clearTimeout(timer);
    chrome.webNavigation.onBeforeNavigate.removeListener(onBeforeNavigate);
    chrome.webNavigation.onErrorOccurred.removeListener(onErrorOccurred);
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}
