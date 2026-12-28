import type { BrowserContext, Page } from "@playwright/test";
import { testWithUserScripts as test, expect } from "./fixtures";
import { openInstallPageInNewTab, openOptionsPage } from "./utils";
import { test as siteTest } from "./page-site";

const SCRIPT_URL = "https://e2e.test/install-update.user.js";
const TARGET_ORIGIN = "http://install-update.test";
const SCRIPT_NAME = "E2E Install Update";
// 扩展按界面语言拼出地址（中文无前缀，其他语言如 /en/）
const INSTALL_COMPLETE_PAGE = /^https:\/\/docs\.scriptcat\.org\/(?:[\w-]+\/)?install-complete\/$/;

function scriptBody(version: string): string {
  return `// ==UserScript==
// @name         ${SCRIPT_NAME}
// @namespace    https://e2e.test/install-update
// @version      ${version}
// @description  install and update e2e
// @match        ${TARGET_ORIGIN}/*
// @updateURL    ${SCRIPT_URL}
// @downloadURL  ${SCRIPT_URL}
// @grant        none
// ==/UserScript==

document.documentElement.setAttribute("data-install-update-version", ${JSON.stringify(version)});
`;
}

async function openInstallPage(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await openInstallPageInNewTab(context, extensionId, SCRIPT_URL);
  await expect(page.getByText(SCRIPT_NAME).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("install-primary")).toBeEnabled({ timeout: 10_000 });
  return page;
}

// 全新安装成功后，安装页在同一标签页换成文档站的安装完成页
async function installNewFromPage(page: Page): Promise<void> {
  await Promise.all([
    page.waitForURL(INSTALL_COMPLETE_PAGE, { timeout: 10_000 }),
    page.getByTestId("install-primary").click(),
  ]);
  await page.close();
}

// 更新已有脚本不打开安装完成页，安装页直接关闭
async function updateFromPage(page: Page): Promise<void> {
  await Promise.all([page.waitForEvent("close", { timeout: 10_000 }), page.getByTestId("install-primary").click()]);
}

async function expectExecutedVersion(context: BrowserContext, version: string): Promise<void> {
  const page = await context.newPage();
  try {
    await page.goto(`${TARGET_ORIGIN}/?version=${version}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveAttribute("data-install-update-version", version, { timeout: 20_000 });
  } finally {
    await page.close();
  }
}

test.describe("安装与更新真实执行链路", () => {
  test("从安装页安装 v1 后转到安装完成页并执行，可从同一来源更新到 v2 并关闭安装页", async ({
    context,
    extensionId,
  }) => {
    let version = "1.0.0";
    await context.route(SCRIPT_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: scriptBody(version),
      })
    );
    await context.route(`${TARGET_ORIGIN}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body></body></html>" })
    );
    // 文档站不能依赖真实网络：安装完成页是否跳转取决于它能否访问
    await context.route(INSTALL_COMPLETE_PAGE, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<!doctype html><html><head><meta name="scriptcat-install-complete" content="1"></head><body></body></html>',
      })
    );

    await installNewFromPage(await openInstallPage(context, extensionId));
    await expectExecutedVersion(context, "1.0.0");

    version = "2.0.0";
    const updatePage = await openInstallPage(context, extensionId);
    await expect(updatePage.getByTestId("version-old")).toHaveText("v1.0.0");
    await expect(updatePage.getByTestId("version-new")).toHaveText("v2.0.0");
    await updateFromPage(updatePage);
    await expectExecutedVersion(context, "2.0.0");
  });
});

// 网页只能导航到扩展的动态地址，标签页里显示的则是固定地址
siteTest("点击网页上的脚本链接时，在原标签页就地打开安装页", async ({ context, extensionId, site }) => {
  await (await openOptionsPage(context, extensionId)).close(); // 等扩展就绪
  site.pages.set("/links", `<a href="/demo.user.js">install</a>`);
  const page = await context.newPage();
  await page.goto(`${site.origin}/links`);
  await page.click("a");

  await page.waitForURL(`chrome-extension://${extensionId}/src/install.html?url=${site.origin}/demo.user.js`);
  const installPages = () => context.pages().filter((page) => page.url().includes("/src/install.html"));
  await page.waitForLoadState("load");
  expect(installPages()).toEqual([page]);
});
