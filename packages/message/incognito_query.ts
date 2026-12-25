import { ScriptEnvTag } from "./consts";
import { eventPreventDefault, pageAddEventListener, pageDispatchCustomEvent } from "./common";

// 只有 scripting.js 能同步得知是否隐身，而它要异步读取密钥后才能与页面环境通信，早期脚本等不到那时。
// 因此不经密钥通道，以询问事件是否被取消表示“是”，不传递其他内容
const queryEvent = (env: ScriptEnvTag) => `scriptcat.incognito.${env}`;

/** 在隐身窗口中应答。每个环境只应答一次，都先于页面脚本，页面随后询问时不能借此得知是否隐身 */
export const answerIncognitoQuery = () => {
  for (const env of [ScriptEnvTag.inject, ScriptEnvTag.content]) {
    pageAddEventListener(queryEvent(env), eventPreventDefault, { once: true });
  }
};

/** 是否隐身。无人应答时为 false，由随后的 pageLoad 更正 */
export const queryIncognito = (env: ScriptEnvTag): boolean => !pageDispatchCustomEvent(queryEvent(env), undefined);
