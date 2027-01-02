import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostValueConverter } from "@App/app/service/content/host_values";
import type { ResponseStream } from "@App/app/service/content/gm_api/response_stream";
import { createPageStream, pageValueConverter } from "@App/app/service/content/page/page_values";
import { pageAddEventListener } from "./common";
import { createFunctionWithArity, JsonText, RemotePeer } from "./remote_peer";
import { SyncChannel } from "./sync_channel";

let counter = 0;
let uncloneable: unknown[] = [];

/** 单测里两侧在同一环境，消息以引用传递；浏览器则要复制，不能复制的内容送不到 */
const assertCloneable = (key: string) => {
  for (const side of ["page", "host"]) {
    pageAddEventListener(`${key}.${side}`, (event) => {
      if (!(event instanceof CustomEvent)) return;
      try {
        structuredClone(event.detail);
      } catch (e) {
        uncloneable.push(e);
      }
    });
  }
};

type Methods = Record<string, (...args: any[]) => any>;

const connect = (hostMethods: Methods, pageMethods: Methods = {}) => {
  const key = `remote-peer-test-${++counter}`;
  assertCloneable(key);
  const host = new RemotePeer<Methods>(new SyncChannel(key, "host"), hostMethods, hostValueConverter);
  const page = new RemotePeer<Methods>(new SyncChannel(key, "page"), pageMethods, pageValueConverter);
  return { host, page };
};

/** 以页面的身份把 value 传给 host，返回 host 收到的内容 */
const sendToHost = (value: unknown): any => {
  let received: unknown;
  const { page } = connect({ take: (v) => void (received = v) });
  page.invoke("take", [value]);
  return received;
};

/** 以 host 的返回值交给页面，返回页面收到的内容 */
const sendToPage = (value: unknown): any => connect({ give: () => value }).page.invoke("give", []);

const formalParameterCount = (fn: (...args: unknown[]) => unknown): number => {
  const parameters = Function.prototype.toString.call(fn).match(/^function(?:\s+\w+)?\(([^)]*)\)/)?.[1];
  if (parameters === undefined) throw new Error("Expected a function with a parenthesized formal list");
  return parameters.trim() ? parameters.split(",").length : 0;
};

describe("RemotePeer", () => {
  beforeEach(() => {
    uncloneable = [];
  });

  afterEach(() => {
    expect(uncloneable).toEqual([]);
    vi.restoreAllMocks();
  });

  it("arity factory 返回带真实形参的包装器", () => {
    for (let arity = 0; arity <= 4; arity++) {
      const wrapper = createFunctionWithArity((_self, args) => args, arity);
      expect(formalParameterCount(wrapper)).toBe(arity);
    }
  });

  it("超过支持范围时使用零形参包装器并转发全部实参", () => {
    const wrapper = createFunctionWithArity((_self, args) => args, 5);

    expect(formalParameterCount(wrapper)).toBe(0);
    expect(wrapper.length).toBe(0);
    expect(wrapper("one", "two", "three", "four", "five", "extra")).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
      "extra",
    ]);
  });

  it("同步得到返回值，对方抛出的错误保留类型、文字、堆栈与附加内容", () => {
    const { page } = connect({
      add: (a: number, b: number) => a + b,
      fail: () => {
        throw Object.assign(new TypeError("bad argument"), { code: 7 });
      },
    });

    expect(page.invoke("add", [1, 2])).toBe(3);
    let error: any;
    try {
      page.invoke("fail", []);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "TypeError", message: "bad argument", code: 7 });
    expect(error.stack).toContain("bad argument");
  });

  it.each([
    ["字符串", "text"],
    ["null", null],
    ["undefined", undefined],
    ["bigint", 10n],
    ["数组中的 undefined", [1, undefined, null]],
    ["嵌套对象", { a: { b: [{ c: 1 }] }, d: undefined }],
    ["名为 __proto__ 的键", JSON.parse(`{"__proto__": {"a": 1}, "b": 2}`)],
  ])("双向传递%s后内容不变", (_, value) => {
    expect(sendToHost(value)).toEqual(value);
    expect(sendToPage(value)).toEqual(value);
  });

  it("循环引用与共享引用保持原样", () => {
    const shared = { n: 1 };
    const value: any = { first: shared, second: shared };
    value.self = value;

    const received = sendToHost(value);

    expect(received.self).toBe(received);
    expect(received.first).toBe(received.second);
    expect(received.first).toEqual({ n: 1 });
  });

  it("symbol 不能跨环境，以 undefined 传递", () => {
    expect(sendToHost([Symbol("s")])).toEqual([undefined]);
  });

  it("二进制、日期、地址与表单以对应类型到达 content.js", async () => {
    const form = new FormData();
    form.append("name", "value");

    const [blob, buffer, view, date, url, params, receivedForm] = sendToHost([
      new Blob(["blob"]),
      new Uint8Array([1, 2]).buffer,
      new Uint8Array([3, 4]),
      new Date(5),
      new URL("https://example.com/a?b=1"),
      new URLSearchParams("q=你好"),
      form,
    ]);

    expect(await blob.text()).toBe("blob");
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array([1, 2]));
    expect(view).toEqual(new Uint8Array([3, 4]));
    expect(date).toEqual(new Date(5));
    expect(url).toBeInstanceOf(URL);
    expect(url.href).toBe("https://example.com/a?b=1");
    expect(params).toBeInstanceOf(URLSearchParams);
    expect(params.get("q")).toBe("你好");
    expect(receivedForm).toBeInstanceOf(FormData);
    expect(receivedForm.get("name")).toBe("value");
  });

  it("节点两侧是同一个", () => {
    const element = document.createElement("div");
    expect(sendToHost(element)).toBe(element);
    expect(sendToPage({ element }).element).toBe(element);
  });

  it("JsonText 到达后是解析好的对象", () => {
    expect(sendToHost(new JsonText(`{"a":[1]}`))).toEqual({ a: [1] });
  });

  it("content.js 能调用脚本传来的函数，函数里的 this 是脚本所传的对象", () => {
    const seen: unknown[] = [];
    const options = {
      name: "options",
      onload(this: { name: string }, value: unknown) {
        seen.push([this.name, value]);
        return "handled";
      },
    };

    const received = sendToHost(options);

    expect(received.onload({ status: 200 })).toBe("handled");
    expect(seen).toEqual([["options", { status: 200 }]]);
  });

  it("content.js 以 apply 另行指定的 this 也会传给脚本的函数", () => {
    const self: unknown[] = [];
    const received = sendToHost({
      onclick(this: unknown) {
        self.push(this);
      },
    });
    Reflect.apply(received.onclick, { id: "notification" }, []);
    expect(self).toEqual([{ id: "notification" }]);
  });

  it("以类实现的选项连同类方法一起传递", () => {
    class Options {
      url = "https://example.com/";
      onload() {
        return this.url;
      }
    }
    const received = sendToHost(new Options());
    expect(received.url).toBe("https://example.com/");
    expect(received.onload()).toBe("https://example.com/");
    expect(Object.keys(received)).toEqual(["url"]);
  });

  it("函数交回原环境时是原来的函数", () => {
    const callback = () => {};
    const { page } = connect({ echo: (fn) => fn });
    expect(page.invoke("echo", [callback])).toBe(callback);
  });

  it("远程函数用真实形参并保留 this 与实参数量", () => {
    const source = {
      label: "source owner",
      inspect(this: { label: string }, first: unknown, second: unknown, third: unknown) {
        // This regression checks whether the bridge preserves extra arguments beyond the formal list.
        // eslint-disable-next-line prefer-rest-params
        return { label: this.label, required: [first, second, third], args: Array.from(arguments) };
      },
    };
    const received = sendToPage(source);

    expect(received.inspect.length).toBe(3);
    expect(received.inspect("one")).toEqual({
      label: "source owner",
      required: ["one", undefined, undefined],
      args: ["one"],
    });
    expect(received.inspect("one", "two", "three", "extra")).toEqual({
      label: "source owner",
      required: ["one", "two", "three"],
      args: ["one", "two", "three", "extra"],
    });
  });

  it("opaqueKey 指定的内容不传给 content.js，交回时是原来的值，且不影响嵌套对象里的同名键", () => {
    const context = { window, secret: "page-only" };
    let received: any;
    const { page } = connect({
      request: (details) => {
        received = details;
        return { context: details.context };
      },
    });

    const response = page.invoke("request", [{ url: "u", headers: { context: "header-value" }, context }], "context");

    expect(response.context).toBe(context);
    expect(received.context).toEqual({});
    expect(received.headers).toEqual({ context: "header-value" });
  });

  it("Promise 以原来的结果或错误结束，并带上附加的成员", async () => {
    const abort = vi.fn();
    const { page } = connect({
      ok: () => Object.assign(Promise.resolve({ a: 1 }), { abort }),
      fail: () => Promise.reject(new Error("rejected")),
      text: () => Promise.reject("plain reason"),
    });

    const promise = page.invoke("ok", []);
    promise.abort();
    expect(abort).toHaveBeenCalledOnce();
    await expect(promise).resolves.toEqual({ a: 1 });
    await expect(page.invoke("fail", [])).rejects.toThrow("rejected");
    await expect(page.invoke("text", [])).rejects.toBe("plain reason");
  });

  it("等待脚本的 Promise 时，不使用网页改写的 constructor 与 Symbol.species，也不留下痕迹", async () => {
    const seen: string[] = [];
    const trap = (owner: object, key: PropertyKey) => {
      const original = Object.getOwnPropertyDescriptor(owner, key)!;
      Object.defineProperty(owner, key, {
        configurable: true,
        get() {
          seen.push(String(key));
          return original.get ? Promise : original.value;
        },
      });
      return () => Object.defineProperty(owner, key, original);
    };
    const { host } = connect({}, { run: () => promise });
    const promise = Promise.resolve("done");
    const restores = [trap(Promise.prototype, "constructor"), trap(Promise, Symbol.species)];
    let answer: unknown;
    try {
      answer = host.invoke("run", []);
    } finally {
      restores.forEach((restore) => restore());
    }

    expect(seen).toEqual([]);
    expect(Reflect.ownKeys(promise)).toEqual([]);
    expect(await answer).toBe("done");
  });

  it("处理请求期间双方可以互相再调用", () => {
    const order: string[] = [];
    const { page } = connect({
      outer: (callback: () => string) => {
        order.push("outer");
        order.push(callback());
        return "done";
      },
      inner: () => "inner",
    });

    const result = page.invoke("outer", [() => page.invoke("inner", [])]);

    expect(result).toBe("done");
    expect(order).toEqual(["outer", "inner"]);
  });

  it("content.js 的访问器在页面里随时读写到最新值，值没变时多次读取是同一对象", () => {
    const read = vi.fn(() => state.body);
    const state = { body: { n: 1 } as object, onclose: null as (() => void) | null };
    const handle = sendToPage({
      get body() {
        return read();
      },
      get onclose() {
        return state.onclose;
      },
      set onclose(value) {
        state.onclose = value;
      },
    });

    const first = handle.body;
    expect(first).toEqual({ n: 1 });
    expect(handle.body).toBe(first);
    state.body = { n: 2 };
    expect(handle.body).toEqual({ n: 2 });

    const onclose = vi.fn();
    handle.onclose = onclose;
    state.onclose!();
    expect(onclose).toHaveBeenCalledOnce();
    expect(handle.onclose).toBe(onclose);
  });

  it("只读访问器在页面里也是只读，且保留是否可枚举", () => {
    const source = Object.defineProperty({}, "response", { get: () => "body", enumerable: false });
    const received = sendToPage(source);
    expect(received.response).toBe("body");
    expect(Object.keys(received)).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(received, "response")!.set).toBeUndefined();
  });

  it("content.js 的类实例只公开方法与访问器，不带内部字段", async () => {
    class Conversation {
      history = ["internal"];
      get id() {
        return "conversation-1";
      }
      async count() {
        return this.history.length;
      }
    }
    const received = sendToPage(new Conversation());
    expect(received.id).toBe("conversation-1");
    await expect(received.count()).resolves.toBe(1);
    expect("history" in received).toBe(false);
  });

  it("异步迭代器可在页面里遍历", async () => {
    async function* chunks() {
      yield "a";
      yield "b";
    }
    const stream = {
      [Symbol.asyncIterator]: () => {
        const iterator = chunks();
        return { next: () => iterator.next(), return: () => iterator.return(undefined) };
      },
    };
    const seen: string[] = [];
    for await (const chunk of sendToPage(stream)) seen.push(chunk);
    expect(seen).toEqual(["a", "b"]);
  });

  describe("由页面创建、content.js 写入的响应流", () => {
    const openStream = () => {
      const response: { stream?: ReadableStream } = {};
      const { host, page } = connect({ give: () => response }, { createStream: createPageStream });
      const opened = host.invoke("createStream", []) as ResponseStream;
      response.stream = opened.stream;
      const read = () => (page.invoke("give", []) as { stream: ReadableStream }).stream;
      return { read, send: opened.send };
    };

    it("页面每次取得的都是同一个流，可逐块读到结尾", async () => {
      const { read, send } = openStream();
      send("enqueue", new Uint8Array([1]));
      const stream = read();
      send("enqueue", new Uint8Array([2]));
      send("close");

      expect(read()).toBe(stream);
      const reader = stream.getReader();
      expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1]) });
      expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([2]) });
      expect((await reader.read()).done).toBe(true);
    });

    it("以错误结束时，页面里的读取也以同样的错误结束", async () => {
      const { read, send } = openStream();
      const next = read().getReader().read();
      send("error", new TypeError("network"));

      await expect(next).rejects.toThrow(new TypeError("network"));
    });

    it("脚本停止读取后，继续写入不会报错", async () => {
      const { read, send } = openStream();
      await read().cancel();

      expect(() => {
        send("enqueue", new Uint8Array([1]));
        send("close");
      }).not.toThrow();
    });
  });

  it("Firefox 的 content.js 里，window 创建的错误与实例不属于本环境，仍能传给页面", () => {
    const [error, exception, instance] = runInNewContext(`
      class DOMException extends Error { get [Symbol.toStringTag]() { return "DOMException"; } }
      class Reader { size() { return 3; } }
      [new TypeError("bad url"), Object.assign(new DOMException("Aborted"), { name: "AbortError" }), new Reader()]`);
    const received = sendToPage([error, exception, instance]);

    expect(received[0]).toBeInstanceOf(Error);
    expect(received[0]).toMatchObject({ name: "TypeError", message: "bad url" });
    expect(received[1]).toMatchObject({ name: "AbortError", message: "Aborted" });
    expect(received[2].size()).toBe(3);
  });

  it("content.js 中止时，页面收到的 signal 随之中止", () => {
    const controller = new AbortController();
    const { signal } = sendToPage({ signal: controller.signal });
    expect(signal.aborted).toBe(false);
    controller.abort("stop");
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe("stop");
  });

  it("菜单事件在页面里是真正的键盘或鼠标事件", () => {
    const [key, mouse] = sendToPage([
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }),
      new MouseEvent("click", { button: 1 }),
    ]);
    expect(key).toBeInstanceOf(KeyboardEvent);
    expect(key).toMatchObject({ type: "keydown", key: "Enter", ctrlKey: true });
    expect(mouse).toBeInstanceOf(MouseEvent);
    expect(mouse).toMatchObject({ type: "click", button: 1 });
  });

  it("对方没有该方法时抛错，不会静默丢失", () => {
    const { page } = connect({});
    expect(() => page.invoke("missing", [])).toThrow("no longer available");
  });

  it("传递与还原对象时，不触发网页在 Object.prototype 与 Array.prototype 上设的访问器", async () => {
    const touched: string[] = [];
    const { page } = connect({
      request: (details) => ({ status: 200, list: [1, { a: 1 }], empty: [], url: details.url }),
      later: async () => ({ a: 1 }),
    });
    const names = ["0", "1", "2", "3", "url", "status", "list", "a", "then", "owner", "context"];
    // 测试环境的 DOM 与测试框架自身也会触发，只看直接触发访问器的那一行代码
    const record = (via: string) => {
      const caller = new Error().stack!.split("\n")[3];
      if (/remote_peer\.ts|sync_channel\.ts|page_values\.ts|common\.ts|global\.ts/.test(caller)) {
        touched.push(`${via} ${caller.trim()}`);
      }
    };
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get: () => record(`get ${name}`),
        set(value) {
          record(`set ${name}`);
          Reflect.defineProperty(this, name, { value, configurable: true, writable: true, enumerable: true });
        },
      });
    }
    let results: unknown[];
    try {
      const response = page.invoke("request", [{ url: "u", onload() {} }]);
      results = [response, await page.invoke("later", [])];
    } finally {
      for (const name of names) Reflect.deleteProperty(Object.prototype, name);
    }
    expect(touched).toEqual([]);
    expect(results).toEqual([{ status: 200, list: [1, { a: 1 }], empty: [], url: "u" }, { a: 1 }]);
  });
});
