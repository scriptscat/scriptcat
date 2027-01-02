import type { REncoded } from "@App/pkg/utils/message_value";

export type ScriptFunc = (named: { [key: string]: any } | undefined, scriptName: string) => any;

// exec_script.ts

export type ValueUpdateSender = {
  runFlag: string;
  tabId?: number;
};

/**
 * key, value, oldValue
 */
export type ValueUpdateDataREntry = [string, REncoded, REncoded];

export type ValueUpdateDataEncoded = {
  id?: string;
  entries: ValueUpdateDataREntry[];
  uuid: string;
  storageName: string; // 储存name
  sender: ValueUpdateSender;
  valueUpdated: boolean;
  updatetime: number; // valueDAO 该 storageName 当前的 updatetime，用于异步读取的新鲜度判断
};

// gm_api.ts

export interface ApiParam {
  follow?: string;
  depend?: string[];
  alias?: string;
}

export interface ApiValue {
  fnKey: string;
  api: any;
  param: ApiParam;
}

export interface PageEnvInfo {
  userAgentData: typeof GM_info.userAgentData;
  isIncognito: typeof GM_info.isIncognito;
  userLanguage: typeof GM_info.userLanguage;
}

export interface GMInfoEnv extends PageEnvInfo {
  sandboxMode: typeof GM_info.sandboxMode;
}
