# ScriptCat Architecture & Internals

> **Audience.** Contributors who work on **ScriptCat itself** — the browser extension — not script authors.
> If you want to *write* userscripts, read [docs.scriptcat.org](https://docs.scriptcat.org/) instead.
>
> **Scope.** This document is the deep-dive companion to [`AGENTS.md`](../AGENTS.md) (terse contributor
> guide + conventions) and [`CONTRIBUTING.md`](../CONTRIBUTING.md) (setup + PR workflow). It explains *how the
> pieces fit together and why*: the multi-process model, message passing, the service/data layers, the GM API
> system, script execution, and the build pipeline. File references use repo-relative paths and are clickable.

---

## Table of Contents

- [The Big Picture](#the-big-picture)
- [The Five Contexts (Process Model)](#the-five-contexts-process-model)
- [Message Passing](#message-passing)
- [Script Install Links](#script-install-links)
- [Service layer](./references/architecture-services.md)
- [Script updates & batch update](./references/architecture-script-updates.md)
- [Data layer (backend taxonomy: Repo\<T\> / DAO\<T\> / OPFSRepo)](./references/architecture-data.md)
- [GM API system](./references/architecture-gm-api.md)
- [Script execution](./references/architecture-execution.md)
- [Build pipeline & manifest](./references/architecture-build.md)
- [Agent subsystem](./references/architecture-agent.md)
- [Extending ScriptCat — Recipes](#extending-scriptcat--recipes)
- [Testing the Internals](#testing-the-internals)

---

## The Big Picture

ScriptCat is a **Manifest V3** browser extension that runs Tampermonkey-compatible userscripts, plus its own
**background** and **scheduled** script types that have no Tampermonkey equivalent. MV3 fragments an extension
into several sandboxed JavaScript realms that cannot share memory; ScriptCat therefore runs as a small
**distributed system** of cooperating contexts that talk over message channels.

Three ideas explain almost everything in the codebase:

- **Contexts are processes.** Each entry point (`service_worker`, `content`, `inject`, `offscreen`, `sandbox`)
  is an isolated realm. They never share objects — only serializable messages.
- **One message layer, several transports.** [`packages/message`](../packages/message) abstracts
  `chrome.runtime`, `postMessage`, and DOM `CustomEvent` behind a single RPC + pub/sub API, so services are
  written against interfaces (`Server`/`Group`/`Client`/`IMessageQueue`), not raw browser APIs.
- **Domain logic lives in services, wired explicitly.** Shared collaborators (a `Group`, `IMessageQueue`,
  another service, a DAO owned elsewhere) typically come in through the constructor; message handlers and
  subscriptions are registered through an explicit lifecycle method — commonly `init()`, though content and
  Agent code have their own equivalents. Dependency sets and lifecycle shapes vary per service; the
  [service layer](./references/architecture-services.md) documents the variance. This explicit wiring is what
  makes the system testable with the mock message bus.

```
                                ┌───────────────────────────────────────────────┐
                                │              SERVICE WORKER                     │
                                │  central hub: script CRUD, chrome.* APIs,       │
                                │  permission checks, resource cache, routing     │
                                │  Server("serviceWorker") + MessageQueue         │
                                └───────┬───────────────────────────────┬─────────┘
                ExtensionMessage        │                               │   ServiceWorkerMessageSend (Chrome)
                (chrome.runtime)        │                               │   / EventPageOffscreenManager (Firefox)
                                        ▼                               ▼
                          ┌──────────────────────┐         ┌──────────────────────────┐
                          │     SCRIPTING.JS      │         │     OFFSCREEN DOCUMENT    │
                          │  relay SW ↔ content   │         │  DOM-capable background   │
                          │  Server("scripting")  │         │  Server("offscreen")      │
                          └──────────┬───────────┘         └─────────────┬────────────┘
                       CustomEventMessage                        WindowMessage
                       (DOM CustomEvent)                         (window.postMessage)
                                     ▼                                   ▼
                          ┌──────────────────────┐         ┌──────────────────────────┐
                          │     CONTENT SCRIPT    │         │       SANDBOX (iframe)    │
                          │  GM API for page      │         │  with(){} script eval,    │
                          │  scripts, scheduling  │         │  cron scheduling          │
                          │  USER_SCRIPT world    │         │  Server("sandbox")        │
                          └──────────┬───────────┘         └──────────────────────────┘
                       SyncChannel + RemotePeer
                       (DOM CustomEvent, synchronous)
                                     ▼
                          ┌──────────────────────┐
                          │     INJECT SCRIPT     │
                          │  page realm (MAIN),   │
                          │  runs page scripts    │
                          └──────────────────────┘

         MessageQueue (pub/sub) broadcasts state changes among the contexts that instantiate it — currently
         Service Worker, Offscreen, and UI pages (see architecture-services.md for the exact list); content,
         inject, and sandbox don't hold a MessageQueue instance.
```

---

## The Five Contexts (Process Model)

Each context is a separate bundle (see [Build pipeline & manifest](./references/architecture-build.md)) with its own entry file in `src/`.

| Context | Entry | Realm / capabilities | Bootstraps |
|---|---|---|---|
| **Service Worker** | [`src/service_worker.ts`](../src/service_worker.ts) | No DOM. Owns `chrome.*` privileged APIs, storage, permissions, routing. | `ExtensionMessage()` → `Server("serviceWorker")` + `MessageQueue` → `ServiceWorkerManager` |
| **Content** | [`src/content.ts`](../src/content.ts) | `USER_SCRIPT` world. Holds the GM API for all page scripts, starts `inject.js`, and runs `@inject-into content` userscripts. | `CustomEventMessage` to scripting, one per world, with `Server("content")` → `ScriptExecutor` and `Server("inject")` → `PageHost` |
| **Inject** | [`src/inject.ts`](../src/inject.ts) | Page (`MAIN`) world. A thin layer that builds the sandbox, runs page userscripts, and forwards their GM calls to content. | `SyncChannel` + `RemotePeer` to content → `PageRuntime` |
| **Offscreen** | [`src/offscreen.ts`](../src/offscreen.ts) | DOM-capable background page (Blobs, clipboard, DOM scraping, local storage). | `ServiceWorkerClientMessage()` + `WindowMessage(window, sandbox)` → `OffscreenManager` |
| **Sandbox** | [`src/sandbox.ts`](../src/sandbox.ts) | `sandbox`ed iframe inside offscreen. Evaluates background/scheduled scripts; runs cron. | `WindowMessage(window, parent)` + `Server("sandbox")` → `SandboxManager` |

There is also a sixth bundle, [`src/scripting.ts`](../src/scripting.ts), registered with
`chrome.scripting.registerContentScripts`. It is the page-side bundle that talks to the SW over `chrome.runtime`:
content reaches the SW through it, and inject only talks to content (see [Script execution](./references/architecture-execution.md)).

### Service-worker bootstrap

[`src/service_worker.ts`](../src/service_worker.ts) is the canonical example of how a context wires itself up:

```ts
const message = new ExtensionMessage();            // chrome.runtime transport
const swMessage = new ServiceWorkerMessageSend();  // postMessage transport to/from the offscreen document
const messageQueue = new MessageQueue();           // pub/sub broadcast bus

if (typeof chrome.offscreen?.createDocument === "function") {
  // Chrome: a real offscreen document
  const offscreen = new ServiceWorkerMessageSend(setupOffscreenDocument); // sends wait until the document exists
  const server = new Server("serviceWorker", [message, swMessage]);
  new ServiceWorkerManager(server, messageQueue, offscreen).initManager();
  void offscreen.init().then(() => messageQueue.emit("offscreenDocumentReady", {})); // resyncs keep-alive; error logging omitted
} else {
  // Firefox MV3: the event page IS the DOM environment, so offscreen → SW stays in-process
  const offscreenToSw = new InProcessMessage();
  const server = new Server("serviceWorker", [message, swMessage, offscreenToSw]);
  const offscreen = new EventPageOffscreenManager(offscreenToSw, messageQueue);
  new ServiceWorkerManager(server, messageQueue, offscreen).initManager();
}
```

### Chrome vs Firefox: the offscreen split

This is the most important platform divergence to understand. MV3 service workers have **no DOM**, but
ScriptCat needs DOM for things like `DOMParser`, Blobs, and clipboard. Chrome solves this with the
**Offscreen API** (a hidden document). Firefox MV3 has no offscreen API, so its background **event page**
already has DOM and plays the offscreen role directly.

- **Chrome:** SW → Offscreen uses [`ServiceWorkerMessageSend`](../packages/message/window_message.ts) (it
  finds the offscreen client via `clients.matchAll()` and `postMessage`s it), and messages sent before the document
  has loaded wait for it. Offscreen → SW uses `ServiceWorkerClientMessage`, also over `postMessage`, which supports structured
  clone (Blobs).
- **Firefox:** [`EventPageOffscreenManager`](../src/app/service/offscreen/event_page_manager.ts) substitutes
  for the offscreen document; its sandbox iframe is a `sandbox` manifest page, which Firefox 154+ loads as a
  cross-origin frame (`contentDocument` is `null`, `contentWindow.location` is unreadable). Only the sandbox
  itself knows when it's actually ready, so the parent never polls or pings it: `SandboxManager`
  ([`src/app/service/sandbox/index.ts`](../src/app/service/sandbox/index.ts)) proactively posts a
  `preparationSandbox` message once its own `Server` is wired up (same mechanism on both platforms), and
  [`BackgroundEnvManagerBase.preparationSandbox`](../src/app/service/offscreen/base.ts) immediately tells the
  service worker `preparationOffscreen({ verified: true })` — no round trip, no waiting. The service worker
  replays enabled background/scheduled scripts and the current language only for this verified signal, once.
  Separately and non-blockingly, the
  sandbox reuses its own in-flight `getExtensionEnv` request to self-check that the channel is genuinely
  bidirectional, and reports the outcome via `reportSandboxChannelHealth`, which the parent logs (visible in
  the parent's own console/log, since the sandbox iframe's console is far less discoverable). If the sandbox
  never announces readiness at all (iframe failed to load, script error), a fallback timer in
  `BackgroundEnvManagerBase` still tells the service worker `preparationOffscreen({ verified: false })` after
  `SANDBOX_READY_FALLBACK_MS`, logging a clear error instead of hanging forever. That unverified notification
  does not send initialization through an unavailable channel; if the real handshake arrives later, the
  verified state replay still occurs exactly once.

Firefox packages use `incognito: "spanning"`, so normal and private page scripts share one event page but retain
their own `sender.tab.incognito` value for global-switch checks, `@run-in`, and `GM_info.isIncognito`. Background
and scheduled scripts have no originating tab and run once in the shared event-page sandbox; tab-scoped
`normal-tabs` / `incognito-tabs` values therefore do not create or imply separate background instances.

Firefox packages always list `webRequestBlocking` in `optional_permissions` for the experimental event-page
keep-alive loop. On Firefox with `scheduler.postTask`, users can enable that loop from the install prompt or
runtime settings when they use Background Scripts or Scheduled Scripts. The loop starts only while
`keep_ext_background_alive` is enabled and the optional permission is granted; permission add/remove events
start or stop probing at runtime.

Services never see this difference: they receive an `IOffscreenSend` and call `.init()`.

---

## Message Passing

Choose the interaction first using the [message package guide](../packages/message/README.md).
Use RPC for a single answer, a connection for a stream or repeated exchange, and a broadcast to
announce a state change.

### Transports

| Class | File | Connects | Underlying API |
|---|---|---|---|
| `ExtensionMessage` | [`extension_message.ts`](../packages/message/extension_message.ts) | SW ↔ Scripting / UI pages | `chrome.runtime.sendMessage` / `onConnect`; messages from user scripts are not listened to |
| `CustomEventMessage` | [`custom_event_message.ts`](../packages/message/custom_event_message.ts) | Scripting ↔ Content | DOM `CustomEvent` on `performance`, on a channel named by a secret key ([page isolation](./references/architecture-execution.md#page-isolation)) |
| `SyncChannel` + `RemotePeer` | [`sync_channel.ts`](../packages/message/sync_channel.ts), [`remote_peer.ts`](../packages/message/remote_peer.ts) | Content ↔ Inject | The same kind of event with its own key; calls return synchronously, and functions, Promises and nodes can be passed |
| `WindowMessage` | [`window_message.ts`](../packages/message/window_message.ts) | Offscreen ↔ Sandbox | `window.postMessage` |
| `ServiceWorkerMessageSend` | [`window_message.ts`](../packages/message/window_message.ts) | SW → Offscreen (Chrome) | `clients.matchAll()` + `postMessage` |
| `ServiceWorkerClientMessage` | [`window_message.ts`](../packages/message/window_message.ts) | Offscreen → SW (Chrome) | `ServiceWorker.postMessage` |
| `MessageQueue` | [`message_queue.ts`](../packages/message/message_queue.ts) | Broadcast among the contexts that instantiate it — SW, Offscreen, UI pages | `chrome.runtime.sendMessage` + local `EventEmitter3` |
| `MockMessage` | [`mock_message.ts`](../packages/message/mock_message.ts) | Tests | in-memory `EventEmitter3` |

The point-to-point interfaces live in [`types.ts`](../packages/message/types.ts).
The broadcast bus has its own [`IMessageQueue`](../packages/message/message_queue.ts) interface.

### Style 1 — Request/Reply RPC (`Server` / `Group` / `Client`)

A request/reply call is identified by an **action string** like `"script/install"`.

- [`Server`](../packages/message/server.ts) listens on a transport and routes by **action prefix**. The SW
  creates `new Server("serviceWorker", message)`, so it only handles actions beginning with `serviceWorker/`.
- [`Group`](../packages/message/server.ts) namespaces handlers. `server.group("script")` returns a group whose
  `.on("install", fn)` registers the full action `script/install`. Groups can nest and carry **middleware**
  (`group.use(fn)`), which is how `RuntimeService` delays handling until initialization finishes.
- [`Client`](../packages/message/client.ts) is the caller side. It sends an action + params and awaits the
  reply.

Replies are wrapped in a uniform envelope: `{ code: 0, data }` on success or `{ code: -1, message }` on error,
so the calling side can reject the promise on failure.

```ts
// SW side — register
class ValueService {
  init(/* … */) {
    this.group.on("getScriptValue", this.getScriptValue.bind(this));
    this.group.on("setScriptValues", this.setScriptValues.bind(this));
  }
}
// Caller side — invoke
const value = await client.do("value/getScriptValue", { uuid });
```

### Style 2 — Pub/Sub broadcast (`MessageQueue`)

[`MessageQueue`](../packages/message/message_queue.ts) is a fire-and-forget bus for **state changes** that any
context may care about. `publish(topic, data)` sends via `chrome.runtime.sendMessage` and emits locally.
It can run with [no remote listener](../packages/message/message_queue.test.ts). Its return tells the
publisher nothing about whether another context observed or applied the change. A view opened later
should read current state from the owner. If a notification arrives during that read, prevent an older
snapshot from overwriting the newer state.

`subscribe(topic, fn)` registers a listener and returns an unsubscribe function. `emit` is local to the
queue instance. `group(name)` namespaces topics and supports middleware.

This is how data stays consistent without shared memory. Deleting a script normally moves it to the trash and
`publish`es `trashScripts`; `deleteScripts` follows only when it is removed for good (purged, or the trash is
disabled). `ValueService` reacts to the latter by garbage-collecting orphaned values. It must also check the
trash, or a script waiting to be restored would lose values it shares through `@storageName`:

```ts
this.mq.subscribe<TDeleteScript[]>("deleteScripts", async (data) => {
  for (const { storageName } of data) {
    const matcher = (_: string, script: Script) => getStorageName(script) === storageName;
    const [alive, trashed] = await Promise.all([this.scriptDAO.find(matcher), this.trashScriptDAO.find(matcher)]);
    if (alive.length === 0 && trashed.length === 0) await this.valueDAO.delete(storageName);
  }
});
```

### Streaming and disconnects

For a [`MessageConnect`](../packages/message/types.ts) exchange, decide which side closes the connection and how
each side handles cancellation, disconnect and late messages. Losing the reply leaves the outcome unknown: if a
save disconnects after dispatch, check with the owner whether it committed before resending it. When a new
attempt replaces an old one, discard late progress from the old one.

### Testing the bus

[`MockMessage`](../packages/message/mock_message.ts) implements the full `Message` interface with an in-memory
`EventEmitter` and no browser APIs, so message-driven services can be unit-tested. Tests wire it up directly —
e.g. [`tests/utils.ts`](../tests/utils.ts) builds the SW/offscreen mock buses from it. The separate `chrome.*`
mock ([`@Packages/chrome-extension-mock`](../packages/chrome-extension-mock)) is what
[`tests/vitest.setup.ts`](../tests/vitest.setup.ts) registers globally.

---

## Script Install Links

A userscript link on a web page reaches the install page as `install.html?url=<script URL>`, usually through a
`declarativeNetRequest` redirect. The query string is part of the script URL and may carry an access token or a
version, so every step must pass it on unchanged; only the hash may be dropped.

- **Reading:** everything after `url=` is the raw script URL. Take the rest of the string; do not use
  `URLSearchParams.get("url")`, which decodes it and stops at `&`. For the same reason, do not encode the URL when
  building the link.
- **Redirecting:** `regexSubstitution` replaces only the matched part and keeps the rest, so each rule in
  [`script_install_url.ts`](../src/pkg/utils/script_install_url.ts) must match the whole URL and capture the query
  string. Otherwise `a.user.js?token=x` can become `a.user.jstoken=x`.

---

## Agent Subsystem

The Agent subsystem (`src/app/service/agent/`) is an AI-agent layer built **on top of** the five contexts
above — it is not a sixth execution context. `AgentService` is assembled inside `ServiceWorkerManager`, and UI
chat, scheduled tasks and userscript-driven conversations (`CAT.agent.*`) share one tool loop. Composition,
registries, retry/compaction, storage and delegation boundaries:
[`references/architecture-agent.md`](./references/architecture-agent.md).

---

## Extending ScriptCat — Recipes

Map a change onto the existing extension points instead of inventing new structure:

- **A new cross-context message (RPC).** Pick the owning service, add `this.group.on("myAction", handler)` in
  its `init()`, and call it from the other context with a `Client`. No new transport, no new wiring.
- **A new broadcast event.** `this.mq.publish("myTopic", payload)` where state changes; `this.mq.subscribe(...)`
  wherever it matters. Use this, not RPC, for "X changed" notifications.
- **A new persisted entity.** Pick a backend by matching an existing entity with the same
  data-size/query/lifecycle needs — `Repo<T>`, `DAO<T>`, or `OPFSRepo` — then copy that entity's ownership
  style too; they don't all get constructed in a manager
  ([data layer § Adding an entity](./references/architecture-data.md#adding-an-entity)).
- **A new service.** The kinds of service do **not** share one constructor shape; decide which one you are adding
  ([service layer § Adding a service](./references/architecture-services.md#adding-a-service)).
- **A new GM API.** Decorate the method with `@GMContext.API` on the content side, add a privileged/offscreen
  handler if needed, register the `@grant` (see [GM API system](./references/architecture-gm-api.md#adding-a-gm-api-sketch)).

Follow the engineering principles in [`AGENTS.md`](../AGENTS.md): fix root causes (no `as any` / swallowed
errors), prefer direct replacement over adapter sandwiches, and keep scope tight — three similar lines beat a
premature abstraction.

---

## Testing the Internals

- **Unit (Vitest + happy-dom).** Co-locate `*.test.ts` next to source. `chrome.*` is mocked via
  [`@Packages/chrome-extension-mock`](../packages/chrome-extension-mock) (`tests/vitest.setup.ts`). For the
  message layer, `MockMessage` and `IMessageQueue` are **not** interchangeable — see
  [architecture-services.md](./references/architecture-services.md) for which to reach for. Run one file:
  `pnpm exec vitest run --no-coverage path/to/file.test.ts`.
- **TDD.** See [AGENTS.md § Engineering Principles](../AGENTS.md#engineering-principles) for the write-failing-
  test-first principle and [develop-testing.md § When TDD doesn't apply](./references/develop-testing.md#when-tdd-doesnt-apply)
  for the narrow exceptions — this section only covers architecture-specific test mechanics, not the policy
  itself.
- **E2E (Playwright).** `e2e/*.spec.ts`, real Chromium; worker count and retries come from
  [`playwright.config.ts`](../playwright.config.ts). `pnpm run test:e2e` (first run:
  `pnpm run test:e2e:install`).
- **Before a PR:** lint + the relevant suite — owned by [references/develop-testing.md](./references/develop-testing.md) → *Testing*.

The DI + interface design is what makes this tractable: a test builds a service with a real `MessageQueue` (or
a narrow fake) and an in-memory DAO, then exercises its handlers directly, with no browser.
