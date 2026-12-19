import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import EventEmitter from "eventemitter3";
import { Client } from "@Packages/message/client";
import { ScriptEnvTag } from "@Packages/message/consts";
import { MockMessage } from "@Packages/message/mock_message";
import { Server } from "@Packages/message/server";
import type { Message } from "@Packages/message/types";
import type { ScriptLoadInfo } from "../service_worker/types";
import type { TScriptInfo } from "@App/app/repo/scripts";
import { initEnvInfo, ScriptExecutor } from "./script_executor";
import { ScriptRuntime } from "./script_runtime";
import type { ScriptFunc } from "./types";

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
  it.each([
    [ScriptEnvTag.content, "dom"],
    [ScriptEnvTag.inject, "raw"],
  ] as const)("在 %s 环境中，普通脚本和早期脚本都报告 sandboxMode 为 %s", async (tag, mode) => {
    const msg = new MockMessage(new EventEmitter());
    const executor = new ScriptExecutor(msg, msg);
    const runtime = new ScriptRuntime(tag, new Server(tag, msg), msg, executor, undefined);
    const script = makeScript({ metadata: { grant: ["none"] } });
    const early = makeScript({
      uuid: "early",
      flag: "earlyFlag",
      metadata: { grant: ["none"], "run-at": ["document-start"], "early-start": [""] },
    });
    const run = vi.fn<ScriptFunc>();
    const runEarly = vi.fn<ScriptFunc>();
    vi.stubGlobal(script.flag, run);
    vi.stubGlobal(early.flag, runEarly);
    try {
      vi.spyOn(executor, "checkEarlyStartScript").mockImplementation((_, env) => {
        executor.execEarlyScript(early.flag, early, env);
      });
      runtime.init();
      const info = runEarly.mock.calls[0][0]?.GM.info;
      const initialMode = info.sandboxMode;

      await new Client(msg, tag).do("pageLoad", {
        scripts: [early, script],
        envInfo: { ...initEnvInfo, userLanguage: "ja-JP" },
      });
      expect.soft(initialMode).toBe(mode);
      expect.soft(info).toMatchObject({ sandboxMode: mode, userLanguage: "ja-JP" });
      const named = run.mock.calls[0][0];
      expect.soft(named?.GM.info.sandboxMode).toBe(mode);
      expect(named?.GM_info.sandboxMode).toBe(mode);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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
        envInfo: { ...initEnvInfo, sandboxMode: "raw" },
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
        envInfo: { ...initEnvInfo, sandboxMode: "raw" },
        scriptFunc: () => undefined,
      });

      expect((adoptedSheets[0] as CSSStyleSheet & { cssText: string }).cssText).toBe("body { color: green; }");
    });
  });
});
