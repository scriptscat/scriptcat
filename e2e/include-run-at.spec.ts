import { test, expect } from "./server-fixtures";
import { installScriptByCode } from "./utils";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import type { Page } from "@playwright/test";

// 随 pageLoad 下发代码的脚本（收不窄的正则 @include）没有浏览器注册的 runAt，@run-at 的时机由执行环境调度。
// 这里在真实 Chrome 里钉住：下发脚本不早于 @run-at 指定的 DOM 状态执行，document-start 的脚本也不会被拖慢。

interface Probe {
  readyState: DocumentReadyState;
  hasBody: boolean;
}

function script(name: string, ruleLine: string, runAtLine = "") {
  return `// ==UserScript==
// @name         ${name}
// @namespace    issue-1803-run-at
// @version      1.0.0
${ruleLine}
${runAtLine}// @grant        none
// ==/UserScript==
(window.__probe = window.__probe || {})[${JSON.stringify(name)}] = {
  readyState: document.readyState,
  hasBody: !!document.body,
};`;
}

// 没有 scheme 的正则抽不出网域，走 pageLoad 下发；不写 @run-at 时浏览器默认 document_idle
const DELIVERED_IDLE = script("delivered-idle", "// @include      /sitea\\.test:\\d+\\//");
const DELIVERED_START = script(
  "delivered-start",
  "// @include      /sitea\\.test:\\d+\\//",
  "// @run-at       document-start\n"
);
// 能收窄的正则与 @match 走浏览器注册，runAt 由浏览器把关，作为对照
const REGISTERED_REGEX = script("registered-regex", "// @include      /^https?:\\/\\/sitea\\.test(:\\d+)?\\//");
const REGISTERED_MATCH = script("registered-match", "// @match        http://sitea.test/*");

// 只发 <head>，过一会儿才发 <body>：下发的代码在 document_start 加一次 SW 往返后就会到，此时 body 还没解析；
// 按 document-idle 调度的脚本要等 DOM 解析完，body 必然存在
const BODY_DELAY_MS = 2_500;

async function startSlowServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.write("<!doctype html><html><head><title>slow</title></head>");
    setTimeout(() => res.end("<body><main>slow</main></body></html>"), BODY_DELAY_MS);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://sitea.test:${port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const waitProbe = (page: Page, name: string) =>
  page.waitForFunction((n) => !!(window as any).__probe?.[n], name, { timeout: 15_000 });

const readProbe = (page: Page, name: string) => page.evaluate((n) => (window as any).__probe[n] as Probe, name);

test.describe("Issue 1803: 随 pageLoad 下发的脚本按 @run-at 调度执行", () => {
  let slow: { url: string; close: () => Promise<void> };

  test.beforeEach(async () => {
    slow = await startSlowServer();
  });

  test.afterEach(async () => {
    await slow.close();
  });

  test("下发的脚本不早于 DOM 解析完执行，document-start 的不受影响", async ({ context, extensionId }) => {
    for (const code of [DELIVERED_IDLE, DELIVERED_START, REGISTERED_REGEX, REGISTERED_MATCH]) {
      await installScriptByCode(context, extensionId, code);
    }
    const page = await context.newPage();
    try {
      await page.goto(slow.url, { waitUntil: "load" });
      for (const name of ["delivered-idle", "delivered-start", "registered-regex", "registered-match"]) {
        await waitProbe(page, name);
      }

      // 对照：注册脚本的 runAt 由浏览器把关，默认的 document_idle 在 DOM 解析完之后
      for (const name of ["registered-regex", "registered-match"]) {
        const probe = await readProbe(page, name);
        expect(probe.readyState, name).not.toBe("loading");
        expect(probe.hasBody, name).toBe(true);
      }

      // 被测：下发的脚本没有浏览器 runAt，靠执行环境调度，必须和注册脚本一样等到 DOM 解析完
      const delivered = await readProbe(page, "delivered-idle");
      expect(delivered.readyState).not.toBe("loading");
      expect(delivered.hasBody).toBe(true);

      // 显式 document-start 的下发脚本不被调度拖慢，仍在 body 之前执行
      const start = await readProbe(page, "delivered-start");
      expect(start.readyState).toBe("loading");
      expect(start.hasBody).toBe(false);
    } finally {
      await page.close();
    }
  });
});
