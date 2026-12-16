[中文贡献指南](./docs/CONTRIBUTING_ZH.md) / [Руководство на русском](./docs/CONTRIBUTING_RU.md)

# ScriptCat Contributing Guide

We greatly appreciate your contributions to ScriptCat! This guide aims to help you contribute to ScriptCat in a more standardized way, so please read it carefully.

## Submitting Issues

Before submitting an issue, we recommend that you first check the [existing Issues](https://github.com/scriptscat/scriptcat/issues) to avoid duplicate submissions.

### Reporting Problems, Bugs & Vulnerabilities

ScriptCat is an evolving project. If you encounter problems during use and are confident that these issues are caused by ScriptCat, we welcome you to submit an Issue. When submitting, please include detailed reproduction steps and runtime environment information.

**Security vulnerabilities are an exception — do not open a public Issue.** Report them privately following our [Security Policy](SECURITY.md), so a fix can be prepared before the issue is disclosed.

### Proposing New Features

We welcome you to propose new feature suggestions in Issues. To help us better understand your needs, we recommend that you describe the feature in as much detail as possible and provide what you think might be a possible solution.

## Pull Request

ScriptCat uses [pnpm](https://pnpm.io/) to manage project dependencies. If you already have npm installed, the following commands can help you quickly set up the development environment:

```bash
# Install node.js dependencies
pnpm install
```

We recommend using a [proxy](https://pnpm.io/npmrc#https-proxy) to solve pnpm network issues rather than using mirrors.

```bash
pnpm config set proxy http://127.0.0.1:7890
pnpm config set https-proxy https://127.0.0.1:7890
```

### Commit Guidelines

We hope that each commit can clearly describe its purpose, and each commit should ideally contain only one modification. Our commit message format follows the [gitmoji](https://gitmoji.dev/) specification. For example:

```bash
git commit -m "✨ add login feature"
```

This example indicates that a new feature has been added: login functionality.

### Workflow Overview

The `main` branch is ScriptCat's primary branch. To maintain code integrity, please do not directly modify the `main` branch. You should create a new branch and make modifications on this branch, then initiate a Pull Request targeting the `main` branch. Please try to use Chinese for Pull Request titles to facilitate automatic changelog generation.

If you are not a member of the ScriptCat team, you can first fork this repository and then initiate a Pull Request to the `main` branch of this repository. When creating commits, please follow the commit message guidelines mentioned above. We will merge your contributions to the main branch after code review is completed.

## Writing Documentation

ScriptCat's documentation is in a separate repository: [scriptcat.org](https://docs.scriptcat.org), written using [docusaurus](https://docusaurus.io/). There are some [Markdown](https://docusaurus.io/zh-CN/docs/markdown-features) features that can help you. If you need to preview the modified documentation locally, you can use the following commands to install documentation dependencies and start the dev server:

```bash
pnpm install
pnpm start
```

### Help Us Translate

ScriptCat's translation files are hosted on GitHub. Contributions via Pull Request are welcome.

- Translation files live in [`src/locales`](https://github.com/scriptscat/scriptcat/tree/main/src/locales); each language has its own directory with multiple namespace files (`common.json`, `popup.json`, `script.json`, …) and an `index.ts` that re-exports them
- **Improve an existing translation**: edit the relevant namespace `*.json` file(s) under `src/locales/<locale>/` directly
- **Add a new language**: follow the new-locale checklist in [`docs/translation.md`](./docs/translation.md) (namespaces + `src/locales/locales.ts`, `src/assets/_locales/`, `docs/references/terminology-<locale>.md`, and Monaco editor language pack), then verify with `pnpm run check:i18n`
- Open a Pull Request against the `main` branch when you are done

## Participating in Development

ScriptCat uses ESLint to standardize code style and Vitest for unit testing. You can use the following commands to run them:

```bash
pnpm test
pnpm run lint
```

ScriptCat's page development uses the following technologies:

- [React 19](https://reactjs.org/)
- UI framework [shadcn/ui](https://ui.shadcn.com/) (Radix UI primitives, "new-york" style)
- CSS framework [Tailwind CSS v4](https://tailwindcss.com/)
- RsPack bundling tool [rspack](https://rspack.dev/)

If you want to run ScriptCat locally, you can use the following commands:

```bash
pnpm run dev
# Please note that for unknown reasons, if you need to use incognito windows, you need to use the following command for development
pnpm run dev:noMap
```

If you want to package the extension, you can use the following command:

```bash
pnpm run pack
```

Before packaging, please ensure that the `scriptcat.pem` file is generated in the `dist` directory.

## Important Notes

- After running `pnpm run dev`, you need to import and load the contents of the `dist/ext` directory into the browser extension, then start editing code and save. The browser updates in real-time, but changes involving `manifest.json`, `service_worker`, `offscreen`, and `sandbox` require reloading.
