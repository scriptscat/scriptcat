# Data layer (backend taxonomy)

## The Data Layer

Persistence in `src/app/repo/` is **not one generic base class** — it's a small taxonomy of backends, each
suited to a different shape of data. Pick by matching an existing entity with the same size/query/lifecycle
needs (see [Adding an entity](#adding-an-entity) below), not by defaulting to `Repo<T>` for everything:

| Backend | Backs | Use for | Base file |
| --- | --- | --- | --- |
| `Repo<T>` | `chrome.storage.local` | Small config/metadata objects, optionally cached in memory | [`repo.ts`](../../src/app/repo/repo.ts) |
| `DAO<T>` | Dexie (IndexedDB) | Data needing indexed queries (`where`/pagination) | [`dao.ts`](../../src/app/repo/dao.ts) |
| `OPFSRepo` | Origin Private File System | Larger JSON blobs / files that don't fit a key-value store (Agent chat history, skills) | [`opfs_repo.ts`](../../src/app/repo/opfs_repo.ts) |
| Custom repository | Purpose-built | Only when none of the above fit (e.g. `TrashScriptDAO`, `ValueDAO`) | e.g. [`trash_script.ts`](../../src/app/repo/trash_script.ts) |

### `Repo<T>`

```ts
export abstract class Repo<T> {
  useCache = false;
  constructor(protected prefix: string) {
    if (!prefix.endsWith(":")) this.prefix += ":";   // every key is "<prefix>:<key>"
  }
  enableCache() { /* ... */ }                        // whole type loaded once, served from memory
  protected joinKey(key: string) { return this.prefix + key; }
  protected _save(key, val): Promise<T> { /* cache or storage */ }
  get(key): Promise<T | undefined>;
  gets(keys): Promise<(T | undefined)[]>;
  getRecord(keys): Promise<Partial<Record<string, T>>>;
  find(filter?): Promise<T[]>;  findOne(filter?): Promise<T | undefined>;  all(): Promise<T[]>;
  update(key, val): Promise<T | false>;  updates(keys, val);
  delete(key): Promise<void>;  deletes(keys): Promise<void>;
}
```

Design notes:

- **Key scheme:** entities are stored under `"<prefix>:<key>"` so a single `chrome.storage.local` namespace
  holds every entity type without collisions. `find`/`all` return everything under the prefix.
- **Cache:** pick by size and access frequency; caches are process-local and shared by all instances of a type.
  - `enableCache()` keeps the whole type in memory. Use it for small, constantly read types (script metadata,
    permissions, compiled match data). The first read loads every type registered so far with a single key scan.
  - GM values are read and rewritten constantly, but a single record can be megabytes. `ValueDAO` keeps only the most
    recently used records; see [GM value storage](#gm-value-storage).
  - No cache for script code and `@require`/`@resource` content. They are read when registering or installing a
    script, and `RuntimeService` keeps its own copy for scripts that matched a page.
- **`Resource.base64` may be empty.** It is dropped when `content` encodes back to exactly the downloaded bytes; binary
  files and non-UTF-8 text keep it. Readers must fall back to `content`. Records are shared by URL, so whether
  `base64` is kept must not depend on a script declaring the URL as `@require` or `@resource`; for the same reason, take
  the type shown for a script from its metadata, not from `Resource.type`.
- **`find`/`all` cost:** on a type without `enableCache()` each call lists every key in `chrome.storage.local` and
  reads the whole type, so keep them off hot paths; use `get`/`gets` with known keys. Never call
  `chrome.storage.local.get()` without keys: it loads all code, resources and values into memory. Browsers without
  `getKeys` (Chrome < 130, Firefox < 143) do that as a fallback and drop what they don't need.
- A subclass that overrides `joinKey` can hash keys (e.g. resources keyed by URL via a UUID-v5 namespace).
- **Uncached read-modify-write is asynchronous.** Serialize writers that share a field, as `ResourceService` does
  for `Resource.link`. Do slow work such as hashing before taking the lock, then read the record again inside it and
  merge into that: a record read before the lock may already be outdated, and saving it whole undoes the newer write.
- **Storage errors reject.** `chrome.runtime.lastError` becomes a rejected promise; a failed cache load is retried on
  the next read.

### Repository inventory

Names ending in `DAO` don't all share one base class — check which backend before copying a pattern.

**`Repo<T>` (`chrome.storage.local`)**

| Repo | File | Entity | Notes |
|---|---|---|---|
| `ScriptDAO` | [`scripts.ts`](../../src/app/repo/scripts.ts) | `Script` (metadata) | Cached; companion `ScriptCodeDAO` stores source separately and is not cached; dedup via `searchExistingScript` |
| `ResourceDAO` | [`resource.ts`](../../src/app/repo/resource.ts) | `Resource` (`@require`/`@resource`) | Not cached; overrides `joinKey` to hash URLs; `CompiledResourceDAO` caches compiled deps with a version namespace |
| `PermissionDAO` | [`permission.ts`](../../src/app/repo/permission.ts) | `Permission` | Composite key `<uuid>:<permission>:<value>` |
| `SubscribeDAO` | [`subscribe.ts`](../../src/app/repo/subscribe.ts) | `Subscribe` | Keyed by feed URL |
| `FaviconDAO`, `LocalStorageDAO`, `ExportDAO`, `TempStorageDAO` | `src/app/repo/*.ts` | misc | Same `Repo<T>` pattern |
| `AgentModelRepo` | [`agent_model.ts`](../../src/app/repo/agent_model.ts) | `AgentModelConfig` | Agent model configs — small, no indexed query need |
| `AgentTaskRepo` | [`agent_task.ts`](../../src/app/repo/agent_task.ts) | `AgentTask` | Scheduled agent task definitions |
| `MCPServerRepo` | [`mcp_server_repo.ts`](../../src/app/repo/mcp_server_repo.ts) | `MCPServerConfig` | MCP server configs |
| `ExternalAccessOperationDAO` | [`external_access.ts`](../../src/app/repo/external_access.ts) | `ExternalAccessOperation` | Pending/decided external-access operations |
| `NetworkRuleStateDAO` | [`network_rule.ts`](../../src/app/repo/network_rule.ts) | `NetworkRuleState` | Network rule list state |

**`DAO<T>` (Dexie/IndexedDB)**

| DAO | File | Entity | Notes |
|---|---|---|---|
| `LoggerDAO` | [`logger.ts`](../../src/app/repo/logger.ts) | `Logger` | Logs need indexed queries (`where`/pagination) that `Repo<T>`'s prefix scan doesn't give you |

**`OPFSRepo` (Origin Private File System)**

| Repo | File | Entity | Notes |
|---|---|---|---|
| `AgentChatRepo` | [`agent_chat.ts`](../../src/app/repo/agent_chat.ts) | conversation metadata + messages | Can grow large and holds attachments; stored under `agents/conversations/` |
| `AgentTaskRunRepo` | [`agent_task.ts`](../../src/app/repo/agent_task.ts) | task run history | Companion to `AgentTaskRepo` for run records |
| `SkillRepo` | [`skill_repo.ts`](../../src/app/repo/skill_repo.ts) | skill `.md`/script bundles | Stored under `agents/skills/` |

**Custom repository (neither of the above fits)**

| Repo | File | Notes |
|---|---|---|
| `TrashScriptDAO` | [`trash_script.ts`](../../src/app/repo/trash_script.ts) | Purpose-built for the trash/restore flow; doesn't extend `Repo<T>` or `DAO<T>` |
| `ValueDAO` | [`value.ts`](../../src/app/repo/value.ts) | GM values, keyed by storage name (per-script or shared `@storageName`); sharded, see below |
| `PendingUpdateCodeDAO` | [`pending_update_code.ts`](../../src/app/repo/pending_update_code.ts) | One OPFS file per script holding the downloaded-but-not-installed new version, reused across update checks; see [script updates](./architecture-script-updates.md) |

Current exact set: `git grep -nE 'class [A-Za-z0-9_]*(DAO|Repo)' -- src/app/repo`.

### GM value storage

`chrome.storage` rewrites a whole record on every `set`, so one record per script makes `GM_setValue` cost grow with
everything the script has stored. `ValueDAO` therefore splits large stores:

- **Layout.** Small stores stay in one record, `value:<storageName>`. Larger ones keep only a header there (metadata,
  shard count, total weight and key count) and put the values in `valueShard:<shards>[.<generation>]:<index>:<storageName>`,
  chosen by a hash of the key. The hash and key format are persisted: never change them without a migration.
- **Generation.** Leaving a sharded layout advances a generation number (cycling through 0–3; 0 is not written), also kept
  when the store merges back into one record. The two Service Workers have no common lock, so one may re-shard back to a
  shard count while the other is deleting that count's old shards; the generation keeps their keys apart.
- **Shard count** is a power of two up to 64, derived from the store's *weight* (key and value length plus a constant per
  key, because many tiny keys are slow to write even when they are few bytes). It grows as data grows and shrinks only
  when a quarter or less of the shards are needed, so edits near a boundary do not keep re-sharding.
- **Key order.** Values are read back shard by shard, so `GM_listValues` on a sharded store follows neither insertion nor
  alphabetical order, and the order changes when the store is re-sharded.
- **Atomicity.** A write, including a re-shard, is one `storage.local.set`, which is atomic in Chromium and Firefox. Old
  shards are removed afterwards; if that is interrupted they are ignored until the store is deleted or re-sharded.
- **Group commit.** Writes are queued per storage name. When that queue is empty `ValueService` starts at once, with
  no debounce. A batch accepts requests until the current record has been read; later ones are merged into the next
  batch. Each request still settles after its data is stored and sends its own value-change notification, in order. If
  a batch fails to store, every request in it fails. Tasks that must not overtake writes go through the same queue.
- **UserConfig defaults** are stored as ordinary values when a script is installed or updated, for keys that have no
  stored value yet. Later writes and deletes treat them like any other value, so a changed default does not reach users
  who already have one stored. Reads still fill in missing defaults, for scripts installed before this and for deleted
  keys, but never store them.
- **Delivery to pages.** `GM_getValue` is synchronous, so `pageLoad` sends all values up front, but only to scripts
  whose grants let them read or watch values (`canReadValues`). An `@early-start` script runs before `pageLoad`, so its
  values are compiled into its registered code and `RuntimeService` updates the registration after each write, for every
  such script sharing the storage name. Chrome redistributes all registered code on each update, so writes that arrive
  while an update is running share the next one. There is no debounce: pages opened before the update lands start with
  old values. The update replaces only the code, keeping blacklist rules added at registration.
- **Two Service Workers.** Regular and incognito windows each run one against the same storage. Writing with a cached,
  outdated layout would point the header at deleted shards and lose the rest of the data, so `ValueDAO.open`
  checks the stored layout before a write and old shards are removed after a delay. A missing or unsharded record is
  re-read instead, because writing it replaces everything. Re-reading replaces the cached values that
  `IncognitoValueSync` compares against, so `open` reports the old and new values through `onRefreshed`. This narrows
  the race but is not a lock: when the layout is unchanged, the write starts from cached shards, so it can restore
  old values of other keys in the same shard; a write that stalls between that check and its `set` can still overwrite
  the other worker's changes, and if it stalls past the cleanup delay it can leave the header pointing at removed
  shards.

### Adding an entity

Don't default to `Repo<T>`. Decide by the same questions the existing choices above answer:

- **Data size and shape** — small config object → `Repo<T>`; larger blob/file-like data → `OPFSRepo`.
- **Query pattern** — need indexed `where`/pagination queries → `DAO<T>` (Dexie); simple get/set/prefix-scan →
  `Repo<T>`.
- **Lifecycle** — matches an existing entity's access pattern closely → copy that entity's backend, not a
  generic template.

Only once you've picked `Repo<T>` (the common case for small config-shaped entities) does this shape apply:

```ts
export interface MyEntity { id: string; data: Record<string, unknown>; createtime: number; }

export class MyEntityDAO extends Repo<MyEntity> {
  constructor() { super("myentity"); }            // → keys "myentity:<id>"
  save(e: MyEntity) { return this._save(e.id, e); }
  findById(id: string) { return this.get(id); }
}
```

For `DAO<T>` or `OPFSRepo`, follow the nearest existing entity of that backend instead (e.g. `LoggerDAO` for
Dexie, `AgentChatRepo`/`SkillRepo` for OPFS) — their construction and access patterns differ from `Repo<T>`.

**Then pick an owner — "construct in the manager, expose via `group.on`" is one option, not the rule.** Route
through a context composition root only when the entity is genuinely owned by it *and* has to be reachable over
RPC — that's why `scriptDAO` is built in `ServiceWorkerManager`
([`index.ts`](../../src/app/service/service_worker/index.ts)). Agent entities mostly aren't:
`AgentModelService` falls back to `new AgentModelRepo()` internally when no repo is injected
([`model_service.ts`](../../src/app/service/agent/service_worker/model_service.ts)), and `AgentChatRepo` is a
module-level singleton (`export const agentChatRepo` in [`agent_chat.ts`](../../src/app/repo/agent_chat.ts))
imported directly. Copy the ownership style of the nearest entity on the *same backend in the same subsystem*.
