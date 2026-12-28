import { createServer, type IncomingMessage, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import type { BrowserContext } from "@playwright/test";
import { test as base, expect } from "./server-fixtures";
import { openOptionsPage } from "./utils";

export { expect };

type Site = {
  origin: string;
  /** 设置某路径的页面正文；.json 路径为完整的响应内容 */
  pages: Map<string, string>;
  /** 收到的全部请求 */
  requests: IncomingMessage[];
};

export const test = base.extend<{ site: Site }>({
  // eslint-disable-next-line no-empty-pattern
  site: async ({}, use) => {
    const pages = new Map<string, string>();
    const requests: IncomingMessage[] = [];
    const held: ServerResponse[] = [];
    const server = createServer((req, res) => {
      requests.push(req);
      const url = new URL(req.url!, "http://localhost");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      const html = `<!doctype html><html><body>${pages.get(url.pathname) ?? ""}</body></html>`;
      if (url.pathname === "/release") {
        for (const child of held.splice(0)) child.end(html);
        res.end();
      } else if (url.searchParams.has("hold")) {
        // 先只发响应头：浏览器会提交新文档，但在收到正文前不建立文档内容，也不运行脚本
        held.push(res);
        res.flushHeaders();
      } else if (url.pathname === "/echo.json") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(
            JSON.stringify({
              context: req.headers.context ?? null,
              body: Buffer.concat(chunks).toString("utf8"),
            })
          );
        });
      } else if (url.pathname.endsWith(".json")) {
        res.end(pages.get(url.pathname));
      } else {
        res.end(html);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await use({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pages, requests });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  },
});

type ScriptOptions = {
  path: string;
  grants: string[];
  headers?: string[];
  /** report(值) 把结果写到 <html> 的 data-<result> 属性 */
  body: string;
  result?: string;
};

/** 安装脚本并等到全部向浏览器注册，返回各脚本的 uuid */
export async function installScripts(
  context: BrowserContext,
  extensionId: string,
  scripts: ScriptOptions[]
): Promise<string[]> {
  const codes = scripts.map(({ path, grants, headers = [], body, result = "result" }) =>
    [
      "// ==UserScript==",
      `// @name         script ${path}${result === "result" ? "" : ` ${result}`}`,
      "// @namespace    https://e2e.test/page-site",
      "// @version      1.0.0",
      `// @match        http://127.0.0.1${path}*`,
      ...grants.map((grant) => `// @grant        ${grant}`),
      ...headers.map((header) => `// ${header}`),
      "// ==/UserScript==",
      `const report = (value) => document.documentElement.setAttribute("data-${result}", String(value));`,
      body,
    ].join("\n")
  );
  const page = await openOptionsPage(context, extensionId);
  const uuids = await page.evaluate(async (codes) => {
    const uuids: string[] = [];
    for (const code of codes) {
      const uuid = crypto.randomUUID();
      const data = { uuid, code, upsertBy: "user" };
      const response = await chrome.runtime.sendMessage({ action: "serviceWorker/script/installByCode", data });
      if (response?.code !== 0) throw new Error(`install failed: ${JSON.stringify(response)}`);
      uuids.push(uuid);
    }
    return uuids;
  }, codes);
  const registered = () => page.evaluate(async (ids) => (await chrome.userScripts.getScripts({ ids })).length, uuids);
  await expect.poll(registered).toBe(uuids.length);
  await page.close();
  return uuids;
}

export async function installScript(
  context: BrowserContext,
  extensionId: string,
  script: ScriptOptions
): Promise<string> {
  const [uuid] = await installScripts(context, extensionId, [script]);
  return uuid;
}
