# Script execution

## Script Execution

There are three execution paths; all share one **compilation** step.

### Compilation — the `with(){}` sandbox wrapper

[`src/app/service/content/utils.ts`](../../src/app/service/content/utils.ts) wraps user code so that global lookups
go through a controlled context object instead of the page's real globals:

```ts
// compileScriptCodeByResource(): the emitted wrapper
[
  "with(arguments[0]||this.$){",   // arguments[0] = the GM context (sandbox) / this.$ = one-shot Proxy
  preCode,                          // @require dependencies, concatenated
  "return arguments[2](function(){return async()=>{", // async → user code may use top-level await
  code,                             // the user's script body
  "}},this,[])();}",                // arguments[2] = the Reflect.apply saved at startup
].join("\n");
// then wrapped in try/catch inside a returned arrow function, which `ExecScript.exec` calls.
// Page scripts are registered as source that hands the outer function to the runtime (see "Page isolation");
// background and scheduled scripts are compiled with `new Function(code)`
```

Key points:

- `with(arguments[0]||this.$)` makes every bare identifier resolve against the GM context first. The context is
  a `Proxy` that intercepts reads, so the script sees `unsafeWindow`, the granted `GM_*` functions, and a
  controlled view of globals — not the raw page scope.
- **`@grant none`**: `arguments[0]` holds only `GM` and `GM_info`; every other identifier falls through to the real
  page globals.
- Context, script name and the saved `Reflect.apply` are passed as **unnamed `arguments`** (`arguments[0]` to
  `arguments[2]`) so user code can't shadow them by declaring variables of the same name.
- The body gets its `this` through `arguments[2]`. `.call(this)` would look up `Function.prototype.call`, which the
  page can replace.
- Script code only runs inside arrow functions, after the functions that received the context as `this` have returned.
  V8 gives `Error.prepareStackTrace` the `this` of non-strict functions on the stack (`CallSite.getThis`), so any
  built-in that the page replaced and the script calls could otherwise take the sandbox window from the wrapper.

### Path A — Page scripts → `chrome.userScripts`

Normal userscripts run in the page. The SW builds a `RegisteredUserScript` from the script's `@match`/`@include`
patterns and registers the compiled payload with `chrome.userScripts.register`. Scripts for the `MAIN` world are
registered in the `USER_SCRIPT` world and started from there (see "Starting the `MAIN` world"). The browser injects where a URL hits `matches` **or** `includeGlobs`
(a union, not a filter), so `getApiMatchesAndGlobs` ([`url_matcher.ts`](../../src/pkg/utils/url_matcher.ts)) keeps
`matches` to the script's real match patterns and never widens it to `*://*/*` to make room for globs. A regex
`@include` that cannot be narrowed to a host-level glob is the exception: `getUserScriptRegister` marks it
`deliverOnPageLoad` and the script is not registered. Its injection code instead travels in the `pageLoad` reply
(`TScriptInfo.code`) to `content.js`, which runs it from the `USER_SCRIPT` world, where an inserted `<script>` is not
subject to the page CSP. That code carries the bridge key, so the `<script>` goes into a closed shadow root, out of
reach of the page's `MutationObserver`. `@early-start` and `@unwrap` scripts, and Firefox, keep the site-wide
registration. At document time the content/inject pair
([`script_runtime.ts`](../../src/app/service/content/script_runtime.ts),
[`exec_script.ts`](../../src/app/service/content/exec_script.ts)) evaluates the compiled function with the GM
context, and its GM calls reach the SW through `scripting`. `@run-at` is enforced on this side by
`scheduleScriptExec` ([`utils.ts`](../../src/app/service/content/utils.ts)) rather than by the browser's `runAt`: a
registered script only registers itself with the runtime after the browser's `runAt`, so the scheduler lets it through
at once, while a delivered script has no browser registration and relies on the scheduler alone. `@unwrap` scripts run
directly as registered source and get no GM context.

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
cannot call GM APIs as a script or read the bridge between `scripting.js` and `inject.js` / `content.js`.

### Bridge keys

[`bridge_key.ts`](../../packages/message/bridge_key.ts) keeps two random keys in `chrome.storage.local`. Each is
used directly as the `CustomEventMessage` channel name; there is no negotiation.

| Key | Appears in |
| --- | --- |
| `main` | `scripting.js` (read from storage), the code of `inject.js` and of `MAIN` scripts, and `content.js`, which starts that code and serves element creation on that channel. Never add `loadScriptCode` there: it runs arbitrary code in the `USER_SCRIPT` world |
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
- **Registration entry.** `inject.js` and `content.js` define a non-writable, non-configurable function on `window`
  (`SCRIPT_REGISTRAR`). Registered script code calls it with its world's key and the script function. The page can
  see the entry, but a call without the key does nothing. Its name contains the extension ID, because several builds of
  ScriptCat (stable, beta, unpacked) can be installed together and share the page. The browser may run a
  `document_start` script before the runtime, typically after a full re-registration or a browser restart, so the
  registration code waits for the ready event when the entry is missing.
- **The SW does not listen for user script messages.** `configureWorld` still sets `messaging: true` because the
  Firefox environment check in [`global.ts`](../../src/app/service/content/global.ts) depends on
  `runtime.sendMessage` being present. Do not add an `onUserScriptMessage` / `onUserScriptConnect` listener: it would
  expose internal handlers to userscripts.

### Starting the `MAIN` world

A same-origin window that holds a reference to another one (parent frame, opener, popup, named window) can change the
built-ins of its new document before any registered script runs there. Whatever `inject.js` then saves as "native" is that
window's function, and code that carries a key would hand it over. In Chromium, nothing that carries a key is therefore
registered in the `MAIN` world:

- `content.js`, in the `USER_SCRIPT` world the page cannot reach, carries the code of `inject.js`.
  [`page_launcher.ts`](../../src/app/service/content/page_launcher.ts) creates an `<iframe>` in a closed shadow root,
  compares the page's built-ins with that clean realm, swaps in clean ones where they differ, runs `inject.js`, and then
  puts the page's versions back, because other extensions patch built-ins at the same moment. All of it is one
  synchronous task, so no other window can step in, and `@early-start` scripts still run before the page's own.
- `MAIN` scripts are registered in the `USER_SCRIPT` world too. `compilePageScript` in
  [`utils.ts`](../../src/app/service/content/utils.ts) hands their code to `content.js`, which inserts it into the page
  once `inject.js` is up.
- The iframe is expensive, so `content.js` starts `inject.js` only in documents that have a `MAIN` script to run, and on
  the sites that use `window.external`. Scripts often run after the page's own code, which may have locked built-ins by
  then. Each `MAIN` script therefore has a second registration with the same scope (`getStartRegistration` in
  [`utils.ts`](../../src/app/service/service_worker/utils.ts), ID `scriptcat-start-<uuid>`) that only requests the start
  at `document_start`. Scripts delivered with `pageLoad` have this registration alone. Register, update and remove the two
  together.
- If a changed built-in is locked (`configurable: false`) or `inject.js` could not define its entry, `MAIN` scripts are
  not started in that document and a warning is logged. `@inject-into content` scripts are not affected. Built-ins that
  are frozen but unchanged are fine, and so are locked accessors whose name does not occur in the code of `inject.js`:
  other extensions and ad-blocking rules leave such accessors behind.
- Instances such as `performance` and `document` are not compared, because other extensions lock accessors like
  `document.hidden` on them. `inject.js` must not hand a key, GM function or script to a method it reads off an instance.
- `Reflect`, `JSON` and `Math` may have been replaced with a `Proxy`, which cannot be recognized and can answer differently
  each time. Each member is read once, checked, and copied to a new object that takes their place while `inject.js` starts.
  If the global itself is locked, `MAIN` scripts are not started.
- Functions tied to a window, such as `setTimeout`, are neither compared nor swapped: the iframe's stop working once
  it is removed. For the same reason, do not create event targets with a saved `EventTarget` constructor: it may be
  the iframe's. Do not pass them anything the page must not have.
- `globalThis` is pointed back at the page's window, as the sandbox takes its built-ins from it. The other properties of
  `window` are not checked: other extensions lock properties such as `navigator` or `opener`, and refusing to start would
  stop every script on the page. The sandbox copies them, setters included, so `createProxyContext` must write what the
  script manager provides (GM APIs, `close`, `focus`, `console`) into the descriptors before it creates the sandbox, never
  by assignment afterwards.
- `@unwrap` scripts, which get no GM APIs, and all of Firefox keep a direct `MAIN` registration. A `<script>` inserted from
  Firefox's `USER_SCRIPT` world is subject to the page CSP.

`scripting.js` reads the keys asynchronously, so `@early-start` scripts run before the bridge is up. The one thing they
need from it by then is `GM_info.isIncognito`: they ask through a cancelable event that `scripting.js` cancels in
incognito windows, once per world ([`incognito_query.ts`](../../packages/message/incognito_query.ts)). Nothing else may
travel this way, as the event name is public. Browsers run registered scripts in registration order, so `scripting.js`
has to be registered first; if it is not, the value is corrected when `pageLoad` arrives.

### Writing code that runs in `inject.js`

`inject.js` runs before the page's own scripts, but the page can replace built-ins afterwards. It is therefore wrapped
with the names in [`clean_intrinsics.ts`](../../src/app/service/content/clean_intrinsics.ts): frozen copies of
`Object`, `Map`, `Set`, `WeakMap`, `Reflect` and `JSON`, and the original constructors such as `Promise`, whose static
and prototype methods the page can still replace. Globals that a page does not have but bundled code would use if
present, such as `cloneInto`, are shadowed with `undefined` (`absentGlobalNames`); add any new one there. Every other
global is the page's. Where a value is a GM function, a script function or context, script information, a connection
or conversation, an object holding one, or a bridge key:

- Call and bind with `Native.apply` / `Native.bind` from `global.ts`, not `fn.call`, `fn.apply` or `fn.bind`.
- Iterate arrays by index, not with `for...of`, spread, array destructuring or array methods. The methods of
  the copies are safe, but iterating a `Map` or `Set` with `for...of`, or constructing one from an array, is not; use
  `forEach`, and add the items one by one.
- Give objects that hold them a `null` prototype, and write out optional keys, so that no read or write reaches
  `Object.prototype`. The browser reads option objects the same way: `new CustomEvent(type, { detail })` looks up
  `bubbles` on `Object.prototype`, whose getter receives the object and can rewrite the message. Assigning a property to a
  function (`GM_cookie.set = …`) triggers setters there, too; use `Object.defineProperty`.
- Treat an outgoing GM request the same way, or the page can turn it into another request. Read options a script passed
  through `optionsView`, and use the `EventEmitter` in [`event_emitter.ts`](../../packages/message/event_emitter.ts), as
  libraries such as `eventemitter3` call listeners through `Function.prototype.call`.
- Do not trust what a replaceable method returns either: a forged result of `split` can choose where a GM function is
  mounted, and one of `toUpperCase` can change the request method. Use the saved versions in
  [`native_methods.ts`](../../src/app/service/content/native_methods.ts), including `promiseThen` for `.then`.
- Resolving a Promise with an object looks up `then` on it. Pass the object through `notThenable`
  ([`not_thenable.ts`](../../packages/message/not_thenable.ts)) first, and keep what it holds in `#private` fields.
  `CustomEventMessage` keeps its channel names there as well, so a leaked channel does not give away the key.
- Do not run scripts, or touch the DOM, while a bridge event is being handled. The browser exposes the current event as
  `window.event` to every world, and its name is the key. `CustomEventMessage` handles messages inside `runInBlankEvent`
  ([`common.ts`](../../packages/message/common.ts)), which keeps the call synchronous; do the same for any new listener.
- Register, dispatch and read bridge events only through [`common.ts`](../../packages/message/common.ts), not
  `performance.addEventListener` or `event.detail`. It uses the implementations saved from the prototypes.
- Save any other built-in you need at module load.
- Check addresses where they are used, not where they are made. The background fetches with the extension's host
  permissions and the user's cookies, so it reads content a page context handed over only through `fetchBlobUrl`
  ([`blob_url.ts`](../../src/pkg/utils/blob_url.ts)), which accepts nothing but `blob:`.

`e2e/page-isolation.spec.ts` covers these boundaries in a real browser.

### Limits

- Data that a `MAIN` script handles passes through built-ins the page can replace. GM functions and keys are not
  exposed that way, but the data itself is not guaranteed to be confidential from the page.
- In Firefox, a same-origin window can still change the built-ins of a new document before `inject.js` runs, and take the GM
  functions of `MAIN` scripts in that document. It cannot act as a script that was not delivered to that document.
- The page can read the arguments, and in Chromium also the `this`, of a script's own non-strict functions while they are
  on the stack. If the script calls a function with its sandbox window, as in `window.init()`, `(function () {}).call(this)`
  or `(function (root) {})(this)`, a built-in the page replaced can take that window and its GM functions. It can also
  take such a function (`fn.caller`, `CallSite.getFunction`) and call it with other arguments. Violentmonkey has the
  same limit for `window.init()`. `'use strict'` in the function, or `@inject-into content`, avoids it. Do not
  restrict who may read `window.GM_xxx` to close this gap: `eval`ed code and development servers such as
  vite-plugin-monkey, whose page modules use the `window` the script handed over, look the same as the page.
- Whatever a script itself hands to the page is not protected.

Scripts that need isolation from the page should use `@inject-into content`.
