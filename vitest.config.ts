import path from "path";
import fs from "fs";
import { defineConfig } from "vitest/config";

const alias = {
  "@App": path.resolve(__dirname, "./src"),
  "@Packages": path.resolve(__dirname, "./packages"),
  "@Tests": path.resolve(__dirname, "./tests"),
  "monaco-editor": path.resolve(__dirname, "./tests/mocks/monaco-editor.ts"),
};

const tplPlugin = {
  name: "handle-tpl-files",
  load(id: string) {
    if (!id.endsWith(".tpl")) return;

    const content = fs.readFileSync(id, "utf-8");
    return `export default ${JSON.stringify(content)};`;
  },
};

// Files that need a fresh module environment per file (cannot share isolate:false).
// Reasons:
//   - web-jszipp（vmThreads 的 VM 上下文没有 TransformStream）：backup.test.ts、skill-zip.test.ts
//   - module-level sharedInitCopy captured against wrong window: create_context.test.ts
//   - 沙盒断言依赖 vmThreads 中不可用的原生 happy-dom Window 语义：exec_script.test.ts
//   - inject.js 的启动与两个环境间的传值，依赖 vmThreads 的 VM 上下文里缺少或不同的原生流、Blob、类型化数组与
//     performance 访问器：expose_external、page_startup、page_runtime、page_host、page_bridge、remote_peer、response_stream、runtime 的 test.ts
//   - 替换 Dexie 的 IndexedDB 来源并打开 dao.ts 的 Dexie 单例，共享模块会泄漏给其它文件：migrate.test.ts、logger.test.ts
//   - 浏览器类型在模块加载时判断，需在导入前设为 Firefox：gm_xhr_firefox.test.ts
const ISOLATED = [
  "src/app/migrate.test.ts",
  "src/app/repo/logger.test.ts",
  "src/pkg/backup/backup.test.ts",
  "src/pkg/utils/skill-zip.test.ts",
  "src/app/service/content/create_context.test.ts",
  "src/app/service/content/exec_script.test.ts",
  "src/app/service/content/page/page_startup.test.ts",
  "src/app/service/content/page/page_runtime.test.ts",
  "src/app/service/content/page/expose_external.test.ts",
  "src/app/service/content/page_host.test.ts",
  "src/app/service/content/gm_api/response_stream.test.ts",
  "src/app/service/service_worker/runtime.test.ts",
  "src/page_bridge.test.ts",
  "packages/message/remote_peer.test.ts",
  "src/app/service/service_worker/gm_api/gm_xhr_firefox.test.ts",
];

const BASE_EXCLUDE = ["**/node_modules/**", "**/.claude/**", "**/.dev-kit/**", "e2e/**"];
const SCRIPT_TESTS = ["scripts/**/*.test.js", "scripts/**/*.test.mjs", "skills/**/*.test.mjs"];

// 页面层（React 渲染，含 .ts 的 renderHook 测试）用例的真实 solo 成本在覆盖率下可达 100–200ms，
// 乘上 worker 并行负载后 340ms 预算必然偶发超时（本地满载观测峰值 ~630ms）；
// 按工作负载分类给预算：UI 850，非 UI 保持 340。按目录而非扩展名分类，避免 .ts hook 测试漏网。
const UI_TESTS = ["src/pages/**/*.test.ts", "src/pages/**/*.test.tsx"];

const sharedTest = {
  environment: "happy-dom" as const,
  setupFiles: ["./tests/vitest.setup.ts"],
  env: {
    VI_TESTING: "true",
  },
};

export default defineConfig({
  resolve: { alias },
  plugins: [tplPlugin],

  test: {
    // 不启用 experimental.fsModuleCache：其缓存（node_modules/.experimental-vitest-cache）在依赖
    // 变更（如 pnpm patch/install）后不失效，会产生按「路径+内容哈希」键控的确定性挂死；
    // CI 冷缓存永不复现，只坑本地。曾致 Logger/hooks、confirm/App 三例挂死，
    // 唯一解法是 vitest --clearCache。
    projects: [
      {
        resolve: { alias },
        plugins: [tplPlugin],
        test: {
          name: "fast",
          exclude: [...BASE_EXCLUDE, ...ISOLATED, ...UI_TESTS, ...SCRIPT_TESTS],
          ...sharedTest,
          // 本地单 worker 时改用 threads + isolate：Vitest 对 vm 池强制 isolate=false，且在 maxWorkers 为 1 时
          // 把整个项目合并进同一个 VM 上下文（setup 只跑一次），模块缓存、vi.mock、chrome mock 在文件间互相泄漏。
          pool: process.env.CI ? "vmThreads" : "threads",
          isolate: !process.env.CI,
          maxWorkers: process.env.CI ? "75%" : 1,
          testTimeout: 340,
          sequence: {
            groupOrder: 0,
          },
        },
      },
      {
        resolve: { alias },
        plugins: [tplPlugin],
        test: {
          name: "scripts",
          include: SCRIPT_TESTS,
          exclude: BASE_EXCLUDE,
          environment: "node",
          pool: "threads",
          maxWorkers: process.env.CI ? "75%" : 1,
          testTimeout: 340,
          sequence: {
            groupOrder: process.env.CI ? 0 : 1,
          },
        },
      },
      {
        resolve: { alias },
        plugins: [tplPlugin],
        test: {
          name: "ui",
          include: UI_TESTS,
          exclude: BASE_EXCLUDE,
          ...sharedTest,
          // 本地 pool/isolate 取值原因同 fast 项目
          pool: process.env.CI ? "vmThreads" : "threads",
          isolate: !process.env.CI,
          // UI renders and V8 coverage are CPU-bound; leave headroom for the fast/scripts projects
          // so the fixed 850ms per-test budget measures the test rather than worker starvation.
          maxWorkers: process.env.CI ? "50%" : 1,
          testTimeout: 850,
          sequence: {
            groupOrder: process.env.CI ? 1 : 2,
          },
        },
      },
      {
        resolve: { alias },
        plugins: [tplPlugin],
        test: {
          name: "isolated",
          include: ISOLATED,
          exclude: BASE_EXCLUDE,
          ...sharedTest,
          pool: "threads",
          isolate: true,
          maxWorkers: process.env.CI ? "50%" : 1,
          testTimeout: 340,
          sequence: {
            groupOrder: process.env.CI ? 1 : 3,
          },
        },
      },
    ],
  },
});
