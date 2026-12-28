import { describe, expect, it, vi } from "vitest";
import { SyncChannel } from "./sync_channel";

let counter = 0;
const createPair = () => {
  const key = `sync-channel-test-${++counter}`;
  return { key, page: new SyncChannel(key, "page"), host: new SyncChannel(key, "host") };
};

describe("SyncChannel", () => {
  it("一次派发内得到答复，处理期间的反向请求不会混淆答复", () => {
    const { page, host } = createPair();
    page.listen((request) => `page:${request}`);
    host.listen((request) => `host:${request}:${host.request("inner")}:${host.request("again")}`);
    expect(page.request("outer")).toBe("host:outer:page:inner:page:again");
  });

  it("节点凭编号取得一次", () => {
    const { page, host } = createPair();
    const node = document.createElement("div");
    const id = page.sendNode(node);
    expect(host.takeNode(id)).toBe(node);
    expect(host.takeNode(id)).toBeUndefined();
  });

  it("对方还没执行时抛错，不会静默丢失", () => {
    const { page } = createPair();
    expect(() => page.request("early")).toThrow("could not be delivered");
  });

  it("取得通道对象也读不到作为密钥的事件名", () => {
    const { key, page } = createPair();
    expect(JSON.stringify(Object.values(page))).not.toContain(key);
  });

  it("网页在 Object.prototype 上设访问器时，读不到也改不了请求与节点", () => {
    const { page, host } = createPair();
    const received: unknown[] = [];
    host.listen((request) => void received.push(request));
    const seen: object[] = [];
    const names = ["bubbles", "composed", "view", "detail", "relatedTarget"];
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get(this: object) {
          if (Object.hasOwn(this, "detail") || Object.hasOwn(this, "relatedTarget")) seen.push(this);
          return undefined;
        },
      });
    }
    try {
      page.request("original");
      host.takeNode(page.sendNode(document.createElement("div")));
    } finally {
      for (const name of names) Reflect.deleteProperty(Object.prototype, name);
    }
    expect(received).toEqual(["original"]);
    expect(seen).toEqual([]);
  });

  it("收发时，网页改写的事件访问器与类型判断都拿不到事件对象", () => {
    const { page, host } = createPair();
    host.listen(() => "ok");
    const seen: string[] = [];
    const { get } = Object.getOwnPropertyDescriptor(CustomEvent.prototype, "detail")!;
    const detail = vi.spyOn(CustomEvent.prototype, "detail", "get").mockImplementation(function (this: Event) {
      seen.push(this.type);
      return Reflect.apply(get!, this, []);
    });
    const types = [MouseEvent, CustomEvent];
    for (const type of types) {
      Object.defineProperty(type, Symbol.hasInstance, {
        configurable: true,
        value(event: Event) {
          seen.push(event.type);
          return Reflect.apply(Function.prototype[Symbol.hasInstance], this, [event]);
        },
      });
    }
    let answer: unknown;
    try {
      answer = page.request("test");
      host.takeNode(page.sendNode(document.createElement("div")));
    } finally {
      detail.mockRestore();
      for (const type of types) Reflect.deleteProperty(type, Symbol.hasInstance);
    }
    expect(answer).toBe("ok");
    expect(seen).toEqual([]);
  });
});
