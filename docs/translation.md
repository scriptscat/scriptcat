# 翻译与本地化指南 / Translation & Localization Guide

> **开始任何翻译之前，先读本文件。**
> 凡是新增或修改本地化内容（`src/locales/<locale>/` 下按命名空间拆分的 `*.json` 文件、对应语言的文档、界面文案、测试快照），都必须先阅读本指南，并遵循对应语言的术语规范文件。

ScriptCat 翻译 / 本地化的单一信息源由两部分组成：

- **本文件** —— 通用的术语与本地化修改规则、翻译工作流、提示词。
- **`references/terminology-<locale>.md`** —— 各语言地区（locale）的术语与界面文案规范，由译者按目标语言的自然表达编写。

## 适用范围

以下要求适用于所有会新增或修改本地化内容的人类贡献者与 AI 任务。

## 术语与本地化修改规则

```md
凡是新增或修改某个语言地区（locale）的内容，必须先读取并遵循对应的术语规范文件 `docs/references/terminology-<locale>.md`（每个 locale 必需，由 `pnpm run check:i18n` 强制校验）。例如，修改 Traditional Chinese / 繁体中文（zh-TW）时，必须遵循 `docs/references/terminology-zh-TW.md`。

- 遵循目标语言地区的自然表达和产品界面惯用语，不可仅做文字或字形的机械转换。
- 术语规范记录产品现有文案的写法。两者不一致时以已发布文案为准，更新术语规范；要改文案则单独提交。
- 对应术语规范文件中标注为固定保留的术语，或明确限定在当前同类 UI 场景中的修正规则，必须遵循。
- 不要把某个界面文案的修正扩大成该词在所有上下文中的禁用规则；对于需要结合语境判断的项目，不得机械式全局替换，应根据功能语境与原文含义选择用词。
- 保留 i18next placeholder、程序标识符、HTML/React 标记和既有功能行为。
- 完成后检查本次修改的本地化内容，确认符合对应的术语规范文件。
```

## 各语言术语规范 / Per-locale terminology

| Locale | 语言 / Language | 规范文件 |
| --- | --- | --- |
| `en-US` | English (US) | [terminology-en-US.md](./references/terminology-en-US.md) |
| `zh-CN` | 简体中文 | [terminology-zh-CN.md](./references/terminology-zh-CN.md) |
| `zh-TW` | 繁體中文 | [terminology-zh-TW.md](./references/terminology-zh-TW.md) |
| `ja-JP` | 日本語 | [terminology-ja-JP.md](./references/terminology-ja-JP.md) |
| `ru-RU` | Русский | [terminology-ru-RU.md](./references/terminology-ru-RU.md) |
| `de-DE` | Deutsch | [terminology-de-DE.md](./references/terminology-de-DE.md) |
| `vi-VN` | Tiếng Việt | [terminology-vi-VN.md](./references/terminology-vi-VN.md) |
| `tr-TR` | Türkçe | [terminology-tr-TR.md](./references/terminology-tr-TR.md) |
| `pt-BR` | Português (Brasil) | [terminology-pt-BR.md](./references/terminology-pt-BR.md) |
| `ko-KR` | 한국어 | [terminology-ko-KR.md](./references/terminology-ko-KR.md) |
| `it-IT` | Italiano | [terminology-it-IT.md](./references/terminology-it-IT.md) |
| `ar-SA` | العربية | [terminology-ar-SA.md](./references/terminology-ar-SA.md) |

> `en-US` 是运行时的回退语言（fallback），也是新翻译的模板。其措辞应被刻意校准而非将含糊或不通顺的英文直接传播到其他 locale。

新增一个语言的术语规范时，复制一份现有文件（建议以 `terminology-en-US.md` 为结构参考），按目标语言重写内容，并在上表中登记。

## 翻译工作流 / Workflow

- 翻译文件位于 `src/locales/<locale>/`，按命名空间（页面）拆分为多个 `*.json` 文件（如 `common.json`、`popup.json`、`script.json`），最终由 `src/locales/locales.ts` 合并导出。
- **改进已有翻译**：直接编辑对应语言目录下相应命名空间的 `*.json` 文件。`defaultNS` 为 `common`，其它命名空间的 key 在代码中需带 `ns:` 前缀（如 `t("script:tags")`）。
- **新增语言**：在 `src/locales/` 下新建语言代码目录（如 `fr-FR`），复制 `en-US/` 下的各命名空间 `*.json` 与 `index.ts` 作为模板翻译，并在 `src/locales/locales.ts`、`background.ts`、`sandbox.ts` 中注册；同时补齐 `src/assets/_locales/<chrome-locale>/messages.json`、`docs/references/terminology-<locale>.md`（并在上表登记）以及 `src/pkg/utils/monaco-editor/langs/<locale>.ts`（在 `editorLangs` 注册），最后运行 `pnpm run check:i18n` 校验。
- **后台与 sandbox 只打包部分文案**：扩展页面加载 `locales.ts` 中的全部命名空间；Service Worker 只加载 `background.ts` 列出的 key（`common` 与 `permission` 整个加载），sandbox 只加载 `sandbox.ts` 列出的 key，以减小常驻内存的脚本体积。后台或 sandbox 的代码要用新的 key 时，在对应文件里为每个语言补上；`src/locales/context-resources.test.ts` 会检查遗漏与多余的 key。
- **关键字冲突**：同一页面中关键字相同但翻译不同时，使用 `page.key` 的方式区分。
- 为满足部分扩展市场要求，`chrome.i18n` 语言文件位于 `src/assets/_locales`。
- i18n 方案的实现细节见 [`src/locales/README.md`](../src/locales/README.md)。

### 自动化检查的真实范围

[`src/locales/i18n-usage.test.ts`](../src/locales/i18n-usage.test.ts) 会扫描 `src/pages` 与
`src/app/service/service_worker` 目录下非测试文件中双引号字面量的 `t()` / `i18n.t()` 调用，并按 `zh-CN`
resources 解析对应 key 是否存在；动态/插值 key、`defaultValue` 内联回退，以及无法识别的 namespace 会被跳过,
不计入检查范围。它**只**证明代码引用的 key 在 `zh-CN` 中存在，**不能**证明其他 locale 的 key 是否完整、
译文措辞是否准确、或术语是否符合对应 `terminology-<locale>.md`——这些仍需人工或专项核对，不要把“测试通过”当成
“翻译已核对”的证据。

[`src/locales/context-resources.test.ts`](../src/locales/context-resources.test.ts) 从 `src/service_worker.ts` 与
`src/sandbox.ts` 出发沿 import 查找 `t()` 用到的 key，核对它们在所有语言中都已打包进对应入口。

## 提取翻译提示词 / Extract-translation prompt

将 React 文件中的中文提取为 i18next key 时使用：

```md
你是一个翻译专家，使用 react-i18next 做为翻译框架，我需要你帮助我翻译这个 React 文件中的中文，首先你需要提取文件中的中文部分，生成一个合适的 key，使用蛇形命名，添加到 src/locales/ 下每个 locale 对应命名空间的 json 文件中（如 common.json、script.json；各语言译文遵循 docs/references/terminology-<locale>.md），注意非 common 命名空间的 key 在代码中需带 `ns:` 前缀，然后使用 `useTranslation` 替换原有中文，如果有参数你可以使用 i18next 的格式，完成后运行 pnpm run check:i18n，不要做多余的事情
```

## 完成前检查清单 / Checklist

1. 逐条对照上文[术语与本地化修改规则](#术语与本地化修改规则)和目标 locale 的术语规范。
2. 对需结合语境的术语，先核对实际功能、控件类型与上下文文案再决定用词，并检查命名一致性、名词/动词混用。
3. 运行 `pnpm run check:i18n`（或 `pnpm lint`，已内含此检查），确认没有遗漏或多余的翻译 key。

## 机械检查：遗漏翻译 / Mechanical check: missing translations

`scripts/check-i18n.mjs`（`pnpm run check:i18n`）在每次 `pnpm lint` / `pnpm lint:ci` 时自动运行，用于捕获人工审阅容易漏掉的问题：

- `src/locales/locales.ts`：`src/locales/` 下的每一个 locale 目录都必须被 `import * as X from "./<locale>"` 并在 `resources` 中以自己的 locale code 展开注册；一个目录只存在于磁盘、没有接入 `locales.ts` 会导致检查失败。顶层 `NS` 数组也必须与 `en-US/` 下的命名空间文件集合完全一致，多一个或少一个都会报错。
- `src/locales/<locale>/*.json` 中每个 key 是否与 `en-US`（模板 / fallback 语言）的 key 集合一一对应，缺失或多余的 key 都会报错。
- `src/locales/<locale>/index.ts` 是否（以真实的 `export ... from "./<ns>.json"` 语句，而非文本匹配）导出了 `en-US` 拥有的全部命名空间。
- `src/assets/_locales/<chrome-locale>/messages.json`（`chrome.i18n` 语言文件，见上文"翻译工作流"一节）是否与 `en/messages.json` 的 key 一致；**`src/locales/` 下的每一个 locale 都必须有对应的 `_locales` 目录**，缺失会导致检查失败。
- `docs/references/terminology-<locale>.md` 是否存在：**`src/locales/` 下的每一个 locale 都必须有对应的术语规范文件**，缺失会导致检查失败——不允许新增或修改某个 locale 却不提交其 `terminology-<locale>.md`。
- `src/pkg/utils/monaco-editor/langs/` 中 `editorLangs`（编辑器悬浮提示、脚本头字段提示等）的 key 是否与 `en-US` 一致；**`src/locales/` 下的每一个 locale 都必须有对应的 `editorLangs` 条目**，缺失或 key 集合不一致都会导致检查失败。

这个脚本无法判断翻译措辞是否准确、是否符合术语规范——那部分仍需人工审阅并遵循本文件与对应的 `terminology-<locale>.md`；它只保证不会有 key、注册项或术语规范文件被整段遗漏。检查本身是 fail-closed 的：任何它无法静态解析的结构（`spread`、计算属性、`satisfies`、语法错误、循环引用等）都会报错，而不会被静默放行。

提交时机上，`.husky/pre-commit` 只在暂存了 `src/locales/` 或 `src/assets/_locales/` 下的 `*.json` 时运行该检查，校验的是 **Git 暂存区（`git add` 之后的内容）**，不是工作区当前文件——`pnpm lint` / `pnpm run check:i18n` 手动运行时校验的才是工作区文件。