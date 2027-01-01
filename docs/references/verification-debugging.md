# Debugging & common gotchas

## Five-context debug map

A feature can break in any of ScriptCat's five isolated contexts. Match the symptom to where its logs live (deep
model in [`architecture.md`](../architecture.md)):

| Symptom | Where to look |
| --- | --- |
| CRUD, permissions, routing, chrome API calls | **Service Worker** — `chrome://extensions` → ScriptCat → *Inspect views: service worker* |
| Script not injecting / GM bridge to page | **Content** + **Inject** — the **target page**'s DevTools console |
| DOM-needing GM APIs, background-script hosting | **Offscreen** — `dist/ext/src/offscreen.html` context |
| Background / scheduled script output, cron scheduling | **Sandbox** — `dist/ext/src/sandbox.html` context |

**Firefox note.** Firefox MV3 has no separate Offscreen document — there is no `offscreen.html` to inspect.
`EventPageOffscreenManager` runs offscreen-equivalent logic (background/scheduled-script DOM work) inside the
DOM-capable background event page instead, so look there for those logs on Firefox. The Sandbox iframe is
still a separate execution boundary on both browsers. See
[architecture.md § Chrome vs Firefox: the offscreen split](../architecture.md#chrome-vs-firefox-the-offscreen-split)
for the full picture.

In a scratch script, capture the page console (`page.on("console", …)`), take screenshots
(`await page.screenshot({ path: "e2e/scratch/<scenario>/shots/…png" })`), and write any manual notes to
`e2e/scratch/<scenario>/`. Playwright wipes `test-results/` on every run, so
keep your evidence in the scenario directory.

## Key extension URLs

Key extension URLs (replace `<id>` with `extensionId`):

| Page | URL |
| --- | --- |
| Options / dashboard | `chrome-extension://<id>/src/options.html` |
| Popup | `chrome-extension://<id>/src/popup.html` |
| Script editor | `chrome-extension://<id>/src/options.html#/script/editor` |
| Install flow | `chrome-extension://<id>/src/install.html?url=<raw userscript url>` — do not encode it, see [script install links](../architecture.md#script-install-links) |

## Common gotchas

**Don't try to click the rendered popup button.** A standalone popup page resolves *its own* tab as the
active one (`getCurrentTab()` → `chrome.tabs.query({ active: true, lastFocusedWindow: true })` in
[`src/pkg/utils/utils.ts`](../../src/pkg/utils/utils.ts)), so it never lists your test tab's menus.

**Local-server gotcha.** If your scratch starts a local HTTP server (for `@match` targets, mock responses, CSP
pages) and closes it *inside* the test, call `server.closeAllConnections()` before `server.close()`. Otherwise
`close()` blocks on the browser's keep-alive socket — which only drops on context teardown — and the test hangs
to its timeout.
