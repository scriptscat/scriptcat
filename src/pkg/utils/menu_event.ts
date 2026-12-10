import type { MenuClickEventInit } from "@App/app/service/service_worker/types";

/**
 * Popup 里的 DOM 事件无法原样跨 Service Worker / content 边界，只带过去回调常用的字段，
 * 到脚本所在环境再重建成真正的 MouseEvent / KeyboardEvent（TM 4.14+ 约定的回调实参）。
 */
export const serializeMenuEvent = (e: MouseEvent | KeyboardEvent): MenuClickEventInit => {
  const init: MenuClickEventInit = {
    type: e.type,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    metaKey: e.metaKey,
  };
  if (e instanceof KeyboardEvent) {
    init.key = e.key;
    init.code = e.code;
  } else {
    init.button = e.button;
    init.clientX = e.clientX;
    init.clientY = e.clientY;
    init.screenX = e.screenX;
    init.screenY = e.screenY;
  }
  return init;
};

/** 无事件信息时（如浏览器右键菜单触发）退回一个普通的 click，保证回调总能拿到 Event。 */
export const createMenuEvent = (init?: MenuClickEventInit): MouseEvent | KeyboardEvent => {
  const { type = "click", key, code, ...modifiers } = init || {};
  if (key !== undefined || code !== undefined) {
    return new KeyboardEvent(type, { key, code, ...modifiers });
  }
  return new MouseEvent(type, modifiers);
};
