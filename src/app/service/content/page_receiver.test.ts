import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageReceiver } from "./page_receiver";
import { pageAddEventListener, pageDispatchEvent } from "@Packages/message/common";
import type { ScriptRegistrar } from "./page_launcher";
import { compileDelivery, compileInjectScriptByFlag, deliveryEvents } from "./utils";

const key = "secret-key";
const runtimeCode = `function (clean, window, bridgeKey) { "use strict"; window.startRuntime(clean, bridgeKey); }`;
let notice = "";
let counter = 0;
const runtimeDelivery = () => compileDelivery(runtimeCode, notice);
const scriptDelivery = (flag: string) => compileInjectScriptByFlag(flag, "return 1", { via: "delivery", key, notice });

describe("PageReceiver", () => {
  let page: Record<string, any>;
  let receiver: PageReceiver;
  let registered: unknown[][];
  let start: ReturnType<typeof vi.fn>;
  const before = document.documentElement.innerHTML;

  /** 执行直接注册在页面环境的代码 */
  const execute = (code: string) =>
    new Function("performance", code)({ addEventListener: pageAddEventListener, dispatchEvent: pageDispatchEvent });
  /** 网页自行把 value 交给 content.js */
  const deliver = (value: unknown) =>
    pageDispatchEvent(new CustomEvent(deliveryEvents(notice).deliver, { detail: value }));
  let register: (...args: unknown[]) => void;
  const registrar: ScriptRegistrar = {
    open: (name) => (page[name] = register),
    close: (name) => delete page[name],
  };

  beforeEach(() => {
    notice = `receiver-test-${++counter}`;
    registered = [];
    register = (...args) => registered.push(args);
    start = vi.fn(() => {
      receiver.confirmReady(registrar);
    });
    page = { startRuntime: start };
    vi.stubGlobal("wrappedJSObject", page);
    receiver = new PageReceiver(runtimeCode, key, notice);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["content.js、inject.js、脚本", ["start", "runtime", "script"]],
    ["inject.js、脚本、content.js", ["runtime", "script", "start"]],
    ["脚本、content.js、inject.js", ["script", "start", "runtime"]],
    ["content.js、脚本、inject.js", ["start", "script", "runtime"]],
  ])("执行次序为 %s 时，都启动一次并登记脚本", (_, order) => {
    const steps: Record<string, () => void> = {
      start: () => receiver.start(),
      runtime: () => execute(runtimeDelivery()),
      script: () => execute(scriptDelivery("flag")),
    };
    for (const step of order) steps[step]();

    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][1]).toBe(key);
    expect(registered).toEqual([[key, "flag", expect.any(Function), undefined]]);
  });

  it("没有页面脚本时不启动", () => {
    execute(runtimeDelivery());
    expect(start).not.toHaveBeenCalled();
  });

  describe("取不到 iframe 的内容时", () => {
    const launch = (origin: string, readyState: DocumentReadyState) => {
      vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(null);
      vi.spyOn(document, "readyState", "get").mockReturnValue(readyState);
      vi.stubGlobal("origin", origin);
      execute(scriptDelivery("flag"));
      receiver.start();
      execute(runtimeDelivery());
    };
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("沙盒文档改用页面自己的内置对象", () => {
      launch("null", "loading");
      expect(start).toHaveBeenCalledExactlyOnceWith(page, key);
      expect(registered).toHaveLength(1);
    });

    it.each<[string, string, DocumentReadyState]>([
      ["其他窗口能访问的文档", "https://a.test", "loading"],
      ["网页脚本已经执行的沙盒文档", "null", "interactive"],
    ])("%s不启动", (_, origin, readyState) => {
      launch(origin, readyState);
      expect(start).not.toHaveBeenCalled();
      expect(registered).toEqual([]);
      expect(document.documentElement.innerHTML).toBe(before);
    });
  });

  it("登记脚本时 iframe 已移除，早期脚本看不到多余的元素", () => {
    let during = "";
    register = () => registered.push([document.documentElement.innerHTML]);
    start.mockImplementation(() => {
      during = document.documentElement.innerHTML;
      receiver.confirmReady(registrar);
    });
    execute(scriptDelivery("flag"));
    receiver.start();
    execute(runtimeDelivery());

    expect(during).not.toBe(before);
    expect(registered).toEqual([[before]]);
  });

  // 本环境的脚本常这样改写。网页的代码可能在启动途中执行，它若能找到 iframe，就能改写 inject.js 所用的内置对象
  it("脚本把 attachShadow 强制改为 open 后，启动途中仍找不到 iframe", () => {
    const { attachShadow } = Element.prototype;
    const forced = vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
      return attachShadow.call(this, { ...init, mode: "open" });
    });
    const control = document.createElement("div");
    control.attachShadow({ mode: "closed" });
    let found: unknown[] = [];
    start.mockImplementation(() => {
      found = [...document.documentElement.children].map((child) => child.shadowRoot).filter(Boolean);
      receiver.confirmReady(registrar);
    });
    execute(scriptDelivery("flag"));
    receiver.start();
    execute(runtimeDelivery());
    forced.mockRestore();

    expect(control.shadowRoot).not.toBeNull(); // 对照：改写已生效
    expect(start).toHaveBeenCalledTimes(1);
    expect(found).toEqual([]);
  });

  it("XML 与 SVG 文档里也能启动", () => {
    const create = vi
      .spyOn(document, "createElement")
      .mockImplementation((name: string) => document.createElementNS(null, name) as HTMLElement);
    execute(scriptDelivery("flag"));
    receiver.start();
    execute(runtimeDelivery());
    create.mockRestore();

    expect(start).toHaveBeenCalledTimes(1);
    expect(registered).toHaveLength(1);
  });

  it("只在启动期间受理就绪；没有就绪时不登记脚本", () => {
    start.mockImplementation(() => {});
    expect(receiver.confirmReady(registrar)).toBe(false);
    receiver.start();
    execute(scriptDelivery("early"));
    execute(runtimeDelivery());
    execute(scriptDelivery("late"));

    expect(start).toHaveBeenCalledTimes(1);
    expect(receiver.confirmReady(registrar)).toBe(false);
    expect(registered).toEqual([]);
    expect(document.documentElement.innerHTML).toBe(before);
  });

  it("网页写的函数不会被调用，得不到密钥", () => {
    receiver.start();
    const spy = vi.fn();
    const forged = Object.assign((...args: unknown[]) => spy(...args), { toString: () => runtimeCode });
    const proxy = new Proxy(new Function(`return ${runtimeCode}`)(), { apply: (_, self, args) => spy(self, args) });
    for (const value of [forged, proxy, spy, spy.bind(null), {}, undefined, runtimeCode]) deliver(value);

    expect(spy).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("网页监听交接的事件，也得不到密钥与脚本函数", () => {
    const seen: any[] = [];
    pageAddEventListener(deliveryEvents(notice).deliver, (event) => seen.push((event as CustomEvent).detail));
    execute(runtimeDelivery());
    execute(scriptDelivery("flag"));

    const register = vi.fn();
    const [runtime, courier] = seen;
    for (const guess of ["", undefined, { toString: () => key }]) courier(guess, register);
    expect(register).not.toHaveBeenCalled();
    expect(`${runtime}${courier}`).not.toContain(key);
    expect(`${courier}`).not.toContain("return 1");
  });

  it("网页重复发出事件时，每个脚本仍只登记一次；window 上不留下任何成员", () => {
    const members = Reflect.ownKeys(page);
    receiver.start();
    execute(scriptDelivery("flag"));
    execute(runtimeDelivery());
    pageDispatchEvent(new Event(deliveryEvents(notice).open));

    expect(start).toHaveBeenCalledTimes(1);
    expect(registered).toHaveLength(1);
    expect(Reflect.ownKeys(page)).toEqual(members);
  });
});
