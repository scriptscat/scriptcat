import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageMethods, PageScriptInit } from "./page_contract";

describe("PageRuntime 与页面的 window", () => {
  let pageWindow: Record<string, unknown>;
  /** 按次序记下启动途中发生的事 */
  let steps: string[];
  let recordApiCall: (name: string, args: unknown[]) => void;
  let host: { invoke<Name extends keyof PageMethods>(name: Name, args: Parameters<PageMethods[Name]>): unknown };

  beforeEach(async () => {
    const { location, addEventListener, removeEventListener } = window;
    pageWindow = { location, addEventListener, removeEventListener };
    vi.stubGlobal("window", pageWindow);
    vi.resetModules(); // 复制只在首次进行，需要未复制过的模块
    const { RemotePeer } = await import("@Packages/message/remote_peer.js");
    const { SyncChannel } = await import("@Packages/message/sync_channel.js");
    const { pageValueConverter } = await import("./page_values.js");
    const { PageRuntime } = await import("./page_runtime.js");
    steps = [];
    recordApiCall = () => {};
    const { getOwnPropertyDescriptors } = Object;
    vi.spyOn(Object, "getOwnPropertyDescriptors").mockImplementation((target: unknown) => {
      if (target === pageWindow) steps.push("copy");
      return getOwnPropertyDescriptors(target as object) as any;
    });
    const methods = {
      ready: () => void steps.push("ready"),
      register: () => {},
      callApi: (_uuid: string, name: string, args: unknown[]) => recordApiCall(name, args),
    };
    host = new RemotePeer<PageMethods>(new SyncChannel("page-runtime-test", "host"), methods, pageValueConverter);
    new PageRuntime("page-runtime-test").start();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  // 早期脚本在就绪后立即执行，它写到 window 上的变量不能带进其他脚本的沙盒
  it("复制完 window 之后才报告就绪", () => {
    expect(steps).toEqual(["copy", "ready"]);
  });

  it("登记入口只在开放期间存在，不可枚举，收回后不留痕迹", () => {
    const before = Reflect.ownKeys(pageWindow);
    host.invoke("openRegistrar", ["entry"]);
    expect(pageWindow.entry).toBeTypeOf("function");
    expect(Object.keys(pageWindow)).not.toContain("entry");

    host.invoke("closeRegistrar", ["entry"]);
    expect(Reflect.ownKeys(pageWindow)).toEqual(before);
  });

  it("隔离脚本里的 GM API 保留形参、转发实参且不依赖页面 Reflect.apply", () => {
    let lengths: number[] = [];
    let localValue: unknown;
    const apiCalls: Array<[string, unknown[]]> = [];
    recordApiCall = (name, args) => apiCalls.push([name, args]);
    type FunctionWithLength = ((...args: unknown[]) => unknown) & { length: number };
    type GMContextWithLengths = {
      GM_setValue: FunctionWithLength;
      GM_getTab: FunctionWithLength;
      GM: { xmlHttpRequest: FunctionWithLength };
      GM_addElement: FunctionWithLength;
      GM_getValue: FunctionWithLength;
    };
    const script = function () {
      return function () {
        return function (this: GMContextWithLengths) {
          return () => {
            lengths = [
              this.GM_setValue.length,
              this.GM_getTab.length,
              this.GM.xmlHttpRequest.length,
              this.GM_addElement.length,
            ];
            this.GM_getTab();
            this.GM_getTab("first", "extra");
            const originalApply = Reflect.apply;
            try {
              Reflect.apply = (() => {
                throw new Error("page Reflect.apply was changed");
              }) as typeof Reflect.apply;
              localValue = this.GM_getValue("local-key");
            } finally {
              Reflect.apply = originalApply;
            }
          };
        };
      };
    };
    host.invoke("openRegistrar", ["entry"]);
    (pageWindow.entry as (key: string, flag: string, script: (...args: never[]) => unknown) => void)(
      "page-runtime-test",
      "flag",
      script
    );
    host.invoke("run", [
      "flag",
      {
        uuid: "test-script",
        name: "test",
        info: {} as PageScriptInit["info"],
        apis: ["GM_setValue", "GM_getTab", "GM.xmlHttpRequest", "GM_addElement", "GM_getValue"],
        apiLengths: { GM_setValue: 2, GM_getTab: 1, "GM.xmlHttpRequest": 1, GM_addElement: 2, GM_getValue: 2 },
        values: [["local-key", [false, "local-value"]]],
        urlChange: false,
      },
    ]);

    expect(lengths).toEqual([2, 1, 1, 2]);
    expect(localValue).toBe("local-value");
    expect(apiCalls).toEqual([
      ["GM_getTab", []],
      ["GM_getTab", ["first", "extra"]],
    ]);
  });
});
