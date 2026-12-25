import { Repo } from "./repo";

export interface Value {
  uuid: string;
  storageName?: string;
  data: { [key: string]: any };
  createtime: number;
  updatetime: number;
}

const VALUE_PREFIX = "value:";

/** 某个储存空间在 chrome.storage.local 中的键，供页面订阅变更 */
export const valueStorageKey = (storageName: string) => VALUE_PREFIX + storageName;

export class ValueDAO extends Repo<Value> {
  constructor() {
    super(VALUE_PREFIX);
  }

  save(key: string, value: Value) {
    return super._save(key, value);
  }
}

export type TGMKeyValue = Record<string, any>;
