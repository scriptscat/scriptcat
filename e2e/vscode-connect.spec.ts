import { test, expect } from "./fixtures";
import { openOptionsPage } from "./utils";
import type { BrowserContext, Page } from "@playwright/test";
import { WebSocketServer, type WebSocket } from "ws";

// ────────────────────────────────────────────────
// 辅助函数
// ────────────────────────────────────────────────

/** 打开 Tools 页面 */
async function openToolsPage(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await openOptionsPage(context, extensionId);
  await page.goto(`chrome-extension://${extensionId}/src/options.html#/tools`);
  await page.waitForLoadState("domcontentloaded");
  return page;
}

/** 「开发工具」卡片（new-ui SettingCard，data-spy-id="dev-tools"） */
function getDevCard(page: Page) {
  return page.locator('[data-spy-id="dev-tools"]');
}

/** 启动一个临时 WebSocket 服务器，返回 URL 和清理函数 */
function createMockWSServer(): Promise<{
  url: string;
  connections: WebSocket[];
  close: () => Promise<void>;
  broadcast: (data: unknown) => void;
  waitForAction: (action: string, timeout?: number) => Promise<unknown>;
}> {
  return new Promise((resolve, reject) => {
    const connections: WebSocket[] = [];
    const messageListeners: Array<(msg: unknown) => void> = [];

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 }, () => {
      const addr = wss.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected address type"));
        return;
      }
      const url = `ws://127.0.0.1:${addr.port}`;

      wss.on("connection", (ws) => {
        connections.push(ws);
        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            for (const listener of messageListeners) listener(msg);
          } catch {
            // 忽略非 JSON 消息
          }
        });
      });

      resolve({
        url,
        connections,
        close: () =>
          new Promise<void>((res) => {
            for (const ws of connections) ws.close();
            wss.close(() => res());
          }),
        broadcast: (data: unknown) => {
          const payload = JSON.stringify(data);
          for (const ws of connections) {
            if (ws.readyState === ws.OPEN) ws.send(payload);
          }
        },
        waitForAction: (action: string, timeout = 10_000) =>
          // 有限观察窗口：WebSocket action 可能永远不回传，超时用于清理监听器并传播失败。
          // eslint-disable-next-line scriptcat/no-test-fixed-sleep -- WebSocket action observation timeout
          new Promise<unknown>((resolveAction, rejectAction) => {
            const timer = setTimeout(() => {
              const idx = messageListeners.indexOf(handler);
              if (idx >= 0) messageListeners.splice(idx, 1);
              rejectAction(new Error(`Timeout waiting for action: ${action}`));
            }, timeout);

            const handler = (msg: any) => {
              if (msg.action === action) {
                clearTimeout(timer);
                const idx = messageListeners.indexOf(handler);
                if (idx >= 0) messageListeners.splice(idx, 1);
                resolveAction(msg);
              }
            };
            messageListeners.push(handler);
          }),
      });
    });
  });
}

// ────────────────────────────────────────────────
// 测试
// ────────────────────────────────────────────────

test.describe("VSCode 连接", () => {
  test("Tools 页面应显示 VSCode 连接相关 UI 元素", async ({ context, extensionId }) => {
    const page = await openToolsPage(context, extensionId);
    const card = getDevCard(page);

    // 卡片标题
    await expect(card.getByText(/development tool|开发工具/i).first()).toBeVisible();

    // VSCode URL 输入框（默认值含 ws://）
    // 输入框先以空值渲染，配置要等一次 service worker 往返才回填；
    // inputValue() 是一次性读取，CI 慢机上会读到那段空窗，必须用会重试的 toHaveValue。
    const urlInput = card.getByTestId("vscode_url_input");
    await expect(urlInput).toBeVisible();
    await expect(urlInput).toHaveValue(/^ws:\/\//);

    // 自动连接复选框
    await expect(card.getByTestId("vscode_reconnect")).toBeVisible();
    await expect(card.getByText(/auto connect vscode|自动连接\s*vscode/i)).toBeVisible();

    // 连接按钮
    await expect(card.getByTestId("vscode_connect")).toBeVisible();
  });

  test("应能修改 VSCode URL 和切换自动连接", async ({ context, extensionId }) => {
    const page = await openToolsPage(context, extensionId);
    const card = getDevCard(page);

    const urlInput = card.getByTestId("vscode_url_input");
    await urlInput.fill("ws://localhost:9999");
    await expect(urlInput).toHaveValue("ws://localhost:9999");

    const checkbox = card.getByTestId("vscode_reconnect");
    const initialChecked = await checkbox.getAttribute("aria-checked");
    await checkbox.click();
    await expect(checkbox).not.toHaveAttribute("aria-checked", initialChecked || "");
  });

  test("没有服务可连时应在卡片内说明连接失败，不提示成功", async ({ context, extensionId }) => {
    // 先占用再释放一个端口，保证该地址确实没有服务
    const server = await createMockWSServer();
    await server.close();

    const page = await openToolsPage(context, extensionId);
    const card = getDevCard(page);
    await card.getByTestId("vscode_url_input").fill(server.url);
    await card.getByTestId("vscode_connect").click();

    await expect(card.getByRole("alert")).toContainText(server.url, { timeout: 10_000 });
    await expect(card.getByTestId("vscode_connect")).toBeEnabled();
    await expect(page.getByText(/connection success|连接成功/i)).toHaveCount(0);
  });

  test("切换自动连接后无需点连接，刷新仍保留", async ({ context, extensionId }) => {
    const page = await openToolsPage(context, extensionId);
    const checkbox = getDevCard(page).getByTestId("vscode_reconnect");
    await expect(getDevCard(page).getByTestId("vscode_url_input")).toHaveValue(/^ws:\/\//);
    await expect(checkbox).toHaveAttribute("aria-checked", "false");
    await checkbox.click();
    await expect(checkbox).toHaveAttribute("aria-checked", "true");

    await page.reload();
    await expect(getDevCard(page).getByTestId("vscode_reconnect")).toHaveAttribute("aria-checked", "true");
  });

  test("应能通过 WebSocket 连接并接收脚本同步", async ({ context, extensionId }) => {
    const server = await createMockWSServer();

    try {
      const page = await openToolsPage(context, extensionId);
      const card = getDevCard(page);

      // 设置 URL 为 Mock 服务器地址
      const urlInput = card.getByTestId("vscode_url_input");
      await urlInput.fill(server.url);

      // 点击连接前先监听 hello 握手，避免竞态
      const helloPromise = server.waitForAction("hello", 30_000);

      await card.getByTestId("vscode_connect").click();
      await expect(page.getByText(/connection success|连接成功/i).first()).toBeVisible({ timeout: 10_000 });

      // 收到 hello 握手
      await helloPromise;
      expect(server.connections.length).toBeGreaterThanOrEqual(1);

      // 推送 onchange，模拟 VSCode 同步脚本
      const testScript = `// ==UserScript==
// @name         VSCode E2E Test Script
// @namespace    https://e2e.test/vscode
// @version      1.0.0
// @description  Script synced from VSCode E2E test
// @author       E2E
// @match        https://example.com/*
// ==/UserScript==

console.log("VSCode synced script");
`;
      server.broadcast({
        action: "onchange",
        data: { script: testScript, uri: "file:///e2e-test/vscode-sync-test.user.js" },
      });

      // 脚本应安装并出现在列表
      const listPage = await openOptionsPage(context, extensionId);
      await expect(listPage.getByText("VSCode E2E Test Script")).toBeVisible({ timeout: 15_000 });
      await listPage.close();
    } finally {
      await server.close();
    }
  });
});
