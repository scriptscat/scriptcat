# Script execution

## Script Execution

There are three execution paths. All share the compilation wrapper below, except page scripts with `@unwrap`, which
`compileScriptletCode()` emits without the `with` scope.

### Compilation — the `with(){}` sandbox wrapper

[`src/app/service/content/utils.ts`](../../src/app/service/content/utils.ts) wraps user code so that global lookups
go through a controlled context object instead of the page's real globals:

```ts
// compileScriptCodeByResource(): the emitted wrapper
[
  "with(arguments[0]||this.$){",   // arguments[0] = GM and GM_info under `@grant none` / this.$ = the sandbox, one-shot
  preCode,                          // @require dependencies, concatenated
  "return function(){return async()=>{", // async → user code may use top-level await
  code,                             // the user's script body
  "}}}",
].join("\n");
// then wrapped in a returned arrow function. `startScript` calls each returned function in turn, and `runInScope`
// reports the errors.
// Page scripts are registered as source that hands the outer function to the runtime (see "Page isolation");
// background and scheduled scripts are compiled with `new Function(code)`
```

Key points:

- `with(arguments[0]||this.$)` makes every bare identifier resolve against the GM context first. The context is
  an object without a prototype that holds `unsafeWindow`, the granted `GM_*` functions and a copy of the members of
  `window`, so the script sees a controlled view of globals — not the raw page scope.
- **`@grant none`**: `arguments[0]` holds only `GM` and `GM_info`; every other identifier falls through to the real
  page globals.
- The context is passed as an **unnamed argument** (`arguments[0]`) so user code cannot reach it by name.
- Inside `with`, the wrapper must not refer to any variable of its own, `arguments` included. The sandbox copies the
  members of the page's `window`, so a member of the same name would take precedence and could receive the sandbox.
  The wrapper therefore only returns functions there, and `startScript`
  ([`script_scope.ts`](../../src/app/service/content/page/script_scope.ts)) calls the body with the context as `this`.
- Script code only runs inside arrow functions, after the functions that received the context as `this` have returned.
  V8 gives `Error.prepareStackTrace` the `this` of non-strict functions on the stack (`CallSite.getThis`), so any
  built-in that the page replaced and the script calls could otherwise take the sandbox window from the wrapper.

### Path A — Page scripts → `chrome.userScripts`

Normal userscripts run in the page. The SW builds a `RegisteredUserScript` from the script's `@match`/`@include`
patterns and registers the compiled payload with `chrome.userScripts.register`. In Chromium, scripts for
the `MAIN` world are registered in the `USER_SCRIPT` world and started from there (see "Starting the `MAIN` world"). The
browser injects where a URL hits `matches` **or** `includeGlobs`
(a union, not a filter), so `getApiMatchesAndGlobs` ([`url_matcher.ts`](../../src/pkg/utils/url_matcher.ts)) keeps
`matches` to the script's real match patterns and never widens it to `*://*/*` to make room for globs. A regex
`@include` that cannot be narrowed to a host-level glob is the exception: `getUserScriptRegister` marks it
`deliverOnPageLoad` and the script is not registered. Its injection code instead travels in the `pageLoad` reply
(`TScriptInfo.code`) to `content.js`, which runs it from the `USER_SCRIPT` world, where an inserted `<script>` is not
subject to the page CSP. `@early-start` and `@unwrap` scripts, and Firefox, keep the site-wide
registration. `content.js` decides when each script runs
([`script_executor.ts`](../../src/app/service/content/script_executor.ts)); the compiled function then runs with the GM
context in its own world, through [`exec_script.ts`](../../src/app/service/content/exec_script.ts) or, in the page,
[`page/page_runtime.ts`](../../src/app/service/content/page/page_runtime.ts). GM calls reach the SW through `scripting`.
`@run-at` is enforced on this side by
`scheduleScriptExec` ([`utils.ts`](../../src/app/service/content/utils.ts)) rather than by the browser's `runAt`: a
registered script only registers itself with the runtime after the browser's `runAt`, so the scheduler lets it through
at once. The exceptions are `document-body`, which has no browser equivalent and is registered at `document_start`, and
delivered scripts, which have no browser registration; both rely on the scheduler. `@unwrap` scripts are
registered in `MAIN`, run directly as registered source and get no GM context.

### Path B — Background scripts → Offscreen → Sandbox

`@background` scripts have no page. The SW asks the Offscreen document to host them, and the Offscreen forwards
evaluation into the **Sandbox iframe** ([`src/app/service/sandbox/runtime.ts`](../../src/app/service/sandbox/runtime.ts)).
The sandbox wraps execution in `BgExecScriptWarp`, which supplies managed `setTimeout`/`setInterval` and
`CATRetryError` semantics so long-lived scripts can be cleanly torn down and retried.

### Path C — Scheduled scripts → cron in Sandbox

`@crontab` scripts are background scripts triggered by a schedule. The sandbox parses the cron expression with
the `cron` library and keeps a `Map<uuid, CronJob[]>`; each fire runs the same `BgExecScriptWarp` path as
background scripts, with a retry list for transient failures.

## Page isolation

Page scripts share a document, and in the `MAIN` world a realm, with the web page. The invariant is that the page
cannot call GM APIs as a script or read the bridges between `scripting.js`, `content.js` and `inject.js`.

### Who does what

The GM APIs run in `content.js`, in the `USER_SCRIPT` world the page cannot reach. `inject.js` is a thin layer for
`MAIN` scripts, because everything in it has to survive a page that rewrites built-ins.

| Context | Code | Responsibility |
| --- | --- | --- |
| `content.js` | `ScriptExecutor`, `ExecScript`, `GMApi` | Runs `@inject-into content` scripts, and holds the only GM API implementation |
| `content.js` | [`page_host.ts`](../../src/app/service/content/page_host.ts), [`page_script.ts`](../../src/app/service/content/page_script.ts) | One `GMApi` for each `MAIN` script, behind the same `RunningScript` interface as `ExecScript` |
| `inject.js` | [`page/page_runtime.ts`](../../src/app/service/content/page/page_runtime.ts) | Receives the script functions, builds the sandbox and the GM functions, and forwards the calls |

The two sides talk through [`page_contract.ts`](../../src/app/service/content/page/page_contract.ts), over two layers:

- [`SyncChannel`](../../packages/message/sync_channel.ts) sends a request and returns the answer within one event
  dispatch, so `GM_addElement` and the like stay synchronous.
- [`RemotePeer`](../../packages/message/remote_peer.ts) encodes what the browser cannot pass between the worlds:
  functions, Promises, nodes and accessors become references, and are released when garbage collected.

`GM_getValue`, `GM_listValues` and similar reads are frequent, so they do not cross over. `inject.js` answers them from a
copy of the values (`ValueReplica` in [`local_apis.ts`](../../src/app/service/content/page/local_apis.ts)) that `content.js` keeps up
to date. `content.js` stays the owner: write there, through `GMApi.writeValue`, never in the copy alone.

### Bridge keys

[`bridge_key.ts`](../../packages/message/bridge_key.ts) keeps two random keys in `chrome.storage.local`. Each is
used directly as a channel name, `main` for the `SyncChannel` and `user` for `CustomEventMessage`.
`notice`, stored with them, names the events that announce `content.js`. It is not a secret, but being random it cannot be
used to detect ScriptCat.

| Key | Appears in |
| --- | --- |
| `main` | The code of `inject.js` and of `MAIN` scripts, and `content.js`, which starts that code and serves its GM calls. `scripting.js` never uses it. Never offer `loadScriptCode` on that channel: it runs arbitrary code in the `USER_SCRIPT` world |
| `user` | `scripting.js` (read from storage), the registered code of `content.js`, of `USER_SCRIPT` scripts, and the wrapper that hands `MAIN` scripts to `content.js` |

- **`MAIN` code must never contain the `user` key.** The page shares that realm, so treat whatever is there as
  readable by the page. Keeping the `user` key out is what protects `@inject-into content` scripts even if the
  `main` key becomes known.
- **Only the regular Service Worker generates the keys.** The incognito one shares its storage and script registry
  but no lock, so it only reads them. Without keys, scripts are not registered or updated and the bridge does not
  start.

### Relay and registration

- **Relay.** [`scripting.ts`](../../src/app/service/content/scripting.ts) forwards a `runtime/gmApi` request only
  when its script is in the list the SW delivered for this document and this world. Requests that arrive before the
  list wait for it; all others are rejected. `scripting.js` requests the list and reads the keys in parallel: scripts
  start only after the list arrives, and many of them rely on a page event such as `load` that a delay would miss.
  Value updates that arrive early are held until the list has been handed to the page: the page drops updates for scripts
  it does not know yet, and the script would keep the old value.
- **Registration entry.** Registered script code calls a function on `window` with its world's key and the script function;
  a call without the key does nothing. In the `USER_SCRIPT` world the function has a fixed name (`SCRIPT_REGISTRAR`), as the
  page cannot see that `window`. The browser may run a `document_start` script before `content.js`, typically after a full
  re-registration or a browser restart, so the registration code waits for the `notice` event when the entry is missing.
- **Nothing permanent or predictable on the page's `window`.** A fixed name there tells every website that ScriptCat is
  installed, and can be taken in advance. `content.js` asks `inject.js` to open the entry under a random name for each
  script, and the script code removes it before anything else runs (`PageMethods.openRegistrar`). The same goes for events:
  a parent page can listen on a child frame before `content.js` runs, so do not dispatch one with a fixed name. One of our own is
  left, `scriptcat.incognito` (see below); `urlchange` is part of the GM API and sent only for scripts that ask for it.
- **The SW does not listen for user script messages.** `configureWorld` still sets `messaging: true` because the
  Firefox environment check in [`script_executor.ts`](../../src/app/service/content/script_executor.ts) depends on
  `runtime.sendMessage` being present. Do not add an `onUserScriptMessage` / `onUserScriptConnect` listener: it would
  expose internal handlers to userscripts.

### Starting the `MAIN` world

A same-origin window that holds a reference to another one (parent frame, opener, popup, named window) can change the
built-ins of its new document before any registered script runs there. Whatever `inject.js` then saves as "native" is that
window's function, and code that carries a key would hand it over. In Chromium, nothing that carries a key is therefore
registered in the `MAIN` world:

- `content.js`, in the `USER_SCRIPT` world the page cannot reach, carries the code of `inject.js`.
  [`page_launcher.ts`](../../src/app/service/content/page_launcher.ts) creates an `<iframe>` in a closed shadow root, runs
  `inject.js` in the page with the built-ins of that iframe, and removes the iframe. All of it is one synchronous task, so
  no other window can step in, and `@early-start` scripts still run before the page's own.
- Page code can still run during that task, for example a `Proxy` that the page put in place of `JSON`. It must not find the
  iframe, or it could change the built-ins `inject.js` is about to use and receive the key, so the shadow root has to stay
  closed. `attachShadow` is saved when `content.js` loads, because `@inject-into content` scripts often force it to `open`.
  Both starters create the iframe with `createCleanFrame`. In Chromium, code with a key is inserted through such a shadow root
  as well, out of reach of the page's `MutationObserver`.
- The iframe has an empty `srcdoc`, which keeps it on its initial empty document. Blink gives the main world of such a
  document its own security token, and V8 hides stack frames whose `this` was created under another token from
  `CallSite.getThis` and `getFunction`. The sandbox is created by the iframe's `Object.create`, so functions a script runs with
  the sandbox as `this` (`window.onmessage = function () {}`, `window.init()`) do not give it to the page. Without `srcdoc` the
  document turns into an ordinary `about:blank` at once.
- Every object of the page is assumed to be polluted. Apart from `pageRealm` below, `inject.js` does not compare, repair or read the page's built-ins:
  `createRealm` ([`page_startup.ts`](../../src/app/service/content/page/page_startup.ts)) shadows the globals listed in
  [`clean_globals.json`](../../src/app/service/content/page/clean_globals.json) with those of the iframe. JavaScript objects
  and the prototype methods of DOM interfaces keep working once the iframe is removed.
- Everything the page or a script can get hold of has to belong to the page instead: values handed to scripts, functions
  passed to them, and events dispatched under a public name or while page code may run (`window.event`). Otherwise
  `instanceof` fails in the script, and `value.constructor.constructor` leads the page into the iframe's realm, where it
  could change the built-ins `inject.js` depends on. As a second line of defense, `createRealm` freezes that realm's
  `Object`, `Function` and `Array` prototypes, and functions it calls after startup are saved at startup, not looked up on
  `clean` again.
- Page objects are obtained in two ways that the page cannot influence: literals (`{}`, `[]`, functions), and `pageRealm`
  ([`page_realm.ts`](../../src/app/service/content/page_realm.ts)), a few native functions. The page's own is used only when
  its source text, read with the iframe's `Function.prototype.toString`, equals that of the iframe's function. Such a
  function is native, so its behavior cannot be changed; a `Proxy` has a different source text. Use `pageRealm` to construct
  only, and take methods from the shadowed globals: the prototypes belong to the page. The exceptions listed there are
  `JSON.parse`, whose results have to belong to the page, and what stops working once the iframe is removed: its `console`
  prints nothing, and its stream controller does not wake a pending read.
- Other extensions and same-origin windows may have replaced a class before `inject.js` starts. `createRealm` then recovers
  the native one from an instance made by syntax or by the browser, or from the prototype chain of the replacement. When
  that fails, the class is missing and what needs it fails. Never substitute the iframe's: it would leak that realm, and
  its promises and streams do not work as the page's do.
- `MAIN` scripts are registered in the `USER_SCRIPT` world too. `compilePageScript` in
  [`utils.ts`](../../src/app/service/content/utils.ts) hands their code to `content.js`, which inserts it into the page
  once `inject.js` is up.
- The iframe is expensive, so `content.js` starts `inject.js` only in documents that have a `MAIN` script to run, and on
  the sites that use `window.external`. Scripts often run after the page's own code, which may have changed the
  globals that the sandbox copies by then. A `MAIN` script that is registered for later than `document_start` therefore has a second registration with
  the same scope (`getStartRegistration` in [`utils.ts`](../../src/app/service/service_worker/utils.ts), ID
  `scriptcat-start-<uuid>`) that only requests the start at `document_start`. Scripts delivered with `pageLoad` have this
  registration alone. Register, update and remove the two together.
- If `inject.js` does not report that it is ready, `MAIN` scripts are not started in that document and a warning is
  logged. `@inject-into content` scripts are not affected.
- `performance`, the event target of the bridge, is read with the iframe's accessor on the page's window, because the global
  can be replaced. `inject.js` must not hand a key, GM function or script to a method it reads off an instance.
- Do not create event targets with the shadowed `EventTarget` constructor: in Chromium those of a removed iframe do not fire.
- The sandbox has to offer the page's own globals, polluted or not. `sandbox_window.ts` copies their descriptors without
  reading a property of any value, as a `Proxy` would run the page's code: `nativeNameOf` tells native functions by their
  source text alone.
- The sandbox copies the properties of the page's `window`, setters included, so `createProxyContext` must write what the
  script manager provides (GM APIs, `close`, `focus`, `console`) into the descriptors before it creates the sandbox, never
  by assignment afterwards.
- A script that calls `fetch()` or `window.fetch()` passes its sandbox, which holds the GM APIs, as `this`. Native functions
  are bound to the page's window. Any other function found there, or returned by an accessor, may belong to another window,
  so `wrapValue` replaces the sandbox with the page's window as `this`. Classes and native constructors are kept as
  they are, since `Date === unsafeWindow.Date` has to hold.
- `PageRuntime.start` copies `window` before it reports that it is ready: an `@early-start` script runs right after, and
  what it writes to `window` must not end up in the sandboxes of other scripts.
- If the iframe cannot be created, for example because the page has used up the number of frames a tab may have, nothing is
  started. Only a sandboxed document with an opaque origin that is still loading is exempt: no other window can reach it.
- In such a sandboxed document the page's own built-ins stand in for those of the iframe, so the security token does not
  hide the sandbox from the page's call stack. `guardCallStack`
  ([`page_startup.ts`](../../src/app/service/content/page/page_startup.ts)) replaces `Error.prepareStackTrace`, the only way
  to a `CallSite`, with a locked accessor that covers those frames. A covered frame forwards only the native methods saved at
  startup, because the page can add its own to `CallSite.prototype`. The page cannot reach the `Error` of another realm there.
- `PageHost` accepts requests only after `inject.js` was started by `content.js` itself.

Firefox differs, because a `<script>` inserted from its `USER_SCRIPT` world is subject to the page CSP. `inject.js` and the
`MAIN` scripts are registered in the `MAIN` world directly, where a same-origin window may have been first. On the other
hand, `content.js` can reach the page's functions, and the page cannot forge what `Function.prototype.toString` says about
them there. The registered code therefore contains nothing secret and trusts nobody, and
[`page_receiver.ts`](../../src/app/service/content/page_receiver.ts) in `content.js` decides whom to give the key:

- The registered code dispatches a function in an event (`deliveryEvents` in
  [`utils.ts`](../../src/app/service/content/utils.ts)), and again when `content.js` announces that it is listening, which it
  does once the document has a `MAIN` script to run. Every `MAIN` script has a start
  registration, so documents without one neither create the iframe nor run `inject.js`.
- `inject.js` passes its start function, compiled by `compilePageRuntime`
  ([`page_startup.ts`](../../src/app/service/content/page/page_startup.ts)). `content.js` calls it, with the window of a new
  iframe and the key, only if its source text is exactly the expected one. The start function has no free variables, so
  its source determines what it does, whoever created it. The build fails when `inject.js` uses a global that is not one of
  its parameters.
- A `MAIN` script passes `SCRIPT_COURIER` ([`utils.ts`](../../src/app/service/content/utils.ts)) instead of its own function.
  The courier registers the script only for a caller that already knows the key, and `content.js` shows the key only to a
  function with the courier's source text. Both functions have to stay in strict mode, or the page could read their
  arguments while they run.
- A sandboxed document falls back to the page's own built-ins under the same condition as in Chromium (`canUsePageRealm`).
- A same-origin window that changed the page first can learn the event names, but gets only the source of `inject.js` and
  couriers it cannot use. It can also keep the events from arriving; the `MAIN` scripts of that document then do not run.
- Do not rely on the order of the scripts: Firefox runs them in registration order, but by ID after a restart.

`scripting.js` reads the keys asynchronously, so `@early-start` scripts run before the bridge is up. The one thing they
need from it by then is `GM_info.isIncognito`: `content.js` asks for it through a cancelable event that `scripting.js`
cancels in incognito windows, once per document ([`incognito_query.ts`](../../packages/message/incognito_query.ts)). Nothing
else may travel this way, as the event name is public. Browsers run registered scripts in registration order, so `scripting.js`
has to be registered first; if it is not, the value is corrected when `pageLoad` arrives.

### Writing code that runs in `inject.js`

`inject.js` runs before the page's own scripts, but the page can replace built-ins afterwards. Put new behavior in
`content.js` whenever it can run there: no rule in this section applies to it. What is left is limited to the modules in
[`inject-modules.json`](../../rspack-plugins/inject-modules.json). The build fails when the bundle contains another
module or exceeds the size there, and ESLint checks the listed modules for the unsafe forms below.

ESLint works from an allowlist. [`clean-realm-only.mjs`](../../eslint-rules/clean-realm-only.mjs) resolves each member by its
type and rejects every built-in one it does not list, however the access is written (`a.map`, `a["map"]`,
`const { map } = a`), as well as method calls on `any`. Before you add a member to the list, make sure that it is not looked
up on a prototype the page shares, uses no iterator, and returns no object of the iframe's realm to a script.

- **Built-in objects.** The globals in [`clean_globals.json`](../../src/app/service/content/page/clean_globals.json) come
  from the clean iframe, so write `Object.keys`, `JSON.stringify` or `Reflect.apply` as usual. Besides them, ESLint allows only `window`, `document` and `performance`.
  Construct what a script or the page receives, such as a `Promise` or an `Error`, with `pageRealm`, and parse JSON for it
  with `pageRealm.JSON`. Pass an arrow function rather than a built-in such as `Reflect.apply`. ESLint checks these rules
  too, but not whether an array returned by a built-in, such as that of `Object.keys`, ends up in a script: build
  that one from a literal.
- **Methods of a value** (`text.slice()`, `promise.then()`, `fn.bind()`) come from prototypes the page can change. Use the
  versions saved in [`native_methods.ts`](../../src/app/service/content/native_methods.ts).
- **Iterators.** No `for...of`, spread or array destructuring, and no `await`. Iterate arrays by index. The compiled
  code of these forms uses array literals, whose iterator belongs to the page. Use `forEach` for a `Map` or `Set`, and add
  items one by one.
- **Literals.** `{}`, `[]` and functions always have the page's prototypes. Reading a missing key, or assigning to one, reaches `Object.prototype`, where the page can define
  accessors. ESLint cannot see this. Give objects that hold a GM function, a script's context or a message a `null`
  prototype, and add properties with `defineValue` / `defineAccessor` from
  [`global.ts`](../../src/app/service/content/global.ts). The browser reads option objects the same way: `new
  CustomEvent(type, { detail })` looks up `bubbles` there. Resolving a Promise with an object looks up `then`, and
  `then` itself looks up `constructor` and `Symbol.species`; use `resolveSafely` and `promiseThen`.
- **Events.** Register, dispatch and read bridge events only through [`common.ts`](../../packages/message/common.ts). The
  browser exposes the current event as `window.event` to every world, and its name is the key, so handle messages inside
  `runInBlankEvent`, which keeps the call synchronous.

The page shares the document with `content.js` and `scripting.js` too, so the rule about events applies there as well. A
channel keeps its names, which contain the key, in a `#private` field: TypeScript's `private` is gone at run time. Use
`#` only for a key, or in an object that is handed to a script. The background fetches with
the extension's host permissions and the user's cookies; it reads content a page context handed over only through
`fetchBlobUrl` ([`blob_url.ts`](../../src/pkg/utils/blob_url.ts)), which accepts nothing but `blob:`. Check addresses
there, where they are used, not where they are made. Firefox does not let the background read a page's `blob:` address, but
its messages can carry a `Blob`, so there `toBlobRef` passes the `Blob` itself.

`e2e/page-tripwire.spec.ts` replaces the built-ins a page can change with ones that report calls from `inject.js`, then calls the GM APIs. It
fails when a supported API is neither called there nor listed with a reason, so add new ones to it.
`e2e/page-isolation.spec.ts` covers the other boundaries in a real browser, including that no object of the iframe's realm
reaches the page or a script.

### Limits

- Data that a `MAIN` script handles passes through built-ins the page can replace. GM functions and keys are not
  exposed that way, but the data itself is not guaranteed to be confidential from the page.
- The page can read the arguments of a script's own non-strict functions while they are on the stack. If the script passes
  its sandbox window to a function, as in `(function (root) {})(this)`, a built-in the page replaced can take that window
  and its GM functions through `fn.caller.arguments`. It can also take such a function (`fn.caller`,
  `CallSite.getFunction`) and call it with other arguments. Violentmonkey has the same limit. `'use strict'` in the
  function, or `@inject-into content`, avoids it. Do not
  restrict who may read `window.GM_xxx` to close this gap: `eval`ed code and development servers such as
  vite-plugin-monkey, whose page modules use the `window` the script handed over, look the same as the page.
- Whatever a script itself hands to the page is not protected.
- Scripts in the same world are not isolated from each other. An `@inject-into content` script can replace built-ins that
  `content.js` uses, such as `Map.prototype.get`, and take the bridge keys and the GM functions of other scripts, including
  those of `MAIN` scripts, which `content.js` holds. The page cannot do this; it takes a malicious script that the user
  installed.

Scripts that need isolation from the page should use `@inject-into content`.
