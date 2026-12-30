import http from "http";
import type { AddressInfo } from "net";
import { test as base, expect } from "./fixtures";
import { openOptionsPage } from "./utils";

const SCRIPT_NAME = "E2E Install Link";
const SCRIPT_BODY = `// ==UserScript==
// @name         ${SCRIPT_NAME}
// @namespace    https://e2e.test/install-link
// @version      1.0.0
// @match        https://e2e.test/*
// ==/UserScript==
`;

// 用真实的本地服务器：安装重定向按响应头裁决，且要看到安装页实际向服务器请求的地址
const test = base.extend<{ site: { origin: string; scriptRequests: string[] } }>({
  // eslint-disable-next-line no-empty-pattern
  site: async ({}, use) => {
    const scriptRequests: string[] = [];
    const server = http.createServer((req, res) => {
      const { pathname, search } = new URL(req.url!, "http://localhost");
      if (pathname === "/links") {
        res.setHeader("Content-Type", "text/html");
        res.end(`<a href="/demo.user.js${search}#top">install</a>`);
        return;
      }
      // 浏览器自己会请求图标，不算
      if (pathname !== "/favicon.ico") scriptRequests.push(req.url!);
      res.statusCode = pathname === "/demo.user.js" ? 200 : 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(res.statusCode === 200 ? SCRIPT_BODY : "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await use({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, scriptRequests });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  },
});

test("点击带查询参数的脚本链接时，安装页按完整地址取到脚本", async ({ context, extensionId, site }) => {
  await (await openOptionsPage(context, extensionId)).close(); // 等扩展就绪
  const query = "?version=1.0&token=sci_a.b";
  const page = await context.newPage();
  await page.goto(`${site.origin}/links${query}`);
  await page.click("a");

  await page.waitForURL(/\/src\/install\.html\?url=/);
  await expect(page.getByText(SCRIPT_NAME).first()).toBeVisible({ timeout: 15_000 });
  expect(new Set(site.scriptRequests)).toEqual(new Set([`/demo.user.js${query}`]));
});
