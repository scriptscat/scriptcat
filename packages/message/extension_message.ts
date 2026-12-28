import EventEmitter from "eventemitter3";
import type { Message, MessageConnect, MessageSend, RuntimeMessageSender, TMessage, TMessageCommAction } from "./types";
import { uuidv4 } from "@App/pkg/utils/uuid";

const listenerMgr = new EventEmitter<string, any>(); // 单一管理器

export class ExtensionMessage implements Message {
  connect(data: TMessage): Promise<MessageConnect> {
    return new Promise((resolve) => {
      const con = chrome.runtime.connect();
      con.postMessage(data);
      resolve(new ExtensionMessageConnect(con));
    });
  }

  // 发送消息 注意不进行回调的内存泄漏
  sendMessage<T = any>(data: TMessage): Promise<T> {
    return new Promise((resolve: ((value: T) => void) | null) => {
      chrome.runtime.sendMessage(data, (resp: T) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("chrome.runtime.lastError in chrome.runtime.sendMessage:", lastError);
          // 通信API出错不回继续对话
        }
        resolve!(resp);
        resolve = null;
      });
    });
  }

  onConnect(callback: (data: TMessage, con: MessageConnect) => void) {
    chrome.runtime.onConnect.addListener((port: chrome.runtime.Port) => {
      let myPort: chrome.runtime.Port | null = port;
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.runtime.onConnect", lastError);
        // 消息API发生错误因此不继续执行
      }
      const handler = (msg: TMessage) => {
        const port = myPort;
        if (port !== null) {
          myPort = null;
          port.onMessage.removeListener(handler);
          callback(msg, new ExtensionMessageConnect(port));
        }
      };
      myPort.onMessage.addListener(handler);
    });
  }

  // 注意chrome.runtime.onMessage.addListener的回调函数需要返回true才能处理异步请求
  onMessage(
    callback: (
      data: TMessageCommAction,
      sendResponse: (data: any) => void,
      sender: RuntimeMessageSender
    ) => boolean | void
  ): void {
    chrome.runtime.onMessage.addListener((msg: TMessage, sender, sendResponse) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.runtime.onMessage:", lastError);
        // 消息API发生错误因此不继续执行
        return false;
      }
      if (typeof msg.action !== "string") return;
      return callback(msg, sendResponse, sender);
    });
  }
}

export class ExtensionMessageConnect implements MessageConnect {
  private readonly listenerId = `${uuidv4()}`; // 使用 uuidv4 确保唯一
  private con: chrome.runtime.Port | null;
  private isSelfDisconnected = false;

  constructor(con: chrome.runtime.Port) {
    this.con = con; // 强引用
    const handler = (msg: TMessage, _con: chrome.runtime.Port) => {
      listenerMgr.emit(`onMessage:${this.listenerId}`, msg);
    };
    const cleanup = () => {
      const con = this.con;
      if (con !== null) {
        this.con = null;
        listenerMgr.removeAllListeners(`cleanup:${this.listenerId}`);
        con.onMessage.removeListener(handler);
        con.onDisconnect.removeListener(cleanup);
        listenerMgr.emit(`onDisconnect:${this.listenerId}`, this.isSelfDisconnected);
        listenerMgr.removeAllListeners(`onDisconnect:${this.listenerId}`);
        listenerMgr.removeAllListeners(`onMessage:${this.listenerId}`);
      }
    };
    con.onMessage.addListener(handler);
    con.onDisconnect.addListener(cleanup);
    listenerMgr.once(`cleanup:${this.listenerId}`, cleanup);
  }

  sendMessage(data: TMessage) {
    if (!this.con) {
      console.warn("Attempted to sendMessage on a disconnected port.");
      // 無法 sendMessage 不应该屏蔽错误
      throw new Error("Attempted to sendMessage on a disconnected port.");
    }
    this.con.postMessage(data);
  }

  onMessage(callback: (data: TMessage) => void) {
    if (!this.con) {
      console.error("onMessage Invalid Port");
      // 無法監聽的話不应该屏蔽错误
      throw new Error("onMessage Invalid Port");
    }
    listenerMgr.addListener(`onMessage:${this.listenerId}`, callback);
  }

  disconnect(ignoreAlreadyDisconnected?: boolean) {
    if (!this.con) {
      if (ignoreAlreadyDisconnected) return;
      console.warn("Attempted to disconnect on a disconnected port.");
      // 重复 disconnect() 不应该屏蔽错误
      throw new Error("Attempted to disconnect on a disconnected port.");
    }
    this.isSelfDisconnected = true;
    this.con?.disconnect();
    // Note: .disconnect() will NOT automatically trigger the 'cleanup' listener
    listenerMgr.emit(`cleanup:${this.listenerId}`);
  }

  onDisconnect(callback: (isSelfDisconnected: boolean) => void) {
    if (!this.con) {
      console.error("onDisconnect Invalid Port");
      // 無法監聽的話不应该屏蔽错误
      throw new Error("onDisconnect Invalid Port");
    }
    listenerMgr.once(`onDisconnect:${this.listenerId}`, callback);
  }

  getPort(): chrome.runtime.Port {
    if (!this.con) {
      console.error("Port is already disconnected.");
      throw new Error("Port is already disconnected.");
    }
    return this.con;
  }
}

export class ExtensionContentMessageSend implements MessageSend {
  constructor(
    private tabId: number,
    private options?: {
      frameId?: number;
      documentId?: string;
    }
  ) {}

  sendMessage<T = any>(data: TMessage): Promise<T> {
    return new Promise((resolve) => {
      if (!this.options?.documentId && !this.options?.frameId) {
        // 发送给指定的tab
        chrome.tabs.sendMessage(this.tabId, data, (resp: T) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            console.error("chrome.runtime.lastError in chrome.tabs.sendMessage:", lastError);
            // 无视错误继续执行
          }
          resolve(resp);
        });
      } else {
        chrome.tabs.sendMessage(this.tabId, data, this.options, (resp: T) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            console.error("chrome.runtime.lastError in chrome.tabs.sendMessage:", lastError);
            // 无视错误继续执行
          }
          resolve(resp);
        });
      }
    });
  }

  connect(data: TMessage): Promise<MessageConnect> {
    return new Promise((resolve) => {
      const con = chrome.tabs.connect(this.tabId, this.options);
      con.postMessage(data);
      resolve(new ExtensionMessageConnect(con));
    });
  }
}
