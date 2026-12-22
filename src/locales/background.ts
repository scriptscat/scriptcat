import { initI18n } from "./locales";
import * as enUS from "./en-US";
import * as zhCN from "./zh-CN";
import * as zhTW from "./zh-TW";
import * as jaJP from "./ja-JP";
import * as deDE from "./de-DE";
import * as viVN from "./vi-VN";
import * as ruRU from "./ru-RU";
import * as trTR from "./tr-TR";
import * as ptBR from "./pt-BR";
import * as koKR from "./ko-KR";
import * as itIT from "./it-IT";
import * as arSA from "./ar-SA";

// Service Worker 只打包自己用到的命名空间。必须逐个写成静态属性访问：
// 换成展开或传给函数后，打包器无法判断哪些 JSON 没被使用，会把全部语言包带回来
const NS = ["agent", "common", "external_access", "permission", "popup", "script", "settings"];

export function initBackgroundLanguage(lng: string): void {
  initI18n({
    lng,
    ns: NS,
    resources: {
      "en-US": {
        agent: enUS.agent,
        common: enUS.common,
        external_access: enUS.external_access,
        permission: enUS.permission,
        popup: enUS.popup,
        script: enUS.script,
        settings: enUS.settings,
      },
      "zh-CN": {
        agent: zhCN.agent,
        common: zhCN.common,
        external_access: zhCN.external_access,
        permission: zhCN.permission,
        popup: zhCN.popup,
        script: zhCN.script,
        settings: zhCN.settings,
      },
      "zh-TW": {
        agent: zhTW.agent,
        common: zhTW.common,
        external_access: zhTW.external_access,
        permission: zhTW.permission,
        popup: zhTW.popup,
        script: zhTW.script,
        settings: zhTW.settings,
      },
      "ja-JP": {
        agent: jaJP.agent,
        common: jaJP.common,
        external_access: jaJP.external_access,
        permission: jaJP.permission,
        popup: jaJP.popup,
        script: jaJP.script,
        settings: jaJP.settings,
      },
      "de-DE": {
        agent: deDE.agent,
        common: deDE.common,
        external_access: deDE.external_access,
        permission: deDE.permission,
        popup: deDE.popup,
        script: deDE.script,
        settings: deDE.settings,
      },
      "vi-VN": {
        agent: viVN.agent,
        common: viVN.common,
        external_access: viVN.external_access,
        permission: viVN.permission,
        popup: viVN.popup,
        script: viVN.script,
        settings: viVN.settings,
      },
      "ru-RU": {
        agent: ruRU.agent,
        common: ruRU.common,
        external_access: ruRU.external_access,
        permission: ruRU.permission,
        popup: ruRU.popup,
        script: ruRU.script,
        settings: ruRU.settings,
      },
      "tr-TR": {
        agent: trTR.agent,
        common: trTR.common,
        external_access: trTR.external_access,
        permission: trTR.permission,
        popup: trTR.popup,
        script: trTR.script,
        settings: trTR.settings,
      },
      "pt-BR": {
        agent: ptBR.agent,
        common: ptBR.common,
        external_access: ptBR.external_access,
        permission: ptBR.permission,
        popup: ptBR.popup,
        script: ptBR.script,
        settings: ptBR.settings,
      },
      "ko-KR": {
        agent: koKR.agent,
        common: koKR.common,
        external_access: koKR.external_access,
        permission: koKR.permission,
        popup: koKR.popup,
        script: koKR.script,
        settings: koKR.settings,
      },
      "it-IT": {
        agent: itIT.agent,
        common: itIT.common,
        external_access: itIT.external_access,
        permission: itIT.permission,
        popup: itIT.popup,
        script: itIT.script,
        settings: itIT.settings,
      },
      "ar-SA": {
        agent: arSA.agent,
        common: arSA.common,
        external_access: arSA.external_access,
        permission: arSA.permission,
        popup: arSA.popup,
        script: arSA.script,
        settings: arSA.settings,
      },
    },
  });
}
