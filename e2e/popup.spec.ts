import { test, expect } from "./fixtures";
import { openOptionsPage, openPopupPage } from "./utils";

// new-ui popup（shadcn）：全局 Radix Switch、Radix Accordion 分组、图标按钮（aria-label 设置/更多菜单）、
// Radix DropdownMenu（role=menuitem）。
test.describe("Popup 页面", () => {
  test("应显示全局脚本启用/禁用开关", async ({ context, extensionId }) => {
    const page = await openPopupPage(context, extensionId);
    // 顶部全局开关为 Radix Switch（role=switch）
    await expect(page.getByRole("switch").first()).toBeVisible({ timeout: 10_000 });
  });

  test("应渲染脚本分组折叠区", async ({ context, extensionId }) => {
    const page = await openPopupPage(context, extensionId);
    // 「当前页运行脚本」分组标题（0 脚本时分组仍渲染，仅内容为空提示）
    await expect(page.getByText(/current page|当前页/i).first()).toBeVisible({ timeout: 10_000 });
  });

  test("点击设置按钮应打开选项页", async ({ context, extensionId }) => {
    const page = await openPopupPage(context, extensionId);
    await expect(page.getByText("ScriptCat", { exact: true })).toBeVisible({ timeout: 10_000 });

    const existingPages = new Set(context.pages());
    await page.getByLabel(/settings|设置/i).click();

    // 首次引导页等可能同时打开，断言专门匹配 options 页而非最先到达的 page
    await expect
      .poll(
        () =>
          context
            .pages()
            .find((p) => !existingPages.has(p) && /options\.html/.test(p.url()))
            ?.url() || "",
        { timeout: 10_000 }
      )
      .toMatch(/options\.html/);
  });

  test("更多菜单应展开并含多个菜单项", async ({ context, extensionId }) => {
    const page = await openPopupPage(context, extensionId);
    await expect(page.getByText("ScriptCat", { exact: true })).toBeVisible({ timeout: 10_000 });

    await page.getByLabel(/more menu|更多菜单/i).click();

    const menuItems = page.locator('[role="menuitem"]');
    await expect(menuItems.first()).toBeVisible({ timeout: 10_000 });
    expect(await menuItems.count()).toBeGreaterThanOrEqual(3);
  });

  // 命中范围由真实布局决定，按坐标点击：行内除启用开关外的任何位置（留白、状态标签、开关旁边）都应展开/收起
  test("点击脚本行任意位置都应展开操作项，点击开关只切换启用状态", async ({ context, extensionId }) => {
    const code = [
      "// ==UserScript==",
      "// @name        Row click probe",
      "// @namespace   e2e-popup-row",
      "// @version     1.0",
      "// @background",
      "// ==/UserScript==",
      "return new Promise(() => {});",
    ].join("\n");
    const options = await openOptionsPage(context, extensionId);
    // 后台脚本安装后默认停用，启用后才会出现在 popup 并进入运行中
    await options.evaluate(async (code) => {
      const uuid = crypto.randomUUID();
      await chrome.runtime.sendMessage({
        action: "serviceWorker/script/installByCode",
        data: { uuid, code, upsertBy: "user" },
      });
      await chrome.runtime.sendMessage({ action: "serviceWorker/script/enable", data: { uuid, enable: true } });
    }, code);

    const page = await openPopupPage(context, extensionId);
    const trigger = page.getByRole("button", { name: "Row click probe" });
    await expect(trigger).toBeVisible({ timeout: 10_000 });
    const row = trigger.locator("..");
    const badge = row.getByText(/^(running|运行中)$/i);
    await expect(badge).toBeVisible({ timeout: 10_000 });
    const toggle = row.getByRole("switch");

    const rowBox = (await row.boundingBox())!;
    const badgeBox = (await badge.boundingBox())!;
    const toggleBox = (await toggle.boundingBox())!;
    const middleY = rowBox.y + rowBox.height / 2;
    const points = {
      左侧留白: [rowBox.x + 3, middleY],
      名称上方留白: [rowBox.x + rowBox.width / 3, rowBox.y + 3],
      名称下方留白: [rowBox.x + rowBox.width / 3, rowBox.y + rowBox.height - 3],
      状态标签: [badgeBox.x + badgeBox.width / 2, badgeBox.y + badgeBox.height / 2],
      标签与开关之间: [(badgeBox.x + badgeBox.width + toggleBox.x) / 2, middleY],
      右侧留白: [rowBox.x + rowBox.width - 3, middleY],
    };
    let expanded = false;
    for (const [name, [x, y]] of Object.entries(points)) {
      await page.mouse.click(x, y);
      expanded = !expanded;
      await expect.soft(trigger, name).toHaveAttribute("aria-expanded", String(expanded), { timeout: 2_000 });
      expanded = (await trigger.getAttribute("aria-expanded")) === "true";
    }

    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(trigger).toHaveAttribute("aria-expanded", String(expanded));
  });
});
