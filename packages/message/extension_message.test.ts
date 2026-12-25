import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionMessage } from "./extension_message";
import { Server } from "./server";

// 收集注册到指定 chrome.runtime 事件上的监听器
const createEvent = () => {
  const listeners: ((...args: any[]) => unknown)[] = [];
  return {
    addListener: (listener: (...args: any[]) => unknown) => void listeners.push(listener),
    removeListener: (listener: (...args: any[]) => unknown) => void listeners.splice(listeners.indexOf(listener), 1),
    dispatch: (...args: unknown[]) => [...listeners].forEach((listener) => listener(...args)),
  };
};

const createPort = () => ({ onMessage: createEvent(), onDisconnect: createEvent(), postMessage: vi.fn() });

describe("ExtensionMessage 接收消息的来源", () => {
  const originalRuntime = chrome.runtime;

  afterEach(() => {
    chrome.runtime = originalRuntime;
  });

  const setup = () => {
    const runtime = {
      onMessage: createEvent(),
      onConnect: createEvent(),
      onUserScriptMessage: createEvent(),
      onUserScriptConnect: createEvent(),
    };
    chrome.runtime = runtime as unknown as typeof chrome.runtime;
    const handler = vi.fn();
    new Server("serviceWorker", new ExtensionMessage()).on("script/install", handler);
    return { runtime, handler };
  };
  const request = { action: "serviceWorker/script/install", data: "code" };

  it("处理扩展自身环境发来的消息与连接", () => {
    const { runtime, handler } = setup();
    runtime.onMessage.dispatch(request, {}, vi.fn());
    const port = createPort();
    runtime.onConnect.dispatch(port);
    port.onMessage.dispatch(request);

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("不处理用户脚本环境直接发来的消息与连接", () => {
    const { runtime, handler } = setup();
    runtime.onUserScriptMessage.dispatch(request, {}, vi.fn());
    const port = createPort();
    runtime.onUserScriptConnect.dispatch(port);
    port.onMessage.dispatch(request);

    expect(handler).not.toHaveBeenCalled();
  });
});
