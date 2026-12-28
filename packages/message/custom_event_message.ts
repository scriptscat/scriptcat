import type { Message, MessageConnect, RuntimeMessageSender, TMessage } from "./types";
import { uuidv4 } from "@App/pkg/utils/uuid";
import { type PostMessage, type WindowMessageBody, WindowMessageConnect } from "./window_message";
import EventEmitter from "eventemitter3";
import { DefinedFlags } from "@App/app/service/service_worker/runtime.consts";
import {
  pageDispatchEvent,
  pageAddEventListener,
  pageDispatchCustomEvent,
  createMouseEvent,
  isMouseEvent,
  isCustomEvent,
  eventMovementX,
  eventRelatedTarget,
  eventDetail,
  eventPreventDefault,
  runInBlankEvent,
} from "@Packages/message/common";
import { ReadyWrap } from "@App/pkg/utils/ready-wrap";
import type { ScriptEnvTag } from "@Packages/message/consts";

let relateId = 0;
const maxInteger = Number.MAX_SAFE_INTEGER;

class CustomEventPostMessage implements PostMessage {
  constructor(private send: CustomEventMessage) {}

  postMessage<T = any>(message: T): void {
    this.send.nativeSend(message);
  }
}

// scripting.js 与 content.js 以 CustomEvent 通信，也可以传递 DOM 节点
export class CustomEventMessage implements Message {
  EE = new EventEmitter<string, any>();
  // 事件名带有密钥。用私有字段，通道对象即使落到脚本手里也不会带出长期有效的密钥
  readonly #sendFlag: string;

  // 关联dom目标
  relatedTarget: Map<number, EventTarget> = new Map();
  readyWrap: ReadyWrap = new ReadyWrap();

  constructor(eventFlag: string, isInbound: boolean, envTag: ScriptEnvTag | "" = "") {
    const messageFlag = `${eventFlag}${envTag}`;
    const receiveFlag = `${messageFlag}${isInbound ? DefinedFlags.inboundFlag : DefinedFlags.outboundFlag}${DefinedFlags.domEvent}`;
    this.#sendFlag = `${messageFlag}${isInbound ? DefinedFlags.outboundFlag : DefinedFlags.inboundFlag}${DefinedFlags.domEvent}`;
    pageAddEventListener(receiveFlag, (event: Event) => {
      if (isCustomEvent(event)) {
        const detail = eventDetail(event);
        runInBlankEvent(() => this.messageHandle(detail, new CustomEventPostMessage(this)));
      } else if (isMouseEvent(event)) {
        const movementX = eventMovementX(event);
        const relatedTarget = eventRelatedTarget(event);
        if (movementX === 0) {
          eventPreventDefault(event); // 告知另一端这边已准备好
          this.readyWrap.setReady(); // 两端已准备好，则 setReady()
        } else if (relatedTarget) {
          this.relatedTarget.set(movementX, relatedTarget);
        }
      }
    });
    const ev = createMouseEvent(this.#sendFlag, {
      movementX: 0,
      cancelable: true,
    });
    // 如另一端已准备好，则 setReady()
    if (pageDispatchEvent(ev) === false) this.readyWrap.setReady();
  }

  messageHandle(data: WindowMessageBody, target: PostMessage) {
    // 处理消息
    if (data.type === "sendMessage") {
      // 接收到消息
      this.EE.emit("message", data.data, (resp: any) => {
        // 发送响应消息
        // 无消息id则不发送响应消息
        if (!data.messageId) {
          return;
        }
        const body: WindowMessageBody = {
          messageId: data.messageId,
          type: "respMessage",
          data: resp,
        };
        target.postMessage(body);
      });
    } else if (data.type === "respMessage") {
      // 接收到响应消息
      this.EE.emit(`response:${data.messageId}`, data);
    } else if (data.type === "connect") {
      this.EE.emit("connect", data.data, new WindowMessageConnect(data.messageId, this.EE, target));
    } else if (data.type === "disconnect") {
      this.EE.emit(`disconnect:${data.messageId}`);
    } else if (data.type === "connectMessage") {
      this.EE.emit(`connectMessage:${data.messageId}`, data.data);
    }
  }

  onConnect(callback: (data: TMessage, con: MessageConnect) => void): void {
    this.EE.addListener("connect", callback);
  }

  onMessage(
    callback: (data: TMessage, sendResponse: (data: any) => void, _sender: RuntimeMessageSender) => void
  ): void {
    this.EE.addListener("message", callback);
  }

  connect(data: TMessage): Promise<MessageConnect> {
    return new Promise((resolve) => {
      this.readyWrap.onReady(() => {
        const body: WindowMessageBody<TMessage> = {
          messageId: uuidv4(),
          type: "connect",
          data,
        };
        this.nativeSend(body);
        // EventEmitter 是同步的，监听函数会马上执行
        resolve(new WindowMessageConnect(body.messageId, this.EE, new CustomEventPostMessage(this)));
      });
    });
  }

  nativeSend(detail: any) {
    if (!this.readyWrap.isReady) throw new Error("custom_event_message is not ready.");
    pageDispatchCustomEvent(this.#sendFlag, detail);
  }

  sendMessage<T = any>(data: TMessage): Promise<T> {
    return new Promise((resolve: ((value: T) => void) | null) => {
      this.readyWrap.onReady(() => {
        const messageId = uuidv4();
        const body: WindowMessageBody<TMessage> = {
          messageId,
          type: "sendMessage",
          data,
        };
        const eventId = `response:${messageId}`;
        this.EE.addListener(eventId, (body: WindowMessageBody<TMessage>) => {
          this.EE.removeAllListeners(eventId);
          resolve!(body.data as T);
          resolve = null; // 设为 null 提醒JS引擎可以GC
        });
        this.nativeSend(body);
      });
    });
  }

  sendRelatedTarget(target: EventTarget): number {
    if (!this.readyWrap.isReady) throw new Error("custom_event_message is not ready.");
    // 特殊处理relatedTarget，返回id进行关联
    // 先将relatedTarget转换成id发送过去
    const id = (relateId = relateId === maxInteger ? 1 : relateId + 1);
    // 可以使用此种方式交互element
    const ev = createMouseEvent(this.#sendFlag, {
      movementX: id,
      relatedTarget: target,
    });
    pageDispatchEvent(ev);
    return id;
  }

  getAndDelRelatedTarget(id: number) {
    const target = this.relatedTarget.get(id);
    this.relatedTarget.delete(id);
    return target;
  }
}
