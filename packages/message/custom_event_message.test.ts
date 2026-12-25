import { describe, expect, it } from "vitest";
import { CustomEventMessage } from "./custom_event_message";
import { createMouseEvent, pageDispatchEvent } from "@Packages/message/common";
import { DefinedFlags } from "@App/app/service/service_worker/runtime.consts";

let flagCounter = 0;

function createMessagePair() {
  const eventFlag = `custom-event-message-test-${++flagCounter}`;
  const sender = new CustomEventMessage(eventFlag, false, "");
  const receiver = new CustomEventMessage(eventFlag, true, "");

  expect(sender.readyWrap.isReady).toBe(true);
  expect(receiver.readyWrap.isReady).toBe(true);
  expect(sender.relatedTarget).toHaveProperty("size", 0);
  expect(receiver.relatedTarget).toHaveProperty("size", 0);
  return { sender, receiver, eventFlag };
}

describe("CustomEventMessage relatedTarget lifecycle", () => {
  it("stores a received target on the receiving message until it is consumed", () => {
    const { sender, receiver } = createMessagePair();
    const target = document.createElement("div");
    const id = sender.sendRelatedTarget(target);

    try {
      expect(receiver.relatedTarget.get(id)).toBe(target);
      expect(receiver.relatedTarget).toHaveProperty("size", 1);

      expect(receiver.getAndDelRelatedTarget(id)).toBe(target);
      expect(receiver.relatedTarget.has(id)).toBe(false);
    } finally {
      receiver.getAndDelRelatedTarget(id);
    }
  });

  it("releases multiple targets after out-of-order consumption", () => {
    const { sender, receiver } = createMessagePair();
    const targets = [document.createElement("div"), document.createElement("span"), document.createElement("p")];
    const ids = targets.map((target) => sender.sendRelatedTarget(target));

    try {
      expect(receiver.relatedTarget).toHaveProperty("size", targets.length);
      expect(receiver.getAndDelRelatedTarget(ids[1])).toBe(targets[1]);
      expect(receiver.relatedTarget).toHaveProperty("size", 2);
      expect(receiver.getAndDelRelatedTarget(ids[1])).toBeUndefined();
      expect(receiver.relatedTarget).toHaveProperty("size", 2);
      expect(receiver.getAndDelRelatedTarget(ids[2])).toBe(targets[2]);
      expect(receiver.getAndDelRelatedTarget(ids[0])).toBe(targets[0]);
      expect(receiver.relatedTarget).toHaveProperty("size", 0);
    } finally {
      ids.forEach((id) => receiver.getAndDelRelatedTarget(id));
    }
  });

  it("does not let an unknown target id affect queued targets", () => {
    const { sender, receiver } = createMessagePair();
    const target = document.createElement("div");
    const id = sender.sendRelatedTarget(target);

    try {
      expect(receiver.getAndDelRelatedTarget(id + 1)).toBeUndefined();
      expect(receiver.relatedTarget).toHaveProperty("size", 1);
      expect(receiver.getAndDelRelatedTarget(id)).toBe(target);
      expect(receiver.getAndDelRelatedTarget(id)).toBeUndefined();
      expect(receiver.relatedTarget).toHaveProperty("size", 0);
    } finally {
      receiver.getAndDelRelatedTarget(id);
    }
  });

  it("keeps targets from opposite message directions independently owned", () => {
    const { sender, receiver } = createMessagePair();
    const senderTarget = document.createElement("div");
    const receiverTarget = document.createElement("span");
    const senderTargetId = sender.sendRelatedTarget(senderTarget);
    const receiverTargetId = receiver.sendRelatedTarget(receiverTarget);

    try {
      expect(receiver.relatedTarget.get(senderTargetId)).toBe(senderTarget);
      expect(sender.relatedTarget.get(receiverTargetId)).toBe(receiverTarget);
      expect(sender.relatedTarget.get(senderTargetId)).toBeUndefined();
      expect(receiver.relatedTarget.get(receiverTargetId)).toBeUndefined();
      expect(sender.getAndDelRelatedTarget(senderTargetId)).toBeUndefined();
      expect(receiver.getAndDelRelatedTarget(receiverTargetId)).toBeUndefined();
      expect(receiver.getAndDelRelatedTarget(senderTargetId)).toBe(senderTarget);
      expect(sender.getAndDelRelatedTarget(receiverTargetId)).toBe(receiverTarget);
      expect(sender.relatedTarget.has(senderTargetId)).toBe(false);
      expect(receiver.relatedTarget.has(receiverTargetId)).toBe(false);
    } finally {
      sender.getAndDelRelatedTarget(senderTargetId);
      receiver.getAndDelRelatedTarget(receiverTargetId);
    }
  });

  it("keeps targets from different event channels independently owned", () => {
    const first = createMessagePair();
    const second = createMessagePair();
    const firstTarget = document.createElement("div");
    const secondTarget = document.createElement("span");
    const firstId = first.sender.sendRelatedTarget(firstTarget);
    const secondId = second.sender.sendRelatedTarget(secondTarget);

    try {
      expect(first.receiver.getAndDelRelatedTarget(secondId)).toBeUndefined();
      expect(second.receiver.getAndDelRelatedTarget(firstId)).toBeUndefined();
      expect(first.receiver.getAndDelRelatedTarget(firstId)).toBe(firstTarget);
      expect(second.receiver.getAndDelRelatedTarget(secondId)).toBe(secondTarget);
      expect(first.receiver.relatedTarget).toHaveProperty("size", 0);
      expect(second.receiver.relatedTarget).toHaveProperty("size", 0);
    } finally {
      first.receiver.getAndDelRelatedTarget(firstId);
      second.receiver.getAndDelRelatedTarget(secondId);
    }
  });

  it("does not retain entries for ordinary messages or unrelated mouse events", async () => {
    const { sender, receiver, eventFlag } = createMessagePair();
    const receiverChannel = `${eventFlag}${DefinedFlags.inboundFlag}${DefinedFlags.domEvent}`;
    receiver.onMessage((_data, sendResponse) => sendResponse({ code: 0, data: "ok" }));

    expect(
      await sender.sendMessage({
        action: "custom-event-message-test/ordinary-async",
        data: {},
      })
    ).toEqual({ code: 0, data: "ok" });
    expect(sender.syncSendMessage({ action: "custom-event-message-test/ordinary-sync", data: {} })).toEqual({
      code: 0,
      data: "ok",
    });

    const handshake = createMouseEvent(receiverChannel, {
      movementX: 0,
      relatedTarget: document.createElement("div"),
      cancelable: true,
    });
    expect(pageDispatchEvent(handshake)).toBe(false); // 被取消说明接收方确实收到了
    pageDispatchEvent(createMouseEvent(receiverChannel, { movementX: 1, cancelable: true }));

    expect(sender.relatedTarget).toHaveProperty("size", 0);
    expect(receiver.relatedTarget).toHaveProperty("size", 0);
  });

  it("does not retain entries when sending before the channel is ready", () => {
    const sender = new CustomEventMessage(`custom-event-message-test-${++flagCounter}`, false, "");
    const target = document.createElement("div");

    expect(sender.readyWrap.isReady).toBe(false);
    expect(() => sender.sendRelatedTarget(target)).toThrow("custom_event_message is not ready.");
    expect(sender.relatedTarget).toHaveProperty("size", 0);
  });
});

describe("通道密钥", () => {
  it("取得通道对象的页面读不到作为密钥的通道名", () => {
    const { sender, receiver, eventFlag } = createMessagePair();

    const members = [sender, receiver].flatMap((message) => Object.values(message));

    expect(members.filter((member) => typeof member === "string" && member.includes(eventFlag))).toEqual([]);
  });
});

describe("页面改写事件的原型与类型判断", () => {
  it("页面在 Object.prototype 上设访问器时，读不到也改不了发出的消息", () => {
    const { sender, receiver } = createMessagePair();
    const received: unknown[] = [];
    receiver.onMessage((data) => received.push(data));
    const seen: object[] = [];
    const names = ["bubbles", "composed", "view", "detail", "relatedTarget"];
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get(this: { detail?: unknown }) {
          if (Object.hasOwn(this, "detail") || Object.hasOwn(this, "relatedTarget")) seen.push(this);
          return undefined;
        },
      });
    }

    try {
      sender.nativeSend({ type: "sendMessage", messageId: "", data: { action: "original" } });
      receiver.getAndDelRelatedTarget(sender.sendRelatedTarget(document.createElement("div")));
    } finally {
      for (const name of names) delete (Object.prototype as Record<string, unknown>)[name];
    }

    expect(received).toEqual([{ action: "original" }]);
    expect(seen).toEqual([]);
  });

  it("收发消息与节点时，页面都拿不到带有通道名的事件对象", () => {
    const { sender, receiver } = createMessagePair();
    receiver.onMessage((_data, sendResponse) => sendResponse("ok"));
    const seen: string[] = [];
    const watch = (owner: object, key: PropertyKey, descriptor: PropertyDescriptor) => {
      const original = Object.getOwnPropertyDescriptor(owner, key);
      Object.defineProperty(owner, key, { configurable: true, ...descriptor });
      return () =>
        original ? Object.defineProperty(owner, key, original) : Reflect.deleteProperty(owner, key as string);
    };
    const { preventDefault } = Event.prototype;
    const getDetail = Object.getOwnPropertyDescriptor(CustomEvent.prototype, "detail")!.get!;
    const watchInstanceOf = (type: typeof MouseEvent | typeof CustomEvent) =>
      watch(type, Symbol.hasInstance, {
        value(event: Event) {
          seen.push(event.type);
          return Reflect.apply(Function.prototype[Symbol.hasInstance], this, [event]);
        },
      });
    const restores = [
      watchInstanceOf(MouseEvent),
      watchInstanceOf(CustomEvent),
      watch(Event.prototype, "preventDefault", {
        value(this: Event) {
          seen.push(this.type);
          Reflect.apply(preventDefault, this, []);
        },
      }),
      watch(CustomEvent.prototype, "detail", {
        get(this: Event) {
          seen.push(this.type);
          return Reflect.apply(getDetail, this, []);
        },
      }),
    ];
    const target = document.createElement("div");
    let response: unknown;
    let received: unknown;
    let late: CustomEventMessage;
    try {
      response = sender.syncSendMessage({ action: "test", data: {} });
      received = receiver.getAndDelRelatedTarget(sender.sendRelatedTarget(target));
      late = new CustomEventMessage(`custom-event-message-test-${flagCounter}`, true, "");
    } finally {
      restores.forEach((restore) => restore());
    }

    expect(response).toBe("ok");
    expect(received).toBe(target);
    expect(late.readyWrap.isReady).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe("建立连接", () => {
  it("页面不能在 Promise 解析过程中取得连接对象，其自有属性上也没有消息桥", async () => {
    const { sender } = createMessagePair();
    const seen: object[] = [];
    Object.defineProperty(Object.prototype, "then", {
      configurable: true,
      get() {
        seen.push(this);
        return undefined;
      },
    });
    let connection: object;
    try {
      connection = await sender.connect({ action: "test", data: {} });
    } finally {
      delete (Object.prototype as Record<string, unknown>).then;
    }

    expect(seen).not.toContain(connection);
    expect(Object.values(connection).filter((member) => typeof member === "object")).toEqual([]);
  });
});
