import { afterEach, describe, expect, it, vi } from "vitest";
import EventEmitter from "./event_emitter";

describe("EventEmitter", () => {
  const nativeCall = Function.prototype.call;
  afterEach(() => {
    Function.prototype.call = nativeCall;
  });

  it("按注册顺序把参数交给监听函数，once 只触发一次，off 只移除指定函数", () => {
    const emitter = new EventEmitter();
    const received: unknown[] = [];
    const removed = vi.fn();
    emitter.on("message", (...args) => received.push(["on", ...args]));
    emitter.once("message", (...args) => received.push(["once", ...args]));
    emitter.on("message", removed);
    emitter.off("message", removed);

    expect(emitter.emit("message", 1, 2)).toBe(true);
    expect(emitter.emit("message", 3)).toBe(true);
    expect(received).toEqual([
      ["on", 1, 2],
      ["once", 1, 2],
      ["on", 3],
    ]);
    expect(removed).not.toHaveBeenCalled();
    expect(emitter.emit("other")).toBe(false);
  });

  it("分发过程中新增的监听从下一次事件开始生效，移除的监听立即失效", () => {
    const emitter = new EventEmitter();
    const late = vi.fn();
    emitter.once("message", () => emitter.on("message", late));

    emitter.emit("message");
    expect(late).not.toHaveBeenCalled();
    emitter.emit("message");
    expect(late).toHaveBeenCalledTimes(1);

    emitter.removeAllListeners("message");
    expect(emitter.emit("message")).toBe(false);

    const removed = vi.fn();
    emitter.on("message", () => emitter.off("message", removed));
    emitter.on("message", removed);
    expect(emitter.listenerCount("message")).toBe(2);
    emitter.emit("message");
    expect(removed).not.toHaveBeenCalled();
    expect(emitter.listenerCount("message")).toBe(1);
  });

  it("页面改写 Function.prototype.call 后，取不到监听函数与消息", () => {
    const emitter = new EventEmitter();
    const listener = vi.fn();
    emitter.on("message", listener);
    const seen: unknown[] = [];
    Function.prototype.call = function (this: unknown, ...args: any[]) {
      seen.push(this, ...args);
      return Reflect.apply(nativeCall, this, args);
    } as typeof nativeCall;

    emitter.emit("message", "secret");
    Function.prototype.call = nativeCall;

    expect(listener).toHaveBeenCalledWith("secret");
    expect(seen).not.toContain("secret");
  });
});
