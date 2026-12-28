import type { REncoded } from "@App/pkg/utils/message_value";

/** 编译所得的函数返回真正执行脚本的函数，见 compileScriptCodeByResource */
export type ScriptFunc = (
  named: { [key: string]: any } | undefined,
  scriptName: string,
  apply: typeof Reflect.apply
) => any;

// exec_script.ts

/** 脚本当前的全部值：bfcache 还原后 SW 用它补上页面错过的更新 */
export type ValueSnapshot = {
  uuid: string;
  storageName: string;
  value: Record<string, unknown>;
};

export type ValueUpdateSender = {
  runFlag: string;
  tabId?: number;
  // 发起写入的 frame。发起方可能还没在投递表里登记（页面早期写值），需要据此单独投递回执
  frameId?: number;
  documentId?: string;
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
  // 来自另一个 SW 的对齐：可能重复，entries 里不带旧值，由页面与自己的当前值比较
  resync?: boolean;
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

export interface GMInfoEnv {
  userAgentData: typeof GM_info.userAgentData;
  sandboxMode: typeof GM_info.sandboxMode; // 目前固定为 "raw"，预留
  isIncognito: typeof GM_info.isIncognito;
  userLanguage: typeof GM_info.userLanguage;
}
