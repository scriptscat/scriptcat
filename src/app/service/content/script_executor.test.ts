import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import type { ScriptLoadInfo } from "../service_worker/types";
import type { TScriptInfo } from "@App/app/repo/scripts";
import { initEnvInfo, ScriptExecutor } from "./script_executor";
import type ExecScript from "./exec_script";
import { encodeRValue } from "@App/pkg/utils/message_value";

const styleUrl = "https://example.com/style.css";
const secondStyleUrl = "https://example.com/second-style.css";

function makeScript(overrides: Partial<ScriptLoadInfo & Pick<TScriptInfo, "requireCssResource">> = {}): ScriptLoadInfo {
  return {
    uuid: "executor-test-uuid",
    name: "Executor test",
    namespace: "executor.test",
    type: 1,
    status: 1,
    sort: 0,
    runStatus: "complete",
    createtime: Date.now(),
    checktime: Date.now(),
    code: "",
    value: {},
    flag: "executor-test-flag",
    resource: {},
    metadata: {},
    originalMetadata: {},
    metadataStr: "",
    userConfigStr: "",
    ...overrides,
  };
}

describe("ScriptExecutor", () => {
  describe("resource execution", () => {
    let adoptedSheets: CSSStyleSheet[];

    beforeEach(() => {
      class MockCSSStyleSheet {
        cssText = "";

        replaceSync(css: string) {
          this.cssText = css;
        }
      }

      vi.stubGlobal("CSSStyleSheet", MockCSSStyleSheet);
      adoptedSheets = [];
      vi.spyOn(document, "adoptedStyleSheets", "get").mockImplementation(() => [...adoptedSheets]);
      vi.spyOn(document, "adoptedStyleSheets", "set").mockImplementation((value: CSSStyleSheet[]) => {
        adoptedSheets = [...value];
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("injects every resolved @require-css resource in declaration order", () => {
      const script = makeScript({
        metadata: { "require-css": [styleUrl, secondStyleUrl] },
        resource: {
          [secondStyleUrl]: {
            url: secondStyleUrl,
            content: "body { color: blue; }",
            base64: "",
            hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
            type: "require-css",
            link: {},
            contentType: "text/css",
            createtime: Date.now(),
          },
          [styleUrl]: {
            url: styleUrl,
            content: "body { color: red; }",
            base64: "",
            hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
            type: "require-css",
            link: {},
            contentType: "text/css",
            createtime: Date.now(),
          },
        },
      });

      const executor = new ScriptExecutor({} as Message, {} as Message);
      executor.execScriptEntry({
        scriptLoadInfo: script,
        scriptFlag: script.flag,
        envInfo: initEnvInfo,
        scriptFunc: () => undefined,
      });

      expect(adoptedSheets).toHaveLength(2);
      expect((adoptedSheets[0] as CSSStyleSheet & { cssText: string }).cssText).toBe("body { color: red; }");
      expect((adoptedSheets[1] as CSSStyleSheet & { cssText: string }).cssText).toBe("body { color: blue; }");
    });

    it("uses the category-specific CSS resource when a key collides", () => {
      const script = makeScript({
        metadata: { "require-css": [styleUrl] },
        resource: {
          [styleUrl]: {
            url: styleUrl,
            content: "not css",
            base64: "",
            hash: { md5: "test", sha1: "test", sha256: "test", sha384: "test", sha512: "test" },
            type: "resource",
            link: {},
            contentType: "text/plain",
            createtime: Date.now(),
          },
        },
        requireCssResource: {
          [styleUrl]: {
            content: "body { color: green; }",
            contentType: "text/css",
          },
        },
      });

      const executor = new ScriptExecutor({} as Message, {} as Message);
      executor.execScriptEntry({
        scriptLoadInfo: script,
        scriptFlag: script.flag,
        envInfo: initEnvInfo,
        scriptFunc: () => undefined,
      });

      expect((adoptedSheets[0] as CSSStyleSheet & { cssText: string }).cssText).toBe("body { color: green; }");
    });
  });

  // run-at document-end/idle 的脚本代码到对应时机才注入，startScripts 之后要等一段时间才真正执行
  it("脚本代码到达前收到的快照和值更新会写进它的初始值", () => {
    const flag = "executor-pending-flag";
    const executor = new ScriptExecutor({} as Message, {} as Message);
    const script = makeScript({ uuid: "pending", flag, value: { k: "old", keep: 1 } });
    executor.startScripts([script], initEnvInfo);

    executor.valueSync({ storageName: "pending", revision: 5, values: { pending: { k: "snapshot", keep: 1 } } });
    executor.valueUpdate({
      uuid: "pending",
      storageName: "pending",
      sender: { runFlag: "other", tabId: 2 },
      valueUpdated: true,
      entries: [
        ["late", encodeRValue("pushed"), encodeRValue(undefined)],
        ["keep", encodeRValue(undefined), encodeRValue(1)],
      ],
      revision: 6,
    });
    (window as unknown as Record<string, unknown>)[flag] = () => undefined;

    expect(executor.execScriptMap.get("pending")!.scriptRes.value).toEqual({ k: "snapshot", late: "pushed" });
  });

  it("valueSync 只把快照交给 uuid 对应的脚本", () => {
    const executor = new ScriptExecutor({} as Message, {} as Message);
    const target = { scriptRes: { uuid: "a" }, valueSync: vi.fn() };
    const other = { scriptRes: { uuid: "b" }, valueSync: vi.fn() };
    executor.execScriptMap.set("a", target as unknown as ExecScript);
    executor.execScriptMap.set("b", other as unknown as ExecScript);

    executor.valueSync({ storageName: "s", revision: 3, values: { a: { k: 1 } } });

    expect(target.valueSync).toHaveBeenCalledExactlyOnceWith({ k: 1 }, 3);
    expect(other.valueSync).not.toHaveBeenCalled();
  });
});
