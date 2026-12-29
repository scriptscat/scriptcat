# Build pipeline & manifest

## Build Pipeline & Manifest

### Rspack

[`rspack.config.ts`](../../rspack.config.ts) emits one bundle per context/page. Entry points:

```
context bundles : service_worker · offscreen · sandbox · content · inject · scripting
shared          : common (pre-React bootstrap, e.g. early theme init — see src/pages/common.ts)
UI pages (React): popup · options · install · batchupdate · confirm · import · external_access_confirm
workers         : editor.worker · ts.worker · json.worker (Monaco) · linter.worker
```

For the exact current set, read [`rspack.config.ts`](../../rspack.config.ts)'s `entry` block.

Output goes to `dist/ext/src/[name].js` (cleaned each build). Notable behavior:

- **Path aliases** mirror `tsconfig.json`: `@App → src`, `@Packages → packages` (the `@Tests → tests` alias is
  test-only — defined in `vitest.config.ts` / `tsconfig.json`, not in the Rspack build).
- **Dev vs prod** via `NODE_ENV`: dev enables watch + inline source maps (skipped when `NO_MAP=true`, needed
  for incognito); prod minifies with SWC + Lightning CSS and drops debug.
- **Code splitting** pulls big libs into named `lib_*` chunks (react, monaco, radix-ui, dnd-kit, eslint, message),
  but **never splits** `service_worker`, `content`, `inject`, `scripting`, `common`, or the workers — MV3
  requires those to be single self-contained files. `offscreen` and `sandbox` are not split either: they stay resident, and
  sharing chunks with the UI pages would make them load page-only code.
- **Keep page-only code out of the background bundles.** `service_worker` and `sandbox` register only the
  translations they use ([translation](../translation.md#翻译工作流--workflow)), and editor defaults (ESLint rules, type
  definitions) are passed to `SystemConfig` by the pages. A static import from a shared module brings them back.
- **`CopyRspackPlugin`** copies [`src/manifest.json`](../../src/manifest.json) — its `transform` applies agent
  manifest overrides, stamps `manifest.version` from `package.json`, rewrites the beta name (dev/beta), and for
  react-tools builds rewrites the CSP — and copies `_locales` and logos. Browser-specific manifests (Chrome vs
  Firefox) are generated at pack time (see [Packaging — `pnpm run pack`](#packaging--pnpm-run-pack)).
  **`HtmlRspackPlugin`** generates the page HTML shells.

The dist layout:

```
dist/ext/
├── manifest.json                 # version-stamped at build time; browser-specialized at pack time
├── assets/  _locales/
└── src/
    ├── service_worker.js content.js inject.js scripting.js offscreen.js sandbox.js common.js
    ├── popup.html/.js options.html/.js install.html/.js …
    ├── offscreen.html sandbox.html
    └── lib_*.js  editor.worker.js ts.worker.js json.worker.js linter.worker.js
```

### Manifest (MV3)

[`src/manifest.json`](../../src/manifest.json) highlights:

- `background.service_worker` (Chrome) **and** `background.scripts` (Firefox fallback) point at the same bundle.
- `permissions` include `userScripts`, `declarativeNetRequest`, `offscreen`, `scripting`, `cookies`,
  `webRequest`, `unlimitedStorage`, …; `optional_permissions` hold `background` + `userScripts`.
- `host_permissions: ["<all_urls>"]`, `incognito: "split"` (Chrome; the Firefox variant overrides this to
  `"spanning"` — see below).
- `sandbox.pages` declares `src/sandbox.html`. The Firefox package adds that page's
  `content_security_policy.sandbox` during browser-specific manifest generation; the shared source manifest and
  Chrome package do not contain this Firefox-only CSP. `web_accessible_resources` exposes `install.html` so a
  `.user.js` page can hand off to the install flow. `use_dynamic_url` keeps pages from detecting ScriptCat by requesting it
  under the fixed extension ID; Chrome before 130 ignores it, and the Firefox manifest drops it because extension URLs are
  random per install there. `chrome.runtime.getURL("/src/install.html")` therefore returns a dynamic URL, which navigations
  from the web must use, while an open tab still reports the fixed one. Do not compare the two.

### Packaging — `pnpm run pack`

[`scripts/pack.js`](../../scripts/pack.js) drives release packaging: it derives the version (special-casing
alpha/beta into internal version codes), runs the production build, then **emits browser-specific manifests** —
the Chrome variant removes the Firefox `background.scripts` fallback and removes `userScripts` from
`optional_permissions` while retaining it in required `permissions`; the Firefox variant adds its sandbox CSP,
makes `userScripts` optional-only, drops `service_worker` and the Chrome-only `debugger` / `offscreen`
permissions, and keeps `sandbox` (its sandbox iframe is a real manifest sandbox page there — see
[architecture.md § Chrome vs Firefox: the offscreen split](../architecture.md#chrome-vs-firefox-the-offscreen-split)),
adds `webRequestBlocking` to `optional_permissions` (for the experimental keep-alive loop), sets
`incognito: "spanning"` (Firefox has no `"split"` mode), adds `browser_specific_settings` (Gecko ID, min
Firefox 154.0, where `sandbox`-manifest support shipped to release), and filters Chrome-only permissions. By default it
writes the Chrome zip and a `.crx` signed with `dist/scriptcat.pem` (which you must supply locally); ScriptCat
MV3 officially supports Firefox, so `PACK_FIREFOX` is `true` by default and the Firefox zip is built too.

## Workspace Packages

`pnpm` workspace packages under [`packages/`](../../packages):

| Package | Purpose |
|---|---|
| [`message`](../../packages/message) | The cross-context RPC + pub/sub layer (see [Message Passing](../architecture.md#message-passing)). Ships its own mocks. |
| [`filesystem`](../../packages/filesystem) | Pluggable FS adapters for sync/backup — WebDAV, cloud drives (OneDrive, Google Drive, Dropbox, Baidu, S3), and zip archives. |
| [`cloudscript`](../../packages/cloudscript) | Cloud-script integration. |
| [`eslint`](../../packages/eslint) | The ESLint config + globals shipped to the in-editor linter for userscripts (`CAT_*`, `GM_*`, `CATRetryError`, …). |
| [`chrome-extension-mock`](../../packages/chrome-extension-mock) | A mock `chrome.*` + message bus for Vitest. |

Project-local ESLint rules live in [`eslint-rules/`](../../eslint-rules); the headline one,
`require-last-error-check`, enforces that `chrome.*` callbacks inspect `chrome.runtime.lastError` (wired in
[`eslint.config.mjs`](../../eslint.config.mjs)).
