import { isValueStorageKey } from "@App/app/repo/value";

// 一次操作可能连续写入多个值，合并成一次通知；从首次写入起计时，脚本不停写入时也能按时通知
const NOTIFY_DELAY_MS = 200;

/** 订阅某个储存空间的写入（脚本 GM_setValue、其他页面等），返回取消订阅函数 */
export function subscribeScriptValueChange(storageName: string, cb: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listener = (changes: { [key: string]: chrome.storage.StorageChange }, area: string) => {
    if (area !== "local" || !Object.keys(changes).some((key) => isValueStorageKey(storageName, key))) return;
    timer ??= setTimeout(() => {
      timer = undefined;
      cb();
    }, NOTIFY_DELAY_MS);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    clearTimeout(timer);
    chrome.storage.onChanged.removeListener(listener);
  };
}
