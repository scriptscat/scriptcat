import { fixupConfigRules } from "@eslint/compat";
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import reactJsx from "eslint-plugin-react/configs/jsx-runtime.js";
import react from "eslint-plugin-react/configs/recommended.js";
import ts from "typescript-eslint";
import globals from "globals";
import { readFileSync } from "node:fs";
import cleanRealmOnly from "./eslint-rules/clean-realm-only.mjs";
import requireLastErrorCheck from "./eslint-rules/require-last-error-check.mjs";
import noI18nDefaultValue from "./eslint-rules/no-i18n-default-value.mjs";
import noRawColorClassname from "./eslint-rules/no-raw-color-classname.mjs";
import noTestWaitForInteraction from "./eslint-rules/no-test-waitfor-interaction.mjs";
import noTestWaitForQuery from "./eslint-rules/no-test-waitfor-query.mjs";
import noTestFixedSleep from "./eslint-rules/no-test-fixed-sleep.mjs";
import noTestLargeBoundaryFixture from "./eslint-rules/no-test-large-boundary-fixture.mjs";

// 打包进 inject.js 的模块与网页同环境，网页可以改写字面量与各种值的原型。清单与构建检查共用

const readJSON = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const injectBundle = readJSON("./rspack-plugins/inject-modules.json");
const cleanGlobals = readJSON("./src/app/service/content/page/clean_globals.json");
const pageRuntimeGlobals = new Set([...cleanGlobals, "window", "document", "performance"]);
const unavailableGlobals = Object.keys({ ...globals.browser, ...globals.builtin })
  .filter((name) => !pageRuntimeGlobals.has(name) && !["undefined", "globalThis", "NaN", "Infinity"].includes(name))
  .map((name) => ({
    name,
    message: "该全局对象不来自干净环境，网页或同源窗口可能已替换它。请加入 clean_globals.json，或改用 pageRealm。",
  }));

const pageRuntimeSyntax = [
  ["AwaitExpression", "await 会读取 Promise 上可被网页改写的成员，请用 promiseThen。"],
  ["ForOfStatement", "for...of 使用可被网页改写的迭代器，请按下标循环。"],
  ["ArrayPattern", "数组解构使用可被网页改写的迭代器，请按下标读取。"],
  [":matches(ArrayExpression, CallExpression, NewExpression) > SpreadElement", "展开使用可被网页改写的迭代器。"],
  [
    "BinaryExpression[operator='instanceof']",
    "instanceof 会执行可被网页改写的 Symbol.hasInstance，请用 nativeInstanceOf。",
  ],
  ["Literal[regex]", "正则的匹配过程会调用可被网页改写的方法。"],
  ["ForInStatement", "for...in 会列出网页加在原型上的名称，请用 Object.keys。"],
  ["YieldExpression[delegate=true]", "yield* 使用可被网页改写的迭代器。"],
  [
    ":matches(ClassDeclaration, ClassExpression)[superClass]",
    "继承内置类型得到的原型属于干净环境，请直接用 pageRealm。",
  ],
  // 干净环境的对象不能到网页或脚本手里，否则对方能经 constructor 进入干净环境
  [
    ":matches(CallExpression, NewExpression) > MemberExpression.arguments[object.name=/^(Object|Reflect|JSON)$/], ArrayExpression > MemberExpression[object.name=/^(Object|Reflect|JSON)$/]",
    "不要把干净环境的函数当作值传出去，请改传箭头函数。",
  ],
  // 网页的对象只有构造函数与列出的方法经过确认
  [
    "MemberExpression > MemberExpression.object[object.name='pageRealm']:not([property.name=/^(JSON|console|Object|ReadableStreamDefaultController)$/])",
    "pageRealm 的类型只可用来构造，其原型与静态方法网页能改写。",
  ],
  [
    "MemberExpression[object.name=/^(window|document|pageWindow|hostWindow|realmGlobal)$/]",
    "window 与 document 的成员可被网页替换。请以干净环境的方法操作它们，或读取属性描述符。",
  ],
].map(([selector, message]) => ({ selector, message }));

export default [
  {
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.webextensions,
      },
    },
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...fixupConfigRules([
    {
      ...react,
      settings: {
        react: { version: "detect" },
      },
    },
    reactJsx,
  ]),
  {
    plugins: {
      "react-hooks": reactHooks,
      "chrome-error": {
        rules: {
          "require-last-error-check": requireLastErrorCheck,
        },
      },
      scriptcat: {
        rules: {
          "clean-realm-only": cleanRealmOnly,
          "no-i18n-default-value": noI18nDefaultValue,
          "no-raw-color-classname": noRawColorClassname,
          "no-test-waitfor-interaction": noTestWaitForInteraction,
          "no-test-waitfor-query": noTestWaitForQuery,
          "no-test-fixed-sleep": noTestFixedSleep,
          "no-test-large-boundary-fixture": noTestLargeBoundaryFixture,
        },
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      ...reactHooks.configs["recommended-latest"].rules,
      "react-hooks/exhaustive-deps": "error",
      "react/prop-types": "off",
      "chrome-error/require-last-error-check": "error",
      "scriptcat/no-i18n-default-value": "error",
      "react/jsx-no-literals": "error",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "sonner",
              importNames: ["toast"],
              message: "业务层请用 notify（@App/pages/components/ui/toast），不要直接 import sonner 的 toast。",
            },
          ],
          patterns: [
            {
              group: ["@radix-ui/react-*"],
              message: '请从合并包 radix-ui 导入（import { X } from "radix-ui"），不要用 @radix-ui/react-* 单包。',
            },
          ],
        },
      ],
    },
  },
  prettier,
  {
    files: ["e2e/**/*.ts"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
      "scriptcat/no-test-fixed-sleep": "error",
    },
  },
  {
    files: ["src/pages/**/*.test.{ts,tsx}"],
    rules: {
      "scriptcat/no-test-waitfor-interaction": "error",
      "scriptcat/no-test-waitfor-query": "error",
      "scriptcat/no-test-fixed-sleep": "error",
      // 一页以上的合成夹具要逐处说明边界，避免 UI 测试无意中渲染整页数据。
      "scriptcat/no-test-large-boundary-fixture": "error",
    },
  },
  {
    files: ["src/pages/components/ui/toast.ts"],
    rules: { "no-restricted-imports": "off" },
  },
  {
    // 单测和 @playwright/test 跑在同一个进程里，而它有进程级单例守卫（被求值两次直接抛错）。
    // e2e fixture 在模块顶层加载驱动，被单测引入后整个 vitest 套件会随 worker 线程调度随机崩
    // （2026-08-21 v1.5.0-beta.2 打包即因此失败）。纯逻辑请放到不依赖驱动的模块再引，
    // 例如 e2e/launch-args.ts。
    files: ["tests/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@playwright/test",
              message: "单测不能加载浏览器驱动，它是进程级单例；需要浏览器请写 e2e spec。",
            },
          ],
          patterns: [
            {
              group: ["**/e2e/fixtures", "**/e2e/*-fixtures", "**/e2e/utils"],
              message: "这些 e2e 模块在顶层加载 @playwright/test；把要测的纯逻辑抽到不依赖驱动的模块再引。",
            },
          ],
        },
      ],
    },
  },
  {
    // 全局测试 setup 每个测试文件都要加载，引入重型模块会拖慢整个套件
    // （见 docs/references/develop-testing.md § Vitest Performance Hygiene）。
    files: ["tests/vitest.setup.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "./utils",
                "./utils/*",
                "@App/app/service",
                "@App/app/service/*",
                "@App/pages/store",
                "@App/pages/store/*",
              ],
              message: "全局 setup 只安装浏览器/chrome mock，重型 helper 放到按需 import 的测试工具里。",
            },
          ],
        },
      ],
    },
  },
  {
    // 漏网的（如读取不存在的属性）由 e2e/page-tripwire.spec.ts 在真实浏览器里发现
    files: injectBundle.modules,
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...pageRuntimeSyntax],
      "no-restricted-globals": ["error", ...unavailableGlobals],
    },
  },
  {
    // 需要类型信息，因此单独一块，见 harness.test.mjs
    files: injectBundle.modules,
    ignores: [
      // 只在白名单网站上改写 window.external，操作的就是网页自己的对象
      "src/app/service/content/page/expose_external.ts",
    ],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: { "scriptcat/clean-realm-only": ["error", { globals: cleanGlobals }] },
  },
  {
    // 只在白名单网站上改写 window.external，操作的就是网页自己的对象
    files: ["src/app/service/content/page/expose_external.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...pageRuntimeSyntax.filter(({ selector }) => !selector.startsWith("MemberExpression[object.name=/^(window|")),
      ],
    },
  },
  {
    // new-ui 页面禁止 className 写原始颜色，必须走设计令牌以适配亮/暗主题。
    files: ["src/pages/**/*.tsx"],
    rules: { "scriptcat/no-raw-color-classname": "error" },
  },
  {
    // new-ui 页面统一用 React 19 function + ref-prop 写法，禁用 forwardRef。
    files: ["src/pages/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='forwardRef']",
          message: "请用 React 19 的 function + ref-prop 写法，不要用 forwardRef。",
        },
        {
          selector: "CallExpression[callee.object.name='React'][callee.property.name='forwardRef']",
          message: "请用 React 19 的 function + ref-prop 写法，不要用 React.forwardRef。",
        },
      ],
    },
  },
  {
    // 类型感知规则：只在 src/pages 开启 projectService，抓异步相关真 bug（漏 await、async 误用作 handler 等）。
    // 仅此 block 设 projectService，其它文件不付出类型检查开销；这些规则已全部升级为 error，违规阻断 CI。
    // 排除测试文件：类型感知规则面向生产页面代码，测试里的浮动 promise 多为有意；且同名的
    // *.test.ts / *.test.tsx 会被 TS 程序按扩展名去重（只保留 .ts），导致 projectService 找不到被去重的文件而解析失败。
    files: ["src/pages/**/*.{ts,tsx}"],
    ignores: ["src/pages/**/*.test.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      // 允许把 async 函数直接传给 JSX 事件处理器属性（React 不会 await 返回值，是惯用写法）；
      // 其余 void 上下文（函数参数 / 对象属性 / 变量赋值）仍然检查。
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "@typescript-eslint/await-thenable": "error",
    },
  },
  {
    // RemotePeer 需要读取额外实参，同时用真实形参保留跨环境函数的 Function.length。
    files: ["packages/message/remote_peer.ts"],
    rules: {
      "prefer-rest-params": "off",
    },
  },
  {
    // 全局忽略：构建产物、本地工具目录、一次性验证脚本。这些目录都已 gitignore，CI 的全新 checkout 里
    // 根本不存在，只有本地跑 `pnpm lint` 时会被扫到——不排除掉会让本地 lint 报出上万条与源码无关的错误。
    // 用 `**/dist/` 而不是 `dist/`：flat config 的 ignores 锚定在配置文件所在目录，`dist/` 只能匹配仓库根，
    // 匹配不到 `.dev-kit/**/dist/` 这类嵌套构建产物。
    ignores: [
      "**/dist/",
      "example/",
      ".claude/",
      ".codex/",
      ".dev-kit/",
      ".omc/",
      ".superpowers/",
      "e2e/scratch/",
      "playwright-report/",
      "test-results/",
      ".vitest-reports/",
      "coverage/",
    ],
  },
];
