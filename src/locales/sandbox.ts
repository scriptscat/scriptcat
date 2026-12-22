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

// sandbox 只会显示定时表达式相关的文案。必须逐个写成静态属性访问，打包器才能去掉其余 JSON
export function initSandboxLanguage(lng: string = "en-US"): void {
  initI18n({
    lng,
    ns: ["script"],
    resources: {
      "en-US": {
        script: {
          cron_invalid_expr: enUS.script.cron_invalid_expr,
          cron_oncetype: enUS.script.cron_oncetype,
        },
      },
      "zh-CN": {
        script: {
          cron_invalid_expr: zhCN.script.cron_invalid_expr,
          cron_oncetype: zhCN.script.cron_oncetype,
        },
      },
      "zh-TW": {
        script: {
          cron_invalid_expr: zhTW.script.cron_invalid_expr,
          cron_oncetype: zhTW.script.cron_oncetype,
        },
      },
      "ja-JP": {
        script: {
          cron_invalid_expr: jaJP.script.cron_invalid_expr,
          cron_oncetype: jaJP.script.cron_oncetype,
        },
      },
      "de-DE": {
        script: {
          cron_invalid_expr: deDE.script.cron_invalid_expr,
          cron_oncetype: deDE.script.cron_oncetype,
        },
      },
      "vi-VN": {
        script: {
          cron_invalid_expr: viVN.script.cron_invalid_expr,
          cron_oncetype: viVN.script.cron_oncetype,
        },
      },
      "ru-RU": {
        script: {
          cron_invalid_expr: ruRU.script.cron_invalid_expr,
          cron_oncetype: ruRU.script.cron_oncetype,
        },
      },
      "tr-TR": {
        script: {
          cron_invalid_expr: trTR.script.cron_invalid_expr,
          cron_oncetype: trTR.script.cron_oncetype,
        },
      },
      "pt-BR": {
        script: {
          cron_invalid_expr: ptBR.script.cron_invalid_expr,
          cron_oncetype: ptBR.script.cron_oncetype,
        },
      },
      "ko-KR": {
        script: {
          cron_invalid_expr: koKR.script.cron_invalid_expr,
          cron_oncetype: koKR.script.cron_oncetype,
        },
      },
      "it-IT": {
        script: {
          cron_invalid_expr: itIT.script.cron_invalid_expr,
          cron_oncetype: itIT.script.cron_oncetype,
        },
      },
      "ar-SA": {
        script: {
          cron_invalid_expr: arSA.script.cron_invalid_expr,
          cron_oncetype: arSA.script.cron_oncetype,
        },
      },
    },
  });
}
