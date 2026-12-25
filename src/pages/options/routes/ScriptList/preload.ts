import { useEffect } from "react";
import type { Script, UserConfig } from "@App/app/repo/scripts";
import { valueClient } from "@App/pages/store/features/script";
import { createPreloadableQuery } from "@App/pages/preloadable-query";

export type UserConfigPreloadData = {
  script: Script;
  userConfig: UserConfig;
  values: Record<string, unknown>;
};

const userConfigKey = (script: Script) => `${script.uuid}:${script.updatetime ?? 0}`;

const userConfigQuery = createPreloadableQuery<Script, UserConfigPreloadData | null>({
  key: userConfigKey,
  load: async (script, signal) => {
    if (!script.config) return null;
    const values = await valueClient.getScriptValue(script);
    if (signal.aborted) throw new DOMException("UserConfig preload aborted", "AbortError");
    return { script, userConfig: script.config, values };
  },
});

export function preloadUserConfig(script: Script): Promise<UserConfigPreloadData | null> {
  return userConfigQuery.preload(script);
}

export function invalidateUserConfig(script?: Script) {
  userConfigQuery.invalidate(script);
}

export function useUserConfigPreload(script: Script) {
  const query = userConfigQuery.useQuery(script);

  // 按键而非对象引用清理：列表刷新会换新的 script 对象，若因此失效，打开中的弹窗会重建并丢掉用户输入
  const key = userConfigKey(script);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- key 是 script 的稳定标识
  useEffect(() => () => invalidateUserConfig(script), [key]);

  return query;
}
