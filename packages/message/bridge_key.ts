import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import { uuidv4 } from "@App/pkg/utils/uuid";

// 页面消息桥的通道名，页面不可知。main 用于 MAIN 环境，user 用于 USER_SCRIPT 环境
// notice 是公开事件的名称，不是密钥：Firefox 的网页可能得知它，但随机的名称不能用来探测脚本猫是否存在
export type BridgeKeys = { main: string; user: string; notice: string };

const STORAGE_KEY = "bridge_keys";

export const readBridgeKeys = async (): Promise<BridgeKeys | undefined> => {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const keys = stored[STORAGE_KEY] as BridgeKeys | undefined;
  return keys?.notice ? keys : undefined; // 1.6.0 早期测试版存储的没有 notice，重新生成
};

// 普通与隐身 Service Worker 共用 storage.local 和脚本注册表，但 Web Locks 不互通，无法原子地「读-生成-写」，
// 因此只由普通 Service Worker 生成；隐身 Service Worker 在密钥尚未生成时得到 undefined。
export const ensureBridgeKeys = (): Promise<BridgeKeys | undefined> =>
  stackAsyncTask("bridge_keys", async () => {
    const stored = await readBridgeKeys();
    if (stored || chrome.extension.inIncognitoContext) return stored;
    const keys: BridgeKeys = { main: uuidv4(), user: uuidv4(), notice: uuidv4() };
    await chrome.storage.local.set({ [STORAGE_KEY]: keys });
    return keys;
  });
