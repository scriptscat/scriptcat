import { test, expect } from "./fixtures";
import { installScriptByCode, openOptionsPage } from "./utils";

const SCRIPT_NAME = "E2E Offscreen Restart";
const backgroundScript = `// ==UserScript==
// @name         ${SCRIPT_NAME}
// @namespace    https://e2e.test
// @version      1.0.0
// @background
// ==/UserScript==
`;

// 单次重启已能高概率触发 #1667；多重启几次让回归几乎必然暴露
const RESTARTS = 3;

test("Service Worker 重启且 offscreen 未创建时，首条 runScript 不丢失 (#1667)", async ({ context, extensionId }) => {
  await installScriptByCode(context, extensionId, backgroundScript);
  const page = await openOptionsPage(context, extensionId);
  const cdp = await context.newCDPSession(page);
  const uuid = await page.evaluate(async (name) => {
    const all = await chrome.storage.local.get(null);
    return (Object.values(all).find((v) => (v as { name?: string })?.name === name) as { uuid: string }).uuid;
  }, SCRIPT_NAME);

  const responses: unknown[] = [];
  for (let i = 0; i < RESTARTS; i++) {
    // 从页面关闭 offscreen，避免依赖随后会被停止的 SW
    await page.evaluate(() => chrome.offscreen.closeDocument());
    const { targetInfos } = await cdp.send("Target.getTargets");
    const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
    expect(worker).toBeDefined();
    await cdp.send("Target.closeTarget", { targetId: worker!.targetId });
    // 这条消息会唤醒新的 SW，此时 offscreen document 必然尚未创建
    responses.push(
      await page.evaluate(
        (data) => chrome.runtime.sendMessage({ action: "serviceWorker/runtime/runScript", data }),
        uuid
      )
    );
  }

  expect(responses).toEqual(Array(RESTARTS).fill({ code: 0 }));
});
