import fs from "fs";
import os from "os";
import path from "path";
import { expect, installScript, test } from "./page-site";
import { openOptionsPage } from "./utils";

// 手动加载的扩展由所在目录决定 ID，因此放在不同目录的同一份构建，等同于正式版、测试版与手动安装的版本并存
const original = path.resolve(__dirname, "../dist/ext");
const copies = [1, 2].map((n) => path.join(os.tmpdir(), `pw-ext-copy-${process.pid}-${n}`));
test.use({ extensionDirs: [original, ...copies] });

test.beforeAll(() => copies.forEach((copy) => fs.cpSync(original, copy, { recursive: true })));
test.afterAll(() => copies.forEach((copy) => fs.rmSync(copy, { recursive: true, force: true })));

test("多份脚本猫并存时，各自的脚本都能使用 GM，隐身窗口中都能立即得知 isIncognito", async ({
  context,
  extensionIds,
  site,
}) => {
  expect(new Set(extensionIds).size).toBe(3);
  const labels: string[] = [];
  for (const [index, extensionId] of extensionIds.entries()) {
    for (const world of ["page", "content"]) {
      const label = `${world}${index}`;
      labels.push(label);
      await installScript(context, extensionId, {
        path: "/two",
        grants: ["GM_setValue", "GM_getValue", "GM_xmlhttpRequest"],
        headers: ["@early-start", "@run-at document-start", `@inject-into ${world}`, "@connect 127.0.0.1"],
        body: `const { isIncognito } = GM_info;
          GM_setValue("key", "${label}");
          GM_xmlhttpRequest({ url: location.origin + "/script?" + [GM_getValue("key"), isIncognito] });`,
        result: label,
      });
    }
  }
  const received = () =>
    site.requests
      .map(({ url }) => url!)
      .filter((url) => url.startsWith("/script"))
      .sort();
  const expected = (isIncognito: boolean) => labels.map((label) => `/script?${label},${isIncognito}`).sort();

  const page = await context.newPage();
  await page.goto(`${site.origin}/two`);
  await expect.poll(received).toEqual(expected(false));

  site.requests.length = 0;
  const options = await openOptionsPage(context, extensionIds[0]);
  await options.evaluate((url) => chrome.windows.create({ incognito: true, url }), `${site.origin}/two`);
  await expect.poll(received).toEqual(expected(true));
});
