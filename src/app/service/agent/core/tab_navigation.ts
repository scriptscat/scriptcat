/**
 * 发起导航并等待新页面加载完成。
 *
 * 不能在导航后读取 tab.status 判断：Firefox 的 tabs.update 返回时，标签页可能仍是旧页面的 complete，
 * 旧页面的 complete 事件也可能在之后才送达。所以在导航前开始监听，只认导航开始之后的 complete。
 */
export async function navigateAndWait(
  navigate: () => Promise<chrome.tabs.Tab | undefined>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ tabId: number; loaded: boolean }> {
  const restored = new Set<number>();
  const started = new Set<number>();
  const completed = new Set<number>();
  let tabId: number | undefined;
  let onLoaded = () => {};
  const listener = (
    updatedTabId: number,
    { status, url, discarded }: { status?: string; url?: string; discarded?: boolean }
  ) => {
    if (discarded === false) restored.add(updatedTabId);
    // 只改 hash 时 Firefox 没有 loading，但 complete 会带上新网址。
    // 恢复已丢弃的标签页时，它会先补发一次同样形式的旧页面 complete，不能算
    if (status === "loading" || (url && !restored.has(updatedTabId))) started.add(updatedTabId);
    if (status === "complete" && started.has(updatedTabId)) completed.add(updatedTabId);
    if (tabId !== undefined && completed.has(tabId)) onLoaded();
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  chrome.tabs.onUpdated.addListener(listener);
  try {
    const id = (tabId = (await navigate())!.id!);
    const loaded =
      completed.has(id) ||
      (await new Promise<boolean>((resolve, reject) => {
        onLoaded = () => resolve(true);
        timer = setTimeout(() => resolve(false), timeoutMs);
        onAbort = () => reject(new Error("Aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      }));
    // Chrome 中返回 204 或触发下载的导航不会有任何事件，标签页停在原页面
    return { tabId: id, loaded: loaded || (await chrome.tabs.get(id)).status === "complete" };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    chrome.tabs.onUpdated.removeListener(listener);
  }
}
