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
  it("取得通道对象也读不到作为密钥的通道名", () => {
    const { sender, receiver, eventFlag } = createMessagePair();

    const members = [sender, receiver].flatMap((message) => Object.values(message));

    expect(members.filter((member) => typeof member === "string" && member.includes(eventFlag))).toEqual([]);
  });
});
