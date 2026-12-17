import { test, expect, startMockServer, type MockServer } from "./server-fixtures";
import { installScriptByCode } from "./utils";
import type { Page } from "@playwright/test";

// #1803：正则 @include 派生成网域 glob 后，注册范围就是注入范围。正则到网域就结束（没要求紧跟 /）时，
// 网址在网域后还可以带 :端口；派生 glob 若只要求网域后紧跟 /，这类网址就不会被注入，脚本在 service worker
// 眼里匹配、在页面上却不跑。mock server 的网址本身带随机端口，正好覆盖这个形态。

const HOST_TAIL_REGEX = `// ==UserScript==
// @name         Issue 1803 host-tail regex
// @namespace    issue-1803-e2e
// @version      1.0.0
// @include      /^https?:\\/\\/sitea\\.test/
// @grant        none
// ==/UserScript==
document.documentElement.dataset.scHostTail = "ran";`;

const waitForMarker = (page: Page, marker: string) =>
  page.waitForFunction((key) => document.documentElement.dataset[key] === "ran", marker, { timeout: 10_000 });

test.describe("Issue 1803: 正则 @include 派生的网域 glob 不漏掉带端口的网址", () => {
  let server: MockServer;

  test.beforeEach(async () => {
    server = await startMockServer();
  });

  test.afterEach(async () => {
    await server.close();
  });

  test("正则到网域就结束时，带端口的匹配网址照常执行，不匹配的主机不注入", async ({ context, extensionId }) => {
    await installScriptByCode(context, extensionId, HOST_TAIL_REGEX);
    const page = await context.newPage();
    try {
      await page.goto(server.url("sitea.test", "/page"), { waitUntil: "domcontentloaded" });
      await waitForMarker(page, "scHostTail");

      // 补的端口变体只放宽到 sitea.test:<port>/，不会把范围放到别的主机
      await page.goto(server.url("siteb.test", "/page"), { waitUntil: "domcontentloaded" });
      const leaked = await page.evaluate(() => ({
        flags: Object.keys(window).filter((key) => key.startsWith("#-")),
        markers: { ...document.documentElement.dataset },
      }));
      expect(leaked).toEqual({ flags: [], markers: {} });
    } finally {
      await page.close();
    }
  });
});
