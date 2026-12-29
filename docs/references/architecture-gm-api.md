# GM API system

## The GM API System

The `GM_*` / `GM.*` functions a userscript calls are not one function — each is a small client that forwards
across contexts to a privileged handler, then streams the result back. The implementation is split:

- **Content side** ([`src/app/service/content/gm_api/`](../../src/app/service/content/gm_api)) — the
  implementation behind the functions scripts call. It runs in `content.js` for page scripts, not in the page's realm, and
  in the sandbox for background scripts. Synchronous-feeling APIs (`GM_getValue`, `GM_log`) and the client half of async ones
  (`GM_xmlhttpRequest`, `GM_setValue`). Built on `GM_Base`, which owns the messaging plumbing.
- **Service-worker side** ([`src/app/service/service_worker/gm_api/`](../../src/app/service/service_worker/gm_api))
  — the privileged half: permission verification, cross-origin requests, DNR rule building.
- **Offscreen side** ([`src/app/service/offscreen/gm_api.ts`](../../src/app/service/offscreen/gm_api.ts)) —
  DOM-dependent operations for background scripts (page-context XHR, `window.open`, clipboard).
- **Values** flow through `ValueService` and are delivered to the frames running a script with the same storage
  name; see [Value updates](#value-updates).

### Registration: the `@GMContext.API` decorator

APIs are declared with a decorator that maps a method to the `@grant` that unlocks it
([`gm_context.ts`](../../src/app/service/content/gm_api/gm_context.ts)):

```ts
function GMContextApiSet(grant, fnKey, api, param) { /* apis.get(grant).push({ fnKey, api, param }) */ }

class GMContext {
  static API(param: ApiParam = {}) {
    return (target, propertyName, descriptor) => {
      const follow = param.follow ?? propertyName;        // the real @grant
      GMContextApiSet(follow, propertyName, descriptor.value, param);
      if (param.alias) GMContextApiSet(param.alias, param.alias, descriptor.value, param); // GM_x ↔ GM.x
    };
  }
}
```

When a script context is built, ScriptCat reads the script's `@grant` list and installs exactly the matching
APIs onto the script's `GM` object. On the SW side a parallel `@PermissionVerify.API` decorator wraps handlers
with permission checks before they run.

### End-to-end: `GM_xmlhttpRequest`

```
userscript GM_xmlhttpRequest(details)            // MAIN world: a shell that forwards the call (page/page_runtime.ts)
   └─ content/gm_api/gm_xhr.ts                    // content.js: resolve url/data, open a MessageConnect
        └─ scripting.js → ExtensionMessage        // relay, checks that the script belongs to this document
             └─ service_worker/gm_api/gm_api.ts   // @PermissionVerify.API gate
                  ├─ buildDNRRule(...)            // declarativeNetRequest: spoof headers/referer
                  └─ fetch/XHR strategy           // real cross-origin request
        ◄─ streamed chunks over the MessageConnect
   ◄─ response object reassembled → details.onload(resp)
```

The **persistent connection** (`MessageConnect`, opened via `connect()`) matters here: the response is streamed
back in chunks rather than returned by a single request/reply, which is how progress events and large bodies
work.

### Value updates

`ValueService.setValues` ([`service_worker/value.ts`](../../src/app/service/service_worker/value.ts)) hands each
saved update to `ValueUpdateDelivery`
([`service_worker/value_delivery.ts`](../../src/app/service/service_worker/value_delivery.ts)), which sends it only
to the documents registered as running that storage name, plus the document that made the write. A write that changes
nothing goes only to the document that made it, as the receipt its `GM.setValue` promise waits for. Frames register on
`pageLoad` and, after a bfcache restore, on `pageShow`; the registry lives in `chrome.storage.session` so it survives
the SW being stopped.

The channel is a Port the SW opens to a document (`tabs.connect` with its `frameId`/`documentId`) the first time it has
an update for it, then reuses. The page never connects or reconnects: when the SW stops, its Ports close with it, and
since every value write goes through the SW, nothing is missed while it is stopped; the next update reopens the Port.
`tabs.sendMessage` is not used because each call sets up and tears down a channel, which costs more than the old
storage broadcast once a script runs in every tab. A closed Port also tells the SW the document is gone, and its
registration is dropped. `scripting` forwards each update to `content.js`, which passes on what page scripts need, and
`ScriptExecutor` writes updates for scripts whose code has not been injected yet (`run-at` document-end/idle) into their initial values.

Delivery is best effort: an update that cannot reach a frame is dropped, not replayed. What keeps documents eventually
consistent:

- **bfcache.** Entering the back/forward cache closes the page's Port and drops its registration, so writes made
  meanwhile are not replayed. On restore, `pageShow` re-registers the document and the SW sends each script's current
  values as a `runtime/valueSnapshot` on the same Port; the page updates the keys that differ and fires each listener
  once. The snapshot is taken inside the storage name's write queue (`ValueService.deliverCurrentValue`), so a later
  write is always pushed after it. It also completes `GM.setValue` promises whose receipt was lost, but not writes
  started by the listeners it fires; those wait for their own receipt.
- **Navigation.** The late `pageLoad` result of an old document, or the late disconnect of a Port from before a restore,
  never replaces the current registration, and a late `pageLoad` result does not bring back the registration of a
  document that is already gone (`ValueUpdateDelivery.beginLoad` / `restoreDocument`).
- **Incognito windows.** Chrome packages use `incognito: "split"`, so normal and incognito windows have separate SWs that
  each reach only their own tabs and keep their own value cache; only `chrome.storage.local` is shared. When the user
  allows the extension in incognito, `IncognitoValueSync`
  ([`service_worker/incognito_value_sync.ts`](../../src/app/service/service_worker/incognito_value_sync.ts)) writes a
  notice naming the changed keys to `storage.local`. The other SW reloads the values inside the storage name's write
  queue, refreshes its cache and pushes the stored result to its own pages, which ignore keys that did not change. It
  also pushes keys it wrote itself that the other side overwrote; once the cached record has been evicted and read back,
  the cache no longer shows what pages hold, so it pushes every key it wrote. Written keys are recorded as soon as the
  write is stored (`ValueService.onCommitted`), before the next task in the queue: after an SW start, delivery to the
  SW's own pages waits for the registry to be restored, and a notice may be handled in the meantime. Notices that arrive
  before a reload starts share it; one that arrives during a reload triggers another, because the read in progress may
  predate it. Only the SWs listen to `storage.local`, never the pages, so a write does not fan out to every frame.

Within one SW, consistency is per key and last-write-wins; a script that reads, modifies and writes back can still
overwrite a concurrent write, including in the moment between a bfcache restore and its snapshot. Known gaps:

- **Page load.** An update saved after the SW read the values for a `pageLoad` response, but reaching the page before
  that response, is missed; the page keeps the older value until the key is written again.
- **bfcache restore.** A `GM.setValue` started after the restore but before the snapshot arrives is completed by the
  snapshot, before its own receipt.
- **Normal and incognito windows writing at once.** The two SWs share storage but no write queue, so near-simultaneous
  writes can drop the other side's change even when the keys differ (see
  [GM value storage](./architecture-data.md#gm-value-storage)). Pages on both sides still end up matching storage.
- **Frames outside any tab** (a website embedded in another extension's popup or side panel) cannot be reached with
  `tabs.connect`. Their own `GM_setValue` still completes, because the SW returns the update in the response, but
  writes from other pages do not reach them.
- **Oversized updates.** A single update larger than the extension message limit (64 MiB) is logged and skipped.

### Adding a GM API (sketch)

1. Add the method to the content `GMApi` with `@GMContext.API({ alias: "GM.foo" })`. Page scripts reach it without further
   work: `inject.js` forwards the call, and `RemotePeer` converts arguments and results. Types it does not know yet go
   into [`host_values.ts`](../../src/app/service/content/host_values.ts) and
   [`page/page_values.ts`](../../src/app/service/content/page/page_values.ts). Only work that has to happen in the page belongs in
   [`page/local_apis.ts`](../../src/app/service/content/page/local_apis.ts), under the
   [rules for `inject.js` code](./architecture-execution.md#writing-code-that-runs-in-injectjs). Then add a call to
   `e2e/page-tripwire.spec.ts`, which fails for supported APIs it does not call.
2. **Pick the transport by shape, not by habit** — check the nearest existing API of the same shape before
   choosing:
   - **Single request/reply** (a value lookup, a one-shot action) → `sendMessage`.
   - **Streaming/progress, a large response, or a persistent bidirectional exchange** (e.g.
     `GM_xmlhttpRequest`'s chunked response above) → `connect()` (`MessageConnect`).
3. If it needs privilege (network, cookies, tabs), add the handler on the SW `GMApi`
   ([`src/app/service/service_worker/gm_api/`](../../src/app/service/service_worker/gm_api)) with
   `@PermissionVerify.API(...)`.
4. If it needs DOM, route through the offscreen GM API instead:
   [`src/app/service/offscreen/gm_api.ts`](../../src/app/service/offscreen/gm_api.ts).
5. Register the `@grant` so the linter and the context builder recognize it. The grant/compat map is
   specifically [`packages/eslint/compat-grant.js`](../../packages/eslint/compat-grant.js) — not that package's
   other tables (`compat-headers.js`, or `linter-config.ts`, which holds `rules`/`globals`/`env` and no grant
   data).

### Agent/CAT API is the same recipe with dotted grants

The Agent subsystem's `CAT.agent.*` surface (`src/app/service/content/gm_api/cat_agent.ts` — see
[`architecture-agent.md`](./architecture-agent.md)) goes through the *same* registration path as the
traditional GM API: `@GMContext.API` on the content side
([`cat_agent.ts`](../../src/app/service/content/gm_api/cat_agent.ts)), `@PermissionVerify.API` on the SW side
([`gm_agent.ts`](../../src/app/service/service_worker/gm_api/gm_agent.ts)), and a registered grant in
[`compat-grant.js`](../../packages/eslint/compat-grant.js). What differs is the naming and transport
shape — the grant is dotted (`CAT.agent.conversation`) and bound with `follow:` rather than `alias:`, the SW
handlers set `dotAlias: false`, and conversation chat streams over `connect()` instead of `sendMessage`. Copy
the nearest existing `CAT.agent.*` method rather than a `GM_*` one.
