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
  "with(arguments[0]||this.$){",   // this.$ = one-shot Proxy (sandbox) / arguments[0] = {GM, GM_info} (@grant none)
  preCode,                          // @require dependencies, concatenated
  "return(async function(){",       // async → user code may use top-level await
  code,                             // the user's script body
  "}).call(this);}",
].join("\n");
// then wrapped in try/catch. Page scripts are registered as source (window[flag] = function(){…});
// background and scheduled scripts are compiled with `new Function(code)`
```

Key points:

- **Sandboxed** (any grant, or no `@grant` line): `arguments[0]` is `undefined`, so bare identifiers resolve against
  `this.$`, a `Proxy` over the GM context. The script sees `unsafeWindow`, the granted `GM_*` functions and a
  controlled view of globals — not the raw page scope.
- **`@grant none`**: `arguments[0]` holds only `GM` and `GM_info`; every other identifier falls through to the real
  page globals.
- Context and script name are passed as **unnamed `arguments`** (`arguments[0]`, `arguments[1]`) so user code
  can't shadow them by declaring variables of the same name.
- `.call(this)` preserves `this` because `chrome.userScripts` invokes the function free-standing (an arrow
  function would capture the wrong `this`).

### Path A — Page scripts → `chrome.userScripts`

Normal userscripts run in the page. The SW builds a `RegisteredUserScript` from the script's `@match`/`@include`
patterns and registers its compiled code with `chrome.userScripts.register`, in the `MAIN` or `USER_SCRIPT` world as
required. Alongside it, `scripting.js` is registered as an extension content script and `inject.js` / `content.js` as
user scripts in the `MAIN` / `USER_SCRIPT` worlds. At document time the content/inject pair
([`script_runtime.ts`](../../src/app/service/content/script_runtime.ts),
[`exec_script.ts`](../../src/app/service/content/exec_script.ts)) evaluates the compiled function with the GM
context, and its GM calls reach the SW through `scripting`.

### Path B — Background scripts → Offscreen → Sandbox

`@background` scripts have no page. The SW asks the Offscreen document to host them, and the Offscreen forwards
evaluation into the **Sandbox iframe** ([`src/app/service/sandbox/runtime.ts`](../../src/app/service/sandbox/runtime.ts)).
The sandbox wraps execution in `BgExecScriptWarp`, which supplies managed `setTimeout`/`setInterval` and
`CATRetryError` semantics so long-lived scripts can be cleanly torn down and retried.

### Path C — Scheduled scripts → cron in Sandbox

`@crontab` scripts are background scripts triggered by a schedule. The sandbox parses the cron expression with
the `cron` library and keeps a `Map<uuid, CronJob[]>`; each fire runs the same `BgExecScriptWarp` path as
background scripts, with a retry list for transient failures.
