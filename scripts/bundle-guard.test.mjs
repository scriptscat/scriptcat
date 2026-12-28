import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rspack } from "@rspack/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BundleGuardPlugin } from "../rspack-plugins/BundleGuardPlugin";

describe("BundleGuardPlugin", () => {
  let dir;
  const build = (options) =>
    new Promise((resolve, reject) => {
      const guard = new BundleGuardPlugin({
        entry: "main",
        maxSize: 10_000,
        globals: ["globalThis"],
        ...options,
      });
      const config = {
        context: dir,
        mode: "production",
        entry: { [guard.options.entry]: `./${guard.options.entry}.js` },
        plugins: [guard],
      };
      rspack({ ...config, output: { path: path.join(dir, "out") } }, (error, stats) =>
        error ? reject(error) : resolve(stats.toJson({ all: false, errors: true }).errors.map((e) => e.message))
      );
    });

  beforeAll(async () => {
    // macOS 的临时目录是软链接，打包器记录的是真实路径
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "bundle-guard-")));
    writeFileSync(path.join(dir, "shared.js"), 'export const used = () => "used"; export const other = () => "other";');
    writeFileSync(path.join(dir, "main.js"), 'import { used } from "./shared"; globalThis.result = used();');
    // 首次构建要加载 rspack 的原生模块，不计入用例耗时
    await build({ modules: [] });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("模块都在清单内且未超限时，构建通过", async () => {
    expect(await build({ modules: ["main.js", "shared.js"] })).toEqual([]);
  });

  it("间接引入清单外的模块时，构建失败并指出模块", async () => {
    expect((await build({ modules: ["main.js"] })).join()).toContain("unexpected modules: shared.js");
  });

  it("清单里有已不再打包的模块时，构建失败", async () => {
    const errors = await build({ modules: ["main.js", "shared.js", "gone.js"] });
    expect(errors.join()).toContain("listed but not bundled: gone.js");
  });

  it("体积超过上限时，构建失败", async () => {
    expect((await build({ modules: ["main.js", "shared.js"], maxSize: 1 })).join()).toMatch(/\d+ bytes exceeds 1/);
  });

  it("使用清单外的全局变量时，构建失败并指出名称，标准的全局变量也不例外", async () => {
    writeFileSync(path.join(dir, "globals.js"), "globalThis.result = [Map, window, typeof chrome, ((own) => own)(1)];");
    const errors = await build({ entry: "globals", modules: ["globals.js"], globals: ["globalThis", "window"] });
    expect(errors.join()).toContain("undeclared globals: Map, chrome");
  });
});
