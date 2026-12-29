import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import i18n from "./locales";
import { initBackgroundLanguage } from "./background";
import { initSandboxLanguage } from "./sandbox";

// Service Worker 与 sandbox 只打包部分文案。这两个入口能引用到的模块一旦用了未打包的 key，
// 用户看到的就是原始 key，而单测默认加载全量语言包，发现不了，所以在这里沿 import 关系核对。

const root = process.cwd();
const localeDir = path.join(root, "src/locales");
const locales = fs
  .readdirSync(localeDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const IMPORT =
  /^\s*(?:import|export)\s+(?!type\b)([^;]*?)from\s*"([^"]+)"|^\s*import\s*"([^"]+)"|\bimport\((?:\s*\/\*[^*]*\*\/)?\s*"([^"]+)"/gm;
const TYPE_ONLY = /^\{\s*(type\s+\w+(\s+as\s+\w+)?\s*,?\s*)+\}\s*$/;
const T_CALL = /(?:\bi18n(?:ext)?\.t|(?<![\w$.])(?:i18n_)?t)\(\s*(?:"([^"]+)"|`([^`$]*)(\$\{)?|([\w$]))/g;

function resolveModule(from: string, specifier: string): string | undefined {
  let base: string;
  if (specifier.startsWith("@App/")) base = path.join(root, "src", specifier.slice(5));
  else if (specifier.startsWith("@Packages/")) base = path.join(root, "packages", specifier.slice(10));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  else return undefined;
  if (/\.tsx?$/.test(base)) return fs.existsSync(base) ? base : undefined;
  return [".ts", ".tsx", "/index.ts", "/index.tsx"].map((ext) => base + ext).find((file) => fs.existsSync(file));
}

/** 收集入口能引用到的全部模块中的文案 key；`prefix` 表示模板字符串的固定前缀 */
function collectKeys(entry: string) {
  const keys = new Map<string, { prefix: boolean; at: string }>();
  const dynamic: string[] = [];
  const queue = [path.join(root, entry)];
  const seen = new Set(queue);
  for (const file of queue) {
    const source = fs.readFileSync(file, "utf8");
    const relative = path.relative(root, file);
    for (const [, literal, template, interpolated, identifier] of source.matchAll(T_CALL)) {
      if (identifier) dynamic.push(relative);
      else keys.set(literal ?? template, { prefix: !!interpolated, at: relative });
    }
    for (const [, clause, from, bare, dynamicImport] of source.matchAll(IMPORT)) {
      if (clause && TYPE_ONLY.test(clause)) continue;
      const target = resolveModule(file, from ?? bare ?? dynamicImport);
      if (target && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return { keys, dynamic, modules: seen.size };
}

const leafKeys = (value: object, prefix = ""): string[] =>
  Object.entries(value).flatMap(([key, child]) =>
    typeof child === "object" ? leafKeys(child, `${prefix}${key}.`) : `${prefix}${key}`
  );

describe.each([
  { name: "Service Worker", entry: "src/service_worker.ts", init: () => initBackgroundLanguage("en-US") },
  { name: "sandbox", entry: "src/sandbox.ts", init: () => initSandboxLanguage() },
])("$name 的语言包", ({ entry, init }) => {
  it("应包含该入口能用到的全部文案，且覆盖所有语言", () => {
    init();
    expect(Object.keys(i18n.store.data).sort()).toEqual(locales);

    const { keys, dynamic, modules } = collectKeys(entry);
    // 防止 import 解析失效后只扫到入口文件，测试空跑
    expect(modules).toBeGreaterThan(50);
    expect(keys.size).toBeGreaterThan(0);
    expect(dynamic, "t() 的参数是变量，无法核对是否已打包").toEqual([]);

    const missing: string[] = [];
    for (const [key, { prefix, at }] of keys) {
      const [ns, keyPath] = key.includes(":") ? key.split(":") : ["common", key];
      // `script:cron_oncetype.${x}` 核对到 `script:cron_oncetype` 这一组
      const target = prefix ? keyPath.replace(/\.?$/, "") : keyPath;
      for (const lng of locales) {
        if (i18n.getResource(lng, ns, target) === undefined) missing.push(`${lng} ${key} (${at})`);
      }
    }
    expect(missing).toEqual([]);
  });

  // 每个语言都会带上这些文案，用不到的也要在每次启动时解析并常驻内存
  it("除整个打包的 common 与 permission 外，不应包含该入口用不到的文案", () => {
    init();
    const used = [...collectKeys(entry).keys].map(([key, { prefix }]) => ({ key: key.replace(/\.$/, ""), prefix }));
    const isUsed = (key: string) => used.some((u) => key === u.key || (u.prefix && key.startsWith(`${u.key}.`)));

    const unused: string[] = [];
    for (const [ns, bundle] of Object.entries(i18n.store.data["en-US"])) {
      if (ns === "common" || ns === "permission") continue;
      for (const key of leafKeys(bundle as object)) if (!isUsed(`${ns}:${key}`)) unused.push(`${ns}:${key}`);
    }
    expect(unused).toEqual([]);
  });
});
