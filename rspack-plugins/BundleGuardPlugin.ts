import * as path from "path";
import { rspack, type Compiler, type Module } from "@rspack/core";
import { Linter } from "eslint";

type BundleGuardOptions = {
  /** 入口名 */
  entry: string;
  /** 允许打包的源码（相对仓库根目录） */
  modules: string[];
  /** 生产构建的体积上限（字节） */
  maxSize: number;
  /** 允许使用的全局变量 */
  globals: string[];
};

const NODE_MODULES = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)(?!.*[\\/]node_modules[\\/])/;

/** 代码用到、但没有自己声明的变量 */
const freeVariables = (code: string): string[] => {
  const names = new Set<string>();
  const messages = new Linter().verify(code, {
    linterOptions: { noInlineConfig: true },
    languageOptions: { sourceType: "script" },
    plugins: {
      guard: {
        rules: {
          collect: {
            create: ({ sourceCode }) => ({
              "Program:exit"() {
                const { through, variables } = sourceCode.scopeManager.globalScope!;
                for (const { identifier } of through) names.add(identifier.name);
                // ESLint 会把 Object 等标准的全局变量当作已声明
                for (const { name, defs, references } of variables) {
                  if (!defs.length && references.length) names.add(name);
                }
              },
            }),
          },
        },
      },
    },
    rules: { "guard/collect": "error" },
  });
  if (messages.length) throw new Error(messages[0].message);
  return [...names].sort();
};

/**
 * 限定某个入口打包的模块、体积与全局变量，超出即构建失败。
 *
 * inject.js 与网页同环境，其中每行代码都要防备网页改写字面量与各种值的原型，
 * 不能因为某个共用模块多了一行 import 就悄悄带入普通代码
 */
export class BundleGuardPlugin {
  constructor(private readonly options: BundleGuardOptions) {}

  apply(compiler: Compiler) {
    const { entry, modules, maxSize, globals } = this.options;
    compiler.hooks.thisCompilation.tap("BundleGuardPlugin", (compilation) => {
      compilation.hooks.afterProcessAssets.tap("BundleGuardPlugin", (assets) => {
        const fail = (message: string) => compilation.errors.push(new rspack.WebpackError(`${entry}.js: ${message}`));
        const chunk = compilation.namedChunks.get(entry);
        if (!chunk) return fail("entry not found");
        const used = new Set<string>();
        const collect = (module: Module) => {
          const inner = (module as Module & { modules?: Module[] }).modules;
          if (inner?.length) return inner.forEach(collect);
          const resource = (module as Module & { resource?: string }).resource;
          if (!resource) return;
          const file = resource.split("?")[0];
          const pkg = NODE_MODULES.exec(file)?.[1].replace(/\\/g, "/");
          used.add(pkg ? `npm:${pkg}` : path.relative(compiler.context, file).replace(/\\/g, "/"));
        };
        compilation.chunkGraph.getChunkModules(chunk).forEach(collect);
        const allowed = new Set(modules);
        const unexpected = [...used].filter((name) => !allowed.has(name)).sort();
        const unused = [...allowed].filter((name) => !used.has(name)).sort();
        if (unexpected.length) fail(`unexpected modules: ${unexpected.join(", ")}`);
        // 清单只应越来越短：已不再打包的模块留在清单里，日后会被无声地重新引入
        if (unused.length) fail(`listed but not bundled: ${unused.join(", ")}`);
        const undeclared = freeVariables(String(assets[`${entry}.js`]?.source() ?? "")).filter(
          (name) => !globals.includes(name)
        );
        if (undeclared.length) fail(`undeclared globals: ${undeclared.join(", ")}`);
        const size = assets[`${entry}.js`]?.size() ?? 0;
        if (compiler.options.mode === "production" && size > maxSize) fail(`${size} bytes exceeds ${maxSize}`);
      });
    });
  }
}
