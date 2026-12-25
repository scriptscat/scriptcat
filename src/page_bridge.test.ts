import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ScriptEnvTag } from "@Packages/message/consts";
import { pageAddEventListener } from "@Packages/message/common";
import { CustomEventMessage } from "@Packages/message/custom_event_message";
import { Server } from "@Packages/message/server";
import type { ScriptLoadInfo } from "@App/app/repo/scripts";
import { answerIncognitoQuery } from "@Packages/message/incognito_query";
import { compilePreInjectScript } from "./app/service/content/utils";

const keys = { main: "page-bridge-test-main", user: "page-bridge-test-user" };

const originalWindow = window;

// MAIN 与 USER_SCRIPT 环境各有自己的 window
const { location, addEventListener, removeEventListener } = window;
const pages = {
  [ScriptEnvTag.inject]: { location, addEventListener, removeEventListener },
  [ScriptEnvTag.content]: { location, addEventListener, removeEventListener },
};

// 按浏览器注入早期脚本的方式，把脚本交给已加载的 inject.js / content.js 执行
function runEarlyScript(
  envTag: ScriptEnvTag,
  key: string,
  script: ScriptLoadInfo,
  run: (this: Record<string, any>) => void
) {
  vi.stubGlobal("runEarly", run);
  const code = compilePreInjectScript(script, "runEarly.call(this)", key);
  new Function("window", "performance", code)(pages[envTag], { addEventListener: pageAddEventListener });
}

describe("页面环境的消息桥", () => {
  beforeAll(async () => {
    answerIncognitoQuery(); // 隐身窗口中 scripting.js 先于两个环境执行
    vi.stubGlobal("MainBridgeKey", keys.main);
    vi.stubGlobal("UserBridgeKey", keys.user);
    vi.stubGlobal("PageRuntimeCode", ""); // 两个环境在此分别加载
    vi.stubGlobal("window", pages[ScriptEnvTag.content]);
    await import("./content.js");
    vi.stubGlobal("window", pages[ScriptEnvTag.inject]);
    await import("./inject.js");
    vi.stubGlobal("window", originalWindow);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["inject", ScriptEnvTag.inject, keys.main],
    ["content", ScriptEnvTag.content, keys.user],
  ])("%s 的早期脚本在 scripting 就绪前可同步操作 DOM，发出的 GM 请求也不会丢失", async (env, envTag, key) => {
    const uuid = `early-${env}`;
    const connect = vi.spyOn(CustomEventMessage.prototype, "connect");
    let element: Element | undefined;
    runEarlyScript(
      envTag,
      key,
      {
        uuid,
        name: uuid,
        namespace: "test",
        flag: `#-${uuid}`,
        metadata: { grant: ["GM_addElement", "GM_xmlhttpRequest"], "early-start": [""], "run-at": ["document-start"] },
        value: {},
        resource: {},
      } as unknown as ScriptLoadInfo,
      function () {
        element = this.GM_addElement("div", { id: uuid });
        this.GM_xmlhttpRequest({ url: "https://example.com/" });
      }
    );
    expect(element?.id).toBe(uuid);
    expect(element?.isConnected).toBe(true);
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());

    // 请求发出后 scripting.js 才就绪
    const request = new Promise((resolve) => {
      new Server("scripting", new CustomEventMessage(key, true, envTag)).on("runtime/gmApi", resolve);
    });

    await expect(request).resolves.toMatchObject({ uuid, api: "GM_xmlhttpRequest" });
  });

  it.each([
    ["inject", ScriptEnvTag.inject, keys.main],
    ["content", ScriptEnvTag.content, keys.user],
  ])("%s 的早期脚本在隐身窗口中一启动就读到 isIncognito 为 true", (env, envTag, key) => {
    const uuid = `incognito-${env}`;
    const metadata = { grant: ["GM_getValue"], "early-start": [""], "run-at": ["document-start"] };
    const script = { uuid, name: uuid, namespace: "test", flag: `#-${uuid}`, metadata, value: {}, resource: {} };
    let isIncognito: boolean | undefined;
    runEarlyScript(envTag, key, script as unknown as ScriptLoadInfo, function () {
      isIncognito = this.GM_info.isIncognito;
    });
    expect(isIncognito).toBe(true);
  });

  it("content.js 在 MAIN 密钥的通道上只提供 DOM 操作", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const main = new CustomEventMessage(keys.main, true, ScriptEnvTag.content);

    const added = main.syncSendMessage({
      action: "content/runtime/addElement",
      data: { params: [null, "section", { id: "from-main" }] },
    });
    expect(main.getAndDelRelatedTarget(added.data)).toBe(document.getElementById("from-main"));

    for (const api of ["pageLoad", "loadScriptCode", "runtime/emitEvent", "runtime/valueUpdate"]) {
      expect(main.syncSendMessage({ action: `content/${api}`, data: {} })).toEqual({
        code: -1,
        message: `no such api ${api}`,
      });
    }
  });
});
