# Chapters — Backend Reference

A full technical reference for the backend: what was built, how it
works, every piece of technology involved, and how to maintain it. This
is the deep-dive companion to the other files in `docs/agents/`:

- `brief.md` — what Chapters is and why, one page.
- `STATE.md` — where the project is *right now*, resume anchor.
- `implementation.md` — the operating prompt agents follow while
  building (stack decisions, structure rules, performance budgets).
- `handling-protocols.md` / `github-workflow.md` — how work gets done
  (testing discipline, branch/PR/promotion cycle).
- **This file** — how the backend actually works, end to end, for
  whoever (human or agent) needs to maintain, extend, or debug it.

The design specs (`docs/superpowers/specs/`) are the source of truth for
*intent*; this file documents the *implementation* as it exists in the
code today, including places where reality is more nuanced than the
spec's one-line description.

---

## 1. Architecture at a glance

One deployment = one Node.js process = one organization. Two listeners:

- **Main HTTP API** (Fastify) — `PORT`, default `3000`. Everything
  except live collaboration.
- **Collaboration relay** (Hocuspocus/Yjs) — **no port of its own**. It rides
  the HTTP server above, taking the `upgrade` event on `/collab`. Started right
  after the HTTP server
  (`server/src/index.ts`).

```
                 ┌─────────────────────────────────────┐
                 │            one Node process          │
  HTTP :3000 ───▶│  Fastify API (REST + MCP)             │
                 │  Hocuspocus relay on /collab (Yjs CRDT) │
                 │  in-process queues/buses (§9)          │
                 └───────────────┬───────────────────────┘
                                 │
                 ┌───────────────┴───────────────┐
                 ▼                                ▼
        PostgreSQL (+pgvector)              OKF markdown files
        derived index only:                 on disk (DATA_DIR)
        accounts, shares, sessions,         canonical source of
        FTS/embedding index,                truth for note content
        security/audit logs,
        notifications, code index
```

**The database is a derived index, not the source of truth for notes.**
Every note is a plain OKF (Open Knowledge Format: markdown + YAML
frontmatter) file on disk at `DATA_DIR/vaults/<vaultId>/<type>/<name>.md`.
The `notes` table mirrors it (frontmatter, body, full-text/embedding
columns) so Postgres can be queried efficiently, but `readNote()` always
reads the file, and the whole table is rebuildable from the file tree if
it were ever lost. Repositories (codebase mapping) follow the same
principle in reverse: git itself is the source of truth, and
`repositoryFiles` is a fully disposable index — file rows are **hard**
deleted and recreated on every sync, no trash, because "git remains the
record of code history, not Chapters."

**Permissions are always resolved live**, never cached across a
request or a connection. `resolveAccess()` (vaults) and
`resolveRepositoryAccess()` (repositories) hit the database on every
single call — REST route, MCP tool call, and even *per inbound Yjs
message* on an open collaboration socket. This is a deliberate,
spec-mandated trade-off (cost of a query vs. the risk of stale
authorization) and it's why revoking a share kicks a live editing
session within one message round-trip instead of waiting for
reconnect. Answer caches (§5.11) do not change this: a cache is
consulted only after the call's live checks pass, and its keys carry the
account and a permission epoch that every share, team, token or account
change moves.

---

## 2. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript, strict mode, everywhere (server + eventual client) | best AI navigability — see `docs/superpowers/specs/2026-07-17-tech-stack-decision.md` |
| Runtime | Node.js ≥ 24, run via `tsx` (no separate build/compile step, dev and prod alike) | one execution path to reason about; `tsc --noEmit` is typecheck-only |
| HTTP API | Fastify 5 | plugin architecture matches the "one process, many subsystems registered as plugins" shape |
| Real-time collab | `@hocuspocus/server` 4 (Yjs CRDT relay) | off-the-shelf CRDT sync server with auth/document lifecycle hooks |
| Database | PostgreSQL 17 (`pgvector/pgvector:pg17` image) | one datastore for relational data, full-text search, and vector search |
| Vector search | pgvector extension, HNSW indexes, cosine distance (`<=>`) | avoids a separate vector database |
| Full-text search | native Postgres `tsvector`/GIN (generated columns) | no separate search engine (Elasticsearch etc.) for a single-instance app |
| ORM / migrations | Drizzle ORM + `drizzle-kit generate`, hand-edited SQL for vector/FTS/HNSW extras Drizzle can't express | typed queries, SQL-level control when needed |
| Embeddings | Transformers.js (`@huggingface/transformers`) running `Xenova/bge-small-en-v1.5` fully local via ONNX | notes/code never leave the instance; no external API dependency |
| Code parsing | `web-tree-sitter` (WASM) + per-language grammar packages (TS, JS, Python, Go, Rust, Java, C, C++, C#, Kotlin, Ruby, PHP) and source-built Swift | native `tree-sitter` bindings fail to compile against current Node's V8 headers (see §11); WASM sidesteps native compilation entirely |
| Graph analysis | `graphology` + `graphology-communities-louvain` | community detection (Louvain now, Leiden tracked as a future upgrade) |
| AI access | `@modelcontextprotocol/sdk`, Streamable HTTP transport | official SDK, stateless-per-request transport (no server-side session state to leak across connections) |
| Auth | `@node-rs/argon2` (passwords), `otpauth` (TOTP/MFA), Node `crypto` (session/reset tokens, SHA-256 hashed at rest) | |
| Repository credentials | AES-256-GCM (Node `crypto`), `CREDENTIALS_ENCRYPTION_KEY` env var | reversible (unlike hashed tokens) — a stored git credential must be usable again on the next pull |
| Git ingestion | `simple-git` | depth-1 fetch into a persistent bare mirror per repository (`DATA_DIR/git-mirrors`), reading only changed blobs (#684) |
| Local-path ingestion | `chokidar` | real-time filesystem watch |
| Email | `nodemailer`, optional (falls back to an in-memory capture array if `SMTP_HOST` unset) | notifications work in dev/test with zero mail infra |
| Validation | `zod` | MCP tool input schemas |
| Security headers | `@fastify/helmet` | on unconditionally |
| CORS | `@fastify/cors`, only registered if `CORS_ORIGIN` is set | same-origin-only is the correct default for a self-hosted, reverse-proxied app |
| Tooling | pnpm workspaces, Vitest, ESLint + `typescript-eslint` + Prettier, Docker/Docker Compose, GitHub Actions CI, Dependabot | |

---

## 3. Project structure

```
chapters/
├── Dockerfile, .dockerignore       # app image (Debian-based — see §10)
├── docker-compose.yml              # dev/test Postgres (pgvector/pgvector:pg17)
├── docs/
│   ├── agents/                     # operating docs (this folder)
│   └── superpowers/
│       ├── plans/                  # one implementation plan per sub-project
│       └── specs/                  # design specs — source of truth for intent
├── server/
│   ├── .env.example                # every env var, documented, in one place
│   ├── src/
│   │   ├── app.ts                  # Fastify assembly: plugin/route registration order
│   │   ├── index.ts                # entry point — boots HTTP API + collab relay
│   │   ├── config.ts               # single source for all env-derived config
│   │   ├── monitoring/             # in-process request/job metrics + error reports, GET /api/admin/monitoring and /metrics (Prometheus)
│   │   ├── lifecycle.ts            # process identity for /health; DATA_DIR/lifecycle.json shutdown marker
│   │   ├── db/                     # Drizzle schema + migrations + client
│   │   ├── auth/                   # sessions, passwords, lockout, MFA, admin, bootstrap
│   │   ├── vaults/                 # vaults, sharing, teams, MCP connection management
│   │   ├── notes/                  # OKF file storage, validation, the note write path
│   │   ├── notifications/          # single notify() write path + routes
│   │   ├── graph/                  # buildGraph() — the one graph assembly function; neighbors.ts — the local graph around one node (#426)
│   │   ├── search/                 # hybrid search, embeddings, embedding queue, semantic edges
│   │   ├── sync/                   # Hocuspocus relay, permission-event bus, SSE viewers
│   │   ├── mcp/                    # MCP server, tools, rate limiting, CRDT-aware writes
│   │   ├── export/                 # backup/restore, vault export, share links, import
│   │   ├── repositories/           # codebase ingestion (git/local/agent-push), extraction
│   │   ├── cache/                  # caching contract: epochs, cacheKey (§5.11)
│   │   ├── email/                  # nodemailer wrapper
│   │   └── scripts/                # CLI entry points (reindex, restore-backup, check-notes, doctor, rows-from-files, migrate-store)
│   └── test/                       # one file per subsystem, Vitest
├── shared/                         # types shared server ↔ client (UI phase, not started)
└── client/                         # React + Vite (UI phase — do not start yet)
```

Rule of thumb: one responsibility per file, files that change together
live together. `shared/` holds only cross-cutting types, never logic.

---

## 4. Data model

Every table lives in `server/src/db/schema.ts`, migrated via
`drizzle-kit generate` (plus hand-written SQL for anything Drizzle can't
express — vector columns, HNSW indexes, generated `tsvector` columns).

### Accounts, sharing, sessions

| Table | Purpose |
|---|---|
| `users` | account record — `status` (`pending_approval`/`active`/`deactivated`), `role` (`member`/`admin`), password hash, TOTP secret |
| `sessions` | login sessions, SHA-256-hashed token |
| `mfaBackupCodes` | single-use MFA recovery codes |
| `emailTokens` | verify-email / password-reset single-use tokens |
| `teams`, `teamMemberships` | team entity + membership (`owner`/`member`) |
| `vaults` | note container, owner, `mergeable` flag (opt into the cross-vault merged graph) |
| `vaultShares` | direct-user or team grants on a vault, `read`/`edit`, unique on `(vaultId, granteeType, granteeId)` |
| `vaultGraphPreferences` | per-user opt-in for a vault in the merged graph view |
| `userVaultPreferences` | per-user vault organization preferences: storage mode ('online'/'local'), folders, colors, and favorites |
| `mcpConnections` | issued MCP bearer tokens, scoped `account`/`vault`/`repository`, hashed; `access` (`read`/`write`/`admin`), `profile` (`reader`/`writer`/`admin`, default `admin`, #428), `allowedTools` (null = all), `expiresAt` (null = never), all set at mint time |
| `instanceState` | singleton row: setup-token lifecycle, instance-wide MFA requirement |
| `securityEvents` | append-only audit log (login failures, permission denials, admin actions, MFA events, export/backup access) |
| `notifications` | in-app notification rows |

### Notes

| Table | Purpose |
|---|---|
| `notes` | derived index of the on-disk OKF file — frontmatter (jsonb), body, generated `fts` (GIN-indexed), generated `field_fts` (path words and `title`, the keyword leg's **Fields**; migration 0059, GIN `notes_field_fts_idx`, see §5.6), its vectors in `blocks` (migration 0036 dropped `embedding`; `chunk_version` and `embedder_id` say what made them); unique on `(vaultId, path)` **where `deleted_at IS NULL`** (a path can be reused once its old note is trashed), plus, on live rows (migration 0030, #425), `(vault_id, path COLLATE "C")` and `(vault_id, folder COLLATE "C", path COLLATE "C")` (folder = `coalesce(substring(path from '^(.*/)'), '')`) for `browse_vault`'s code-unit-order pages, and on trashed rows (migration 0051, #682) `notes_vault_path_trashed (vault_id, path)` for `pathHadOtherNote` |
| `noteRevisions` | version history, `actorType` `user`/`mcp`/`collab`; `action` `create`/`update`, the events `delete`/`restore`/`rename`/`revert`, `restore_point` for the state before an MCP connection's first write in a session (#482), `quarantine` for a write kept out of the note (#492, not the note's content), or `proposal` for an `edit_note` with a stale `base_rev` that overlapped changes made since (#475, not the note's content). Events (#479) are always a new row (never deduped as a repeat) with the note's state; neither events, restore points, quarantine nor proposal rows are ever the row a later write is compared with (`recordRevision` compares with the latest `create`/`update`). Migration 0023 adds `from_path`/`to_path` (a `rename`) and `source_revision_id` (a `revert`: the revision brought back; a `proposal`: its base revision; no FK, a purged source leaves it dangling). Revert never relabels an earlier row. Migration 0024 (#825, #811) adds `ord` (`bigserial`, index `note_revisions_note_ord (note_id, ord)`): the order revisions were recorded in. Every list of a note's revisions and every "latest revision" lookup orders by `ord`, never by `created_at`, which comes from the database clock and can tie or step back. A restore point takes its `ord` (and its time) when it reads the state, before the write it precedes; a quarantine that is continued takes a new one with its new time. Rows from before 0024 got `ord` in `(created_at, id)` order. Migration 0051 (#682) indexes `from_path` where set (`note_revisions_from_path`), for `pathHadOtherNote` |
| `noteLinks` | extracted `[[wikilink]]` edges, fully replaced on every body save: one row per link with its body-relative `start_line`/`end_line` (migration 0031, #558) and `context` (migration 0039, #472: the link's paragraph, the non-blank lines around it, when at most 200 code points; else its own lines; else 200 code points of them around the link with `…` at each cut end; never half a surrogate pair; `okf.ts` `extractWikilinkLocations`). PK (`source_note_id`, `target_path`, `start_line`), so a target linked on several lines has several rows, and of two links to one target on one line the row is the first (no count kept). Null `context` = not filled yet (rows from before 0039; rows from before 0031 also have line 0; or written by older code after a rollback; the column defaults keep that working): the boot `note_links` catch-up jobs (**Link catch-up**, §5) rewrite them from the body under the note lock at catch-up priority (5,000 notes with 30,000 rows: queued in 79 ms, rewritten in 62 s, 12 ms a note, locally; until then a backlink has `context: null` and an unlocated edge `evidence: null`), and the doctor's `links-differ` lists any whose targets or lines differ from the body |
| `exportLinks` | expiring/revocable vault export download links |

**ADR-003 store schema (migration 0021; S2a: Postgres is the only authority
for server writes).** The schema of the single authoritative store (vault
note `decision/adr-003-authoritative-store` §4). The schema is additive
(no NOT NULL column without a lasting default on a table old code writes,
nothing dropped or renamed), which is what the code-only rollback below
relies on. The S2a boot migration still makes the files projections that
can lag the rows (what releases before S2a read), S2b moves the `.crdt/`
bins into the database (what step A's relay reads) and 0026 compacts
revision bodies, so older code goes on a migrated database only after
`store-export-legacy` and the 0026 `UPDATE`. A release without the export
(promotion step A: `ae6ffb9`, `prod` commit `f3724d0`, which reports that
`version`) can only roll back by restoring a backup.

| Object | Purpose |
|---|---|
| `notes.seq` | `bigint NOT NULL DEFAULT 1`; the `notes_bump_seq` BEFORE UPDATE trigger adds 1 whenever `body`, `frontmatter`, `path` or `deleted_at` changes, so old code bumps it too. The note's `rev` on every MCP read and write (#477, S4) |
| `notes.frontmatter_src` | `json` copy of the frontmatter in its original key order (jsonb reorders keys); for rendering files and answering reads |
| `note_revisions.seq` / `idempotency_key` / `actor_detail` | one revision per `seq` (partial unique `note_revisions_note_seq`), actor detail (#403). `idempotency_key` stays unused: #477's keys need the call's arguments and its whole answer, also for writes that record no revision, so they live in `write_idempotency` |
| `note_revisions.body_delta` / `delta_base_id` / `body_bytes` (migration 0026) | a compacted revision (#501, **Revision compaction** below): `body` is `''`, `body_delta` (jsonb) rebuilds the body from the revision `delta_base_id` (FK to `note_revisions`, NO ACTION, partial index `note_revisions_delta_base`), `body_bytes` is its UTF-8 size; all three null on a revision stored whole (check `note_revisions_delta_check`). SQL `note_revision_body(body, body_delta, delta_base_id)` returns any revision's body (`revisionBody` in store-tx.ts); `note_revision_patch(base, delta)` applies a delta. Kept out of the Drizzle model like `seq`. 0026 merged after 0027, so its journal `when` (1791750000000) is above 0027's: drizzle applies an entry only when its `when` is above the newest one already applied, so an instance that ran 0027 first still runs 0026 (`test/migration-order.test.ts`) |
| `write_idempotency` (migrations 0025, 0065) | first answer of an MCP write with `idempotency_key` (`mcp/write-result.ts`): PK (`connection_id`, `key`), `tool`, `args_hash` (tool/vault/canonical arguments), nullable `note_id` (FK `SET NULL`), `result`, `created_at`. The store records an applied answer inside its write transaction, so a crash after COMMIT still leaves a replayable effect receipt. Same hash replays; another hash is refused. Keys expire after 24 h and cascade with their connection. Explicit purge replaces affected cached answers with content-free `{rev:null,status:"conflicted",indexed:false,purged:true,message}` tombstones before removing content. Keep the hash/key through note deletion: retry must not recreate a purged write. |
| `note_reads` (migration 0028, after #861's 0026 and #869's 0027) | the `rev` an MCP connection last read of a note (#408, #476, `mcp/last-read.ts`): PK (`connection_id`, `note_id`), `rev` bigint, `read_at` (indexed). `read_note` (every page too: the `rev` it reports, #961) and `export_note` upsert it in one statement that also deletes rows older than 24 h; `edit_note` with `body` and no `base_rev` uses a row from the last 24 h as its base, and one whose result body is exactly the body sent moves it to the result's `rev`. Rows go with their connection and their note (FK cascade, so purging the note deletes them). Not in backups |
| `note_crdt` | Yjs snapshot per note id (replaced `.crdt/<path>.bin` in S2b): `snapshot_through`, `folded_through`, `folded_seq`, `fold_error` |
| `note_updates` | Yjs update log tail (collab journal), `bigserial` id = commit order per note, actor columns, `rejected_at`/`reject_reason` |
| `note_projections` | per note and projection (`file`/`dir_index`/`embedding`): `target_seq`, `applied_seq`, `index_version`, lease and error columns; `note_projections_pending` indexes the work queue |
| `projected_files` | per `(vault, path)`: owner (`note`/`trash`/`dir_index`), `applied_hash` of the bytes last written, `applied_seq` |
| `jobs` | outbox for cross-note work (rename refactor, file removal, #494 extraction) with `idempotency_key`, lease and attempts |
| `instance_state.store_migrated_at` / `collab_migrated_at` | backfill markers for S2a and S2b |

`schema.ts` declares the five new tables. The new columns on `notes`,
`note_revisions` and `instance_state` stay out of the Drizzle models: REST
and MCP return note and revision rows whole, so declaring them would add
fields to responses; the store reads them with SQL (`store-tx.ts`
`storedColumns`).

**The S2a store** (`notes/store-tx.ts`, `store.ts`, `projector.ts`,
`store-reconcile.ts`, `maintenance-lock.ts`):

- **One transaction per write.** Create, edit (whole body, ops,
  `base_rev`), append/upsert, rename, delete, restore, revert and purge are
  each one Postgres transaction (`storeTransaction`): `SET LOCAL
  lock_timeout = '5s'`, the shared form of the instance maintenance lock
  (`pg_try_advisory_xact_lock_shared`), the note's advisory lock by id,
  then the row (the trigger bumps `seq`), `frontmatter_src`, the revision
  at the new `seq` (I2), links, raised `note_projections` targets and the
  `embed_note` job. Commit is the acknowledgement. A lock timeout, the
  maintenance lock held by an exporter, or a paused process answers
  `StoreBusyError` (HTTP 503; over MCP the error says to retry) with
  nothing written. The in-process queue (`withKeyLock`) stays keyed by
  path (#484/#803); the Postgres lock is by id.
- **Files are projections.** `.md` files, `.trash/<id>.md` and the
  generated `index.md` files are written after commit by the projector
  (one in-process worker, woken after each commit and by the job poll),
  never read back as truth: reads (`readNote`, `browse_vault`, audit) use
  the rows. Ownership is by path (`projected_files`): bytes the projector
  did not write are copied to `.conflicts/<path>.<utc>.md` before a
  rewrite or an unlink; a file whose content equals the row (written by
  older code, other YAML formatting or key order) is adopted with its
  bytes. Rename refactors, file removal after purge and old-folder
  `index.md` are `jobs` rows inserted in the write's transaction.
  `flushProjections()` drains it (tests' teardown, restore, the export).
- **The relay**: a server write never goes through a `DirectConnection`;
  after commit the change is pushed into the loaded document as a diff
  under the note lock. Since S2b documents are named by note id and their
  state is `note_crdt` + `note_updates` (below).
- **Maintenance lock** (`maintenance-lock.ts`, ADR §5.1 rev 5): every
  server (from before migrations until exit) and the writing CLIs
  (`restore-backup`, `reindex`) hold the shared form of a session advisory
  lock on a reserved connection (its own single-connection client, no
  idle or lifetime recycling); `store-export-legacy` holds the exclusive
  form, so it refuses to run next to a server and a server refuses to
  start during it (exit 2, "maintenance in progress"). If the reserved
  connection drops, writes pause at once: store transactions answer
  `StoreBusyError`, and the relay refuses with reason `store-busy` (one
  name for every busy-store refusal, also a lock timeout): `beforeSync`
  before applying an update (unacked), and a document load (a store
  transaction since S2b: seed, catch-up) that fails for a busy store,
  instead of Hocuspocus's `permission-denied`. Both close the socket with
  1013, so even an older editor reconnects; the editor shows "Saving
  paused", keeps the document and its typing, reconnects after 5 s and
  resends. Unload compaction is skipped while paused. The process retries
  the lock in one loop with backoff (250 ms doubling to 10 s) while
  Postgres is unreachable, resumes when it
  holds it, and exits only when the retry returns false (an exporter holds
  it). Only a connection that held the lock reports a drop: postgres.js
  also calls `onclose` for a failed connection attempt.
- **Boot** (`index.ts`, `bootStore`): shared lock (before the
  `lifecycle.json` boot record, so a refused start leaves the previous
  shutdown kind alone) → migrations → leases left on projections and store
  jobs cleared → the one-time backfill (`store_migrated_at`; else the
  temp-file sweep) → after an `unclean` or `unknown` previous shutdown,
  every `file` and `dir_index` projection is marked for verification
  against the disk (files are written without fsync; also while the
  backfill has failures) → reconciliation of rows written around the store
  (projection rows, raised targets, a revision at every `seq`; renderer
  version bumps) → the projector drains → `listen` → in the background,
  the **orphan sweep**: `*.md` under `vaults/<id>/`,
  outside dot-directories (including `.assets/`), with no `projected_files` row
  and no owner in the DB (a live note at the path, or the `dir_index` of a
  directory with live notes) is moved to `.orphans/<path>`, never deleted.
  Graceful shutdown: the relay flushes its stores, then the projector gets
  a bounded drain (5 s).
- **Instance backups** read note content from the snapshot rows (rendered
  with `frontmatter_src`), never from files (ADR §8 "#776 coordination").
- **Code-only rollback**: `store-export-legacy` (`notes/store-export.ts`)
  with no server running: exclusive lock; refused while the backfill has
  failures (`store_migrated_at` unset: those notes' files must still win);
  reconciliation; every unfolded collab tail folded (boot steps 4-5);
  every `file`/`dir_index` projection verified against the
  disk (offline, so always: a file an unclean stop truncated is rewritten)
  and every store job (also leased, out of attempts or failed ones) run
  synchronously (the per-note `backfill` marker rows are not projections
  and are left alone); then `.crdt/<path>.bin` for every live note with CRDT
  state (`exportCrdtBins`, sync/collab-backfill.ts: `note_crdt` ⊕ the
  non-rejected tail, atomically, the layout the relay before S2b reads),
  written only where that state equals the row, so the old relay opens it
  as it is and never rebuilds; a note whose state differs (a fold that
  failed, `fold_error`) gets none and is listed in `bins.skipped` (a failed
  fold also counts in `folded.failed` and makes the export not ok; a
  refused state alone does not: the row is its last valid version); the CLI
  loads `store.ts` so the rename refactor runner is registered; a report
  `DATA_DIR/store-export-legacy-<utc>.json`; exit 0 only when nothing is
  pending and no fold or bin failed. Roll-forward is the boot above (it
  merges the bins the old relay wrote from the exported ones: shared
  history). Operator procedure:
  `docs/self-hosting/backup.md` §5.
- **Failpoints** (`failpoints.ts`): `ELARA_FAILPOINTS=<name>[,…]` SIGKILLs
  the process at that store boundary; inert when unset. The lab's
  `store-failpoints` test uses them. Extraction has two (#453):
  `extract.after-embed-before-write` and `extract.before-commit`.
- `check-notes` is read-only: it compares a file with its row only where
  the `file` projection is applied; `--wait-idle[=<s>]` waits for the
  projector, `--fail-on-pending` fails on pending projections (CI). It
  also reports orphan `.md` files (`orphan-file`, #495).
- **Doctor** (`doctor.ts`, `pnpm doctor`, ADR-003 S6, #495): compares
  every copy of a note with its row and reports each mismatch by class
  (below). Read-only by default; `--repair` only re-raises derived state.
- **`rows-from-files`** (`rows-from-files.ts`, ADR-003 Q9): the
  last-resort import that rebuilds missing note rows from the `.md` files
  under the exclusive instance maintenance lock (below).

**S2b: the relay's state is `note_crdt` + `note_updates`**
(`sync/note-crdt.ts`). A note's document is `snapshot ⊕` its non-rejected
updates with `id > snapshot_through`. Every store write that changes a note
with CRDT state appends its change as one Yjs update in the same
transaction (`folded_seq` follows `notes.seq`); the relay's store appends
the editors' delta and folds it; unload and `purge_revision` compact
(snapshot re-encoded, compacted updates deleted). A note with no state is
seeded on first load deterministically (`seedClientId`: the first 4 bytes of
`sha256("elara-seed/1\0" ‖ noteId ‖ "\0" ‖ body ‖ "\0" ‖ canonicalJSON(frontmatter))`;
later changes use the process's own client id), so two seeds of the same input merge. A load,
store or write that finds `notes.seq > folded_seq` (the row changed outside
the store) first merges that change into the state three-way against the
revision at `folded_seq` (`mergeTextKeepingTheirs`: by lines, then per
character inside lines both sides changed, so edits to different words of
one line both stay; where characters overlap the typing stays) and
never rebuilds the text (#488). There are no `.crdt` bins any more. Each
open document caches the stored state it holds (`note-crdt.ts`
`storedStates`: the state vector and the last update id, set at load and
after every write that had the document in hand, dropped on `fold_error`
and with the document). While the last non-rejected update id, a null
`fold_error` and `folded_seq = notes.seq` still match it, a store or
server write reads only the bookkeeping and works on the document's own
clone, its typing being the delta over the cached vector, instead of
materialising `snapshot ⊕ tail`; any other writer's append makes the next
write materialise and refresh the cache.

**S2b backfill and boot** (`sync/collab-backfill.ts`, `bootCollab` in
`index.ts` before `listen`, after the S2a backfill): while
`instance_state.collab_migrated_at` is null, each live note's
`.crdt/<path>.bin` is attached when its text equals the row, the file or a
revision (with a diff to the row's text on top) and otherwise moved to
`vaults/<id>/.migration/<date>/bins/` (`setAside[].reason`: `unknown-text`,
`undecodable`); one transaction per note, so a rerun resumes. A note whose
backfill or roll-forward failed is gated until a restart attaches or merges
its bin (`setCollabNotMigrated`, store-tx.ts): the relay refuses it with
`note-not-migrated`, nothing seeds it, writes refuse it (`lockedNote`,
`NoteNotMigratedError`, HTTP 503), S3's append refuses it, the boot fold
skips it and `readLiveNote` serves its stored row without a fold, and `.crdt/`
stays in place. Otherwise a seed would make the rerun skip the bin, or a
rebase would add the older release's row change to the state as new items
and the rerun would merge the same typing again from the bin. The
finish (no failure, no note waiting for S2a) sets the marker, renames each
vault's `.crdt/` to `.crdt.pre-adr-003/` (kept for a code-only rollback) and
writes `DATA_DIR/collab-migration-report-<time>.json`. Afterwards (roll-forward
after a code-only rollback), a `.crdt/` bin left by older code is merged into
`note_crdt` as a Yjs update only when it shares history with the note's state
(a Yjs client in common other than the process's `SERVER_CLIENT_ID`: the
bin the old relay saved from the exported state); a bin older code seeded
afresh from the file shares none and is set aside (`unrelated`), since merging
it would double the note. `.crdt/` then moves to `.crdt.rollback-<time>/`, and
what older code changed in the row reaches the state through the rebase
(for a merged bin both sides hold that change, so it lands once).
Every boot then runs ADR §7 steps 4-5: merge rows changed outside the store
(`notes.seq > folded_seq`), then fold every pending tail, each note in its
own transaction (a failure sets `fold_error` to `boot fold failed: …`,
records a failed `collab-store` job, and boot goes on). A stored update that
does not apply is marked `rejected_at` and named in `fold_error`, which the
fold of that transaction keeps; the next fold clears it.

### Repositories (codebase mapping)

| Table | Purpose |
|---|---|
| `repositories` | ingestion method (`git`/`local_path`/`agent_push`), encrypted git credential/webhook secret, sync status/error, `mergeable`, the indexed version (`last_synced_commit`, `tree_hash`; migration 0040, #471, see §5.10) |
| `repositoryShares` | owner/viewer grants, same shape as `vaultShares` |
| `repositoryGraphPreferences` | per-user opt-in for a repo in the merged graph view |
| `repositoryFiles` | indexed file content — generated `fts` (English, over path and content), `keyword_fts` (`fts` plus identifier lexemes, written by extraction; #455, migration 0052; GIN `repository_files_keyword_idx`, see **Keyword channel** in §5.6), `keyword_head` (the path's and symbols' name lexemes, the leg's **Fields**; migration 0059) and GIN trigram `repository_files_path_trgm_idx` on `path` (#455 part 2), its vectors in `blocks` (migration 0035); **hard-deleted** on resync, no trash. Unique `(repository_id, path)`, plus `(repository_id, path COLLATE "C")` (migration 0029) for `browse_repository`'s UTF-8-byte-order pages (#424). `edge_note` (migration 0061) says when its code edges were capped |
| `repositoryFileImports` | extracted import edges, resolved against sibling files where possible; `line` (migration 0031, #558) is the specifier's line, null for rows extracted before 0031 until the file is extracted again (the first boot with #453 re-extracts every file whose `extractor_version` is 0); `lookup_keys` (migration 0053, #1008, GIN-indexed) the `lookupKey` of every path the resolver tried, as `<repository id>:<key>`, null for rows written before 0053 until the boot backfill; a deleted target sets `resolved_target_file_id` to null (it deleted the row before 0053) |
| `repositoryVersions`, `repositoryChanges` | (migration 0063, #471) the index's own history: a version per sync that changed files or the commit (`seq`, commit, tree hash, `indexed_at`; `repositories.version_seq` is the newest) and the paths it added, modified or deleted; `browse_repository`'s `changed_since` reads them |
| `codeEdges` | (migration 0061, #469) symbol-level call, reference, import and test edges of each file, with the enclosing symbol, the target symbol block and `resolved`/`textual`; see **Code edges** in §5.10 |
| `blocks` | (migrations 0035/0036, ADR-004 §2.2/§2.5, #413/#452) the addressable spans of a note — `preamble` and `section` (body-relative lines) — or of a repository file — `symbol` (one per declaration; `inner_path` `Class.method`, `symbol_kind` per the **Symbol contract** below, `symbol_parent` a method's class or a namespace member's namespace), `skeleton` (file or class outline) and `file` (a whole small file) — and their vectors; see **Blocks and the line contract** below. Replaces `repositoryFileSymbols` and `repositoryFiles.embedding` (dropped by 0035) and `notes.embedding` (dropped by 0036). `owner_id` has no FK: statement triggers on `repository_files` and `notes` delete an owner's blocks with its row. The symbol blocks are the file "outline" `read_file` shows — **not** graph edges |
| `repositorySyncTokens` | bearer tokens for agent/CLI push ingestion, same lifecycle as an MCP token |

### Cross-cutting

| Table | Purpose |
|---|---|
| `semanticEdges` | polymorphic `(nodeAType, nodeAId, nodeBType, nodeBId)` — `note` or `code` on either side, no FK constraint (the id points at different tables depending on type, same posture as `vaultShares.granteeId`). Directed: a row means "A holds B in its top-k" and is A's to write (#91); the reverse row may exist too, and reads merge both into one edge with the higher similarity. The rows are a function of the content, not of the order it was embedded in (#1007). This is the mechanism that lets a note and a source file land as semantic neighbors — they share one 384-dimension embedding space by construction. Both ends are in one scope (D10, #461): one vault, one repository, or a vault and a repository of one owner (`semantic-edges.ts`, §5.6). |
| `index_epochs` (migration 0041, #680) | `(scope 'vault'\|'repository', scope_id)` → `epoch bigint`: bumped at commit on every change an answer about that vault or repository could show; no row = 0. With `instance_state.permission_epoch` (same migration) it is what every cache key carries; see **5.11 Caching contract**. Not in backups (derived) |
| `usage_events`, `usage_daily` (migration 0058, #678) | The opt-in usage report (**5.12**): one row per MCP tool call while `instance_state.usage_report_enabled` is on (default off), ids, salted hashes and numbers only; raw 7 days, then per-day rollups (day, account, tool, profile) for 30. `instance_state.usage_salt` keys the hashes. The two columns stay out of the drizzle model and both tables out of backups |

**Design decisions worth remembering:**
- Polymorphic grantee/node columns (`vaultShares.granteeId`,
  `repositoryShares.granteeId`, `semanticEdges.node*Id`) are
  **intentionally** not FK-constrained — the target table depends on a
  sibling `*Type` column.
- Partial unique indexes (`WHERE deleted_at IS NULL`) implement
  "live-only uniqueness" so soft-deleted rows don't block reuse of a
  path/name.
- Note and code `blocks.embedding` are the same
  384-dim vector space on purpose, not by coincidence — that's what
  makes note↔code semantic edges possible with no new mechanism beyond
  a shared table.

---

## 5. Subsystem walkthrough

### 5.1 Auth (`server/src/auth/`)

Session-cookie auth (not JWT) — a random token, SHA-256-hashed before
storage, resolved on every request via a Fastify `onRequest` hook.
Ending a session (logout, password change for the other devices,
password reset, deactivation) deletes its row and announces its hash
(`sessionHashes` on the permission bus, `sessions.ts`); every live
collab socket and live view it opened closes at once (#498, §5.7).

- **Bootstrap** (`bootstrap.ts`): one-time `/setup` endpoint gated by an
  out-of-band token (`SETUP_TOKEN` env var or a generated/logged one);
  404s permanently once complete.
- **Signup → verify → approve**: `/signup` responds identically whether
  or not the email already exists (anti-enumeration), sends a 6-digit
  email code; `/verify-email` consumes it; an admin then approves the
  account before it can log in.
- **Login**: checks lockout (see below), password (Argon2id via
  `@node-rs/argon2`), account status, email verification, then MFA if
  enabled.
- **Lockout** (`lockout.ts`): in-memory counters, 10 failures / 15
  minutes, keyed separately by account and by IP. **In-process only —
  see §9.**
- **MFA** (`mfa.ts`, `mfa-routes.ts`): TOTP via `otpauth`, one-time
  backup codes, no device-trust exception (every login is challenged
  once enabled), can be instance-mandated by an admin
  (`instanceState.requireMfa`) — mandated users are locked out of every
  route except `/mfa`, `/logout`, `/me` until they set it up.
  - `docs/superpowers/specs/2026-07-15-mfa-design.md`
- **Password reset**: anti-enumeration response, kills all sessions on
  successful reset.
- **Admin routes** (`admin-routes.ts`): approve/promote/deactivate
  users, transfer vault ownership. Deactivation cascades in one
  transaction — kills sessions, removes team memberships and direct
  vault shares, revokes every MCP connection of the user (one
  `mcp_connection_revoked` audit event each, #646) — then fires a live
  permission-change event and notifies the user. Reactivation restores
  the account only: revoked tokens stay revoked (a connection a pre-#646
  deactivation left live is revoked then), and the user mints new ones.
- **Admin dashboard** (`admin-dashboard-routes.ts`): metadata-only by
  explicit design — stats, audit trail, force-revoke a share or MCP
  connection. No endpoint here can return note content. The audit trail
  (`GET /api/admin/audit-trail`, `limit`/`offset`) lists revisions newest
  first in the order they were recorded (`note_revisions.ord`), not by
  `created_at`, which follows the database clock (#854).
  - `docs/superpowers/specs/2026-07-15-admin-oversight-dashboard-design.md`

### 5.2 Vaults & sharing (`server/src/vaults/`)

- **`permissions.ts`**: `resolveAccess()` is the single access-check
  function every other subsystem calls — owner → direct share → team
  share, highest permission wins, deactivated users always resolve to
  no access. Always live, never cached.
- **`routes.ts`**: vault CRUD, sharing (`read`/`edit`, upserted on
  re-share rather than duplicated), ownership transfer, per-user
  merged-graph opt-in. Insufficient access returns 404, not 403 — "no
  access" and "doesn't exist" are made indistinguishable on purpose.
  A transfer (here and in `admin-routes.ts`) deletes the vault's notes'
  note↔code semantic edges in its transaction: they joined the previous
  owner's repositories (D10, #461); it queues the recompute of the nodes
  whose lists change (#1015, `transferVaultSemanticEdges`, §5.6). Trash
  and restore (REST `DELETE /vaults/:id`, `POST /vaults/:id/restore`, MCP
  `delete_vault`, `restore_vault`) go through `trashVaultRecord` and
  `restoreVaultRecord`: the trash removes the vault's notes' semantic
  edges and queues the files that held one (`removeSemanticNodes`), the
  restore queues each live note's refresh (`queueSemanticEdgeRestore`),
  each in the same transaction (#1025, §5.6).
- **`team-routes.ts`**: team CRUD, membership management. Adding/
  removing a member notifies both that user and every owner of a vault
  currently shared with the team.
- **`mcp-connection-routes.ts`**: issues/lists/revokes MCP bearer
  tokens scoped to `account`, a specific `vault`, or a specific
  `repository`. `POST /mcp-connections` also takes the token's
  capabilities (#548, #549), which no route changes later: `access`
  (`read` | `write` | `admin`; default `admin` for an account token,
  `write` for a pinned one). A pinned token is capped at the minting
  user's permission on the pin (#649): `admin` needs ownership (403
  `admin access on a <scope>-pinned connection requires owning the
  <scope>`), `write` needs an edit share on a vault (a read-only vault
  share, direct or through a team, gets 403 `write access on a
  vault-pinned connection requires edit permission on the vault; you
  have read permission, so mint a read token`); a repository share
  allows `write`. An omitted level takes the pin default lowered to the
  cap, so a read-only member's token is `read`.
  `profile` (`reader` | `writer` | `admin`, #428; default `admin`, so a
  token minted without one lists every tool its access allows, as
  before), `allowedTools` (names checked against `listMcpTools()`, 400
  for an unknown one) and `expiresAt` (ISO time, must be in the future).
  The Settings and vault forms always send a level and a profile; the
  profile starts at the one matching the level (`read` → `reader`,
  `write` → `writer`, `admin` → `admin`) until the user picks one, and
  the allow-list picker offers only tools inside it. The vault form
  offers only the levels the route grants (`admin` to the owner, up to
  `write` to an editor, `read` alone to a read-only member) and starts
  at `write`, or at `read` for a read-only member; its allow-list picker
  leaves out tools whose `pinPermission` is above the user's permission.
  `GET /mcp-connections/tools` returns `listMcpTools()` (name, scope,
  capability, pinPermission, profile, annotations) for the allow-list picker. Migration 0019 set
  existing account tokens to `admin` and left existing pinned tokens at
  `write`, whoever minted them; a restore of an older dump applies the
  same rule. Such a token held by a read-only member keeps `write` in
  the database, but `tools/list` filters by the live permission (§5.8),
  and every call is refused by the handler's own permission check, so no
  data migration is needed. Migration
  0020 dropped the column default, so every insert names its level.
  Migration 0032 (#428) added `profile` with the default `admin` kept on
  the column: every existing token became `admin` (no change), and the
  column and the route share one default.
  Resolution (`resolveMcpToken`) is fully live — a revoked, expired, or
  now-inactive-owner token never resolves regardless of when it was
  issued (HTTP 401 `invalid, revoked or expired MCP token`).

Every share/membership mutation calls `emitPermissionChange()` (see
§5.6) and writes a `securityEvents` row.

### 5.3 Notes (`server/src/notes/`)

- **`okf.ts`**: OKF parsing/serialization/validation. Path segments are
  restricted to a slug regex (`^[a-z0-9][a-z0-9-]*$`), which makes path
  traversal impossible by construction — this is the one validation
  function shared by every write path (REST, CRDT persistence, MCP).
  `validateNote` requires a non-empty string frontmatter `type`; it may
  differ from the path's first segment (#444, D8). `withType` gives a note
  without one the folder; `notes.type` is always the folder, which the
  `types` filter and structural edges key on.
  Any top-level key may hold a scalar, a list or a mapping (OKF §4.1 and
  the §10 computation keys, #970), nested at most `MAX_FRONTMATTER_DEPTH`
  (8) levels of lists and mappings (`assertFrontmatterDepth`, also run
  first by `assertFrontmatterFits` so the size measure never walks a
  deeper value); known keys (`type`, `title`, `tags`, `timestamp`,
  `status`, ...) keep their shapes. A `verified` entry is OKF §5.2's
  `{ by, at }`; `tier` is optional (#563), and an entry with a `tier` may
  leave out `by` and `at`.
- **Frontmatter fence** (#400, `parseNote`): the frontmatter runs from an
  opening `---` line to the first line that is exactly `---` (trailing
  spaces/tabs allowed); LF and CRLF files both parse, and the body is
  returned verbatim after the closing fence's line break. A `---` inside
  a value (`title: alpha---beta`, a block-scalar line, a list item) or in
  the body is content, not a fence. The old regex ended the frontmatter
  at the first `---` anywhere, so such a value corrupted the note on its
  next read.
- **Round-trip check** (#400, `assertRoundTrips`, run by `validateNote`
  before the row or file is written): the note is serialized and parsed
  back; if that fails, or the frontmatter (deep-equal) or body (exact)
  differs, the write is refused with an `OkfValidationError`
  (`note cannot be stored: ...`) — HTTP 400 over REST, an `OKF_INVALID`
  error over MCP (#439). The file projection renders the row, so a note its own
  file could not reproduce must never be stored.
- **`store.ts`**: the note write path. Every write validates, then runs
  one store transaction (see "The S2a store" above): row, revision at the
  new `seq`, links, projection targets and embedding job commit together,
  and the projector writes the file and `index.md` after commit
  (`atomic-write.ts`: a temp file named per call —
  `<file>.<pid>.<random>.tmp` — then `rename`). Soft delete projects the
  file to `.trash/<noteId>.md`; hard purge (owner/admin only) is a genuine
  irreversible delete, for cases like an accidentally committed secret
  where "recoverable" is the wrong property.
- **Concurrent writes to one note** (#401): writers of one note run one
  at a time, in call order, through an in-process per-key lock
  (`key-lock.ts`, `withKeyLock`). `updateNote` holds `note:<vault>/<path>`
  for its whole row → file → links → revision sequence;
  `writeThroughCollab` holds `collab:<vault>/<path>` across the document
  edit, the relay's store of it and the attributed store write;
  `saveCrdtState` holds `crdt:<vault>/<path>`. The keys are distinct
  because the lock is not reentrant and those sections nest. A shared
  `<file>.tmp` used to let two writes truncate and rename away each
  other's temp file (raw `ENOENT` naming server paths) and leave the row
  and the file on different writes. The MCP tool wrapper returns only the
  code of a Node system error (an `INTERNAL` error `internal storage error
  (ENOENT)`, #439); the full error goes to the server log. The lock orders writes; it does not
  merge them: a whole `body` write replaces the body, so two agents that
  each read a note and write it back with a line appended still keep only
  the later one (an `append` op resolves against the live text and keeps
  both, #408).
- **Rename, delete, restore, purge and create take the note lock too**
  (#484): `createNote`, `softDeleteNote`, `restoreNote` and `purgeNote`
  hold `note:<vault>/<path>` (restore and purge read the trashed row's
  path, lock it, then read the row again); `renameNote` holds the keys of
  the old and the new path (`withKeyLocks`, sorted) across the target
  check, the file and CRDT move, the row update, the index regeneration
  and its own links. An edit queued behind a rename or a delete then finds
  no note at the old path (`note not found`) instead of writing there, and
  of two writers making one path live (two renames, a rename and a create
  or a restore) the second gets `a note already exists`. Before, a rename
  copied a stale body over an acknowledged edit, an edit's file landed at
  the path the note had left, the losing rename's rollback unlinked the
  winner's file, and a restore could report success on a note a purge
  removed. Links in other notes are rewritten after the rename's locks are
  released, each through `updateFn` (`writeThroughCollab`) under that
  note's own lock: no code holding a `note:` lock waits for the relay's
  store hook (ADR-003 §5.1), and two renames rewriting each other's
  referrers would otherwise wait on each other. Lock order: `note:` keys
  (sorted when more than one), then `index:`. These in-process keys are
  paths; the Postgres advisory lock of the store transaction is by note id,
  and an editor tab left open at the old path after a rename stores into
  the note it loaded (by id), never into a new note at the old path.
- **Renames of notes that link to each other** (#803): each referrer is
  looked up again by note id when its links are rewritten
  (`relinkReferrer`): another rename may have moved it, and before, it was
  skipped, so two notes linking each other and renamed at once both kept
  the old links. The rewrite goes to `updateFn` as a function of the body
  (`BodyEdit`), applied under the referrer's lock to the stored body, or
  through the relay to the live document's text, so two renames rewriting
  one note both keep their link. The renamed note's path is read by id
  too, and again under that path's lock after the write: a rename of the
  note that looked for referrers before the new link was stored missed it,
  so a note that has moved gets another round (at most 5, then
  `[rename] … the notes kept moving` is logged). `syncLinks` replaces a
  note's link rows in one transaction, so a rename never sees a referrer
  with no links mid-write.
- **Edits merge frontmatter per key** (#438): `edit_note` and REST
  `PUT /api/vaults/:id/notes/*` take `frontmatter`, `body`, `replace`
  and `removeKeys`; `requestedEdit()` (`sync/crdt-write.ts`) turns them
  into a `NoteEdit` and refuses contradictions (`replace: true` without
  `frontmatter`, a key both set and removed: `NoteEditError`, HTTP 400).
  `writeThroughCollab` computes the next map from the live document's
  frontmatter (keys a person set but the relay has not stored yet are
  kept), or from the row without the relay: shallow per top-level key,
  `null` is a value, then `removeKeys`, `type` reset to the note's type.
  The result is validated with `validateNote` inside the document
  transaction before anything changes, so a refused edit reaches neither
  the store nor people with the note open; the document gets a per-key
  diff and `updateNote` the whole map. If a merge fails only because of
  a key already in the live document (a value a person typed that the
  relay refused to store), the error names that key and suggests
  `removeKeys` or `replace: true`. Internal full-state writers (revert,
  rename, the relay's own store) keep `frontmatterMode: 'replace'`, the
  default. The `sync_local_docs_to_vault` prompt tells the agent to
  update an existing note with `replace: true`, so the vault mirrors the
  file.
- **Edits are minimal diffs; `edit_note` takes ops** (#408):
  `writeThroughCollab` never deletes and re-inserts the whole Y.Text.
  `applyTextDiff` (`sync/text-diff.ts`) turns the live text into the new
  body with a minimal diff inside the one document transaction, under one
  time limit, `DIFF_TIME_LIMIT_MS` (100 ms, ADR-003 §5.2 step 5) (#833).
  The common start and end are set aside first (a linear scan), so an
  append or a change in one place costs about one read of the body. What
  is left is diffed per character (Myers O(ND) with the linear-space
  middle snake, over code points so no surrogate pair is split): exactly
  when it is at most 256 UTF-16 units, so a small edit is as short as the
  code-point edit distance, and up to 16,384 units only while the two
  sides are alike: the edit distance is at most a quarter of their
  length, or at most the text one side adds plus a tenth of the shorter
  side, when four of eight 16-unit stretches of the shorter side are
  found in the longer one before the search (a sentence added to a
  paragraph that also had words changed, or a long passage put in front
  of it). When the shorter side is under 64 units (stretches shorter than 16), the result must
  also be at most 2 + 1/16 of the shorter side's units separate changes
  (not a short line against a long unrelated one). The search stops at
  1,024 edits (4,096 within one line), so a failed attempt is cheap.
  Otherwise the whole lines around it are diffed per line (lines found on
  one side only, and blank lines, skip the search, so a rewrite of every
  line is linear and a paragraph added next to an edited one does not
  take its blank line). A changed run with as many new lines as old ones
  pairs them in order; another run is diffed per character if at most
  16,384 units and alike (never exactly), else paired too: each line of
  its shorter side pairs with one of the other side's lines, in order, by
  the alignment with the most likeness (the characters a pair shares at
  its start and end, plus 16 for each of up to eight word triples from the
  middle of the line found in its candidate, looked up as hashes in a set
  per line, so lines changed at both ends, such as wrapped in `**`, still
  find their new versions). It is a dynamic programme over lines ×
  shifts; past 2^15 cells, or when the time limit runs out during it, only
  alignments that put the lines one side has more of in one block are
  tried. The lines left over between
  pairs are inserted or deleted where they stand. Each pair is diffed per
  character if alike, otherwise changed only between its common start
  and end. So a rewrite of every line of a large note (a `- ` before
  each, a `**` wrap), with or without a paragraph added or removed, keeps
  the unchanged characters of every line that is alike; a paragraph added
  before, after or between edited ones leaves them in place; a long
  paragraph changed at both ends, or in up to 4,096 edits, keeps the text
  between the changes; and an unrelated rewrite is about one change per
  line rather than thousands of fragments. Past the time limit the rest
  is linear (pairs trimmed to their common start and end, so a line
  changed at both ends is replaced). Not every unchanged character is
  kept: a pair or run that fails the alike test keeps only its common
  start and end, and a run with the same number of lines that also adds
  one line and removes another partway through pairs the lines in
  between with their neighbours. Kept characters keep their Yjs identity, so a
  person's caret stays on its text, their Ctrl+Z (a
  `Y.UndoManager` that tracks only their own edits, never the relay's
  updates) still finds what they typed (#483), and typing that reaches
  the relay after the write merges where it was
  typed. In each change the new text is inserted before the old is
  deleted, so a caret at the end of a replaced span lands after the new
  text and typing in flight joins after it. Changes are authored under
  `SERVER_CLIENT_ID` (`sync/live-docs.ts`), 2^32 plus 48 random bits per
  process: above every editor's uint32 id, so where Yjs orders two
  inserts at one spot by client id, keystrokes in flight at the spot of a
  server insert stay before it (an agent's line appended where a person
  types no longer splits their word, #408), and a frontmatter key set by
  both at the same moment keeps the server's value. It used to delete the whole
  body and insert the new one: every open caret mapped to position 0,
  the person's undo had nothing left, and late typing landed at the
  start of the note. Every body writer (edit_note, REST PUT, revert,
  rename's link rewrites) gets this. An agent's edit is not undoable
  from the editor; note history reverts it. The relay's
  `onLoadDocument` still replaces the whole body when the note's file
  changed outside it.
  `edit_note` also takes `ops[]` (strict per-op schemas in
  `mcp/server.ts`; semantics in `sync/edit-ops.ts`): `replace_text`
  (`expectedCount`, default 1), `insert_before`/`insert_after` (unique
  `anchor`), `replace_section` (ATX heading outside code fences, by line
  or text, up to the next heading of the same or a higher level),
  `append`/`prepend` (whole lines), `delete_block` (unique `find`), and
  `frontmatter_set`/`frontmatter_add`/`frontmatter_remove`, which apply
  after #438's merge in `nextFrontmatter`. Overlapping matches count as
  ambiguous (`aa` occurs twice in `aaa`), a `find`/`anchor` holding half
  a surrogate pair is refused, and an error's `ops[i]` is the index in
  the whole `ops` array. Each op's result length is checked against the
  size cap (`assertLengthFits`, UTF-16 length being a lower bound on UTF-8
  bytes) before the result is built, so a large `replace` repeated many
  times is a `NoteTooLargeError`, not a string of hundreds of megabytes
  or a `RangeError`. Body ops resolve against the
  live text: once when the connection opens, for the size cap (#491) and
  the quarantine (#492), which run before the document is touched, and
  again inside the transaction, where the cap is re-checked on the exact
  result. An op that cannot be resolved throws `NoteEditError` (400) and
  nothing changes; `ops` with `body` is refused in `requestedEdit`.
  Without the relay, ops apply to the stored body. REST PUT keeps
  `body`/`frontmatter` and gets the minimal diff, not `ops`: the route
  builds the edit from its named fields only and refuses a body holding
  `ops` with 400 (its JSON schema does not validate them; edit_note's zod
  schema does). Every whole-markdown write (edit_note and REST PUT `body`,
  revert, a rename's referrer rewrite) goes through `writeThroughCollab`,
  so it reaches the live document as this diff from its text, never as
  delete-all/insert-all (#476). A whole edit_note or upsert_note `body`
  without `base_rev` is rebased from the connection's last read (below),
  so it keeps text typed after the agent's `read_note`, which itself
  serves the live document (#474, below). REST PUT takes `baseRev` (#865,
  the `rev` REST GET returned, or a revision id) and is rebased from it
  the same way: a clean merge answers `noteReply` of the row plus `status`
  (`applied`/`merged`), `concurrentChanges` and `baseRev`; an overlap
  writes nothing, keeps the body as a `proposal` revision and answers 409
  `{ error, status: "conflicted", baseRev, proposalId, conflicts }`; a
  `baseRev` that is not a revision of the note is 400. A PUT without
  `baseRev` still replaces the live text, so it removes what anyone typed
  since the caller read the note: unsafe while someone is typing. No web
  client code sends a whole-body PUT (the editor saves through the collab
  relay, and the offline copies of #720 merge as Yjs updates through it).
- **Reads serve the live document; `rev` is `seq`** (#474, #477, ADR-003
  S4): `readLiveNote` (MCP `read_note` and `export_note`, REST GET of a
  note) folds first when the relay has the note's document loaded: under
  the note's key lock, one store transaction stores the document's state
  as a revision of its editors (`foldLive`, the same S2a fold a write
  makes first; one revision per fold, ADR Q8; nothing when it equals the
  row), then the row is served. A state the relay would refuse to store
  is not folded: the read serves the row with `fold_error`. A note with
  no loaded document is read without a lock. `readNote` stays the
  lock-free row read for callers that already hold the note's lock (the
  relay's load hook; key-lock is not reentrant) or that serve no agent.
  Reads and writes return `rev` = `notes.seq` (rows from the store carry
  `seq`: `WrittenNote`), so the text read is exactly the revision at
  `rev`. `edit_note` `base_rev` takes that integer (the revision with
  `seq` = it) or a revision id (the `rev` before S4 and `note_history`
  ids, #822): `getBaseRevision`, never a `quarantine` or `proposal` row;
  anything else is refused and nothing changes.
- **Write results** (#477, `mcp/write-result.ts`): every MCP note write
  answers `noteReply` of its row (`notes/reply-fields.ts`, #427, #931:
  only `NOTE_REPLY_FIELDS` = id, vaultId, type, name, path, frontmatter,
  body, createdAt, updatedAt, plus `rev` = `seq`; never `embedding`,
  `deletedAt`, `seq` or other columns) plus `status`
  (`applied`/`merged`/`conflicted`, or `retry` when `StoreBusyError`
  refused it: nothing written, `rev` null), `diff_stats` (`diffLines`
  hunks from `WriteOutcome.before`, the state writeNote met, to the
  result; frontmatter keys whose values differ; null for rename, delete
  and restore), `concurrent_changes` (the `base_rev` report) and
  `indexed` (`noteIndexed`: the `file` and `dir_index` projections
  applied at `seq` and the `embed_note:<id>:<seq>:<EMBEDDER_ID>+chunk<CHUNK_VERSION>` job done). `dry_run`
  (create, edit, append, upsert, revert) runs `compute` and returns before
  the transaction (`WriteOptions.dryRun`; `previewCreate` for a create):
  no restore point, and `propose`/the quarantine screen throw without
  recording (`proposalId: null`, `NoteWriteWouldQuarantineError`).
  `idempotency_key`: `write_idempotency` (above). A read whose fold
  the store refuses (StoreBusyError) fails as `NoteReadBusyError`, with a
  read's wording. The REST write routes (POST `/notes`, PUT `/notes/*`,
  POST `/notes-rename`, POST `/trash/:noteId/restore`, POST `/revert/*`)
  answer the same `noteReply` (PUT with `baseRev` adds `status`,
  `concurrentChanges`, `baseRev`, above); REST GET answers id, path,
  `rev`, frontmatter, body, updatedAt.
- **Stale base: three-way merge or proposal** (#475): with `base_rev`,
  `writeThroughCollab` gets `NoteEdit.base` and rebases the edit
  onto the live document inside the same transaction
  (`sync/three-way-merge.ts`): `body` per whole line (`diffLines` in
  `text-diff.ts`; base → live and base → agent hunks overlap when their
  base lines intersect, when an insertion falls strictly inside the other
  side's lines, or when both insert at one point; adjacent lines merge;
  overlapping hunks with the same result merge as one; at the end of the
  text, when the agent only appended whole lines after the base's last
  one, ending it if it had no newline, its lines go after base → live's
  lines there instead of conflicting, with a newline after a live last
  line left mid-line and without lines live already ends with; an
  appended line that is not blank and already sits elsewhere in those
  live lines is a conflict instead (an append resent from an older base);
  this runs before S2b's per-character fallback of
  `mergeTextKeepingTheirs`: the lab's browser S1 agent appends while a
  person types at the end, #408), `frontmatter` and
  `removeKeys` per key on the map they make from the base's (a key the
  agent left as the base had it keeps the live value; a key both changed
  to different values conflicts); `ops` still resolve against the live
  text and map. The size cap is checked on the agent's raw body, but the
  write quarantine (#492) only on the rebased body: compared with the
  stored body, a body made from an older, longer state would be a false
  growth finding after a person shortened the note. Without the relay,
  and when the note's file is damaged so no document loads (#384/#391's
  full-edit repair), the edit is rebased onto the stored row instead,
  with the same proposal, screen and report. A clean merge goes
  through the usual checks and
  `applyTextDiff` live → merged, so only the agent's lines change, and
  reports `status` `applied` (nothing changed since the base) or
  `merged` with `concurrent_changes` (`lines` `{line, removed, added}`
  numbered in the live body just before the edit, `frontmatterKeys`). An
  overlap, found before the transaction or inside it, writes nothing:
  `recordProposal` keeps the agent's version (its `frontmatter`,
  `removeKeys` and frontmatter ops applied to the base's map; its `body`,
  or its body ops applied to the live text, or the base's body) as a
  `proposal` revision whose `source_revision_id` (#479's column, carried
  by backups and the vault export/import) is the base; an identical retry
  reuses the actor's latest one, and `edit_note` returns `status:
  conflicted`, `proposalId` and `conflicts` (same shape) as a normal
  result. `note_history`, `get_revision` and the REST history list show
  it as `sourceRevisionId`; the History tab labels proposals "Proposed by
  <connection name>".
- **A whole body without `base_rev` uses the last read as its base**
  (#408, #476, `mcp/last-read.ts`): MCP `read_note` and `export_note`
  record, per connection and note id, the `rev` they served (`read_note`
  on every page too: all pages of a cursor are that rev's text, since a
  changed note refuses the cursor, so the base is exact; #961 replaced
  #420's whole-body-only rule, which left no base after a paged read and
  let the next whole body replace concurrent edits); an
  `edit_note` with `body` and no `base_rev` takes that revision as
  `NoteEdit.base` (stale-base merge above; the answer echoes it as
  `baseRev`). Each whole body the connection writes moves it to the
  write's `rev`, with `note_reads.body` = the body it sent when the result
  differs from it (merged): the agent's next body is built on what it
  sent, so its earlier lines are not its change again. `upsert_note` on an
  existing note uses it the same way (#865: `merged`, or `conflicted` with
  a proposal, `created: false`), and a note `upsert_note` creates is
  recorded as the connection's base (the created `rev`, with the body sent
  when the stored one differs). `create_note`, `append_note`, `ops`-only
  and frontmatter-only edits neither record nor use it, so a connection
  that never read the note still replaces the live text (a blind replace
  stays a replace). Kept in `note_reads` (above) for 24 h,
  so a restart between the read and the edit keeps it; a read older than
  that, or a revision gone since (purged), falls back to the live diff.
- **Atomic append and upsert** (#478): MCP `append_note` is the `append`
  op and `upsert_note` a whole-`body` edit, both an ordinary
  `withRestorePoint` + `writeThroughCollab` edit, which applies them to
  the live text under the note's `collab:<vault>/<path>` lock. With
  `createIfMissing` (always for `upsert_note`) the call first runs
  `createNoteIfMissing` (`notes/store.ts`): `createNote` when no live note
  is at the path, else null. Path uniqueness is the unique index's
  (ADR-003 §5.1): when another caller, `create_note` or `restore_note`
  creates the note between the check and the insert, the insert's 23505
  (`NoteExistsError`, unexported, the same "already exists" message) also
  answers null. So concurrent calls on a missing note create it once,
  and every other call edits it like any existing note, restore point
  included. Agents used to append by `read_note` + `edit_note` with the
  whole body, which lost 50–92% of concurrent appends in the lab
  (`concurrency`, `append-same`). Both tools merge `frontmatter` per key
  into an existing note (on create it is the note's frontmatter), run the
  size cap, the quarantine unless `allowGrowth`, the restore point (#482)
  and the presence row (#481) as `edit_note` does, and return the row
  plus `created`. The call that creates the note records no restore
  point (there was no earlier state) and, like `create_note`, is never
  quarantined. A note deleted between a call's create check and its edit
  answers `note not found`.
- **Revision dedupe** (#480, `recordRevision`): a write that repeats the
  latest revision records nothing. Frontmatter is compared as jsonb
  stores it: deep equality on its JSON form, so object key order (nested
  too), `undefined` members and Date vs ISO string never count; array
  order and every value do. It used to compare `JSON.stringify` output.
  A repeat is the same state from the same actor (kind and id), or from
  the relay (`collab`), whose store of a recorded state changes nothing.
  An attributed write (`mcp`, `user`) of the state the relay just stored
  is recorded, so an edit through the relay leaves the relay's `collab`
  revision and the attributed one; the `collab` row is never
  re-attributed, since it may bundle a person's typing (#403). Only
  content writes (`create`, `update`) are deduped, against the newest
  content revision: `quarantine`, `proposal` (#475), `restore_point`
  (#482) and the events `delete`/`restore`/`rename`/`revert` (#479) are
  never the baseline, and an event (`recordEvent`) is always recorded.
- **Revision compaction** (#501, `revision-compaction.ts`, migration
  0026): old revisions are stored as a delta instead of a full copy of
  the note. Lossless: every revision keeps its id, `ord`, metadata and
  exact body, so `get_revision`, `note_history` (`bodyBytes` from
  `body_bytes`), revert, `base_rev` merges (any old `rev` still merges),
  restore points, the dedupe baseline, vault export/import (#499) and
  instance backups (bodies written whole, archive format unchanged) read
  what they read before; nothing is deleted. Every read of a revision's
  content uses `revisionBody` (SQL `note_revision_body`). A delta is a
  JSON array of pieces from `diffLines` (a string is literal text,
  `[from, count]` copies `count` bytes of the base's UTF-8 encoding from
  byte `from`; pieces are whole lines, so never inside a character)
  against the nearest older revision of the note stored whole; a base is
  never compacted (one level: a read costs one more row and one patch).
  `note_revision_patch` converts the base to bytea once (a `MATERIALIZED`
  CTE) and copies each piece with a bytea `substring`, so a patch costs
  the size of the result: a 2,400-piece delta on a 1 MB multibyte base
  takes about 57 ms (character offsets, where `substr` walks the text from
  its start for every piece, took about 1.7 s). A revision is
  encoded only when its delta is under half its size and the deltas
  against that base stay under the base's own size; otherwise it stays
  whole and is the next base (about two full copies per segment of small
  edits). **Retention, always whole:** the newest 20 revisions
  (`KEEP_RECENT_REVISIONS`), the revision at the note's `seq`, the
  rebase base (`note_crdt.folded_seq`), `restore_point`, `quarantine`
  and `proposal` rows (a quarantine is rewritten in place when
  continued, so neither is a base), every revision a proposal names as
  its base, and every base. **Job:** durable kind `compact_revisions`,
  payload `{noteId, seq}`, key `compact_revisions:<noteId>:<seq>`,
  inserted in the write transaction when `applyRowChange` moves `seq` to
  a multiple of 25 (`COMPACT_EVERY_SEQ`), woken by `afterCommit`; boot
  queues (not awaited) the notes with more than 45 revisions stored whole
  at their current `seq`, again only after an errored run. Each batch is
  one store transaction under the note's lock (at most 20 revisions or
  about 50 ms) and each revision one UPDATE that checks in SQL that the
  delta rebuilds the body exactly and that the base is still whole (a
  mismatch keeps it whole and logs). **Low priority (#880):** a batch
  waits (up to 5 s) while any `file` or `dir_index` projection is
  pending without an error, and ends early when one appears. Before any
  diff, a revision that grew to more than twice its base (`grew`), or
  whose lines are mostly not lines of its base (`rewritten`, a set lookup,
  about 5 ms for 900 KiB), is kept whole; the line diff is limited to
  5 ms (past it the delta is coarser, never wrong); the run yields to the
  event loop between these steps, and a base's body and line set are read
  once per run. Measured on 900 KiB revisions: an event-loop stall of
  about 6 ms per rewritten revision and up to about 24 ms per diffed one.
  `compactNoteRevisions` returns `{compacted, examined, kept}` (`kept`
  counts `no-base`, `grew`, `rewritten`, `delta`, `mismatch`). **Watermark:**
  `note_revision_compaction (note_id, examined_through)` (FK cascade)
  holds the `ord` of the newest revision a run decided on, written in the
  batch's transaction; the next run starts after it, so a history that
  does not compress (a note rewritten whole each time) is diffed once,
  not again at every run. A revision the retention protected when a run
  passed it stays whole; `expandDependents` moves the watermark back
  before the revisions it stores whole again. Failpoints
  `revisions.compact-before-commit` (the batch rolls back) and
  `revisions.compact-after-commit` (the batch stays): a rerun starts at
  the watermark, so it ends where an uninterrupted run ends. Failures are
  monitoring job kind `compaction`. `purge_revision` runs in a store
  transaction under the note's lock and first stores whole every
  revision built on the one it purges (the FK refuses otherwise).
- **Progressive indexes** (`regenProgressiveIndices`): run on create,
  rename, delete, restore, and on updates whose frontmatter really
  changed (`isDeepStrictEqual`, so key order alone never counts: `jsonb`
  and the collab document order keys differently). A directory with a
  live `<dir>/index` **note** is skipped entirely: that file is the
  user's note, and the generated table must never overwrite or unlink
  it (#384, fixed 2026-10-12). Each call holds `index:<vault>/<dir>` for
  every directory it regenerates (`withKeyLocks`, taken in sorted key
  order) and reads the note list inside the locks, so concurrent writers
  into one folder write its `index.md` in turn and the last write lists
  every note committed before it; an older snapshot written last used to
  leave live notes out (#779). Lock order is `note:` before `index:`
  (every note writer regenerates inside its note locks; nothing takes a `note:`
  lock while holding an `index:` lock).
- **`integrity.ts`** / `pnpm check-notes`: parses every live note's file
  from disk the way `readNote` does and compares it with the note's row.
  Each problem has a kind: `missing-file`, `unparseable`,
  `frontmatter-mismatch` (deep equality, key order ignored; the detail
  lists the differing keys) or `body-mismatch` (exact string; the detail
  gives the first differing offset and both lengths). Exit 1 if any. An
  unparseable note cannot be opened until its file is rewritten; a
  mismatched note reads as the file while search, graph and history use
  the row. CI runs it after the test suite against the suite's database
  and `DATA_DIR` (#578), so a test that leaves a note in any of these
  states fails CI. Tests that damage a note on purpose restore its file
  before they end, and tests that insert note rows without files delete
  their fixture vaults. It also reports
  `orphan-file`: a `.md` file outside dot-directories (legacy `assets/` is also excluded until its namespace migration completes)
  with no `projected_files` row, no live note at its path and (for an
  `index.md`) no live note under its directory, i.e. what the boot orphan
  sweep would move to `.orphans/` (#495). Shared helpers: `compareNoteFile`,
  `vaultMarkdownFiles`, `orphanFiles`.
- **`doctor.ts`** / `pnpm doctor` (ADR-003 S6, #495): `runDoctor({vaultId,
  repair})` returns `{ok, status, checked, counts, problems, pending,
  info}`. Classes
  (`DOCTOR_CLASSES`): `file-missing`, `file-unparseable`, `file-differs`
  (content differs from the row), `file-edited` (same content, bytes not
  the `projected_files.applied_hash`, a hand or `git` edit, Q2),
  `file-unrecorded` (no `projected_files` row for this note) for note
  files and `.trash/<id>.md` whose `file` projection is applied, and for
  recorded generated `index.md` files; `file-orphan`; `conflict-copy`
  (anything in `.conflicts/` that is not a migration copy, below);
  `projection-missing` (no `file` row),
  `projection-failed` (pending with `last_error`), `projection-outdated`
  (`index_version` below `PROJECTION_VERSIONS`); `revision-missing` (no
  revision at `notes.seq`), `revision-differs`; `crdt-bin-differs`,
  `crdt-bin-undecodable`, `crdt-bin-orphan` (`.crdt/<path>.bin`, only
  while `instance_state.collab_migrated_at` is unset and only for bins of
  live notes with no `note_crdt` row, i.e. what the S2b backfill still
  reads; after it, bins are listed as `pending` `crdt-bin`, merged by the
  next boot's roll-forward); `crdt-fold-error`, `crdt-rejected-update`,
  `crdt-tail-stale` (a non-rejected update past `folded_through` older
  than `STALE_TAIL_MINUTES`, 10; younger ones are `pending` `crdt-tail`),
  `crdt-snapshot-differs` (`note_crdt` snapshot ⊕ non-rejected tail
  against the row, only when `folded_seq = seq` and no tail is pending;
  `folded_seq < seq` is `pending` `crdt-rebase`); `fts-stale` (stored `fts`
  against the 0002 expression); `vector-missing` (no blocks of the current
  `seq`, `EMBEDDER_ID` and `CHUNK_VERSION`, and no job, or a finished one
  that left none, #452), `vector-failed` (the `embed_note` job of the current `seq`
  failed); `links-differ` (`note_links` targets and body lines against
  `linkRows(body)`, the rows `replaceLinks` stores; a row without lines, from before
  migration 0031, shows as `<target> (no line)`); for repository files
  (#413; on a run without `--vault`, or that repository's with
  `--repository <id>`) `blocks-missing` (no block of the file's current
  content: no extraction job for it, or one that finished without them) and
  `blocks-failed` (the extraction job of the current key failed), both
  repaired by queueing that job. These carry `repositoryId`,
  `repositoryName` and `fileId`, with `vaultId`/`vaultName` empty.
  Pending projections, embedding and extraction jobs and unfolded CRDT tails are listed
  in `pending`, not as problems. `info` (#908) lists `migration-copy`: a
  `.conflicts/<path minus .md>.<stamp>.md` copy whose bytes equal a
  `.migration/<date>/unparseable/<path>` file, i.e. the projector's copy of
  a file the S2a backfill could not parse and kept itself; once that
  `.migration/` file is gone, the copy is a `conflict-copy` again.
  `status`: `ok` (no problems; `ok: true`), `repairable` (every problem
  is in the repairable set), `broken` (at least one is report-only); the
  CLI exits 0, 3 and 1 for them (2 on bad arguments or the lock). Link
  rows from the extractor before GRAPH-09 (wikilinks in code spans) are
  `links-differ`, rebuilt by `--repair` only (no boot or migration step
  rebuilds links). `repair: true` re-raises only: the
  note's `file` projection reset to `applied_seq = 0` (the projector
  renders it again under the ownership rules, so bytes it did not write
  are copied to `.conflicts/` first; content-equal bytes are adopted),
  a generated index's `dir_index` projections reset, a missing `file`
  projection row inserted, a failed one's backoff cleared, an outdated
  one re-rendered, link rows rederived under the note lock, an
  `embed_note` job inserted or run again however its last run ended
  (`onJobConflict('finished')`; not run in the CLI: the server's worker
  polls). `repaired` is true only when a row was actually changed or
  queued. `crdt-fold-error` and `crdt-tail-stale` are repaired by
  `foldPendingCollab([noteId])` (boot steps 4-5 for that note under its
  lock, only if `notesNeedingFold` lists it), which folds acknowledged
  collab updates from the note's own log into the row; that is the only
  repair that writes a row, and it never invents content. Every other
  class is report-only. The CLI with `--repair` holds the shared instance
  maintenance lock like every writing CLI (exit 2 while
  store-export-legacy or rows-from-files runs); read-only runs take no
  lock. A snapshot read while the server writes: run it idle.
- **`rows-from-files.ts`** / `pnpm rows-from-files` (ADR-003 Q9): first
  (not in a dry run) it clears the leases of pending `file`/`dir_index`
  projections and store jobs and drains them, so a rename or trash move
  committed before the stop has moved its file. Then, for every vault
  directory (or `--vault`), each `*.md` outside dot-directories:
  valid `assets/` notes are included after attachment migration; no live row → `createNote(…, { asImported: true })`
  from the file (the frontmatter as given, no `timestamp` added; row,
  revision, links, projections, embedding job; the projector then adopts
  a file that already is a valid note as it is; one without `type`, which
  the store fills in from the path, is conflict-copied and rewritten), a row with the same content → nothing, a row
  that differs → reported and left alone, a file whose `projected_files`
  owner is a note now at another path or in the trash → skipped (never
  resurrected; this also covers the dry run, which drains nothing), a
  generated `index.md` (no frontmatter) or a file removed during the run
  → skipped, anything the parser or store refuses → `failed`. A
  `.crdt/<path>.bin` beside a created note is listed in `crdtBins` (the
  lost row's editor state; the doctor reports it if it differs). A
  directory with no vault row is skipped, or with `--owner <email>` gets
  a vault row with that id (`Restored <id8>`). Before the drain the real
  run migrates every vault's attachment storage (#1139, as the boot
  does); a vault whose `.asset-storage.json` is `rolled-back` is left as
  it is: not migrated, not scanned, and kept out of the drain
  (`excludeVaultsFromProjector`: its pending `file`/`dir_index`
  projections and store jobs are neither lease-reset, claimed nor run, so
  they stay queued). It is listed in `vaultsSkipped` (the dry run too),
  so it never blocks the other vaults. The real run holds the
  exclusive instance maintenance lock (`holdInstanceLock('exclusive')`),
  so it refuses (exit 2) while a server or writing CLI is up; if the
  lock's connection drops it throws before the next create and after the
  final drain. `--dry-run` reads only and takes no lock. Revisions and
  CRDT history are not recovered.
- **Damaged files** (`sync/crdt-write.ts`, #391): every write loads the
  collab document from the note's file first, so a file that does not
  parse used to block edit and revert too. When the load fails on a
  damaged file, a full replacement (frontmatter **and** body, which a
  revert always is) is written straight to the store and so repairs the
  file; a partial edit is refused with `NoteFileDamagedError` (409),
  since it would have to merge with content that cannot be read.
- **Body size cap** (#491, `size-cap.ts`): one cap on every write path,
  `ELARA_NOTE_MAX_BYTES` (`config.noteMaxBytes`, default 1 MiB =
  1048576), measured as the **UTF-8 bytes of the body** (frontmatter is
  counted apart, next item). `assertBodyFits` runs in `createNote` and `updateNote`
  (REST, MCP, import, the relay's store) and in `writeThroughCollab`
  before the live document is edited, so a refused write never reaches
  editors. A write is refused (`NoteTooLargeError`, an
  `OkfValidationError`) when the body is over the cap **and** larger than
  the body it replaces, so a note stored before the cap can still shrink
  and take frontmatter edits. REST answers 413 `{ error: "note body is N
  bytes (UTF-8); the limit is L bytes (ELARA_NOTE_MAX_BYTES)" }`, MCP
  `create_note`/`edit_note` a `TOO_LARGE` error with the same message and the limit as `rule` (#439),
  import lists the note in `skipped`; a revert to a revision over the cap
  (and larger than the current body) is refused the same way. A rename
  checks every body its link rewrite changes (the note's own self-links,
  then each referrer's) before it writes anything: one over the cap
  refuses the whole rename, with the message naming the note (`renaming A
  to B rewrites its links in C: note body is …`). A referrer that grows
  past the cap between that check and its rewrite keeps its old link (the
  rename has happened; logged as `[rename] …`), and the other referrers are
  still rewritten. Restore of a full-instance backup
  is exempt (`export/restore.ts` inserts rows directly, not through
  `createNote`): dropping a backed-up note would lose it. The transport limit
  (`noteTransportLimit()` = 6 × cap + 64 KiB: a control character is 1
  byte of UTF-8 and 6 of JSON, the worst escaping; plus frontmatter) is
  the Fastify `bodyLimit` of the note create/update routes and `/mcp`,
  and the relay's ws `maxPayload`. In `updateNote` and
  `writeThroughCollab` the cap runs before the write quarantine (#492,
  below): an over-cap body is refused, never kept as a quarantine
  revision (which `revert_note` would then refuse). Before #491, REST
  and MCP refused only at Fastify's default 1 MiB *request* limit (so a
  body under 1 MiB with JSON escaping was refused), import took any size
  and the relay stored up to ws's 100 MiB default (60 MiB froze the
  server ~20 s in the lab).
- **Frontmatter size cap** (#933, `assertFrontmatterFits` in
  `size-cap.ts`): the same `ELARA_NOTE_MAX_BYTES` bounds the frontmatter
  as stored, counted apart from the body and measured as the relay
  measures the rest of a live document (#780): each key's UTF-8 bytes
  plus its value as JSON (`frontmatterBytes`). It runs on the *resulting*
  map, after a per-key merge (#438), so many small merges cannot grow it
  past the cap: in `newNoteState` (create, upsert/append creating a note,
  import) and in `writeNote` after `compute` (REST PUT, MCP
  `edit_note`/`append_note`/`upsert_note`/`revert_note`, dry runs, the
  relay's store), plus the fold's `refusal` and a rename's `type` rewrite
  (`moveNote`). Inside `compute` it runs before any revision can be
  written: in `updateNote` and `writeThroughCollab` before the write
  quarantine (`refuseSuspiciousWrite`), and in `propose` before the
  `proposal` revision, so neither stores an over-cap map. Same rule as the body: refused
  (`NoteTooLargeError`, REST 413, MCP `isError`, import `skipped`: `note
  frontmatter (keys and values as JSON) is N bytes (UTF-8); the limit is
  L bytes (ELARA_NOTE_MAX_BYTES)`) when over the cap **and** larger than
  the stored frontmatter, before anything is written; a note already over
  it can shrink (`removeKeys`, `replace`) and take body-only edits.
  `restore_note` puts a trashed note back unchanged, so it cannot grow.
- **Write quarantine** (`growth-guard.ts`, #492): a stale reload once
  doubled a whole note (#488) and the store wrote it like any edit. A body
  write is checked against the stored body (UTF-8 bytes, linear time:
  ~20 ms for a doubled 1 MiB note). *Growth*: the new body is ≥ 1.9× the
  stored one and the stored one is ≥ 2 KiB (a stub filled in is never
  flagged). *Repeated block*: both bodies are cut into content-defined
  chunks (gear rolling hash over the last 32 characters, cuts at ~1 in 64
  positions, 16..512 characters), so a copy of a passage is cut like the
  original wherever it starts, newline or not; the extra occurrences of
  chunks already in the stored body must add up to ≥ 1 KiB and ≥ half of
  it. MCP `edit_note` and REST `PUT /api/vaults/:id/notes/*` apply both
  rules in `writeThroughCollab` before the body reaches the live document;
  `allowGrowth: true` skips them. The collab relay's store applies the
  repeated-block rule only, inside `updateNote`'s note lock (a human's
  paste in the editor has no override channel; a doubled document is a
  repeated block whatever its size). Create, import, restore, rename and
  revert are not checked (no stored body, a backup, a deliberate restore).
  A suspicious write is not applied: `refuseSuspiciousWrite` records it as
  a `quarantine` revision with the full refused frontmatter and body and
  throws `NoteWriteQuarantinedError` (409 over REST with `quarantined:
  {revisionId, rule, previousBytes, nextBytes, repeatedBytes}`; an MCP
  tool error naming the rule, the revision id and `allowGrowth`). A write
  that continues a quarantine updates that revision instead of adding one:
  the relay keeps the quarantine revision id per loaded `Y.Doc` (a live
  document that stays doubled while someone types), so a document loaded
  afresh after an unload always adds a new revision and a new failure; an
  MCP/REST write continues only an identical retry of the newest quarantine
  by the same actor. `recordRevision`'s
  dedupe skips quarantine and proposal rows. Restore one
  with `revert_note` / the REST revert route. The relay **tells the
  editors** (#784): a Hocuspocus stateless message `{"type":
  "elara-store", "quarantine": {revisionId, rule, repeatedBytes,
  noteBytes, excerpt} | null}`. It is sent to every connection on connect
  (`connected` hook) and broadcast whenever it changes: set by a
  quarantined store, cleared by the next written store. A document loaded
  with `note_crdt.fold_error` set (after an unload or a restart) rebuilds
  it from the repeat check against the row and the newest quarantine
  revision by `ord`. `excerpt` is the first 80 characters of the first
  repeated chunk (`firstRepeatAt`). The editor shows `QuarantineNotice`
  and the status pill reads "Held back". Clients cannot send it: their
  stateless messages go to the default `onStateless`, which relays
  nothing. The typing itself survives a reload through the CRDT log
  (ADR-003: `keepRefusedTyping` appends the refused state with
  `fold_error`), not through the browser's copy.
- **Restore points** (`withRestorePoint` in `store.ts`, #482): the MCP
  write tools (`edit_note`, `rename_note`, `delete_note`, `revert_note`)
  run through `withRestorePoint(vaultId, path, connectionId, write)`.
  MCP is stateless Streamable HTTP (no session id), so a session is the
  connection on that note until it has recorded no revision there other
  than a quarantine or a proposal for `RESTORE_POINT_IDLE_MINUTES` (30). On the first write
  of a session it reads the database clock, then the stored row, and,
  only when the write returns a result, inserts a `restore_point`
  revision of that state attributed to the connection, dated at that
  clock read (so it sorts before the write's own revisions and every
  revision the row can contain sorts before it). It bypasses
  `recordRevision`'s dedupe (kept even when equal to the latest
  revision) and is skipped only when the latest revision other than a quarantine or a proposal
  already is this connection's restore point of the same state; it is
  never `recordRevision`'s dedupe baseline, so the connection's next
  write or delete is still recorded. Writes by one connection to one
  note are serialized (`restore-point:<connection>:<note id>` key lock,
  so also across a rename), so concurrent first writes keep one. A
  restore point that fails to insert (the note was purged in between) is
  logged and the landed write still succeeds. Unsaved relay typing is
  not in it (stored row only). A revert adds its own `revert` row and
  never relabels an earlier one, a restore point included (#479). History lists (`listRevisionPage`, `listRevisionMeta`)
  add `actorName` (the MCP connection's name, null otherwise; anyone with
  edit access to the vault sees it); the History tab labels a restore
  point "Before <name> edited".
- Every mutation is attributed (`Actor {type: 'user'|'mcp'|'collab',
  id?}`), which is what makes `noteRevisions` a real audit trail across
  the UI, MCP, and live-collaboration write paths.

### 5.4 Notifications (`server/src/notifications/`)

One function, `notify()`: writes an in-app row, then **best-effort**
sends an email (failures are swallowed, never block or fail the
request). Five trigger sites: vault shared/revoked, team membership
changed, note reverted, signup approved. No preferences/opt-out exists
— every trigger always fires both channels.
Routes (`routes.ts`), all scoped to the signed-in recipient:
`GET /notifications`, `POST /notifications/:id/read`,
`POST /notifications/read-all`, `DELETE /notifications/:id` (404 for
anyone else's row, 400 for a non-uuid id). The client panel is
`client/src/components/shell/NotificationBell.tsx`: per-row delete, a
close button, and a height-capped panel where only the list scrolls.
`docs/superpowers/specs/2026-07-15-notifications-activity-feed-design.md`

### 5.5 Graph (`server/src/graph/`)

`buildGraph(resources, filters)` is the single function behind both the
vault-scoped and merged-view graph routes, and the MCP `graph` tool —
one implementation, three callers. Nodes are the union of `notes` and
`repositoryFiles` rows. Three edge kinds:

- **extracted** — real links: note wikilinks (including the `repo:`
  form that cross-links a note directly to a file in a specific,
  already-authorized repository) and resolved code imports.
- **structural** — derived groupings: notes by `type`/`tag`, code by
  language (global) or by top-level directory (per-repository — "same
  folder" only means something within one repo). Groups larger than 50
  are **skipped and reported**, never silently truncated.
- **semantic** — pulled from `semanticEdges`, filtered to the live node
  set. A stored edge never crosses a vault or a repository, and joins a
  note and a file only of one owner (D10, #461), so a graph over several
  of a user's vaults or repositories has no semantic edge between them.

Every `GraphEdge` (#558) also carries `directed`, `relation` (`link`,
`import`, `same_type`, `same_tag`, `same_language`, `same_folder`,
`similar`), `confidence` (`resolved`, or a semantic edge's similarity) and
`evidence` as stored (`[start, end]` lines: a link's body-relative lines,
an import's specifier line; the group for a structural edge; null when
unknown and for semantic edges). `EdgeList` keeps a link or import per
ordered pair and relation (a link both ways is two edges; several lines:
the first), a structural or semantic edge per unordered pair (several
shared groups: type, then tag, language, folder; both stored semantic
directions: the higher similarity), so `buildGraph` and `neighborhood`
give the same edges in any insertion order. REST graph routes return these
fields as they are (additive: the canvas reads `source`/`target`/`kind`),
and a link both ways is now two REST edges.

Graph answers follow the content, never the per-database ids (#1006): the
same notes and files give the same nodes, edges and communities in any
database. Nodes are in `nodeOrder` (path in code-unit order, then `code`
before `note`, then the vault or repository name, read by `containerNames`
only when the call holds several of a kind: one path and kind in two
containers of a merged graph); the container and node ids decide only two
containers of one name, the one tie left. An undirected edge names its earlier
end as `source`, and edges sort by their ends' places, then kind, relation
and source (`contentOrder`). Community detection runs
`graphology-communities-louvain` over the undirected projection of the
assembled graph (one pair per unordered pair and kind) on every call, nodes
and pairs in that order, seeded from the nodes' `resourceType:path` keys;
communities are numbered 0, 1, … by their first member in node order.
The community view's `weight` counts the same pairs. No query's row order
reaches Louvain. The merged cross-resource view
additionally requires the resource owner's `mergeable` flag and the
viewing user's own per-resource opt-in — three independent gates, all
re-resolved live.

`filters.edgeTypes` (#426) names the edge kinds to build; the others are
never queried or grouped, so Louvain runs over the kept edges only. The
shared pieces (`noteNode`/`fileNode` and their columns, `repoLinkTarget`
for `repo:`/`code:` links, `groupKeys`, `EdgeList` and the edge
constructors, `STRUCTURAL_GROUP_CAP`) are exported for `neighbors.ts`.

`edges.ts` (#558, ADR-004 §2.8) renders edges for MCP `graph` and
`find_graph_path` as rows `{from, to, directed, kind, relation,
confidence, evidence}`: ends as `{path, in?}` (`in`: vault or repository
name and the first 8 characters of its id, the whole id when two of the
call's share them; only when the call spans several), no ids; undirected rows' ends in
name order; similarity to 2 decimals; evidence `path#La-Lb` (link lines
shifted to whole-file lines by `bodyStartLine(row)` from
`notes/projector.ts`: the lines of `renderNoteFile(row)`, the file the
projector writes; an adopted file keeps its own bytes and may differ), `path#Ln` for an
import, `type:`/`tag:`/`language:`/`folder:` for structural, null for
semantic and for import rows extracted before migration 0031 (`line` null
until the first boot with #453 re-extracts them: their file has `extractor_version` 0). On the budget
ladder a row's `locations` form is one line, `from -> to relation
evidence`. `summarize_concept_chain` (`mcp/prompts.ts`) prints the path's
steps by path and its edges as these `edgeRows` rows by path (#558):
`from -> to (relation, kind, confidence[, evidence])`, `--` for an
undirected edge, no ids.

`resolve-node.ts` (#447) turns a node reference into a node for MCP
`graph`'s `neighborsOf`, `find_graph_path`'s ends, the REST
`/vaults/:id/graph/path` and `/graph/merged/path` routes and the
`summarize_concept_chain` prompt. `resolveNode(resources, ref)` tries, in
order: the id; the exact path (both indexed, the fast path); then one
query per table with the tier as a `CASE` and `count(*) over (partition by
tier)`, limit 11: the path in any case, a note path with `.md` or (for a
ref without an extension) a file path without its extension; a path
suffix on a `/` boundary (`right(lower(path), n + 1) = '/' || lower(ref)`,
for a ref without an extension also against the extension-less file path,
so `store.ts` never matches `store.ts.orig`);
a note's frontmatter `title`. Graph nodes have no symbols, so no symbol
tier. One match is `{node}`; several are `{candidates, next, total}`
(`{path, kind, id}`, shorter path first, then `nodeOrder`; 10 shown,
`next` the 11th as a `limit` + 1 read); none is `{suggestions}` (empty for
a node id, so an id out of reach answers as a missing one): up to 5
paths from a pool of at most 200 per table (same basename without
extension, a folder ending like the ref's, a basename containing it or
sharing its first two characters), ranked by the edit distance between the
ref and the path's last as many segments. Every query is bounded by
`resources` (live notes of its vaults, files of its repositories), which
the caller's access resolved, so neither list can name a node outside its
reach. MCP answers candidates as a budgeted `{end?, matches?, candidates,
truncated}` (`end` for `find_graph_path`, `matches` past 10) and none as
`NOT_FOUND` with `suggestions`; REST answers candidates `200 {end,
candidates, truncated: false | n more}` and none `404 {error, suggestions?}`.

`neighbors.ts` (#426) is the local graph without the whole graph:
`neighborhood(resources, center, {depth, edgeTypes, types, tags, limit})`
walks ring by ring in SQL over the frontier's ids only: links out and in
(`note_links_target_idx`; `repo:` links to a frontier file by reading the
vaults' `repo:`/`code:` link rows), imports both ways
(`repository_file_imports_resolved_idx`), semantic rows on either side,
and the frontier's structural groups counted in SQL (a group over 50 is
skipped and reported in `cappedGroups`, as above). It reads node rows only
for the nodes reached, applies `types`/`tags` as `passesFilters` does (the
centre is always kept), stops at the ring that reaches `limit` + 1 nodes,
and reads the edges among the kept outer-ring nodes in a last round, so
the result is `buildGraph`'s graph restricted to the neighbourhood (the
test compares the two). No Louvain: nodes carry `distance`. The REST
local graph (`getLocalGraph`, `notes/store.ts`) does not use it yet (#472).

`backlinksOf(center, {types, tags})` (#472, same module) lists the links to
a note centre for MCP `graph {neighborsOf}`'s `backlinks` section: one row
of `note_links` per item, `{path, location, context}`, from live notes of
the centre's vault other than itself, matched by the exact path as link
edges are (`note_links_target_idx`), by path (`COLLATE "C"`) then line, at
most `BACKLINK_CAP` (1,000) + 1. Each linking note's `bodyStartLine` turns
its body-relative lines into `path#La` of its file; a row with line 0 gives
the bare path. The section is listed after `nodes` and `edges` when the
centre is a note and `edgeTypes` includes `extracted`, with the ladder
`{path, location}` → `location` → counts per linking note. The REST route
`/vaults/:id/backlinks/*` (`getBacklinks`, `graph/local-graph.ts`) lists one item
per linking note with `links: [{location, context}]`, all from the same
`backlinksOf` rows (the older `getIncomingLinks` is gone: one resolver, so a
listed note always has its lines). The REST `/vaults/:id/local-graph/*` is
`graph/local-graph.ts`: `neighborhood()` (SQL, nearest first then path, at most
50 nodes, `extracted` and `semantic` edges, one edge per pair and kind) in the
shape the client already read; the in-memory `getLocalGraph` of `notes/store.ts`
is gone. **Per-note drift**: `read_note` puts `drift: [{resource, kind,
detail}]` in the head of a first body page when a `[[repo:..]]`/`[[code:..]]`
link or frontmatter `sources` entry of the note no longer holds (`noteDrift`, `checkCodeStaleness(repo, {noteId})`:
the file is gone, its hash changed, or the symbol is missing; no
notification; only repositories the note names and the connection may read are
checked: every readable one for an account token, none for a vault pin; no
query for a note naming none); absent otherwise, so no tool text changed.
Links to a note count by its path, path with `.md` or name (`noteLinkTargets`,
shared by the walk, `backlinksOf` and `buildGraph`: a name stands for one note,
the last path in code-unit order), as the old REST graph resolved them.

**Saved perspectives** (`graph_perspectives`; REST `GET/POST
/graph/perspectives`, `DELETE /graph/perspectives/:id`, and the three MCP
perspective tools) follow one rule set, shared through
`perspective-access.ts` (#550). A vault perspective is listed to the
vault's readers when `isShared` (always to its creator); saving or deleting
one needs **edit** access to the vault (below that: 404 / MCP `not found`);
among editors the creator deletes their own and the vault owner any (else
403 / `owner permission required`). A global perspective (no vault) is
personal: only an instance admin (admin, superadmin, owner role) creates
one, and it is listed to and deleted by its creator only (anyone else, an
admin too, gets 404 / `not found`); `isShared` has no effect on it. A
global perspective whose creator is deactivated is therefore visible to
nobody (users are deactivated, not deleted, so the row stays). The graph
UI hides `+ Save view` and `Delete` from users these rules refuse.

### 5.6 Search & embeddings (`server/src/search/`)

- **`search.ts`**: `searchNotes()` — the single hybrid search function
  used by the UI routes and the MCP `search` tool. Runs four queries in
  parallel (note-keyword, note-semantic, code-keyword, code-semantic;
  six with symbols) and merges them with **Reciprocal Rank Fusion**
  (`k=60`), no score normalization to tune. Keyword hits use Postgres
  full-text search + `ts_rank` + `ts_headline` snippets (see **Keyword
  channel**); semantic
  hits use pgvector's `<=>` cosine-distance operator over partial HNSW
  indexes on `blocks`, one per kind of query, each query's WHERE naming the
  index predicate as SQL literals so the planner uses it:
  `blocks_file_embedding_idx` (`kind = 'file'`, the code file leg) and
  `blocks_symbol_embedding_idx` (`kind = 'symbol'`, the symbol legs) from
  0035, `blocks_note_embedding_idx` (`owner_type = 'note'`, the note leg and
  note semantic edges) and `blocks_code_embedding_idx` (`owner_type =
  'code'`, code semantic edges, which take any code block) from 0036, which
  drops 0035's index over every block. Notes return up to three passages each (#415),
  grouped by note and ranked by their best passage's fused score, with passages best first;
  files retain one hit each, ranked by their `file` block (see **Blocks and the line contract**).
  `findSymbols()` does the same over symbols (keyword: `ILIKE` on the
  whole query, or the symbol's identifier keywords).
  - **Keyword channel** (#455, `search/identifiers.ts`): note legs match
    `notes.fts` (`to_tsvector('english', path || frontmatter || body)`,
    stemmed) with `websearch_to_tsquery('english', q)`, ordered by
    **Fields** and relaxed by **Relaxation** (below).
    Code legs also know identifiers. Postgres' parser keeps
    `parseFrontmatter` as one word (`parsefrontmatt`), a member access
    `fm.parseFrontmatter` or a name `mcp.server.ts` as one host lexeme
    and a path as one file lexeme. So extraction stores identifier
    lexemes beside `fts`. A compound (words joined by `.`, `-` or `::`;
    a word is letters, digits, `_`, `$`) gives its lowercased whole, its
    segments, its `_`/`$` words and their parts (camelCase/PascalCase
    humps, acronyms, digit runs): `fm.parseFrontmatter` →
    `fm.parsefrontmatter`, `fm`, `parsefrontmatter`, `parse`,
    `frontmatter`. These are unstemmed and positionless
    (`array_to_tsvector`), so no stemming touches them. Stored at
    extraction, in the statements it already runs (migration 0052). A
    file's lexemes are every path segment's, the path's dotted tails with
    and without the extension (`src/mcp/server.ts`: `mcp.server.ts`,
    `src.mcp.server.ts`, `mcp.server`, `src.mcp.server`) and those of each
    compound of the content that is not a plain word (plain words are in
    `fts`, stemmed); a minified file gets its path's only, and at most
    20,000 are kept per file. `repository_files.keyword_fts` holds the row's `fts`
    plus them: the code leg's document, stored whole because concatenating
    at query time made the leg about 3x slower on rea's 3,757 files (53-65
    ms against 21 ms for `evidence id`). Symbol
    blocks' `blocks.keywords` hold the lexemes of the symbol's
    `inner_path` only (its file's path is the code file leg's: `server`
    must not find every symbol under `server/`). Both are null until the file is
    extracted again (`EXTRACTOR_VERSION` 6 re-extracts every file at the
    first boot; vectors are reused). A query lexeme longer than 200
    characters (never stored) matches nothing instead of failing the
    leg. The query: each whitespace term matches as its
    English query, or as its identifiers (a plain word unstemmed, unless
    English drops it as a stop word; a compound as one of its spellings:
    its whole lexeme, or its parts joined plain, by `_` or by `-`); terms
    are ANDed. So `frontmatter parse` and `parse_frontmatter` find
    `parseFrontmatter`, and `mcp.server.ts` or `server.ts` find
    `src/mcp/server.ts`. In the symbol leg, whose document is one name
    path, a compound also matches as all its parts, each English or
    unstemmed (`reader.load_body` finds `NoteReader.loadBody`). The code
    leg's document is a whole file, so there a term matches as written: a
    compound never by its parts alone, and a term of several plain words
    (`host/platform`) keeps its English query. Their pieces anywhere in a
    file matched every long document that uses the words, which the fusion
    then ranked above the file defining the name (the benchmark regression
    found on #1014: rea and context-mode lost gold). A query
    with websearch syntax (a `"`, a `-term`, a standalone `or`) keeps the
    English query. The code file leg's document is `keyword_fts` while
    `extracted_hash = content_hash` and `extractor_version >= 6`, else
    `fts` (a sync that changed the content, or older code that
    re-extracted the file after a rollback, until it is extracted again), indexed by GIN
    `repository_files_keyword_idx`, which replaced
    `repository_files_fts_idx`. The leg orders by whole-identifier match,
    then by how many query terms the file's fields hold (below), then the
    English match's `ts_rank` (the order before #455), then the
    keyword `ts_rank`. The symbol leg ORs `keywords` with its `ILIKE`
    (no index: the `ILIKE` reads the repository's symbols anyway) and
    ranks exact, prefix and contains as before, then a whole-identifier
    match, then a parts-only match. So an exact identifier outranks its
    other spellings and its parts within each leg. In the code leg, the rows the English query
    matched keep their relative order except that whole-identifier
    matches and field matches move ahead; in the symbol leg the rows the base matched keep
    their order. A whole-identifier row the English query did not match
    (a member access) can push English matches out of the 30-row cut.
    A code hit's snippet is the English query's `ts_headline`; a file that
    only the identifier keywords match gets the vector leg's snippet (its
    first 200 characters): a headline would highlight nothing and still
    parse the whole file (about 20 ms a file on rea's larger files).
  - **Fields** (#455 part 2): a term in a file's path or in a name it
    declares, or in a note's title or path, ranks above the same term in
    a body. `repository_files.keyword_head` (migration 0059, written by
    extraction beside `keyword_fts`, `EXTRACTOR_VERSION` 7) holds a file's
    path lexemes and its symbols' name lexemes (`fieldKeywords`) with
    their English stems; `keyword_fts` holds them too, so `Foo.bar` finds
    the file that declares it. It counts while `extracted_hash =
    content_hash` and `extractor_version >= 7`, else the file has no
    fields (and ranks as before). A note's fields are its path's words and
    its frontmatter `title`: `notes.field_fts`, generated and stored like
    `fts` (migration 0059), GIN `notes_field_fts_idx`: keyword-only search
    over 20,000 notes takes 44-45 ms with it (computing the fields per
    query took 227-444 ms). Each leg orders its
    AND matches by how many terms their fields match before their body
    rank. Not `setweight` inside `keyword_fts`: `ts_rank` of an AND query
    on positionless identifier lexemes is ~1e-16, and filtering the
    weighted lexemes out of a whole-file vector costs a pass over it per row.
  - **Relaxation** (#455 part 2): a leg relaxes only when its AND query
    matched fewer rows than it keeps (30, so it returned every match) and
    the query has two terms or more, without websearch syntax. One query
    counts, per term, the leg's rows whose fields match it (and, for the
    code leg, whether any file matches it at all, through the GIN index).
    The relaxed rows are those whose fields match the rarest term but that
    do not match every term, ordered by the rarer terms their fields
    match (one bit per term, the rarest highest; a ladder that drops the
    least selective term first; among terms as rare a compound counts as
    rarer, then the query's order), then whole identifier, then rank. They
    come after every AND row of the leg, and in the fusion their rank
    counts from 30, as if the AND list were full, so a relaxed row
    contributes less than any AND row. Fields only, never bodies: a
    question word anywhere in a long file is the evidence that made
    #1014's regression, and relaxing over bodies cost the benchmark
    (local runs of the bench policy: chapters tokens-to-gold 3,692 →
    5,579, context-mode 25,578 → 29,807, gold lost), while over fields it
    gained. A stop word is ignored; a term no row matches is dropped (it
    feeds the trigram leg). `relaxed` is not reported in the answer: the
    MCP `structuredContent` must equal the text (ADR-004 §2.1), so it
    would cost reader tokens.
  - **Trigram** (#455 part 2, `pg_trgm`, migration 0059): the code and
    symbol legs' last resort, when the AND and relaxed queries found
    nothing. A term (of 5 characters or more) that no row matches is
    matched by word similarity (`<%`, threshold 0.6) against file paths
    (GIN `repository_files_path_trgm_idx`) and symbol name paths (partial
    GIN `blocks_symbol_name_trgm_idx`, `kind = 'symbol'`), never bodies;
    a file also by its symbols' names. Ordered by similarity; its rows
    count like relaxed rows in the fusion. So `parseFrontmater` finds
    `parseFrontmatter`. Not run while other rows matched: run whenever the
    leg was short of 30, look-alike names of a long question's unknown
    words cost diagram-design 17 % tokens-to-gold (local run). Notes have
    no trigram leg.
  - **Answer** (#441, #442, #458; ADR-004 §2.3): both return
    `SearchResponse` = `{status, retrieval_mode, degraded, index?,
    results}`, served as is by REST and inside the budget envelope by MCP.
  - **Relevance gate** (#441): each vector leg takes its 30 nearest rows
    (`ORDER BY distance, … LIMIT 30`, which the HNSW index serves) and keeps
    those with cosine distance under `config.searchMaxDistance`
    (`SEARCH_MAX_DISTANCE`, in (0, 2), else a boot warning and the
    default; 0.40 for bge-small, measured on the five benchmark corpora
    as `config.ts` records; 0.8 for the fake embedder).
    Keyword rows
    always count. The gate cuts a suffix of a distance-ordered list, so the
    RRF ranks of the rows it keeps do not change.
  - **Grouped note passages** (#415): the vector leg retains up to three nearest blocks per note.
    Fusion keys note hits by note id and block id; the document-level keyword vote merges into the
    nearest vector passage (or yields one keyword-only hit when no vector passage exists).
    Documents sort by their best passage's fused score, their passages remain adjacent and best first,
    and each note contributes at most three hits. `results` remains a flat array, bounded by `limit`.
    The search overlay keys selections by passage block (falling back to its start line).
    MCP continuation guards retain that passage identity internally even though the response omits `block`.
    `prepare_task_context` deduplicates note paths before selecting its three document excerpts.
  - **Located hits** (#414, `locate.ts`; MCP hits drop `block` and `channel` since #1122: see **Hit diet** below): after fusion, the hits a search returns (at most its `limit`) are
    located, in place and without changing their order or score. Each note passage points at its own `block`
    from the vector leg, else at the innermost block around the best match of the query's terms in the body.
    Its snippet is cut around the best match within that passage (the line with the most distinct terms within 6 lines: `matchTerms`
    are the query's identifiers, their parts and its content words); a code file hit at the innermost symbol
    block around that match, or at the match's line alone; a symbol hit is its own span. `startLine`/`endLine`
    are the lines `read_note` (a note's file, `bodyStartLine` added to the block's body-relative lines) and
    `read_file` take; `heading` the block's `inner_path` (sections and symbols); `tokens` the span's characters
    / 4; `snippet` up to `SNIPPET_CHARS` (200) around the match; `channel` `keyword`, `vector` or `both`. The
    texts are read once per search for the returned hits only; one over `LOCATE_MAX_CHARS` (262,144) is not
    read, and its hit keeps the document-level fields. The block id hashes the owner's id, so it differs per
    database: `mcp-deterministic-answers.test.ts` masks it as the block it names.
  - **Hit diet** (#1122): MCP `search` hits carry no `block` and no `channel`, and MCP `grep` hits no `block` (REST and
    `searchNotes` keep every field; `read_file` and `read_note` still take a `block` target). The fair agent trial's
    traces name a block as a read target 1 time in 368; each hit paid ~26 characters for it, ~20 for `channel`. Under the
    fixed list budget a smaller hit means more hits at the `full` rung. `tokens` stays: it is what reading the hit's
    smallest (enclosing) block would cost, not the line's.
  - **No frontmatter in MCP hits** (#419): the MCP `search` handler drops `frontmatter` from every hit (it was
    42 % of a typical note hit's characters, measured in `mcp-search-hits.test.ts`: 665 to 387); `searchNotes` and
    the REST routes still return it, the client's search overlay shows its tags.
  - **Query router** (#1060, `router.ts`, `structural.ts`): deterministic exact names/paths and anchored
    `who calls`, `callers of`, `what imports`, `references to`, `tests for`, `defined in` questions run before
    retrieval. REST and MCP accept `route: identifier|path|structural|conceptual`; omitted means automatic.
    `conceptual` bypasses lookup and preserves hybrid results and channel/degraded/index metadata. Automatic
    filtered searches stay conceptual; explicit routes apply the same filters within the authorized scope.
    Identifier lookup returns one span with `confidence: 1`, or exact candidates labelled by file/kind with
    `ambiguous: true`, no fuzzy hits. Paths return the file/note with a bounded outline and its truncation.
    Automatic dotted shapes try indexed paths before exact symbols; explicit overrides never switch routes.
    An explicit identifier accepts short names such as `x` or `id` and names such as `find`, with or without
    backticks; automatic query-shape rules are unchanged.
    Structural answers use existing code queries; resolved sites alone enter `results`, textual sites are
    separate `textual` rows. Whole-file imports include modules without symbols. Ambiguous targets are shown
    rather than guessed. Work and responses are bounded; `partial` reports omitted sites/results (the sentinel
    site that proves `partial` is never returned).
    `route` is present when the answer did not take the default conceptual path; absent means conceptual (a plain
    conceptual answer, automatic or the `conceptual` override, pays no tokens for it). Bare words/typos without an
    exact indexed symbol stay conceptual, preserving the original retrieval mode; probing them does not itself
    classify them as identifiers.
    Definition/backtick, path/structural, and forced-route misses, plus over-cap lookups, use `route: conceptual`, `attempted_route`,
    `retrieval_mode: fallback`, and `underlying_retrieval_mode` retaining actual channels (`none` when an empty scope or
    query leaves nothing to search). No miss counts as an exact success. Benchmarks count all four routes (a missing
    `route` counts as conceptual) and attempted-route fallbacks separately. No server LLM or ranking/confidence expansion is involved.
  - **Fusion and exact matches** (#456): `searchNotes` and `findSymbols`
    merge candidate lists with Reciprocal Rank Fusion (`RRF_K = 60`) over a
    fixed window of `CANDIDATES = 30` rows per leg (the population the
    relevance gate calibrates on). A row that is an exact match receives
    `EXACT_BOOST = 1`, so it outranks every fuzzy-only vector or snippet hit
    across legs. Exact means: a symbol name, a file path or basename (with its
    extension), or a note path or title equals the WHOLE query; or equals a
    query term that is itself identifier- or file-shaped (camelCase,
    snake_case, dotted, `a::b`, or `path/file.ext`) AND singled out by the
    asker: written in backticks, or in a query of at most three words
    (`SHORT_QUERY_WORDS`), by any spelling from `identifiers.ts`. A plain word
    never grants the boost, and neither does an identifier merely mentioned in
    a longer question (on the benchmark `SessionDB`, `SKILL.md` and
    `run_command` named in passing pushed the symbol of that name above the
    answer), so a name hit cannot outrank rows that match what the question
    asks (the #1014 failure). A relaxed or trigram row (#455 part 2) never counts
    as exact. The boost is a pure function of the row, and `byScore`'s
    tie-breaks are unchanged.
    For code-shaped queries (#457: at least two independent code signals, or one
    strong one, such as a `file.ext` token; never a plain English word), code
    hits receive a bounded boost `CODE_BOOST = 0.0008` (about 3 RRF positions)
    over documentation, plans and data (`resourceType: 'note'`, or repository files
    with doc or data extensions, `.json`, `.yml`, `.toml` among them, README-type
    names, or under a `doc`, `docs`, `plan`, `plans`, `wiki`, `spec` or `specs` folder at
    any depth). Prose queries are untouched, and a doc that genuinely answers
    the question still wins.
  - **Query vector** (#684): `queryVector` embeds through `embedQuery`, so a
    repeated query text comes from the in-process query-embedding cache
    (§5.11) without running the embedder.
  - **Degraded** (#458): a failed query embedding (`queryVector`) skips the
    vector legs (`keyword_only`, `degraded: {reason: 'embedder_failed'}`);
    a failed leg drops its whole channel (`vector_leg_failed` →
    `keyword_only`, `keyword_leg_failed` → `vector_only`; neither →
    `none`). The failure is logged; the search answers from the channel
    that ran.
  - **Status** (#442): `ok` with any result; otherwise `unavailable` when
    no channel ran, `index_building` when notes, files or repositories
    in scope are pending, `unavailable` when every item in scope failed
    indexing, else `no_match`. `index` comes from `embeddingState()`
    (notes: `embed_note:<id>:<seq>:…` job pending, or no job and no
    blocks of the current `seq`; failed: that job gave up) and `extractionState()` (files:
    the predicates of `countPendingExtractions` and `extractionFailures`;
    repositories with no file whose `sync_status` is `syncing` or that
    were never synced count in `pending_repositories`, those whose sync
    failed count as failed items), read beside the query embedding; left
    out when all zero.
  - **HNSW settings** (#462): every vector leg (`blockLeg`: the note,
    code file and symbol legs of `search` and `find_symbols`) whose scope
    is not read exactly (next bullet) runs in a transaction that first
    calls `setHnswScan(tx, efSearch)`
    (`search/hnsw.ts`, the one helper for every HNSW query): it sets
    `hnsw.ef_search` (200 for search) and, when the installed pgvector is
    0.8.0 or later (`pg_extension.extversion`; an older one refuses the
    `hnsw.` setting), `hnsw.iterative_scan = relaxed_order`, with
    `set_config(…, true)` in one statement. HNSW applies the leg's
    WHERE (scope, `kind`) to the candidates it fetched, so without the
    iterative scan a small repository or vault inside a big instance got
    few or no vector rows once the planner chose the index; now the scan
    goes on, up to `hnsw.max_scan_tuples` (20,000 by default), until the
    leg has its rows. Relaxed order can return rows slightly out of
    distance order: every leg re-sorts its cut. Semantic edges
    (`semantic-edges.ts`) call the same helper with `ef_search` 100.
  - **Small scopes read exactly** (#1035): `blockLeg` first counts the
    blocks (every kind) of the leg's vaults or repositories, stopping at
    `EXACT_SCAN_BLOCKS` + 1 (2,000; an index-only scan of
    `blocks_container_idx`). At or under 2,000 the leg orders by
    `cosine_distance(embedding, q)`, the function `<=>` calls (same
    values), which no index can serve: the planner reads the scope's blocks
    and sorts them, so the leg has every row of the scope that ranks in its
    cut. Over 2,000 it orders by `<=>` with the HNSW settings above. Why:
    the HNSW graph can leave a row that no other node links to (links
    depend on insert order and random node levels; a small repository
    whose files were extracted between a big one's, #497's fair turns, lost
    `small/a.md` in 2 of 12 runs of
    `search-deterministic-vectors.test.ts`), and the iterative scan stops
    after `hnsw.max_scan_tuples`; neither can return such a row. Measured
    on 50,000 file blocks with the HNSW plan: a 20-block scope 88 → 3.2 ms
    (the HNSW scan walked toward the 20,000-tuple budget for rows the
    scope does not have), 2,000 blocks 17 → 5.8 ms, 5,000 blocks would be
    7 → 26 ms (why the cap is 2,000); a scope over the cap pays the count
    only (under 1 ms) and stays approximate.
  - **Total order** (#623): every cut ends in a key that is unique and,
    where it can be, the same on two instances with the same content (ids
    are random per instance). The note keyword leg `ORDER BY rank DESC, path
    COLLATE "C", id`, the code keyword leg its ranks (see **Keyword
    channel**) then `path COLLATE "C", id`; the symbol keyword leg its
    exact/prefix/contains/whole/parts `CASE`, then `path COLLATE "C",
    start_line, id`; vector legs `ORDER BY
    distance, path COLLATE "C", id` (symbols: `path, start_line, id`) at
    the HNSW limit itself (an Incremental Sort over the index scan, which
    still serves it) and again after the gate; the note leg's 200-block cut
    by owner id (a join for the note's path there would cost a lookup per
    block; its 30-note cut goes by path). The final sort: score descending, then
    path by UTF-16 code unit (`compareCodeUnits`), then resource type
    (`code`, `note`, `symbol`: a note and a code file can share a path,
    and a file comes before its symbols), then a symbol's start line, then
    id, so equal scores never depend on
    row or `Map` insertion order. [INFERENCE] HNSW stays approximate and its
    graph depends on insert order: which rows make a vector leg's 30 can
    still differ between instances when distances are close but not equal.
  - **Recency** (#446, owner decision D9 on #930): `since`/`until` (REST
    search and graph, saved perspectives) bound the last change,
    `updatedAt`, never frontmatter `timestamp` (the creation time, which
    edits leave alone). Note legs filter `notes.updated_at`; code
    hits use `repository_files.updated_at` (the last sync that changed the
    file's content: an unchanged hash leaves it) and symbol hits their
    file's, each inside its leg's SQL (see **Filters**). A
    bound goes through `timeBound`: `YYYY-MM-DD` or an ISO date-time
    (`THH:MM`, `:SS`, a fraction cut to ms, `Z` or `±HH:MM`); one without
    an offset is UTC, never the server's time zone; anything else (a
    5-digit year, `2030/01/01`, `2030-02-30`) matches nothing. Both sides compare at millisecond precision (SQL
    `date_trunc('milliseconds', updated_at)`, a JS `Date` in the graph), so
    search and graph agree inside a bound's millisecond. A hit carries
    only `updated`, the UTC day (`YYYY-MM-DD`) of its last change (REST
    and MCP; coordinator decision on #446: a full instant on every hit
    cost ~10 tokens each); MCP drops it with `snippet` at `no_context`.
    Graph nodes and note reads keep the full `updatedAt`. `notes.updated_at` moves
    only in `applyRowChange` (store-tx.ts), when a write changes the row:
    every MCP and REST write, rename, trash and restore, and the CRDT
    fold (`foldCrdt`, so collaborative typing counts once per debounced
    fold); a write that changes nothing leaves it. A current-format backup
    restore and a vault import with `.elara/history` keep the source's
    `updated_at`; a format-1 backup and a plain import take the restore
    time. Note legs are served by the FTS and HNSW indexes and the graph
    filters in memory; no index on `updated_at`.
  - **Filters** (#454): `SearchFilters` = `types`, `tags`, `since`/`until`,
    and `languages`, `kinds`, `path` (REST: `/search`, `/vaults/:id/search`
    and `/repositories/:id/search`, comma-separated lists as the graph
    routes take them, `search/filters.ts`; `find_symbols`' `kind`). Every
    filter applies inside each leg's SQL, before the leg's cut
    (`noteFilter`, `fileFilter`, `symbolFilter`), so a filtered search
    answers with the best matching rows, not what of the unfiltered best
    30 per leg matches; nothing is filtered after the fusion. A hit
    without the filtered attribute is dropped, and a leg none of whose
    rows can match runs no query: code has no tags, notes no language or
    kind, files no kind. `types` is what a hit's `type` shows: a note's
    type, a file's language, a symbol's kind. `languages` is a file's, or a
    symbol's file's, `language`; `kinds` a symbol's kind. `path` is a
    prefix (`starts_with`), or a glob when it holds `*` or `?` (`*` and `?`
    within one segment, `**` across them, `**/` also none; anchored, as a
    POSIX regex). Tags are string elements of a frontmatter `tags` array
    (`?|`), served by `notes_tags_idx` (GIN on `frontmatter -> 'tags'`,
    migration 0043; on 50,000 notes with a tag on 0.5% of them it took the
    keyword leg from 5-8 ms to 1.5 ms and the vector leg from 9-10 ms to
    1.5 ms). An empty list filters nothing. The vector legs keep `blockLeg`'s
    iterative scan: the code and symbol legs add the clauses to their WHERE
    over `blocks` joined to the file; the note leg joins `notes` into its
    200-block cut only when a note filter is set (unfiltered, the cut
    stays a scan of `blocks` alone). The planner may then serve a filtered
    note leg exactly (the matching notes, then their blocks, then a sort)
    instead of from the HNSW index: cheap for a selective filter, about
    50-130 ms for one that keeps every note of a 50,000-note vault (the
    unfiltered leg: 10-27 ms). MCP `search` takes none of these
    (`find_symbols` takes `kind`): `path` alone would cost the reader
    profile 61 characters (~16 tokens) over its 2,000-token budget, already
    at 1,991. `test/search-filters-in-legs.test.ts` has a fixture per
    filter whose matching rows are outside every leg's unfiltered cut.
- **`embeddings.ts`**: an `Embedder` interface with two
  implementations — `LocalEmbedder` (real: Transformers.js/ONNX,
  `bge-small-en-v1.5`, 384 dimensions, mean-pooled, normalized) and
  `FakeEmbedder` (deterministic bag-of-words hash, used in dev/test so
  the suite never downloads a model or touches the network).
  `config.embeddings` picks between them — `'local'` by default when
  `NODE_ENV=production`, `'fake'` otherwise, overridable via
  `EMBEDDINGS`. `LocalEmbedder` runs the model on at most 8 texts at a
  time, each cut to 16,000 characters: the pipeline pads a run to its
  longest text, so one large run costs ~32 MB per text (#404).
  Tokenisation and inference run in one `worker_threads` worker
  (`embedding-worker.ts`, #496), never on the main thread: an ONNX run
  blocks its thread for the whole batch (0.45 s per batch of 8 on a fast
  laptop, seconds on a lab runner), which on the main thread kept
  `/health` and every request waiting while a large file was embedded.
  One worker, one model copy, one batch in flight. The worker costs memory:
  its own V8 isolate and its own Transformers.js runtime and tokenizer
  (cause inferred, not profiled). In the lab's `docker stats` peaks the
  minified-bundle test went from 607/606/614 MiB on `dev` (runs
  38967769916, 39399916561, 38967768712) to 755/758 MiB (39400724898,
  39402040044), about +150 MiB, and the pretty-bundle test from
  1017/1037 MiB to 1324/1239 MiB, about +200 to 300 MiB under load (still
  under the lab's 3 GiB bound). Callers take turns batch by batch
  (round-robin over every active request), so a search query waits for
  one batch per other active caller (the note queue and the extraction
  queue: up to about 2 batches), plus the model load on first use. A worker that exits
  or dies on an uncaught exception fails the request whose batch it was
  running with `EmbeddingWorkerCrashError` (reported as an `embedding` job
  failure, see Error reports and metrics in §8) and the next batch starts a new worker; a batch
  the model itself rejects fails only its request. The worker is unref'd
  while idle, so it never keeps a script alive. It imports nothing from
  the repository, so it loads both under tsx (production's
  `node --import tsx`, inherited through `execArgv`) and under Node's own
  type stripping (vitest).
- **`embedding-queue.ts`**: durable jobs (#494, see **Durable jobs**
  below), kind `embed_note`, key
  `embed_note:<noteId>:<seq>:<EMBEDDER_ID>+chunk<CHUNK_VERSION>` (#453,
  #452, see **Derived-artifact versions**) —
  `scheduleEmbedding()` never blocks the caller (notes/store.ts calls
  it fire-and-forget on create/update/revert); it inserts the job in
  the background and `flushEmbeddings()` awaits that insert and the
  drain. The job writes the note's block set (`notes/note-blocks.ts`, see
  **Note blocks** under **Blocks and the line contract**) for its `seq`: a
  job for a seq the note has moved past is skipped (every write that moves
  `seq` queues that seq's job); the blocks are computed and only the texts
  whose `embed_key` none of the note's blocks has are embedded, outside any
  transaction; one short transaction then locks the row `FOR NO KEY UPDATE`
  (excluding edits/deletes but allowing collab appends' foreign-key checks,
  #1126), drops the result if
  an edit moved `seq` meanwhile, replaces the whole block set (upsert by
  `block_id`, `search/block-rows.ts`, shared with extraction) and records
  `notes.embedder_id` and `notes.chunk_version`. A frontmatter-only edit
  therefore embeds nothing, and an edit in one section embeds that section's
  block(s) only; the note's semantic edges are refreshed
  (`refreshSemanticEdges`) only when a vector was embedded or dropped. A boot-time scan (`scheduleMissingEmbeddings`,
  keyset pages of 1,000, at catch-up priority: a note saved meanwhile is
  embedded first) adds a job (idempotently) for any live note without blocks
  of its current `seq`, `EMBEDDER_ID` and `CHUNK_VERSION` and no job for its
  current key, and re-runs the job of the note's current key if it failed
  with an error (not a `LeaseExpired` crash loop), also when an earlier
  version left blocks. `pnpm reindex` re-runs finished jobs
  (`enqueueEmbeddings(ids, 'finished', JOB_PRIORITY.catchUp)`, behind the
  server's writes; a block whose text is unchanged keeps its vector), then
  rebuilds every node's semantic edges (`semantic_edges` jobs, below): a
  changed model or block text no longer needs it (bump `EMBEDDER_ID` or
  `CHUNK_VERSION`), a restore out-of-band still does. A failure is logged
  and retried with backoff, never stops the drain.
- **`semantic-edges.ts`**: `recomputeSemanticEdges(type, id)` — one
  node's kNN against both notes and code, from its stored block vectors,
  filtered to `similarity >= SEMANTIC_THRESHOLD` (default 0.75), capped to
  `SEMANTIC_K` (default 8) per node, written as the rows the node owns
  (directed, #91) in one statement (rows it no longer has deleted, the
  others upserted). Both sides roll up blocks (ADR-004 §2.5): a neighbour's
  similarity is its best block's to the best of the node's query vectors —
  a note's first 16 blocks in body order (`EDGE_QUERY_BLOCKS`; each is one
  HNSW search per owner type), the file-level block of a file — one row
  per neighbour, `similarity` stored as the double computed (`double
  precision` since migration 0050). Equal similarities go by path, type,
  the name of the vault or repository, then id, strings in byte order
  (`COLLATE "C"`, `byRank`; #1007): only two nodes of one path and type in
  two containers of one name fall to the id. One transaction holds an
  advisory lock on the node (`hashtextextended('semantic_edges:<type>:<id>')`,
  taken by the statement that reads its scope; writes to the note go on)
  from reading its vectors to writing its rows, so two recomputes of one
  node never leave the older vectors' rows.
  **Locking** (#1026, #1027): every vault and repository has a second
  advisory lock (`semantic_edges:container:<id>`). A writer of lists takes
  it shared, in id order, in one statement after its node locks, and holds
  it to its commit: a recompute on every container of its scope and of its
  rows' targets, in the statement that takes its node lock; a merge on the
  containers of its lists, of their rows' targets and of the node, in the
  statement that takes the lists' locks, after them. A writer's write
  statement keeps only rows whose node and target are still live and in
  each other's reach (`inReach`), read in its own snapshot, so a delete or
  a vault move that committed while the writer waited for the locks is
  seen; a reach that grew meanwhile (a vault restored or moved in) is
  filled by that change's refreshes and queued recomputes. A delete
  (`removeSemanticNodes`, a vault transfer) takes its one container's lock
  exclusively before it removes rows or reads holders, so a writer in
  flight commits first and its rows are there to remove, and a writer that
  starts later finds the node gone. An embed's refresh takes its node's
  container exclusively in one statement outside any transaction before it
  reads any list (`awaitSearches`): a recompute in flight that read the
  blocks before the embed committed writes its list first, so the refresh
  sees it among the holders. No deadlock: a delete takes one container and
  waits on no writer's lock; a writer takes the container locks after its
  node locks and then only reads and writes rows whose ends are in them;
  the refresh's exclusive lock is released at once. Edits to a note never
  wait for its recompute.
  **The stored rows are a function of the content, not of the order it was
  embedded in** (#1007, ADR-004 §1.3): each node's rows are its true top-k.
  The search per query vector reads its 100 nearest blocks; when the far
  end of a full window reaches the K-th owner found (or the threshold below
  K), an owner outside could rank among them or tie with the K-th and come
  first by path, so the windows widen to 1,000 blocks, then to every block
  of the scope (`exactNearestOwners`). The note embedding queue and the
  repository extraction queue (the shared mechanism, not two parallel ones)
  queue a `semantic_edges` refresh job in the transaction that writes a
  node's blocks when a vector was embedded or dropped, run it inline after
  the commit and complete it; one that fails there runs again when its
  one-minute lease ends (`queueSemanticEdgeRefresh`,
  `runSemanticEdgeRefresh`). `refreshSemanticEdges(type, id, newKeys)`
  recomputes the node and every live node holding a row to it (its vectors
  moved), then merges it into the lists it now enters through the vectors
  new to it (`newKeys`), in one transaction. Candidates (`enteredBy`, one
  statement): per new vector, the owners of its 100 nearest query-capable
  blocks in the node's reach (any note block, a file's `file` block), plus,
  when every window is full and its far end (the edge) reaches the
  threshold, every node in reach whose stored K-th similarity (the
  threshold below K rows) is at most that edge. Each has a bound from the
  windows (its best block's similarity where a window holds one, the edge
  where none does); only one whose bound reaches the threshold and its K-th
  gets its exact similarity, one lateral subquery over its own query
  vectors (one aggregate over every candidate × new vector pair spilled
  gigabytes for a long note). It enters when it has fewer than K rows, a
  K-th below the similarity, or a K-th of the same similarity whose
  target's tie key comes after the node's. The lists it enters are locked
  in id order (up to 256 per type per transaction), then the container
  locks; the merge statement reads the node and each list again
  (`inReach`): one trashed, purged or moved meanwhile enters no list. Each
  list is changed in one statement: the new
  row in, the last row out. A list whose last row names a node that is
  gone, or that holds the node by then (a recompute that started after the
  holders were read; dropping its last row for a row it has would leave
  K-1 rows, #1027), is recomputed instead. Measured on the chapters tree at 65bdb534
  (1,187 files and 800 notes of one owner, fake embedder at threshold 0.2,
  K 8, the shared test Postgres), base → this, back to back: 54 → 39 ms per
  file of the first push (1 recompute and 7.1 lists merged into per file),
  25 → 29 ms per new note (1 and 2.5), 48 → 126 ms per edited file (13.6
  recomputes: the nodes holding it), 31 → 62 ms per edited note (4.7).
  One content in many files (`def setup(): pass` in `pkg<i>/__init__.py`,
  one push): 100 files flush in 1.21 → 1.56 s pushed in path order, 1.18 →
  1.9–3.0 s in reverse (each file then enters every earlier list); 200 files
  2.44 → 3.5 s and 2.49 → 4.2 s; 2 HNSW scans per file
  (`server/test/semantic-edges-cost.test.ts`). A 300-block note in a vault
  of 10,000 notes (45,000 blocks, threshold 0.75): 3.8 → 0.4 s, no
  temporary file. With exact search the rows left by all of that are those
  of a full rebuild, row for row; with the HNSW plan a few differ (HNSW
  recall, not order). **A delete leaves the rows of the content without
  the node** (#1015): every delete path calls `removeSemanticNodes(tx,
  type, container, ids)` in its own transaction (a note's trash and purge,
  the files a sync removes, a repository delete through
  `deleteRepositoryRecord` for REST and MCP, a vault's trash and purge),
  which takes the container's lock (above), then in one statement deletes
  the nodes' rows and the rows naming them and queues the rebuild job of
  each other node whose rows named one (the holders: about K per node on
  average, each queued once, so a sync that removes 1,000 files queues one
  job set); the edge worker runs them after the commit
  (`kickSemanticEdges`). The enqueue leaves a pending job that has not
  started (it reads the committed state) and runs again one that finished
  or started (a new id, so the run in progress completes nothing). A note
  in the trash, or in a vault in the trash (#1025), has no rows and is in
  no list: it is in no node's reach and reaches none (its recompute writes
  none, and a file's reach is the owner's live vaults). A note's restore
  queues its refresh with every embed key it has
  (`queueSemanticEdgeRestore`), since its kept blocks give its embed no new
  vector, so it re-enters the lists it belongs in as #1007's merge does for
  a new node; a vault's restore queues that of each of its live notes. A
  vault transfer (`transferVaultSemanticEdges`) deletes the vault's notes'
  note↔code rows and queues the previous owner's files that held one, the
  vault's live notes and the new owner's files. Measured on the chapters
  tree at 6be9626c (1,246 files and 800 notes cut from its markdown, one
  owner, fake embedder, threshold 0.2, K 8, the shared test Postgres),
  base → this, the write and then its jobs: a sync removing 1 file 18 → 12
  ms, then 3 holders recomputed in 24 ms; one removing 100 files 16 → 18
  ms, then 359 holders in 2.6 s (7.2 ms each); trashing a note 14 → 12 ms,
  then 2 holders in 14 ms.
  Neighbours come from the node's scope only (D10 on #930, #461): of its
  own type, its vault (a note) or its repository (a file), never another
  one, even of the same owner; of the other type, the owner's repositories
  (a note) or live vaults (a file), never another account's. Each HNSW leg
  filters `container_id = ANY(<scope>)` during its scan, with
  `hnsw.iterative_scan = relaxed_order` (`setHnswScan`, set only where
  pgvector is 0.8 or newer: older versions reserve the `hnsw.` prefix without that setting),
  so the scan goes on past the `ef_search` (100) candidates until it has
  100 blocks of the scope, up to `hnsw.max_scan_tuples` (default 20,000).
  For a small container the planner reads its blocks by
  `blocks_container_idx` and sorts them exactly. Measured on 95,530 note
  blocks in four vaults (PR for #461): a 5,000-note vault (5 %) took the
  HNSW plan and found 160/160 of its 20 notes' 8 neighbours (recall 0.98)
  with the iterative scan, 113/160 (recall 0.71) without; vaults of 500
  and 30 notes took the exact plan (recall 1.0). Migration 0038 deleted
  the edges stored before (100,000 edges: about 150 ms).
  **Jobs** (#1007): durable kind `semantic_edges`, monitoring job kind
  `semantic-edges`. A refresh (above): payload `{nodeType, nodeId,
  newKeys}`, no key, write priority, queued with its lease running (a
  restore's without one, for the worker). The rebuild: payload
  `{nodeType, nodeId}`, key `semantic_edges:<type>:<id>`, each job runs
  `recomputeSemanticEdges` for one node; a delete or a transfer queues
  the nodes it changed at write priority (above);
  `enqueueSemanticEdgeRebuild(rerun)` queues one for every live note and
  every repository file (keyset pages of 1,000, catch-up priority, no
  drain started: the server's job polling or `runSemanticEdgeRebuild`
  runs them). `pnpm reindex` queues them with `'finished'` after its
  re-embed and drains them. Migration 0050 (`when` 1793100000000) makes
  `similarity` a `double precision` (values kept) and queues them once for
  the instances from before #1007, whose edges were each node's top-k
  among the nodes embedded before it; the server drains them in the
  background after boot. Measured: 1,987 nodes (the fixture above) in
  14.8 s (7.4 ms a node); an instance the code before #1007 filled with
  10,512 nodes (the chapters tree pushed to 8 repositories, 1,016 notes,
  45,754 vectors, 83,232 edges): migration 0050 248 ms, its jobs 80 s
  (7.7 ms a node); a vault of 10,000 notes (45,000 blocks) 86 s.

### 5.7 Real-time collaboration (`server/src/sync/`)

- **`collab-server.ts`**: the Hocuspocus relay. Document name is
  `"<vaultId>/~<noteId>"` (ADR-003 S2b; `~` never occurs in a slug, client
  `collabDocName`). A path-named connection (`"<vaultId>/<path>"`, sent by a
  bundle from before S2b) is refused with reason `reload-required` and
  nothing it sends is stored. The relay sends it as a document close and
  then a socket close (code 4426), never as an authentication failure: the
  step-A bundle (`ae6ffb9`) reads any authentication failure as a revoked
  share, while a close is a drop it retries about once a second, showing
  "Offline" and keeping the typing in the browser (#907). The current
  editor shows "Reload to keep editing" for either and keeps the text (and
  its #720 browser copy, which it looks up under both the id name and the
  old path name after the reload). Loading reads
  the note's state from `note_crdt` + `note_updates` (seeding it when
  absent), never a file. A rename keeps every editor connected (same id)
  and moves the note's SSE viewers to the new path (a `moved` event);
  agent presence is looked up by note id. A delete or purge closes the
  note's editors right after it commits (`closeNoteEditors`, close code
  4410, reason `note-deleted`), and `onAuthenticate` refuses a note in the
  trash or purged with the same reason; the editor stops reconnecting, keeps
  the text in this browser and says the note is in the trash (status
  `deleted`). After a restore new connections are let in; a reload brings
  the kept typing back. `onAuthenticate` requires live `edit` access.
  **`beforeHandleMessage` re-resolves access on every inbound Yjs
  message**, not just at connect time — dropping below `edit` mid-session
  drops the next message and closes the connection.
- **A connection ends with its session** (#498). `POST /api/collab/ticket`
  binds the ticket (`tickets.ts`, single use, 60 s) to the user and the
  hash of the session asking; `onAuthenticate` refuses a ticket whose
  session ended or expired since, and keeps the session hash in the
  connection context (a raw session token, as server callers and tests
  use, keeps its own). When a session ends (§5.1) the relay closes every
  document connection opened with it, in every tab, with code 4401 /
  reason `signed-out`, and refuses any message already queued behind the
  close; `beforeHandleMessage` also re-checks the session with its 10 s
  access re-check (expiry, or a delete no event announced). Other
  sessions of the same user are untouched (a password change spares the
  session doing it). The editor (`useCollabDoc`) turns a `signed-out`
  close, or a 401 from the ticket endpoint, into status `signed-out`: it
  stops reconnecting, the editor turns read-only, the text stays on
  screen and in this user's browser copy, which a logout in this browser
  deletes (#720). The SSE live view (`viewers.ts`) ends with its
  session the same way. `onStoreDocument`
  debounces (default 2s) persistence back through the same OKF write
  path used everywhere else; a write that fails validation is logged
  and the last good file state is kept, never corrupted. A store whose
  body repeats a block of the stored note is quarantined (§5.3, #492):
  row and file keep the previous body, the live document and its
  editors keep the text (nobody is reverted or disconnected), the
  CRDT state keeps the typing (the delta stays in `note_updates` and
  `fold_error` says why the row did not take it), and a `collab-store` job failure is
  reported; the next store without the repeat is written normally. A
  store caused by a server body write through a direct connection
  (`writeThroughCollab`, context `directWrite`; its caller ran the check
  or passed `allowGrowth`) is not checked again. The flag is set at the
  end of the write's transaction, so a refused write (a check, an op that
  does not resolve, validation) still gets this check on its connection's
  disconnect store: a document a person doubled stays out of the row (#408).
- **A client that missed a rebase is refused** (#891). A rebase
  (`rebaseLocked` in `notes/store.ts`: the row changed behind the store,
  merged at boot, on a write or on the relay's load) writes the row's
  change as new items of the process's `SERVER_CLIENT_ID` and records them
  on `note_crdt` (migration 0062: `rebase_client`, `rebase_clock`, the
  clock just past them). When that change is a tab's own typing whose items
  a manual restore of `note_crdt`/`note_updates` removed, the tab still holds
  the originals, and syncing both copies would double the text; the relay
  cannot tell them from typing it never saw. So `beforeSync` checks a
  client's sync step 1 (its state vector), which Hocuspocus awaits before
  `readSyncStep1`: a client that holds items the document does not (a clock
  above the document's) and lacks the recorded rebase (less than
  `rebase_clock` for `rebase_client`) is closed with reason `note-rebased`
  before anything is exchanged. A client that only lacks the rebase syncs
  and receives it. The load's own state is flushed from Hocuspocus's
  broadcast batch at the end of `onLoadDocument` (no connection is attached
  yet), so it never reaches the first connection ahead of its sync. The
  editor (`useCollabDoc`) starts over on a new document and offers the old
  one's text as `unmerged`, kept in this browser as a document of its own
  (no shared history, so a later visit offers it again and never merges it);
  the old document's browser copy is deleted once that one is stored.
- **An ack means committed in Postgres** (ADR-003 §5.4 "Append", S3,
  #487; `collab-append.ts`, `appendCollabUpdate` in `notes/store.ts`).
  `beforeSync` runs on every sync-step-2 and update message before
  Hocuspocus applies it and sends `SyncStatus(true)` (what the editor
  shows as saved): the update must decode and apply to an empty scratch
  document (else the document connection closes and nothing is stored),
  passes the size cap, is skipped when the live document already holds it
  (`Y.snapshotContainsUpdate`, a reconnect repeating known items), and
  otherwise `Y.diffUpdate` against the live document is inserted into
  `note_updates` (actor `collab`, `actor_detail.kind = 'collab'`).
  Appends of one note are group-committed: those that arrive while a
  commit runs go together, each batch as a single autocommit statement
  (the instance check, the note re-checked live, the id before the batch,
  one multi-row INSERT; `commitAppends`). The append takes neither the
  note's queue lock nor its advisory lock, so a fold or a write holding
  them never delays an ack. It holds the note's in-process append gate
  (`appendGate` in `note-crdt.ts`) from its ids to its COMMIT, and every materialisation of the note's CRDT
  state holds that gate around its tail read only. The tail read is
  therefore a clean boundary (`lastId`): every lower id is committed and
  seen, every later append gets a higher id. Folds mark `folded_through`
  and compact only up to that boundary, and a server-authored update a
  write appends in its own transaction does not move it, so a row appended
  during a fold or a write stays for the next fold (or boot). A write
  computes its change against exactly the state it read (`compute` runs
  inside the transaction), so typing appended meanwhile merges as a
  concurrent edit and is never diffed away. `lockedNote` takes `FOR NO KEY
  UPDATE`, so an append's foreign-key check never waits for it. A failed insert
  (Postgres down, a lock timeout, maintenance) closes the socket with
  1013 `store-unavailable`: the editor keeps the change unsynced, reconnects and
  resends; a trashed or purged note closes the document unacked and its
  reconnect is refused. If the live apply then fails, `afterHandleMessage`
  marks the row `rejected_at`. The fold into row + revision follows:
  the debounced store (2 s pause, 10 s max), the last tab closing
  (`unloadImmediately: true`), every server write (Invariant W), the
  unload compaction (which folds before it compacts) and boot
  (`foldPendingCollab`; a note whose fold fails gets `fold_error` and a
  failed `collab-store` job, and boot continues). A SIGKILL after the ack
  therefore loses nothing: boot folds the logged update. Lab failpoints
  `collab.after-log-before-ack` and `collab.after-ack-before-fold` mark
  the two crash boundaries. A fold that stores the row (boot, load,
  unload) wakes the projector, so the file follows at once. A reconnect
  that finds the store busy or unreachable (`storeUnavailable` in
  `store-tx.ts`: a busy store, a connection refused, lost or timed out,
  Postgres shutting down or not accepting connections) in `onAuthenticate`
  or `onLoadDocument` is refused with reason `store-busy`, not a
  revocation. `useCollabDoc` shows "reconnecting", keeps the text and
  connects again after 5 s on a new provider, which resends what is
  unsynced; a reconnect ticket that fails with anything but 401/403 is
  retried the same way. Backpressure: a socket with more than 16 MiB sent and not yet
  handled, or a note with 256 appends waiting for its append gate, is
  closed with 1013 (retryable) instead of queueing without end.
- **Size cap on the relay** (#491, `collab-size.ts`): ws refuses a frame
  over `noteTransportLimit()` before reading it (close 1009).
  `beforeSync` refuses a sync-step-2 or update message whose Yjs update
  would leave the body over `ELARA_NOTE_MAX_BYTES` and larger than now
  *before* it is applied: Hocuspocus closes that document connection with
  reason `note-too-large` (code 4413), so the relay never holds or stores
  it. The check does not serialize the note per keystroke: each document
  keeps the body's bytes at the last exact measure (load, each store)
  plus the lengths of every update applied since, an upper bound because
  an update carries its inserted text as UTF-8; only when bound + update
  + Yjs's pending structs passes the cap does it measure exactly, and
  only when still over does it apply the update to a scratch copy (work
  bounded by the larger of the cap and the body). Updates that insert no
  text always pass; a body already over the cap may take an update that
  adds text as long as the result is no larger (an editor's reconnect
  sends its typing and its cuts in one update). The collab ticket returns
  `maxNoteBytes` and `maxFrameBytes` (= `noteTransportLimit()`); the
  editor (`useCollabDoc`) turns a `note-too-large` or 1009 close into
  status `too-large`: it stops reconnecting, keeps the text (on screen
  and in the browser's copy), shows how much to cut (`TooLargeNotice`,
  beside `UnmergedNotice` when both apply) and, once the body fits,
  syncs again on a new provider (the old one would replay its queued
  keystrokes one by one, and on a note over the cap the first that adds
  text is refused alone). When the whole document state would not fit
  through `maxFrameBytes` (the editor's undo history keeps deleted text,
  e.g. an undone paste), it first rebuilds the document from its own
  state: same history, so it still merges, but deleted text and the undo
  history are dropped (the notice says so); the browser's copy moves to
  the new document. **The rest of the document** (#780) is bounded the
  same way, by the same cap and separately from the body: `restBytes` is
  the content of every live item that is not body text (frontmatter keys
  and values as JSON, strings in other root types, embeds, formatting,
  binaries, nested types, and entries of the `body` type's own map: body
  text is only a string item in its list, `parentSub` null, #952), so
  frontmatter can no longer grow without
  limit into the row and the file, and nothing else can grow in the CRDT
  log. Its running bound counts 6× each update's length (the worst JSON
  expansion of Yjs's encoding: `false` is 1 byte encoded and 5 as JSON, a
  control character 1 and 6), so property edits far from the cap measure
  nothing. An update that adds nothing but body text (typing, deletions)
  skips the rest check, as an update without text skips the body's, so
  typing on a note whose frontmatter is already over the cap measures
  nothing either (#947). `addsRest` follows what Yjs will do with the
  update, not what it claims: an update that re-sends an id the document
  holds (Yjs skips it) or holds one id twice (Yjs keeps the last section)
  counts as rest, a decoded item's parent is its neighbour's
  (`origin`/`rightOrigin`) in the document first, then in the update, and
  an item it cannot place counts as rest; the full check then runs.
  The editor measures both parts alike (`client/src/lib/noteSize.ts`),
  `tooLarge.otherBytes` says how large the properties are, and it reconnects
  only once both fit. REST, MCP and import bound frontmatter with the same
  measure (`jsonBytes` from `size-cap.ts`; Frontmatter size cap, #933).
  Before a `note-too-large` close the relay sends the refused connection a
  stateless `{"type": "elara-size", limitBytes, bodyBytes, otherBytes}`:
  the exact sizes of the document it holds (`documentSizes`, which also
  restarts both bounds). "Fits" for the editor is then the relay's own
  rule (#948): each part within the cap or no larger than the relay's
  (`tooLarge.bodyRoomBytes`/`otherRoomBytes`), so a note whose
  frontmatter is stored over the cap resumes once the body is cut, and
  `TooLargeNotice` asks only for the cuts that are needed. Without the
  message (a 1009 close, an older relay) each part must fit the cap.
- **`permission-events.ts`**: an in-process `EventEmitter` bus.
  Every share/team/deactivation mutation calls `emitPermissionChange()`,
  and every session delete announces the ended sessions' hashes on it;
  the collab server and the SSE viewer hub both subscribe and actively
  close any connection that no longer qualifies — this is what makes
  revocation instant instead of "eventually, on reconnect."
- **`viewers.ts` / `routes.ts`**: a separate SSE mechanism for
  **read-only** live viewing — these clients never join the Yjs
  document (no awareness, no cursor identity broadcast), by structural
  design rather than a permission mode.
- MCP-originated edits are written through the *same* live document
  when one is open (`mcp/crdt-write.ts`), so a human editing a note
  sees an AI's edit streaming in like any other collaborator, not as a
  silent external change.
- **`agent-presence.ts`** (#481): agents in the editors' "In this note
  now" row. After an MCP `read_note` / `export_note` (reading) or
  `edit_note` / `revert_note` (editing), the relay adds an awareness
  state `{ agent: { name, activity } }` to that note's document, under
  a client id of its own per MCP connection, but only when the document
  is already loaded (a read never loads one). `name` is the MCP
  connection's label; the token, its hash and the connection id are
  never broadcast. The state has no `user` and no cursor. It stays
  `editing` until the idle timeout after the agent's last write, is
  renewed every 15 s (y-protocols drops remote states after 30 s) and is
  removed after `COLLAB_AGENT_IDLE_MS` (default 60000) without a read or
  write. `beforeHandleAwareness` strips `agent` from every state a
  client sends and drops client updates for an agent's client id, so
  only the relay can put an agent in presence.

### 5.8 MCP (`server/src/mcp/`)

- **Transport**: `POST /mcp` and `POST /elara/mcp` (same handler; unprefixed, not under `/api`). There is no stdio transport. The
  official SDK's `StreamableHTTPServerTransport`, **stateless** —
  `sessionIdGenerator: undefined`, a fresh `McpServer` + transport
  built per HTTP request; auth and permissions are recomputed every call.
  Answers may be cached across connections only under the caching
  contract (§5.11, D7 on #930); MCP search caches unrendered results.
  With no session and no stream, the server can send nothing unasked
  (#436): `GET` and `DELETE` on both paths answer `405` with
  `Allow: POST` and the SDK transport's JSON-RPC error
  (`{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not
  allowed."},"id":null}`), before authentication, and `buildServer`
  overrides the SDK's `listChanged: true` with `false` on each list
  capability it has (`tools`; `resources` when a manual is registered;
  `prompts` when they are registered: not with an allow-list, not on a
  `reader` profile). A list changes only
  with permissions, and the next `tools/list` shows it.
  `test/mcp-list-changed.test.ts` covers both paths.
- **Auth**: bearer token → `resolveMcpToken()` (same live-resolution
  guarantee as everywhere else) → per-connection rate limit
  (`rate-limit.ts`, default 120/min, in-process — see §9). The window
  runs 60 s from its first request; `checkRateLimit` returns `{ok:
  false, retryAfterMs}` (time left in the window, 1-60000) for a request
  over the limit, and the route answers HTTP 429 with `Retry-After:
  ceil(retryAfterMs / 1000)` and a JSON-RPC error (#440): `{jsonrpc:
  "2.0", id, error: {code: -32000, message: "rate limit exceeded for this
  connection", data: <the RATE_LIMITED error envelope: retryable,
  retryAfterMs>}}`, `id` echoing the request's (null for a batch or a
  notification). A 401 is still `{error}`.
- **Scoping** (`server.ts`): an `account`-scoped connection can address
  any resource the user can reach; a `vault`- or `repository`-scoped
  connection is **hard-pinned** — passing a different id throws, it's
  never silently narrowed or widened. The pin is structural (#546):
  every tool is registered through `tool(name, { scope, ids?, ... },
  handler)`, the wrapper resolves the scope before the handler runs and
  hands it the result (`{ vaultId }`, `{ repositoryId }`, `{ resources }`),
  and handlers never call `vaultFor`/`repositoryFor` themselves.
  `server.registerTool`, `server.tool`, `server.registerResource` and
  `server.resource` are replaced on the instance by a function that
  throws, so a tool registered without a declaration fails when the
  server is built; the only resources are the tool manuals (below),
  registered through the bound method. That is a guard against forgetting
  the declaration, not a security boundary: the low-level
  `server.server.setRequestHandler` would bypass it (here it is only
  wrapped, to filter `tools/list` and `resources/list`).
  Scopes: `account` (account tokens only:
  `list_vaults`, `create_vault`, `restore_vault`, `purge_vault`, the two
  vault-preference tools, `list_repositories`, `connect_repository`, the
  team tools, `lookup_user`, the notification tools); `vault` (the note
  and vault tools); `repository` (the repository tools);
  `vault-or-account` (the three perspective tools: a vault token is
  confined to its vault and never sees or creates global perspectives;
  `delete_graph_perspective` applies the pin to the perspective's own
  vault via `ids`, and a pinned token gets `not found` for any perspective
  outside its vault, the same answer as for a missing id);
  `repository-or-account` (`find_symbols`: a vault token is refused, a
  repository token searches only its pin); `vault-or-repo` (`search`,
  `graph`, `find_graph_path`, `orient`, via `resolveResourceSet`). `everywhere:
  true` needs an account token. Ids that come from stored data rather
  than arguments stay inside the pin too: `audit_okf_conformance` on a
  vault token reports every `[[repo:...]]` link as broken without
  looking the repository up (a vault pin reaches no repository).
  `test/mcp-scope.test.ts` takes its tool list from an admin account
  token's `tools/list` (a pinned token's list is filtered, #641), calls
  every tool with a vault-pinned and a repository-pinned token (another
  vault/repository id, no id, `everywhere`), checks that confined calls
  still return their own data, and fails on a tool with no case there:
  **a new tool needs a case there**.
- **Capabilities** (`server.ts`, #548, #549): every `tool()` also
  declares `capability: 'read' | 'write' | 'admin'`, and the wrapper
  checks the connection before the scope: the tool must be in
  `allowedTools` when that is set (`<tool> is not in this connection's
  tool allow-list`), and `access` must rank at or above the tool's
  capability (read < write < admin; `<tool> needs the admin capability;
  this connection has write access ...`). `admin` tools: share/revoke
  (vault and repository), `update_vault`, `update_repository`,
  `delete_vault`, `purge_vault`, `purge_note`, `purge_revision`,
  `connect_repository`, `delete_repository`, `add_team_member`,
  `remove_team_member`, `delete_team`. `write` tools create, edit,
  trash, restore or revert; the rest are `read`. A pinned token is
  `write` unless its owner minted it `admin`, so by default it cannot
  share, update, trash or purge its pin or erase history. A pinned
  token never gets more than its minter's permission on the pin (#649):
  `admin` only for the owner, `write` for an edit share on a vault or
  any access to a repository, `read` for a read-only vault share. An
  explicit `access` above that is refused (403, the message names the
  permission needed); an omitted one takes the pin default (`write`)
  lowered to it. Then the profile (#428): every `tool()` may declare
  `profile: 'reader' | 'writer'`, the smallest profile it is in
  (omitted: `admin` only), and the connection's `profile` must rank at
  or above it (reader < writer < admin; `<tool> needs the writer
  profile; this connection has the reader profile (mint a token with
  that profile)`). `reader`: `list_vaults`, `list_repositories`,
  `browse_vault`, `browse_repository`, `search`, `read_note`,
  `read_file`, `find_symbols`, `orient`, `graph`, `find_graph_path`; `writer`
  adds `create_note`, `edit_note`, `append_note`. A new tool is
  `admin` unless it declares a smaller profile. The profile only
  intersects with the allow-list, access level, scope and pin; it never
  widens them. Prompts are
  not registered for a connection with an allow-list (they read notes
  outside `tool()`) or with the `reader` profile (owner decision on
  #930). `tools/list` advertises only the tools the
  connection can call (#641): in its allow-list, within its access level
  and profile, and of a scope class its scope reaches (`account` tools for account
  tokens only, `vault`/`vault-or-account` not for repository tokens,
  `repository`/`repository-or-account` not for vault tokens). For a
  pinned token it also leaves out every tool whose `pinPermission` is
  above the user's live permission on the pin (#649): `owner` for the
  12 tools whose handler calls `requireVaultOwner` /
  `requireRepositoryOwner` (share listing, share, revoke, update,
  delete, both purges), `edit` for the 12 whose handler calls
  `requireAccess(…, 'edit')` (note writes, `list_trash`,
  `note_history`, `get_revision`, `export_vault`, saving and deleting perspectives),
  `read` (any access) for the rest; a repository viewer meets `edit`.
  The permission is read with one `resolveAccess` /
  `resolveRepositoryAccess` per `tools/list` (skipped for an account
  token or when the static filters leave nothing), so an ownership
  transfer, a share change or a token older than the mint cap is
  reflected on the next request; a user with no access left sees an
  empty list. Every tool
  stays registered, so calling a hidden one still returns the refusal
  above. `listMcpTools()` builds the catalog once from the
  registrations; `test/mcp-tool-capabilities.test.ts` pins the admin
  set and the `owner`/`edit` pin-permission sets (a new tool whose
  handler checks owner or edit permission must declare `pinPermission`),
  `test/mcp-capabilities.test.ts` covers each rule,
  `test/mcp-tool-visibility.test.ts` the filtered `tools/list` and
  `test/mcp-tool-profiles.test.ts` the profiles (exact reader and writer
  sets, refusals, no widening, `admin` for older and API-minted tokens).
  The test registries (`mcp-secret-scan`, `mcp-scope`,
  `mcp-strict-args`, `account-separation`, `mcp-tool-visibility`)
  enumerate an `admin` account token's `tools/list`, which lists every
  tool.
- **Descriptions, manuals and the `tools/list` budget** (#429): every
  tool description is at most two sentences (what the tool does and
  answers, and what picking and calling it needs); details live in the
  parameter descriptions and the manuals. The manuals are MCP resources
  (`manuals.ts`): `elara://manual/conventions` and one per tool family
  (`vaults`, `notes`, `repositories`, `search`, `graph`, `teams`,
  `export`), parsed once per process from
  `skills/elara/references/mcp-tools.md` (the one source; the Dockerfile
  copies it to the same relative path, and the lab counts it as an image
  input). A family manual is the section's opening text plus the entries
  of the tools the connection's `tools/list` shows (`listedTools()`,
  shared with the `tools/list` filter, live pin permission included);
  `resources/list` leaves out a manual with none of them, and reading it
  answers the SDK's own `Resource <uri> not found`. Without the file the
  server logs it once and serves no manuals; tools are unaffected. The
  `tools/list` wrapper also drops what restates a default: the input
  schemas' `$schema` (draft-07; only keywords draft-07 and 2020-12 read
  alike are used) and `execution: {taskSupport: "forbidden"}`, and the
  output schemas' `$schema`.
  `test/mcp-tool-budget.test.ts` measures, per profile, the ADR-004 §2.6
  sum: characters / 4 of `tools/list`, `prompts/list` and the
  `initialize` instructions. It fails a reader account token over 2,500
  tokens (2,000 until #468 raised it, with grep, as the owner decided: the
  list cost is paid once per session and cached, #681) (no prompts on reader, #428; measured 7,984 characters with
  #435's instructions, of which `tools/list` 7,746 and instructions 238;
  7,949 with #434's annotations, 7,676 before) and a writer one whose
  `tools/list` plus instructions are over 4,500 (4,000 until #1090 raised it, after the writer-only text was trimmed to 15,620 characters, 3,905 tokens after the meaning restores of its review; 15,669 with #435:
  15,226 + 443; 15,429 with #434; 15,036 with #433's output schemas,
  14,286 before; its `prompts/list`, 10,042, is reported), reports admin
  (`tools/list` 41,811 with #435, plus 443 of instructions; 42,101 with
  #434; 39,512 with #433, 37,512 before; its ceiling, 43,000, is in
  `mcp-tool-schema.test.ts`), checks the
  `tools/list` bytes are the same on every call and for two vault pins of
  a reader token (a writer or admin list follows the live pin permission),
  and counts each description's
  sentences. `test/mcp-manuals.test.ts` covers the manual scoping (profile,
  pin, allow-list, live permission) and that every tool has exactly one
  entry.
- **Structured content and output schemas** (#433, ADR-004 §2.1, D6
  default): `tool()` answers every success through `answered(text,
  blocks)`: `content[0].text` is the JSON answer, followed by the
  rendered `blocks` as text blocks of their own (`read_note`'s body,
  #445, below; no other tool has one), so clients that show the model
  only `content` lose nothing. When that text is an object (it starts
  with `{`) `structuredContent` is `JSON.parse(text)` with each block's
  text in its key in place of the `{"in": "content[n]"}` marker, so it
  holds exactly what the blocks show (dates as strings) and is the whole
  answer. Bare-array answers (the unbudgeted list tools) carry
  none: MCP's `structuredContent` is an object, and wrapping the array
  would make it differ from the text. A tool may declare `outputSchema`
  (a loose zod object, so other keys pass). The eight `runWrite` tools
  use `WRITE_RESULT_SCHEMA` (`write-result.ts`: `rev` number or null,
  `status` enum, `indexed` boolean; about 250 characters per tool).
  Stable read contracts live in `read-result.ts` (#957): `read_note`
  requires numeric `rev`, `read_file` requires string `hash`, including
  targets, outlines, unchanged answers and session references.
  History/trash validate `truncated: false | {cursor: string | null}`;
  `get_revision` validates its string `id` and `body`. Administrative
  object reads validate their stable typed result field. These are
  intentionally small, meaningful contracts, not empty object schemas:
  omitted or mistyped identities fail the SDK's check. Every other
  answer field is retained unchanged. The SDK validates successful
  results; for writes that is after commit, so every applied, merged,
  conflicted, retry, dry-run, replay and delete answer must fit.
  Errors are the error envelope (#439, below) in `content[0].text` without `structuredContent`:
  the SDK server does not check an `isError` answer, but the SDK client
  checks any `structuredContent` against the listed outputSchema, error
  or not, so `{error}` there would fail on a write tool.
  `test/mcp-structured-content.test.ts` covers these contracts through
  the real client, read variants, every write answer shape and errors.
  `test/mcp-tool-budget.test.ts` measures both actual profile payloads
  and the smallest meaningful excluded schema prototypes.

  **Read schema disposition (#433/#957).** Budgets are the current
  reader **2,500 tokens** (tools/list + instructions, no prompts),
  writer **4,500 tokens** (tools/list + instructions; prompts reported
  separately), and admin tools/list **less than 43,000 characters**.
  The 2,000/4,000 profile bounds in the original #957 text are obsolete.
  No provider-cache hit is inferred from these byte counts.

  | Tool(s) | Meaningful schema | Listing cost, characters |
  |---|---|---:|
  | `read_note` | required numeric `rev` | 117, declared |
  | `read_file` | required string `hash` | 119, declared |
  | `note_history`, `list_trash` | required false-or-cursor continuation | 273 each, declared |
  | `get_revision` | required string `id`, `body` | 147, declared |
  | both `get_*_graph_preference` tools | required boolean `include` | 126 each, declared |
  | `get_vault_preferences` | required string `storageMode` | 133, declared |
  | `repository_status` | required string `syncStatus` | 131, declared |
  | `export_vault`, `export_note` | required string `zipBase64` / `markdown` | 129 / 127, declared |
  | `lookup_user`, `audit_okf_conformance` | required string `id` / numeric `totalNotes` | 115 / 131, declared |
  | `browse_vault` | required string `directory` | 129, excluded |
  | `grep` | required numeric `scanned` | 125, excluded |
  | `browse_repository`, `search`, `find_symbols`, `orient`, `graph`, `find_graph_path` | required false-or-cursor continuation | 273 each, excluded |
  | `usage_report` | required boolean `enabled` | 126, declared |

  The final measurement includes #1132 (`95e02f8a`), not a mixed
  historical harness: reader tools/list 9,649 + instructions 311 =
  **9,960 chars / 2,490 tokens**; writer 16,130 + 443 =
  **16,573 chars / 4,144 tokens** (prompts 10,042 chars, reported
  separately); admin tools/list **42,979 chars**.
  Compared with the #1132 control alone (`95e02f8a`: reader 2,431
  tokens, writer 4,085 tokens, admin tools/list 40,957 characters), read
  schemas add 236 reader characters and all declared read schemas add
  2,073 admin characters.
  Admin would have been 43,030: a meaning-preserving 51-character trim
  of `repository_status`'s description retains sync state/time, queued
  or running extraction, exhausted retries/errors and the freshness
  warning. This brings it below 43,000 without changing any manual.
  After these additions, `grep`'s minimal schema would cost the reader
  2,522 tokens, `browse_vault` 2,523, and each continuation schema
  2,559: every excluded object read is measured against the **current**
  bound. The permanent budget regression recomputes these values from
  the actual SDK listing, so newly available headroom requires revisiting
  the disposition. Native SDK contract verification: 17 tests across
  structured-content, tool-budget and tool-schema; new read regressions
  cover targets, outlines, grep, unchanged/session answers and invalid
  typed identities. No provider model trial was run for this schema
  change.
  Bare-array read answers (`list_vaults`, `list_repositories`,
  `list_vault_shares`, `list_repository_shares`, `list_teams`,
  `list_team_members`, `list_notifications`, `list_graph_perspectives`)
  stay deliberately unschema'd: MCP requires an object output schema
  and object structuredContent. Wrapping them to claim coverage would
  break the accepted wire contract. Errors remain text-only `isError`,
  not a successful result union. No default response size or budget is
  raised.
- **Opt-in long-tail discovery (#431, ADR-004 D14 revisit).** The
  measured control has 63 admin tools versus 15 writer tools; the 48
  long-tail entries cost 25,063 characters on `be1581c5`, or 26,849
  after #1132/#1135 schemas. These are definition bytes, not evidence of
  provider cache hits or of how often an agent uses a tool. D14's
  conditional deferral did not authorize breaking clients that load
  callable functions only from `tools/list`.

  A supporting custom loader opts in with **both** the version-1
  experimental initialize capability `elara/tool-discovery` and
  `Elara-Tool-Discovery: 1` on every HTTP POST. `routes.ts` builds a fresh
  server per request; `server.ts` keeps no mutable token negotiation.
  A second client using the same token without that header retains the
  legacy catalog. Invalid header versions and a header-only initialize
  fail. Reader/writer profiles and explicit allow-lists ignore discovery
  and retain their exact tools; the nine-tool study allow-list stays
  `search`, `find_symbols`, `read_file`, `browse_repository`,
  `repository_status`, `graph`, `find_graph_path`, `grep`, `orient`.

  Eligible opt-in admin connections list their reader/writer core plus
  `tool_search`. It lexically returns bounded actual SDK descriptors
  from the same registry, filtered by `listedTools` (capability, profile,
  scope/allow-list and live pin permissions). A client installs those
  returned schemas in its model's callable tool list. The subsequent
  call uses standard `tools/call(originalName, arguments)` and the same
  registry validation and handler, including output validation and error
  envelopes. Discovery neither executes a generic payload nor widens a
  token. The new `connection` scope covers registry metadata only.
  Default clients still register the original catalog; the optional
  metadata tool is absent unless negotiated.

  The discovery definitions version hashes the full eligible registry,
  including undisplayed long-tail descriptors, plus prompts/instructions.
  Changing a long-tail schema must invalidate the negotiated catalog
  fingerprint even when its bootstrap list does not mention that tool.
  Both manual copies explain the loader requirement. SDK consumer
  regressions cover shared-token/default isolation, strict discovered
  calls, profiles/allow-lists, live pin permissions and bad negotiation.
  Arbitrary LLM clients still need a descriptor loader; successful SDK
  calls alone do not establish automatic model availability. The native
  custom-loader proof below exercises that missing consumer step in a
  separate fixture, outside the unchanged study allow-list. Independent
  GPT review, fresh CI/lab and fingerprinted controls remain closure gates.
  Actual HTTP SDK measurement on the repaired #1132/#1135 stack:
  legacy admin **42,979 chars / 63 tools**, opted-in admin
  **16,997 chars / 16 tools**, the same 443-character instructions.
  The bootstrap descriptor costs 867 characters against the 26,849
  long-tail bytes removed, for **25,982 fewer tools/list characters**
  (about 6,496 tokens by the budget's estimate). This is a definition
  payload comparison, not measured provider cache reuse.
  Five new SDK cases plus the hidden-long-tail definition-version case
  passed across scoped runs. The first pinned-fixture run assumed HTTP
  201 for an API that returns 200; correcting that fixture expectation
  allowed the live permission checks to execute and pass. No production
  refusal or permission condition was relaxed, and no passing full batch
  was rerun to print green.

  **One actual native consumer proof (2026-11-13).** Combined source
  `d5c1a125` (repaired cache `72961238`, #1135, #1136 and discovery)
  used frozen native adapter `043123fe`, coordinator-declared harness
  `9d8ab373f94362d3`, and recorded hashes of the actual imported files.
  `openai-codex/gpt-6.1-sol` over ChatGPT/omp RPC completed one episode:
  **answered, 5 turns, 5 actual MCP calls, 24,767 input / 415 output
  tokens, tokensEstimated=false**. Its calls were `tool_search`,
  `tool_search`, `note_history`, `tool_search`, `get_revision`; the
  model returned the unpredictable code from the earliest revision,
  absent from the current note and the prompt. The loader appended
  actual returned Tool descriptors to the same mutable model toolset
  and dispatched each original name through the same SDK client.
  No commentary JSON was extracted for execution and no result was
  fabricated. Raw phases/events, actual MCP requests/results, fixture
  source, schemas, source hashes, provider provenance and original usage
  remain in `.proof/431-native-discovery/f40a1621-d0d8-4871-9f33-561a8b0f341b/`.
  Reported cache-read/write counters were zero in all turns; no cache-hit
  inference follows. The observed calls left 46 long-tail descriptors unused (24,842
  serialized definition characters); this is inventory cost relative
  to that task, not a separately run legacy-provider comparison.
  The combined SDK inventories measured 42,997 legacy / 17,015
  opt-in characters (the same 25,982-character reduction). This single
  feature-mechanics episode does not substitute for the five-run
  baseline, pool with parent T1, or close phase-3/issue gates.
  The owned fixture DB, server, temporary test and test cache were
  removed; raw evidence stays for independent review.
- **Instructions** (#435): `instructionsFor(profile)` in
  `mcp/instructions.ts` is the `initialize` result's `instructions`
  (`new McpServer(info, {instructions})` in `buildServer`): one constant
  text per profile, with no id, name, date or pin, so every token of a
  profile gets the same bytes (#681). Reader: tools with
  `budget_tokens` (characters / 4) fit it and end with `truncated`
  (`list_vaults` and `list_repositories` take no budget and
  answer bare arrays), the cursor is the only way on, read_note/read_file
  answer their outline with `outline: true` (opt-in: by default it cost
  the premise benchmark more on every suite, #1002) and read parts with `targets` (#416,
  #417: `mcp/read-targets.ts`, `text/targets.ts`; a target is
  `{lines: "a-b"}`, `{block}`, `{heading: "A > B"}`, `{grep}` or, on read_file,
  `{symbol}`, each answered as a `part` text section of `response.ts`
  (`grep`: see Result handles below),
  a miss as a per-target error item; the outline is section 0 and the
  withheld body section 1, so a cursor at 0 pages the outline and one
  past it the body; note lines count over the projected file, D3, with
  `body_start_line`), manuals are
  `elara://manual/conventions` and one per family. Writer and admin (the
  same text) add the whole-`body` merge base (`base_rev`, else this
  token's last `read_note`, paged or not, within `READ_WINDOW_HOURS`,
  24 h, `last-read.ts`) and the retry
  rule, scoped to note writes ("Retry a note write with the same
  `idempotency_key`": only the note writes take the key, admin's other
  writes refuse it). Keyed on profile only: a
  `read`-access token with the `writer` profile also gets the write
  sentence. The reader text fits the 2,000-token budget (1,995 measured
  with #416/#417; 1,993 with #682's `if_rev`, paid for by shorter
  `read_note`, `read_file`, `browse_vault`, `browse_repository`,
  `list_vaults` and `list_repositories` descriptions: the last two lost
  "Account-scoped connections only.", which a pinned token never sees
  because those tools are not listed for it; still 7,970 characters with
  #683's `session_id` on both reads, paid for by `browse_vault`'s answer
  shape and default fields, `browse_repository`'s `{files}` and `path`
  wording and a shorter `if_rev`, all said in the manuals or by the
  parameters themselves; writer 25,540 and admin 51,431 characters, also
  unchanged)
  because the shared `budgetArgs` (`response.ts`) list
  `Default N` and `Next page`, check the budget's 256-25,000 range in a
  refinement instead of listing `minimum`/`maximum`, pinned ids say
  `omit when pinned`, and the read targets are explained once here
  rather than per tool (#423's `grep` costs the reader profile 11 characters net, 7,995 against 7,984 before, 1,999 tokens against 1,996: the `targets` description is `Parts` and a note `path` is `Note path`, with two shorter instruction and description phrases; writer tools/list + instructions 15,483 against 15,512, admin tools/list 41,241 against 41,371). `test/mcp-instructions.test.ts` checks the rules per profile,
  that every manual named is in the token's `resources/list`, and the
  same bytes across two initializes and two vault pins per profile.
- **Unchanged reads** (#682, ADR-004 §2.9): `read_note` and `read_file`
  take `if_rev` (`read-targets.ts` `ifRevArg`, `z.coerce.string()`, so
  the integer `rev` answers give works as sent and tools/list still says
  `string`), the version an earlier
  answer gave: a note's `rev` (`notes.seq`, which writes answer too), a
  file's `hash` (16 hex of `content_hash`, now on every `read_file`
  answer). When it equals the current one the read answers
  `unchanged({rev | hash})`, a `Budgeted` of a head alone, rendered as
  `{"unchanged":true,"rev":N,"truncated":false}` (~11 tokens; `slots` in
  `response.ts` accepts an answer with no sections when there is no
  cursor), for a body, `targets` or `outline` read alike. Rules:
  - Access first: the comparison runs after `requireAccess` /
    `requireRepositoryAccess` (and the token, profile and scope checks of
    `tool()`), so a revoked share answers `NOT_FOUND`, never `unchanged`.
    It is not a cache: the version is read live with the content, so no
    epoch (§5.11) is involved.
  - Notes compare the revision, never the text: a note changed and
    changed back has a new `seq`. `readLiveNote` folds the editors' typing
    first, so unsaved typing moves `seq` too. A new note's `seq` starts at
    1, so `pathHadOtherNote` (`notes/store.ts`) refuses `unchanged` when a
    trashed note has the path or another note of the vault has a revision
    with `from_path` = the path (a rename, a restore elsewhere): two
    lookups of migration 0051's partial indexes, run only when the `rev`
    matches. A matching numeric revision also requires this token's
    observed immutable note identity within 24 hours: either an actual read,
    or a successful MCP audit revision with the same note id, connection
    and exact current `seq`. Failed writes have no committed `seq` and do
    not qualify. Purging removes both kinds of evidence. Without evidence,
    the full content is sent conservatively.
    A blind body edit of an existing note does not invent a merge base:
    it advances only an existing read-derived base. An explicit unchanged
    confirmation records a read, separately from audit-based identity proof.
  - Files compare the per-file `hash`, never the repository `commit` /
    `tree`: `syncRepositoryFiles` updates rows one by one and writes the
    commit and tree at its end, so mid-sync (or after a failed sync) a
    file can change under an unchanged commit or tree. The token encodes
    the index state (owner decision on #1019): while `readRepositoryFile`
    reports `index` (`pending` / `failed`) the answer's `hash` is
    `<16 hex>~pending` / `~failed` and no `if_rev` matches, so an answer
    that missed symbols or the outline is never held past extraction.
  - Only a first page (`page.at === null`) answers `unchanged`: a cursor
    continues the answer it came from, so a file that went back to the
    held hash while the agent paged another version answers
    `CURSOR_STALE` through the text guard, not `unchanged`.
  - An `unchanged` note read moves the connection's base to the confirmed
    rev (`last-read.ts` `confirmRead`, in `rendered`): the agent proved it
    holds that rev, so a later whole-body edit merges from it (a base left
    at an older rev would merge the agent's own `ops` changes in again).
    No body is recorded, since the answer sent none: a base already at
    that rev keeps the body the connection sent with a merged write, and
    an older base takes the revision's text.
  - `if_rev` is in the cursor fingerprint like any argument. MCP `search`
    also accepts it, using an opaque scoped revision (§5.11); graph does not.
  `test/mcp-read-if-rev.test.ts`.
- **Session references** (#683, ADR-004 §2.1, §2.9, D7):
  `read_note` and `read_file` take `session_id` (`session-reads.ts`
  `SESSION_ARG`: 8-64 characters, checked in a refinement, described as
  "Yours; repeats come as `same_as`"; the conventions manual says the
  rest). Under it a passage the session already got is sent as a
  reference. The transport stays stateless: the memory is in Postgres
  (§5.11 **Session memory**), so it works across instances.
  - Passages: each text section with lines (`read_note` `body`,
    `read_file` `content`, each `targets` part) and the `outline` and
    `symbols` lists. A text repeats when the session holds the same
    document version (note `rev`, file content hash, without `~pending`)
    with lines covering it, or the same text of the same document at any
    version (sha256 of the lines, 128 bits); a list repeats when the
    session holds the same list. A reference is used only when it is
    shorter than the text it replaces.
  - Shape: every session answer adds `call` (its number in the session)
    to the head. A repeated text is `same_as: {call, loc, rev | hash}`:
    the call that sent it, `path#La-Lb` in that call's numbering (the
    path for a list) and that call's version. A part keeps its
    `{target, lines}` with `same_as` in place of `text`; a body, content
    or list is `{"same_as": …}` as the value of its key, and `read_note`
    sends no body block then. `response.ts`: a section's `ref` is shown in
    place of its content and counted as shown whole; the section keeps its
    text, so cursor guards are unchanged.
  - Only a first page refers: a cursor page sends what it shows in full
    (and remembers it). A cursor issued after a reference carries the
    referenced section indices (`r`, round 1 of #1031); `slots()` treats
    them as finished (`start: -1`) and `compose` leaves them out, so a
    later page neither announces (`next`) nor resends them. A reference
    frees budget, so a session page can show more than the same call
    without `session_id`: its `truncated` and cursor differ accordingly.
    `session_id` is left out of the cursor fingerprint (`UNBOUND_ARGS`),
    so a cursor continues with or without the session; continued without
    it, a cursor that carries `r` still leaves those sections out (the one
    exception to "without `session_id` every answer is in full": the agent
    repeats the first call without `session_id` to get them). A cursor without
    a reference has no `r`: the bytes of a no-session cursor are as before.
  - What a page showed whole is remembered after rendering
    (`Budgeted.rendered` gets `Seen`: per section the lines shown whole,
    a line split at a page edge excluded, or whether a list was shown
    whole at `full`).
  - Without `session_id` nothing of this runs and every answer is the
    same bytes as before #683: an agent whose context lost the text a
    reference names re-reads without it. There is no `full` argument;
    leaving the session out is the same at no tools/list cost.
  - Why an argument and not the transport's `Mcp-Session-Id`: a
    transport session lasts as long as the client's connection, not the
    model's context (a client keeps one connection while it runs: Claude
    Code's main agent and its subagents share it, and it outlives `/clear`
    and compaction), so a reference could name a call the model never
    saw. And it is not opt-in: Streamable HTTP requires a client to send
    back the id an `initialize` answer issues on every later request, and
    the TypeScript SDK's `StreamableHTTPClientTransport` (Claude Code, the
    MCP Inspector) does, so every such client would get references
    without asking. A header opt-in has the same lifetime problem, and
    agents cannot set headers.
  - Search and `find_symbols` snippets are not deduplicated yet (#1030).
  `test/mcp-session-dedup.test.ts` (references, changed text, other
  session, token and account, expiry, permission change, pages, caps, the
  no-session bytes, and a scripted session on the repository's own files:
  fewer tokens, the same answers once references are resolved).
- **Cacheable prompt** (#681): what a token is sent before its first
  call opens every agent prompt, and providers bill a repeated prefix at
  a fraction of the price only if its bytes repeat. `initialize`,
  `tools/list` and `prompts/list` are the same bytes for every token of
  one profile, scope and access, whoever minted it, whichever vault it
  pins and on any date: tools and prompts list in registration order,
  and no list or instruction text carries an id, name, date, count or
  build sha. `initialize` answers `serverInfo.version` as `0.2.0+` and
  `definitionsVersion(profile)` in `server.ts`: the first 16 hex of the
  sha256 of the `tools/list`, `prompts/list` and instructions of an
  account token of that profile with admin access, computed once per
  process from the registrations, so it changes only when a definition
  does. It is outside the counted lists and instructions, so the reader
  budget is unchanged by it (7,970 characters, ~1,993 tokens with #682's
  `if_rev`).
  `test/mcp-cacheable-prompt.test.ts` compares the raw bytes of two
  accounts' tokens on two faked dates per profile and scope (account,
  vault pin) and the version against the served bytes;
  `test/mcp-definitions-version.test.ts` checks it stays the same across
  builds and changes when a tool description, a prompt description
  (writer and admin only) or the instructions change.
- **Tool annotations** (#434, ADR-004 §2.6): `toolAnnotations()` in
  `server.ts` derives each tool's MCP `annotations` from its `tool()`
  record; `registerTool` lists them and `McpToolInfo` carries the same
  map. A `read` tool lists `{readOnlyHint: true}` only (MCP reads the
  other hints only for tools that are not read-only; the reads' read
  markers, presence and export security events change nothing a user
  sees). Every other tool lists `destructiveHint` (from the def's
  `destructive: true`; `false` otherwise, written out because MCP's
  default is `true`) and `idempotentHint: true` when the def says
  `idempotent: true`: a repeat of the same call without an
  `idempotency_key` changes nothing more or fails. Destructive: every
  `delete_*`, `purge_*`, `revoke_*` and `remove_*` tool (`tool()` throws
  at registration when one of these names lacks `destructive`, or a read
  declares either flag) and `update_vault_preferences` (its maps replace
  the stored ones, with no history). Note edits, reverts and renames are
  not: every state stays a revision. Not idempotent: tools that create
  a row or start a sync each call, `share_vault` and `add_team_member`
  (a notification each call), and the eight note writes that take an
  `idempotency_key` (an unkeyed repeat can merge again, record a restore
  point or append twice; the key is their retry contract). No `title`
  and no `openWorldHint`: about 20 characters per tool each, against
  the reader budget. The annotations cost 36 characters on a read tool
  and 39 to 62 on the others; reader's budget was kept by dropping
  "currently" from `list_vaults`/`list_repositories` and the second
  sentence of `search` (it repeated the `everywhere` parameter).
  `test/mcp-tool-annotations.test.ts` checks every listed tool through
  the real client against its capability, the destructive and
  idempotent sets against their lists, a reader token's list (all
  read-only) and `listMcpTools()`.
- **Tools** (60, all registered in `server.ts`; parameters and return
  shapes are documented in `skills/elara/references/mcp-tools.md`):
  - *Vaults* (14): `list_vaults`, `create_vault`, `browse_vault`, `update_vault`, `get_vault_graph_preference`, `set_vault_graph_preference`, `get_vault_preferences`, `update_vault_preferences`, `delete_vault`, `restore_vault`, `purge_vault`, `list_vault_shares`, `share_vault`, `revoke_vault_share`.
  - *Notes* (15): `read_note`, `create_note`, `edit_note`, `append_note`, `upsert_note`, `rename_note`, `delete_note`, `list_trash`, `restore_note`, `purge_note`, `note_history`, `get_revision`, `revert_note`, `purge_revision`, `audit_okf_conformance`.
  `note_history` is metadata only and paged (#411): `listRevisionPage()`
  selects id, actor, action, `created_at` and `octet_length(body)`
  (read from the stored value's header, the body is never loaded; one
  more query adds `actorName` for MCP rows, #482),
  keyset on `ord` descending (the order recorded, #825) over
  `note_revisions_note_ord (note_id, ord)`, `limit` default 20,
  max 100, one extra row to know whether older ones exist
  (`truncated.total.revisions` is `">limit"`). The cursor is the
  envelope's (below) at the last row shown, keyed on its `ord`
  (`listRevisionPage()` returns the page's `ords`); the bare `{"ord":n}`
  cursor of #411 and the `{at, id}` one from before #825 are refused as
  invalid, and there is no `hasMore`/`nextCursor` any more (#422). A
  revision recorded while a caller pages shifts nothing. `get_revision` returns one
  revision's frontmatter and body (`getRevision()`, the same query as
  the REST revision route), gated like `note_history`. Both, and the
  REST history list, add `sourceRevisionId` / `fromPath` / `toPath`
  only on the rows that have them (#479; `sourceRevisionId` also on a
  `proposal`, #475), so a plain row costs no more.
  - *Repositories* (13): `list_repositories`, `connect_repository`, `browse_repository`, `read_file` (includes a symbol outline), `repository_status`, `sync_repository`, `update_repository`, `get_repository_graph_preference`, `set_repository_graph_preference`, `delete_repository`, `list_repository_shares`, `share_repository`, `revoke_repository_share`.
  - *Teams & Users* (7): `list_teams`, `create_team`, `list_team_members`, `add_team_member`, `remove_team_member`, `delete_team`, `lookup_user`.
  - *Export, Notifications & Usage* (5): `export_vault`, `export_note`, `list_notifications`, `mark_notification_read`, `usage_report` (admin profile only; **5.12**).
  - *Search & Graph* (8): `search` (with `everywhere` mode), `grep` (regex over note and code lines, #468; **Grep** in §5.10), `find_symbols` (with `refs`: `at`, `references`, `callers`, `impact` over the code edges, #470; **Code queries** in §5.10), `graph` (the community view by default since #426, `aggregate: "none"` for every node, `community` for one community's members, `neighborsOf` + `depth` 1-3 for the local graph from `neighbors.ts`; `edgeTypes` applied before assembly; `limit` keeps the first nodes of the view's ranking (largest communities; most edges, then path; nearest, then path) and the edges among them, `truncated.total.nodes` `">limit"`; filters `types`, `tags`; conflicting arguments are refused; community numbers depend on `types`, `tags` and `edgeTypes`; `cappedGroups` is the whole graph's in the community view and the listed nodes' groups otherwise; `narrow` names `neighborsOf` by id), `find_graph_path`, `list_graph_perspectives`, `save_graph_perspective`, `delete_graph_perspective`.
  - *Prompts*: 20, registered in `prompts.ts`. The five that include note text (`active_project_companion`, `prepare_task_context`, `test_gap_analysis` read bodies; `plan_feature_implementation`, `explain_code_architecture` search snippets) answer with the instruction message first (heading, the note paths, and that the blocks are untrusted data) and then one message per note: an embedded resource `elara://vault/<vaultId>/notes/<path>`, `text/markdown`, `_meta {trust: "untrusted", origin: "note"}` on the content and the resource (#556, **6.1**).
  *(Security invariant: MCP connections cannot create new MCP connections or mint tokens).*
  Every handler is wrapped so thrown errors become an `isError` result
  instead of an uncaught exception. Input schemas are strict
  (#437): `tool()` wraps each zod shape with `strictArgs()`
  (`strict-input.ts`), so the SDK refuses an undeclared argument before
  anything runs, with a message that names it, suggests the parameter it
  probably meant (`content` → `body`, `vault_id` → `vaultId`) and lists the
  tool's parameters; tools/list advertises `additionalProperties: false`.
  A nested object field uses `strictArgs()` too (`save_graph_perspective`
  `filters`); free-form maps (`frontmatter`, the preference maps) are
  `z.record` and accept any key. `test/mcp-strict-args.test.ts` loops
  over every tool.
- **Error envelope** (`mcp/errors.ts`, #439, ADR-004 §2.7): every failed
  call answers `isError: true`, `content[0].text` =
  `JSON.stringify({error: {code, message, retryable, retryAfterMs?, rule?,
  field?, suggestions?}})` and no `structuredContent`. `envelope()` fixes
  the key order and leaves absent fields out (never `suggestions: []`),
  so one refusal is one byte string. A handler throws
  `McpToolError(code, message, extra?)`; `toErrorEnvelope(err)` in the
  `tool()` catch maps it and the domain errors: `CursorError` (its
  code), `OkfValidationError` by its `refusal` (`OKF_INVALID`,
  `ALREADY_EXISTS`) with its `rule` (`SLUG_RULE`, the depth limit),
  `NoteTooLargeError` (`TOO_LARGE`, the limit as `rule`), `StoreBusyError` (its `NoteNotMigratedError`
  included) and `MaintenanceInProgressError` (`BUSY`, retryable), the
  quarantine errors (`QUARANTINED`, the rule), `NoteEditError`
  (`INVALID_ARGUMENT`), `NoteEditConflictError` and
  `IdempotencyKeyReusedError` (`CONFLICT`), a failed query (`INTERNAL`
  `a database query failed (<SQLSTATE>)`, #443: `databaseFailure()` in
  `db/errors.ts` finds a `DrizzleQueryError` or postgres.js
  `PostgresError` in the `cause` chain; drizzle's message is the SQL and
  every parameter, so the driver error is logged with the statement
  alone, `{query}`, no parameters), a Node system
  error (`INTERNAL`, its code only, the error logged), anything else
  (`INTERNAL` with its message). `CONFLICT`, `BUSY` and `QUARANTINED`
  extend ADR-004's list, and `field` its envelope. The SDK's own
  refusals (arguments its schema check rejects, an unknown tool, an
  answer failing its outputSchema) are isError text it makes itself; a
  wrapper on `CallToolRequestSchema` (next to the tools/list one) turns
  every error result `tool()` did not make (a `WeakSet`) into the
  envelope: arguments → `INVALID_ARGUMENT` (`argumentRefusal`: the tool's
  strict schema re-parses the arguments; an unknown key first, `field`
  its dotted path, `suggestions` the names strict-input would suggest,
  else all of that object's keys; an enum's values, a discriminated
  union's tag values for a bad `op`), an unknown tool →
  `NOT_FOUND` (close names among `listedTools()`), else `INTERNAL`; the
  message is the SDK's without `MCP error -32602: Input validation
  error: `. The same wrapper refuses a NUL byte (U+0000) in any string
  or object key of the arguments before the SDK's check, for every tool
  (#443, `findNulByte()` in `nul-bytes.ts`): `INVALID_ARGUMENT`, `field`
  its dotted path (a key: the key's own path, the NUL shown as `\0`, e.g.
  `frontmatter.k\0`), message `<field>: NUL bytes (U+0000) are not
  allowed` (` (in a key)` for a key). Postgres `text` and `jsonb` cannot
  hold one; other control characters (tab, LF, CR and the rest) are kept.
  Every other request the override sets (prompts/get, resources/read)
  answers a NUL in its params as JSON-RPC InvalidParams and a failed
  query as InternalError `a database query failed`. REST does the same
  in app.ts: a root `preValidation` hook answers a NUL in path params,
  query string or parsed body with 400 `{statusCode, error, message,
  code: "INVALID_ARGUMENT", field}` (`params.<name>`, `query.<name>`, or
  the body's field path). A route that handles a NUL in its body itself
  names those body paths in its `config.nulBytesAllowed` (`*` any key or
  index, `''` the whole body): the MCP routes `['']` (the MCP answer
  above), agent push `['files.*.content']` (`syncRepositoryFiles` strips
  NULs from file content and hashes the bytes as sent; paths and
  `currentPaths` stay checked). Multipart uploads are streams, not
  walked. The error handler answers a failed query 500 `a database query
  failed` in every environment. Suggestions only from what the caller reaches: a `note not
  found` after the access check carries `closest()` of
  `nearbyNotePaths()` (live paths of that vault directly in the same
  folder, and with the same last segment anywhere, each query up to 500;
  at most 3 shown), while the access check's
  own `not found` has none, so another account's id answers exactly
  `{"error":{"code":"NOT_FOUND","message":"not found","retryable":false}}`
  like a missing id (`account-separation`). The owner-only checks
  (`requireVaultOwner`, `requireRepositoryOwner`, `requireTeamOwner`)
  answer that same `NOT_FOUND` for a container the caller cannot reach
  (a team it is not a member of) and `PERMISSION_REQUIRED` only for one
  it can see. A graph node reference (#447, `graph/resolve-node.ts`)
  that names several nodes is a successful candidates answer, not an
  error; one that names none is `NOT_FOUND` with in-reach `suggestions`.
  `rateLimitedError(ms)`
  is the `RATE_LIMITED` envelope `routes.ts` sends as JSON-RPC
  `error.data` with HTTP 429 (#440, **Auth** above). Write statuses stay
  results: `status: 'retry'` (`write-result.ts`), `merged`,
  `conflicted`. `test/mcp-errors.test.ts` covers the code families,
  `retryable`, scoped suggestions and the wrapped SDK refusals.
- **Budgets and the response envelope** (`response.ts`, #420, #422;
  ADR-004 §2.1): a tool registered with `budget: 'list' | 'read'`
  (`browse_vault`, `read_note`, `list_trash`, `note_history`,
  `get_revision`, `browse_repository`, `read_file`, `find_symbols`,
  `graph`, `find_graph_path`) gets `budget_tokens` (256-25,000; default
  2,000 for lists, 4,000 for reads) and `cursor` added to its schema by
  `tool()`. Its handler returns a `Budgeted` answer, a head of fixed
  fields plus sections, and `tool()` renders it with `render()` at the one
  serialisation point:
  - Sections: `keyset` lists (the handler starts after `Page.after()`,
    the cursor's path/`ord`/offset; `browse_*` by path in code-unit
    order, `note_history` by `ord`, `list_trash` by offset), `ranked`
    lists (the whole ranking recomputed per page, offset plus a guard:
    `find_symbols`, `graph`, `find_graph_path`, `read_file`'s outline) and
    `textSection` (a body or file cut at line boundaries; a line longer
    than a page is split). A `block: true` text section (`read_note`'s
    body, #445) is not a JSON string: `compose()` puts the marker
    `{"in": "content[n]"}` (n = 1 for the first block) in its key and
    returns this page's text, unescaped, as a block that `answered()`
    sends after the JSON, an empty one included (the shape is fixed).
    `fill()` counts its lines by their raw characters, other text by
    their JSON-escaped length.
  - `browse_repository` (#424) pages in SQL, not in memory:
    `listRepositoryFilesPage` (`repositories/store.ts`) reads `BROWSE_PAGE`
    (500) + 1 files after the cursor's path, `ORDER BY path COLLATE "C"`,
    and its `path` folder is the `COLLATE "C"` range `folder/` ≤ path <
    `folder0` (`.`, empty and repeated `/` segments dropped, #1102; a folder that holds no file is `NOT_FOUND` with near folders from `folderProbe`, a file's path says so; `read_file` and `grep` read `./` and `/` paths the same way, and `read_file` of a folder says to browse it).
    The index `repository_files_repo_path_c` (`repository_id`, `path
    COLLATE "C"`, migration 0029) serves both: the unique
    `repository_files_repo_path` is in the database collation. Past 500
    files `truncated.total.files` is `">500"`; `narrow` names the three
    largest folders one level below `folder` on the page. `path` is in the
    cursor's fingerprint, so a cursor from another folder is refused. The
    REST `GET /repositories/:id/files` keeps `listRepositoryFiles`: every
    file, unordered, no paging.
  - `orient` (#534, `mcp/orient.ts` over `repositories/orient.ts`) answers
    where to start, at most 10 entries per list (`ORIENT_ENTRIES`), one
    level (`path`) at a time. Repository: `repositoryMap` ranks the symbol
    blocks under the folder by `refs`, the `resolved` `call`/`reference`/
    `import` rows of `code_edges` (#469) from other, non-test files
    (`TEST_PATH`, code-edges.ts, is used in SQL; `test` rows and test-file
    sources never count, test-file definitions are not listed), plus the
    `query`/`focus` bonuses (20 for a definition under `focus`, 5 per use
    from a focus file, 10 for a query word in the name, 5 in the path),
    ties by path (`COLLATE "C"`), line, `block_id`; the `folders` list is
    the same rows grouped one level below the folder. Vault: `vaultOutline`
    ranks the live notes one level below the folder by the `note_links`
    rows from other notes of the vault. Uses guessed by name alone (`textual`,
    not a member of an unknown receiver) count half in the score and show as
    `guessed` (Python and Go cross-file calls are only ever guessed). The
    `symbols` list is a `keyset` section (11 fetched for the `">10"` total, the
    cursor holds the offset the next ten start at; it is last, bound to the
    call's scope like every cursor); `folders` and `outline` are `ranked`
    lists of ten with a `">10"` total and no cursor (a deeper level is a
    `path`): a list that pages ends its page (response.ts `fill`), so were they
    paged they would hide the definitions. The sections fit the budget by the
    ladder; no ranking or response code is shared with `search`.
  - `find_symbols` with `refs: "explain"` (#675, `mcp/explain.ts`, data in
    `repositories/explain.ts`) composes the code questions with the notes that
    cite the definition's file in one answer: the definition (`symbol`, `at:
    path#La-Lb`, declaration line, the head's `commit`/`tree`), `callers`
    (`codeSites`, member guesses left out), `tests` and `cites`, three
    `ranked` sections the ladder packs. `cites` computes up to 50 distinct
    readable note candidates for literal result filtering and lists the first
    five, one location per note. Repeated links cannot crowd out another note.
    Supported `repo:`/`code:` spellings resolve before selection, in deterministic
    note-path/vault/link order; context/frontmatter load only after that bound.
    The link's lines become whole-file note locations. Item-level compaction
    retains `vault` so equal paths in different vaults stay distinguishable;
    count groups retain vault identity too. Account tokens use
    `listAccessibleVaults`, pinned tokens see no notes. `fresh` remains note
    `updated_at` >= file `updated_at`. The MCP-only `explain`
    value is not in `REFS`, so the REST `code-refs` route does not take it.
  - `find_symbols` with `overlay` (#676, `mcp/overlay.ts` over
    `repositories/overlay.ts`) answers on base + overlay without writing:
    `parseOverlay` reads a `git diff --no-renames` (200 KB, 50 files;
    renames and binaries refused), `overlaySymbols` applies the hunks to the
    stored content of the changed files with every context line checked
    (`OverlayError` -> `INVALID_ARGUMENT` on `overlay`) and runs the
    existing `extractStructure` on the result in memory, and `overlayHits`
    drops the base hits of the changed files and merges the lexical matches
    (exact name first, then the rest, then the base hits: an overlay hit is
    never pushed out by a full page of base hits); `OVERLAY_MAX_PARSED` (2 MiB)
    bounds the source parsed per call and `extractStructure` runs with
    `edges: false`; files not in the index are `skipped`, a diff whose `index`
    blob differs from the stored content's git blob id is `stale`. The base search is asked for
    `OVERLAY_SPARE` more hits for what is dropped. No blocks, edges or
    versions are written; `server/src/search/**` is untouched. The head's
    `commit`/`tree` is the base and `overlay: true` says it was used.
    With `changed_since` (#471, `mcp/changes.ts` over `repositories/changes.ts`)
    it lists the files changed after a commit or a date instead, from the
    index's own history: `syncRepositoryFiles` records a `repository_versions`
    row (commit, tree, `indexed_at`; `repositories.version_seq` counts them)
    whenever a sync changed files or the commit; each path it added,
    modified or deleted goes to `repository_changes` in the transaction of
    that file's write, under the next `seq`, so a sync that stops midway
    leaves its changes for the next one (migration 0063). The last
    `VERSIONS_KEPT` (200) versions are kept. The backup does not carry them
    and `onRestore` resets `version_seq` to 0. A
    repository's first version is a baseline with no changes (migration 0063
    gives existing ones a baseline). The git mirror is depth 1, so this is not
    git history and dates are sync times. The versions after the one the commit
    or date names are folded per path in SQL and paged by path like the plain
    listing; a commit no version recorded is `INVALID_ARGUMENT`.
  - Vault and repository id arguments (#1101) are listed as UUIDs but
    checked by `idRefusal` in `tool()` (`mcp/server.ts`), not by the schema:
    a pinned connection's wrong id is refused naming the pin
    (`suggestions: ["<id> (<name>)"]`), an account connection's malformed id
    is `INVALID_ARGUMENT` and an id it cannot see `NOT_FOUND` (both with up to
    5 of its own accessible ids, by name then id). A pinned connection's refusal
    names only its pin (`TOOL_NOT_ALLOWED`, malformed or not), and an id of the
    other kind is the scope refusal with no suggestions. The accessible ids are
    read only on a refusal.
  - `browse_vault` (#425) pages in SQL the same way, one code path for
    the root (the empty folder) and a folder (`notes/store.ts`), reading
    only the page: `browseNotesPage` reads 500 + 1 live notes after the
    cursor's path, either directly in the folder (`recursive` false: the
    note's folder `coalesce(substring(path from '^(.*/)'), '')` equals
    `folder/`, `''` at the root; index `notes_vault_dir_c_live`) or under
    it (`recursive: true`: the `COLLATE "C"` range `folder/` ≤ path <
    `folder0`, the whole vault at the root; index
    `notes_vault_path_c_live`). One level also lists
    `browseSubfoldersPage` (section 0) before the notes (section 1): a
    skip scan of `notes_vault_dir_c_live`, one probe per subfolder from
    `folder/name0`, so subfolders come in the order of `name/` (`docs-old`
    before `docs`) and the cursor resumes after a name; each subfolder's
    note count is one range count of `notes_vault_path_c_live`. A folder
    (not the root) adds `indexContent` (section 2: its own `index` note,
    else `renderDirIndex` over `folderIndexRows`, the folder's rows). A
    page starting past a section does not query it. Items are `{path,
    title}` (title = `frontmatter->>'title'`, else `name` when missing or
    empty) unless `fields` picks from `BROWSE_FIELDS` (id, path, title,
    type, name, tags = `frontmatter->'tags'`, updatedAt; `path` always);
    never body, frontmatter or embedding. The schema normalises `fields`
    to allowlist order without repeats, so `path`, `recursive` and the
    set of `fields` are in the cursor's fingerprint. Both indexes are
    partial on live rows (migration 0030); the expression in
    `browseNotesPage`/`browseSubfoldersPage` must match the index's.
    REST's `listNotes` (tree, audit, export) is unchanged: every note,
    whole.
  - Size: `approxTokens` = `ceil(text.length / 4)`, the premise
    benchmark's estimate (it undercounts a real tokenizer by roughly
    10-20 % on code and JSON and 1.3-4x on Persian or Chinese text; kept
    because it is what the benchmark gate measures, ADR-004 §5); the rendered
    answer, the JSON plus every block and one separator character per
    block (`charsOf`; the benchmark's lab client joins blocks with a
    newline, so both count the same), stays within the budget
    (items dropped whole from the end, a refill loop accounts for the
    `truncated` block), except that a text which would show nothing
    shows its first line (split when longer than the page), so paging
    always moves on. The ladder and the `budget_tokens: N` suggestion
    measure the same total.
  - Ladder (#421, ADR-004 §2.1): `render()` tries `full`, `no_context`,
    `locations`, `counts`, `total` in order, one level for the whole
    answer; a level no list on the page defines is skipped. An item level
    is kept when the page fits and did not stop inside a list, or the
    list it stopped in could show `min(MIN_ITEMS = 5, items left)` at
    that level on a page of its own (so a list crowded out by an earlier
    section starts the next page instead of stepping down). `counts` is
    kept when it fits; `total` always is (a head larger than the budget
    is the one way over it). A section's `ladder` gives its forms:
    `no_context` and `locations` map an item (a missing form falls back
    to the level above), `group`/`weight` key `counts`. At `counts` a
    list is `{group: n}` (keys in code-unit order) and at `total` `n`,
    over the items from the page start; no item is shown (`shown` 0,
    everything `dropped`), lists issue no cursor, and text after a
    counted list is left out (counted); a text before the counted lists
    that did not fit keeps its cursor (`read_file`'s content beside a
    counted outline). Text is never laddered. Below
    `full`, `narrow` starts with `budget_tokens: N`, the budget measured
    to show `min(5, left)` items of that list at `full` (omitted over
    25,000), and `truncated` is never `false`.
  - Forms per tool: `list_trash` notes `{id, path, type, name}` → path →
    per folder (`folderOf`, `.` at the root); `browse_vault` notes the
    asked fields without `tags`/`updatedAt` → path → per folder; directory
    `subdirectories` → name → `{name: notes under it}`;
    `browse_repository` files `{path, language}` → path → per folder;
    `note_history` revisions `{id, action, createdAt}` → id → per action;
    `find_symbols` results without `snippet` → `path#La-Lb` (`location`,
    ADR-004 §2.2) → per file; `graph`/`find_graph_path` nodes `{id, path,
    type, community}` (`distance` for `neighborsOf`; community nodes `{id,
    community, size}`) → `{id, path}` (`{id}`) → per type (`communities`),
    edges → per kind;
    `read_file`'s outline → per kind.
  - `truncated` is always the last key: `false`, or `{shown, total,
    dropped, level, cursor, narrow}`, counted from the page start
    (`total` `">n"` from a limit + 1 fetch). A `ranked` section's `limit`
    bounds the whole ranking (`find_symbols`, `graph`'s nodes): past it
    there is no cursor (a larger limit shows more), and the page goes on
    to the next section, so `graph`'s edges among the kept nodes follow.
  - Cursor: base64url JSON `{v: 1, t: tool, f, k: {s, p}, g?}`. `f` is 16
    hex of sha256 over the canonical arguments without `cursor`,
    `budget_tokens` and the id arguments, plus the resolved scope
    (`argsFingerprint`); `decodeCursor` refuses another tool or other
    arguments (`invalid cursor`, `CursorError` code `CURSOR_INVALID`).
    `g` guards text (8 hex of the text's sha256) and rankings (of the ids
    before the position); a change refuses the cursor (`stale cursor`,
    `CURSOR_STALE`). The codes wait for the error envelope (#439).
  - `read_note` records the last read (#864) in `Budgeted.rendered`, on
    every page: the `rev` it reports, the merge base of a later whole-body
    edit (#961).
  - `search` (#441) is budgeted like `find_symbols`: the
    `SearchResponse` head (`status`, `retrieval_mode`, `degraded`,
    `index`) then the ranked `results` (limit + 1 fetch; ladder: without
    `snippet`/`frontmatter`, then the path or `path#La-Lb`; counted per
    path). `test/search-envelope.test.ts` covers each status, the gate,
    the fallbacks and the order through MCP and REST.
    `test/mcp-response-envelope.test.ts` drives each
    tool family through the MCP HTTP path, `test/mcp-budget-ladder.test.ts`
    each ladder level.
  - **Result handles** (#423, ADR-004 A2; deviates from D5's stored
    handle: nothing stored, no expiry, no cross-account state): a very large document or
    result is not inlined and not stored. The handle is stateless:
    the document's version (`rev` or `hash`), `total_lines`, the cursor
    and the `grep` target. The cursor binds the arguments and the
    resolved scope (`argsFingerprint`) and guards the text it resumes
    (a changed document is `CURSOR_STALE`), and the handler checks the
    caller's access on every page, so a cursor is a position, never a
    capability, and nothing expires or accumulates on the server (ADR-004
    D5 proposed a 15-minute Postgres store; recomputing from the content
    hash needs none). `{grep: "text"}` (`read-targets.ts`
    `targetSections`) is one text section named `matches`: the lines
    holding the literal text (smart case: case-insensitive unless it has
    an uppercase letter), one line of context either side, in `grep -n`
    form (`n:` match, `n-` context, `--` between ranges that do not
    touch), so it is cut at line boundaries within `budget_tokens` and
    counted and continued like any text. One grep target per read;
    an empty or over-200-character text, a second grep or one mixed with
    another kind is an `INVALID_ARGUMENT` item in `targets`. A read cut
    by its budget of a document over 20,000 tokens (`largeNarrow`) adds
    `targets: [{"grep":"<text>"}]` and `outline: true` to
    `truncated.narrow` (on an outline answer, the `grep` hint only); smaller documents answer as before, so the
    premise benchmark's reads do not change unless one of its files is
    that large. `test/mcp-read-targets.test.ts` covers it.
  - **Result-handle acceptance audit (#423).** The accepted #1078 D5
    amendment covers document reads; it left search/graph/symbol rankings
    recomputed and non-greppable. `result-handle.ts` completes their
    stateless counterpart: optional literal `grep` (smart case, 1-200
    characters) filters typed string values before budget paging. It
    never means the regex syntax of the separate `grep` tool. With no
    filter the answer shape stays unchanged.

    | Criterion | Document reads | Search / graph / find_symbols |
    |---|---|---|
    | Handle | original read arguments, `rev`/`hash`, `total_lines`, cursor | original query/scope/filter arguments and cursor |
    | Grep | `targets: [{grep}]`, full document before paging | literal `grep`, complete bounded computed typed sections before paging |
    | Access | live checks on each fetch; cursor grants none | same strict tool capability/profile/allow-list and resource checks on each fetch |
    | Expiry / storage | none under accepted D5; no result store | none; recompute, no stored result or cross-account state |
    | Snapshot | text hash guards document/target continuation | #680 cache key: resolved resources, content/index epochs, permission epoch, caller and derived versions; explicit filters/continuations reject concurrent mutation as `BUSY`; ordinary first pages retain uncached success without a bound snapshot; same-id text edits invalidate `CURSOR_STALE` |
    | Budget / coverage | existing line-boundary renderer and ladder | same renderer; `filter.sections` reports scanned/matched/more per computed section; source-cap uncertainty forces non-false `truncated` with narrowing guidance |

    Ordinary initial `search`, `graph` and `find_symbols` calls do not
    acquire a new failure mode: an epoch race leaves their existing
    successful uncached answer intact. Search still withholds `rev`
    when its cache computation races or degrades, under #680/#682.
    Only a stable computation stamps a snapshot-bound cursor. A
    continuation with an old, missing or mismatched snapshot fails
    `CURSOR_STALE` before the result handler runs; a legacy cursor
    from an ordinary racing answer may therefore require restarting.
    Explicit literal filters and continuations alone require a stable
    computation and return retryable `BUSY` for a new in-flight race.
    No default response shape, result budget or search-cache policy changes.

    The wrapper scopes `BUSY` to the strict paths above and treats a
    missing pre-compute snapshot as stale on continuations; no legacy
    no-snapshot cursor is accepted. `test/mcp-response-envelope.test.ts`
    separates ordinary from filtered races and asserts that no result
    computation follows a stale content, permission or absent-snapshot
    check. The snapshot binds every index epoch in scope and the
    instance-wide permission epoch, so a share or revoke, a collaborator
    edit, or background embedding/extraction work invalidates open
    result cursors (`CURSOR_STALE`: run the first page again). A paging
    walk that must stay on one snapshot lets derived indexing finish
    first (`test/note-link-context.test.ts` flushes embeddings once
    after seeding, before its first page).

    A filtered reference-list cursor replays the first bounded source set
    and then pages its matches; it cannot claim matches below its source
    cap, and `find_symbols refs` scans only the first `limit` rows (at
    most 50) of that set (`more: true` says so). Graph sections likewise
    cover the graph computation's existing caps and the edges it
    computed, not an unbounded database snapshot. `find_symbols
    refs:explain` also keys the account's readable citing vaults. Empty
    or overlong literal filters fail strict arguments.

    `graph` with `grep` filters the whole computed node ranking before
    `limit` bounds what is shown, so `filter.sections.nodes.scanned`
    counts every computed node and `more` is true only for skipped
    (capped) groups. Its edges are the edges among the shown nodes (at
    most `limit` matching nodes, `derivedFrom: 'nodes'` in
    `response.ts`) and are not filtered a second time: no shown edge
    cites a node the filter dropped, and their coverage counts equal the
    edges among those nodes. In the community view `grep` matches the
    community records (their own strings), not their members' paths.
    With `neighborsOf` the walk fetches one node past `limit` only to
    say that more exist (`signal: true` in `response.ts`): the filter
    neither searches nor shows it, so the first `limit` nodes are the
    candidates (`scanned` counts them, `more: true`), and a centre that
    does not match is dropped like any other node, together with its
    edges. `grep` matches every string value of an item, ids included,
    so a short hex-like literal can match unrelated rows.
    `test/mcp-response-envelope.test.ts` covers filtered next-page
    consumers, same-id edits, source-cap honesty, graph grep with
    `limit` (node list and `neighborsOf`, with and without `edgeTypes`)
    and filtered refs access.

    Descriptor cost: the three literal arguments are paid for by
    shorter `read_note`, `find_symbols`, `graph` and `find_graph_path`
    descriptions that keep rev/edit-base, untrusted-content, declaration
    search/ranges/snippets, graph modes/edge evidence, and ordered
    path/distance semantics; the full tool manuals retain their per-tool
    detail and both reference copies document literal filtering. The
    budgets (reader 2,500 and writer 4,500 tokens, admin tools/list
    under 43,000 characters) and the current sizes are measured by
    `test/mcp-tool-budget.test.ts` and `test/mcp-tool-schema.test.ts`,
    not restated here.
  `search` and `graph` call
  the exact same `searchNotes()`/`buildGraph()` functions the REST
  routes use — one implementation, not a parallel MCP-specific path.
  `graph`'s `neighborsOf` uses `neighborhood()` (`graph/neighbors.ts`),
  which the REST local graph does not use yet (#472); REST graph routes
  keep their own default (the full graph) and take no `edgeTypes`.
- **Secret-scan guard** (`test/mcp-secret-scan.test.ts`, #577): CI calls
  every tool from `tools/list`, every prompt from `prompts/list` and reads
  every resource from `resources/list` (#429)
  against a fixture world seeded with real secrets (git URLs with
  userinfo, a token-only non-GitHub URL, a query-string token, an
  `ssh://user:password@` remote, an explicit git credential, a webhook
  secret, a sync token, MCP and session tokens and their hashes, password
  hashes, a TOTP secret, credential ciphertexts, a legacy unscrubbed
  repository row whose `lastSyncError` holds an authenticated URL and the
  bare token). Reads run first as
  the owner, a viewer, a vault-scoped and a repository-scoped
  connection; writes and destructive calls follow as the owner, on
  throwaway fixtures. Every response (JSON parsed recursively, base64
  zips unpacked) fails on URL userinfo (also a long bare username),
  token-like query parameters, `gh[opsu]_` tokens,
  `x-access-token`, `-----BEGIN`, `sk-`/`AKIA` keys, `$argon2`/`$2b$`
  hashes and the exact fixture values; a pattern match is allowed only
  where the response carries it with at least 8 characters of context
  exactly as a user wrote it (note bodies, file contents), so a note
  mentioning a pattern does not exempt it in other fields (#593). Owner
  read steps name text their response must contain, so an empty result
  does not pass. A tool with no
  fixture step fails the test: **a new tool needs a step there**.
- **Agent skills**: `skills/elara/` (current) and `skills/chapters/`
  (legacy copy, kept consistent) give AI assistants navigation rules
  (Elara for cross-repo and natural-language questions, grep for exact
  strings in one repo), the 60-tool catalog (`references/mcp-tools.md`), slash
  commands (`/elara-*`, with `/chapters-*` aliases), the OKF rules
  (`references/okf-format.md`), the `/elara-map` protocol, and an
  always-active rule file (`rules/elara.md`).
- **Architecture decision — rejected client-side WebMCP**: Evaluated the W3C Web Machine Learning Community Group's `navigator.modelContext` proposal (`webmachinelearning/webmcp`) and decided against implementing client-side WebMCP. The server is deliberately headless and backend-first (`POST /mcp` via Fastify); AI coding agents use the MCP tools without needing a browser tab, DOM rendering, or frontend runtime (ADR-001).

### 5.9 Export & backup (`server/src/export/`)

- **Vault export**: zip with a manifest, requires `edit`-or-owner
  access ("a copy outlives later revocation" — read access isn't
  enough). Sessionless, time-boxed **export links**
  (`EXPORT_LINK_TTL_HOURS`, default 24h) for sharing outside the app.
  Entries: live notes as OKF `<path>.md`, `.assets/<name>` attachments,
  `manifest.json` (`formatVersion` 2, `vaultId`, `name`, `mergeable`,
  `shares`) and, per
  note live or trashed, `.elara/history/<noteId>.json`
  (`vault-history.ts`, #499): `path`, `createdAt`/`updatedAt`/`deletedAt`
  (microsecond UTC text), a trashed note's `frontmatter` + `body`, and
  `revisions` oldest first (`id`, `action`, `actorType`, `actorId`,
  `actorEmail` for user actors, `frontmatter`, `body`, `createdAt`, and
  on event rows (#479) `fromPath`/`toPath` or `sourceRevisionId`).
  An export (download, export link or MCP `export_vault`) therefore
  carries the vault's full history and trash, including the email of
  every past revision author, also of users who have since lost access.
- **Import** (`POST /api/import`): uploads a zip, creates a **new**
  vault with a **new** owner and new IDs, re-validates every note
  through the normal OKF write path, best-effort per note (an invalid
  note is skipped and reported, not fatal). Refused with 400 before any
  vault is created: an unsupported manifest version, duplicate/unsafe ZIP paths,
  a legacy entry claimed as both note and attachment, or an invalid history time.
  Attachments retain names; unsafe names are refused, never guessed or overwritten.
  V2 `.assets/*.md` stay attachments; legacy unversioned/v1 reads `assets/`.
  V2 `assets/design.md` is an ordinary valid note, disjoint from `.assets/design.md`. Trashed notes are recreated in
  the trash, then live notes; each note with a history file gets the
  archive's revisions (new ids, original order and times; a revert's
  `sourceRevisionId` is pointed at the new id of the archived revision
  it names, or null when that one is not in the archive, as in archives
  exported before revision ids were) and its
  original created/updated/deleted times. A revision keeps its author
  only when that author is the importer (user id or email, or an MCP
  connection the importer owns); others keep the actor kind with no id,
  so an archive cannot attribute edits to another account. Attachment
  links `/api/vaults/<manifest vaultId>/assets/<name>` whose file came
  with the archive are pointed at the new vault in bodies, frontmatter
  strings, trash and revisions. Archives from before #499 (no
  `.elara/`, no manifest `vaultId`) import live notes only, and links to
  any vault id are rewritten when the file name is one of the archive's
  assets. Shares listed in the
  archive's `manifest.json` are **never granted by default** (#621):
  without `?applyShares=true` nothing is looked up or granted and every
  manifest share comes back in `skippedShares` with reason
  `not_requested`. With it, a share is granted only to an existing
  **active** user other than the importer (matched by email) or to the
  one team with that name, at `read` or `edit` (anything else is
  `invalid_permission`, so never above the importer's own owner
  access); each grant notifies the grantee and logs
  `vault_share_created` (detail `source: 'import'`). The response is
  `{ vaultId, imported, trashed, skipped, appliedShares, skippedShares }`
  (`imported` counts live notes, `trashed` notes recreated in the
  trash), each
  share `{ granteeType, grantee, permission, reason? }`, skip reasons
  `not_requested`, `invalid_entry`, `invalid_permission`,
  `no_active_user`, `importer`, `no_team`, `ambiguous_team`,
  `duplicate`. The Settings import form sends the flag only when its
  "Give the archive's collaborators access again" box is ticked.
  Instance restore is separate and restores shares as backed up.
- **Instance backup** (`GET /api/admin/backup`, admin-only; the
  scheduled run in `backup-service.ts` writes the same zip):
  `buildInstanceBackup()` in `archive.ts`, format 2
  (`backup-format.ts`, #409). `backup.json` (format, time, row count per
  table, and `parts`: SHA-256 + size of every other entry, #493) plus
  one `db/<table>.jsonl` per table in `BACKUP_TABLES`, read
  in one repeatable-read snapshot, rows as stored (TOTP secrets
  included, embeddings left out), plus `vaults/<id>/notes/<path>.md`,
  `trash/<note id>.md` and `assets/<file>`. Files are read after the
  snapshot: a note file that no longer matches its snapshot row (body,
  frontmatter key by key) is left out, and the restore writes it from
  the row; `backup.json` `notesFromRow` counts them and the restore plan
  warns. Not backed up: sessions,
  email tokens, export links, note links, semantic edges, embeddings,
  the repository file index, CRDT state (each rebuilt or reissued; the
  table is in `docs/self-hosting/backup.md`). `executeBackup` writes
  local backups (`BACKUP_LOCAL_PATH`) with `atomicWrite(..., { mode: 0o600 })`
  (temp file created and chmodded 600 before the content goes in, then
  renamed) in a directory made and chmodded 700, and chmods the backups
  already there to 600, whatever the umask (#409, #493; a chmod the
  server can't do is a warning, not a failed backup). The download
  (`GET /api/admin/backup`) is sent with `cache-control: no-store`.
- **Restore** (`server/src/export/restore.ts` +
  `server/src/scripts/restore-backup.ts`): **CLI only**
  (`pnpm restore-backup [--dry-run] <zip>`), deliberately **not** an
  HTTP endpoint — restoring over a live instance isn't a button.
  `restoreBackup()` validates (format, every entry against its
  `backup.json` SHA-256 and size with nothing missing or added — an
  archive without `parts`, format 1 or pre-#493, restores with a
  warning —, every table file, row counts,
  columns, references inside the archive, note paths, attachment names;
  `BackupInvalidError`), plans (per-table and per-file counts, conflicts;
  warnings for attachments on disk that differ, kept, and for note or
  trash files on disk that differ, replaced by the archive's version;
  `RestoreRefusedError`), then applies: rows in one transaction with
  `on conflict (primary key) do nothing`, files written atomically
  inside it (the files it created are removed if the transaction
  fails), `instance_restored` security event with the archive's
  SHA-256, then `index.md` regeneration. Runs on an empty instance
  only; anything else is refused, no override flag. On an instance
  whose marker for this archive exists it writes nothing
  (`plan.alreadyRestored`): rows and marker commit together, so there
  is nothing to resume, and a re-insert would revive rows deleted since
  (shares, purged notes, rotated MFA backup codes). It only regenerates
  a missing generated `index.md` there. The CLI prints counts, and for
  an unexpected error only the driver's message and code, taken from
  the `cause` chain (a drizzle error's message carries the query
  parameters; a `DrizzleQueryError` whose driver error has no code
  prints `a database query failed`, #813).
  Ids are the archive's — a true restore, not an import. Rows are
  inserted as stored, not re-validated through the OKF write path.
  Revisions keep their `ord` and security events their `seq` (the
  order they were recorded in, #825, #858; the admin security-event log
  lists by `seq`, newest first); an archive from before those columns
  gets them in (created_at, id) order, and the sequences are advanced
  past the restored rows before the `instance_restored` event.
  Restored MCP and sync tokens keep working (their hashes are
  restored). Restored repositories get `last_synced_at`,
  `last_synced_commit`, `tree_hash` and `last_webhook_at` cleared so the
  next poll re-indexes git repositories. A
  format-1 archive (`account-dump.json`) still restores: notes get ids
  derived from vault and path, tokens pinned to a repository are left
  out with a warning.

### 5.10 Repository ingestion & codebase mapping (`server/src/repositories/`)

Repositories are a read-only sibling of vaults: same owner/share
pattern (simplified to `owner`/`viewer`, no edit tier — "nothing here
is ever written to"), same live permission resolution, same merged-
graph opt-in mechanism.

**Three ingestion methods, one convergence point** — every method ends
up calling `syncRepositoryFiles()` (`store.ts`), which diffs against
what's already indexed: unchanged content hashes are no-ops, changed/
new files upsert, anything no longer present is **hard-deleted** (git
is the history record, not Chapters).

**Vault git remote** (#677/#1087; `server/src/git-remote/`):
`GET /git/vaults/:vaultId/info/refs?service=git-upload-pack` and
`POST /git/vaults/:vaultId/git-upload-pack` serve clone/fetch/pull;
`git-receive-pack` advertisement and POST import pushes to `main`.
Authenticate with an MCP token as a Basic password or Bearer header.
Use `git -c http.extraHeader="Authorization: Bearer $ELARA_TOKEN" clone
https://<host>/git/vaults/<vaultId>`; keep tokens out of URLs, shell
history and `.git/config`. Vault UUID URLs must be canonical lowercase.
Account tokens need live vault access; a vault pin must match the URL;
repository pins get the same 404 as missing vaults.
An allow-list must include `read_note`. A push also needs write capability,
writer-or-admin profile and live vault edit permission. These checks repeat
before each operation and final ref publication, not just discovery.
Each changed note needs its corresponding create/edit/delete tool in an
allow-list; deletion retains `delete_note`'s admin-profile requirement.

**“edits keep git history; Purge removes content everywhere, including history”**.
For the selected note/revision/vault, server-managed history, indexes,
retained answers and Git objects are removed before further Git reads. This
[owner decision](https://github.com/PIIIX-org/chapters/issues/1087#issuecomment-6851891773)
supersedes #1088's snapshot-only rule. The bare remote at
`DATA_DIR/git-remotes/<vaultId>.git` retains incoming OIDs. A canonical
export of live notes/assets fast-forwards that history. An exact incoming
tree keeps its OID; a concurrent merge or file normalisation adds a real
export child. A normal fetch/pull can fast-forward, then another push
works. Explicit note/revision/vault purge shares the Git read/write barrier:
it removes the entire object database, including unreachable objects,
before deleting content. A later read rebuilds current content on the
stable empty root. After purge or loss of this directory, fetch/rebase or
clone again. The server cannot erase external already-downloaded clones,
exports or independently retained backups.

`vault_git_snapshots` (migration 0065) durably binds each served OID to
note UUID/revision/blob identities and asset blob hashes, without old text.
Pushes index real packs in disposable quarantine with read-only trusted
base objects. Git verifies hashes/deltas/connectivity; the importer checks
the complete incoming trees before mutation. Supported limits: SHA-1 packs
v2/v3; one non-deleting, fast-forward `refs/heads/main` update; 32 commits,
4096 untrusted pack entries or tree files, and 128 distinct file operations
per `(vault, connection, incoming commit)` attempt. HTTP/decompressed
receive requests are at most 16 MiB, individual objects 8 MiB, and expanded
pack/delta work or rendered trees 64 MiB. Export counts files and source
body/frontmatter/raw-format/path bytes in SQL before materialising rows;
source bytes are also capped at 64 MiB. Paths are at most 1024 UTF-8 bytes,
with a 1 MiB tree-listing budget.

Notes obey existing body/frontmatter limits and canonical slug paths.
`.assets/` is the reserved Git attachment namespace, not an ordinary note
directory; valid `assets/design` and nested notes stay unchanged. Git-only
attachment encoding escapes uppercase, leading/trailing dots and Windows
device names with canonical uppercase `%XX`, decodes once and rejects
aliases/separators/traversal before mutation. The codec escapes literal
`%`, but imports still enforce the shipped `isSafeAssetName` policy:
ASCII letters/digits/`._-`, no lone `.` or `..` substring. Percent and
Unicode names remain unsupported. Physical files stay under
`vaults/<id>/.assets/`; HTTP `/assets/<name>` names are unchanged.
If escaping exceeds a 255-byte basename, `%00` framing and bounded `x…x`
chunks keep every Git path component portable without truncating names.
The framing is canonical and cannot alias a supported physical filename.
Asset atomic writes use short, private `..` staging names, excluded from
asset lists and Git export, so 255-byte names neither overflow a temp
basename nor leak an upload's intermediate bytes.
Older unencoded special-name Git paths are rejected, not guessed:
fetch/rebase onto the encoded export before pushing. Regular `100644`
files only: no symlinks, executable bits, submodules or imported Git config.

Admission reserves at most two Git requests globally **before body
parsing**, including requests queued on a vault or sending a response.
Authentication/body arrival has a 15 s deadline; admitted work shares a
60 s monotonic budget and wall deadline, including queued/stalled replies.
Expiry closes the transport but keeps admission and the purge barrier until
owned store/ref work settles; later operations refuse the aborted request.
Already-applied operations remain durable, and failed ACK delivery is not a
claim that the ref or notes stayed unchanged. Git children have at most 15 s, bounded output,
one pack thread, bounded delta/window caches and no hooks, global config,
server secrets or network protocols. Timeout kills the subprocess group.
Store imports also stop between operations after at most 30 s. A failed
ref publication gets one separate, bounded 15 s rollback window.

Retained mappings and Git retry receipts have **no time-based expiry**.
Per-vault admission limits are 4096 mappings, 65,536 operation/tombstone
rows and 256 MiB of accounted metadata (`pg_column_size` payloads plus
path bytes and fixed operation overhead). A manifest is at most 4 MiB;
each operation reserves 8192 bytes. Git note proposals are bounded by
4096 revisions/256 MiB body+frontmatter bytes; binary proposals by
4096 files/128 MiB. SQL aggregates and bounded directory scans count
crash-orphaned evidence too. Before any note, asset or proposal mutation,
an import allows for one maximum-sized mapping, all pending receipts and
worst-case proposed payloads. Frontmatter reservations match retained
PostgreSQL JSONB-text bytes, including separator spaces and decimal
exponent expansion; a bounded, saturating scan never allocates expanded
decimal strings. No age eviction or implicit proposal TTL
frees capacity; full capacity refuses new admissions without changing
content. Completed-operation retries do not reserve those effects again.
This allowance is protected by the **single-process per-vault barrier**,
not a distributed reservation service. Run one server process per shared
Git data directory; database retention fences do not make Git multi-writer.

For note edits the importer resolves the served UUID/revision and invokes
`writeThroughCollab(base)`. Its three-way structural diff keeps concurrent
typing, or stores an attributed `proposal` revision and leaves live text
alone. Recreated paths never alias the served note. Git path moves import
as a create plus a base-checked trash operation, with separate receipts
and normal create/delete permissions. Unlike `rename_note`, a move does
not preserve the note UUID or rewrite links; no copy/move heuristic
reassigns identities. An edited or replaced source becomes a proposal,
never a trash of the replacement. Destructive comparisons fence CRDT
appends through COMMIT. Asset additions/replacements/removals
compare blob identities under the same lock as ordinary asset uploads;
atomic replacement avoids truncation and symlink following. Git attachment
mutations synchronize the completed file before rename and the containing
directory after rename/unlink, before their database receipt and ref ACK.
A crash before a receipt leaves an honest partial failure: retry verifies
desired bytes/absence and completes sync, or keeps a later human version
as a conflict. An existing applied receipt skips replay of that mutation.
Git proposal deduplication includes incoming commit and operation kind, so
each distinct attempt retains its own purge provenance before its receipt.

Cross-note imports are **non-atomic**. `vault_git_push_operations` receipts
commit with each note operation. Conflicts/failures return Git `ng`, name
the report, and leave committed operations in place; retry skips those
operations instead of overwriting subsequent human edits. No note/asset
rollback pretends to undo concurrent typing. After durable store effects,
the server builds a real canonical child and its identity map privately.
Compact, trusted parent/timestamp metadata reconstructs the same OID after
quarantine loss; untrusted commit messages/fingerprints never establish an
Elara state claim. Packs are atomically renamed, synced and made discoverable
pack-before-index. Final publication rechecks permission; note purge epochs
are checked under the existing shared vault database fence. Actual incoming
`main`, then its optional real FF child, are synced before success ACK.
Readers share the barrier and cannot observe the intermediate ref.

If publication fails, CAS rollback restores the unacknowledged ref without
undoing durable note/asset effects. A successful rollback returns honest
Git `ng` with the partial-effects report. Failed rollback returns **HTTP503,
uncertain outcome**, not a false `ng` or success; fetch to discover the real
retained ref before retry. Quarantine is removed on ordinary completion;
startup removes abandoned quarantines after a crash.

`GET /git/vaults/:vaultId/pushes/:commitId` exposes this token's applied
and conflicted operations to a writer with current edit access. Follow
`.../proposals/:revisionId` for the saved note and base; the existing
History UI also shows these proposal revisions. Review and apply a chosen
change through the normal base-aware edit API. `.../assets/:name` downloads
a conflicting asset proposal as an attachment; asset delete conflicts
record the unapplied delete intent. Proposed binary files live under the
vault's `.git-proposals/` directory.
Binary review follows existing History access: a current writer-capable
token with `read_note` and vault edit access can download a real candidate
by commit/name even after its original connection is revoked or deleted.
The lookup does not enumerate candidates or follow symlinks, and reads at
most 8 MiB. Revoked tokens, wrong pins, read-only/disallowed tokens and
removed edit grants fail before candidate lookup, identically for an
existing and missing candidate. Reports and import idempotency remain
connection-scoped.

Purge also clears search snippets and caller-read text, replaces cached
write answers with content-free effect tombstones (a same-key retry cannot
resurrect the purged write within its original 24 h window), drains accepted
collab appends without holding note locks, compacts durable CRDT state and
evicts loaded documents. Search cache generations reject in-flight fills.
Git receipt tombstones are separate from that existing MCP 24 h contract:
they retain only content-free replay fences with **no expiry**. Note purge
redacts receipts for that note; revision purge redacts only matching
revision/proposal payloads, including a proposal committed before its
receipt. A mixed attempt is explicitly invalidated with a per-vault
commit/connection tombstone. Unaffected note proposals and binary
downloads remain available; note/revision purge does not erase unrelated
proposal evidence. Whole-vault purge removes all its proposal artifacts.
The internal `notes.purge_epoch` does not change the public `rev`. Reads and
committed writes capture it before delayed retention callbacks. Retention
writers take the database vault-shared fence before the note mutex and
recheck live note identity, exact revision and epoch. Revision purge bumps
the epoch, clears caller text/results and deletes the revision in that same
transaction. Whole-vault purge takes the exclusive vault fence before its
vault row lock and sorted note mutexes, then scrubs admitted writers'
results and cascades deletion in one transaction. Post-write idempotency
completion shares this fence and cannot replace an effect tombstone or
retain plaintext for a missing vault. These are database boundaries,
including writers on separate database connections, not process-only locks.
Session passage caches hold hashes/ranges, not note text. Query embedding
caches hold query-derived vectors. Preserve Git files with a database/data
volume backup if retaining accepted Git OIDs matters; the portable instance
backup restores note state, not Git history/import retry metadata.

1. **git** (`git-sync.ts`, `git-mirror.ts`, #684) — fetches into a
   persistent bare, shallow mirror per repository
   (`DATA_DIR/git-mirrors/<repositoryId>.git`); details under "Git
   mirror" below. Triggered by a webhook
   (`git-webhook-routes.ts`, HMAC-SHA256-verified,
   `POST /repositories/:id/webhook`, unprefixed) or the polling fallback
   (`scheduler.ts`, every `POLL_INTERVAL_MS`, default 5 min).
   `shouldPoll()` (a pure function, unit-tested on its own) skips a
   repository only while its last webhook delivery is younger than
   `WEBHOOK_STALE_THRESHOLD_MS` (default 10 min, 2× the poll interval)
   and its `syncStatus` is not `error`; a repository with no webhook, a
   stale one or a failed sync is polled every tick. `lastSyncedAt` takes
   no part: every successful webhook sync ends after its delivery, so
   "synced since the last webhook" once disabled polling for good (#410).
   An unchanged remote costs one `ls-remote`, not a fetch.
2. **local_path** (`local-watch.ts`) — `chokidar`, debounced 300ms,
   real-time. The path must resolve under `LOCAL_REPOS_ROOT`, checked
   at repository-creation time.
3. **agent_push** (`push-routes.ts`) — `POST /repositories/sync`,
   bearer sync-token auth, the client sends its own file list directly
   — the closest analog to how a coding agent itself already works.
   Body `{files: [{path, content}], currentPaths: string[], commit?}`:
   `commit` (optional, #471) is the git object name the pushed files
   are, 40 or 64 lowercase hex (anything else is a 400); a push without
   it clears the stored commit. The answer is the `SyncResult` counts.

**Which files are indexed** — git and local_path share one set of rules
(`scanRepository` in `fs-scan.ts`; git applies them to the fetched tree in
`scanMirrorTree`, `git-mirror.ts`); they differ only in what is listed
(#465, owner decision D12 in #930):
- **git** lists every file of the fetched commit's tree except `.git`,
  symlinks and submodules (what a clone's checkout held as files). The
  tree holds only tracked files, so everything in it is source: a
  committed `build/`, `dist/` or `node_modules/` is indexed.
- **local_path** follows git's ignore rules, in the scan and in the
  watcher (`GitignoreRules`): `.git/info/exclude`, the root `.gitignore`
  and every nested `.gitignore`, the deepest decisive rule winning (a
  nested `!keep.log` re-includes a root `*.log`), matched case-sensitively
  like git's default unless the folder's `.git/config` sets
  `core.ignorecase`. `.git` is always skipped. A folder with no root
  `.gitignore` still skips `node_modules/` as a safety default. chokidar
  never watches a directory it pruned, so when a `.gitignore`,
  `.git/info/exclude` or `.git/config` changes, the watcher drops its
  cached rules and replaces itself (once per debounced burst) before the
  sync, so a newly un-ignored directory is watched and a newly ignored one
  stops syncing.
- **agent_push** has no filter: the client chose what to send.

Both scans leave out binary assets by extension, then cap the listing at
10,000 files (`MAX_INDEXED_FILES`; the rest are skipped as
`over_file_cap`), then read: a file over `MAX_FILE_BYTES` (1 MiB on disk)
or holding a NUL byte is skipped: a server-side scan can't tell a stray
NUL in a text file from a binary format, so it takes the file as binary.
A skipped file is left out of `currentPaths` as well, so a row indexed
from an earlier version is deleted with its symbols, imports, embedding
and semantic edges: a file that grows past the cap or gains a NUL byte
leaves the index (`read_file` answers `NOT_FOUND`, search and
`find_symbols` stop finding it) and comes back on the first sync after it
is indexable again (#923). Every skip is reported: each sync stores
`repositories.skipped_files` (`summarizeSkips`), a count per reason
(`too_large`, `binary`, `ignored`, `over_file_cap`) plus a sample of up to
5 paths per reason (an ignored directory is pruned, counted once and
sampled as `dir/`). MCP `repository_status` and the REST repository row
(`GET /api/repositories`) serve it as `skipped` (`skippedField`), omitted
when nothing was skipped; the sync card shows one line. A git row whose
`skipped_files` is still null (last synced before #465) skips the
`ls-remote` shortcut once, so its committed `build/` gets indexed without
waiting for a new commit. A file that fails to read (gone since the
listing, no permission) stays current and keeps its row. agent_push is
the exception: the client chose to send the content as text, so
`syncRepositoryFiles` strips NUL bytes and indexes the rest, with no
per-file size check (the request body limit bounds it), and reports no
skips.

**Git mirror** (#684; #542: the `rea` upstream was re-cloned, 71 MB, every
5 minutes). Each sync of a git repository:
1. `git ls-remote --symref <url> HEAD` gives the default branch and its
   commit. The same commit as `last_synced_commit` (and a skip report on
   the row) ends the sync: no fetch, no read, no parse, no embed.
2. Otherwise `git fetch --depth 1 --no-tags --no-write-fetch-head <url>
   +refs/heads/<default>:refs/elara/head` into the mirror, under a
   per-repository lock in the process (a poll and a webhook never fetch
   into one mirror at once). Only objects the mirror lacks are sent: a
   one-file commit on rea is a few KB instead of the whole tree. The URL,
   with its credential, is passed on the command line each time and is
   never stored in the mirror (no `origin`, no FETCH_HEAD). When
   `ls-remote` failed, the remote's `HEAD` is fetched and `default_branch`
   keeps its last value.
3. `git ls-tree -r -l` of the new commit, with the scan rules above
   (binary extension; size from the tree, so a file over 1 MiB is never
   read; the 10,000-file cap in tree order). A path is read (one
   `git cat-file --batch` for all of them) only when its blob SHA differs
   from the one in the tree of the last synced commit, or when it has no
   row (a NUL-byte binary, a file that left the cap). The rest stay in
   `currentPaths` unread. Without a diff base (first sync, a mirror that
   was removed, a commit gc dropped, a row synced before #465) every file
   is read, and the `syncRepositoryFiles` content-hash skip still keeps
   unchanged ones from being extracted or embedded again.
4. The repository row is written (status, skip report, default branch).
   Then `refs/elara/synced` is set to the new commit (the next diff base)
   and `git gc --auto` runs. Both are best effort: a failure is logged and
   the sync stays a success. Without the ref the next sync diffs against
   `last_synced_commit` while the mirror holds it, and reads every file
   once when it does not.
A force-push or a default-branch switch needs no special case: the diff
is between two trees, whatever their ancestry, and the old commit stays
in the mirror (`refs/elara/synced`) until the sync that replaces it
succeeds. Disk use: about one packed copy of the tree at its tip (rea:
11 MB for 3,764 files), plus at most four fetches' worth of superseded
objects. Each fetch is kept as one pack (`fetch.unpackLimit=1`), and with
more than four (`gc.autoPackLimit=4`) gc repacks, dropping unreachable
objects and stale shallow roots at once (`gc.pruneExpire=now`, in the
foreground: `gc.autoDetach=false`). Deleting a repository (REST
`DELETE /api/repositories/:id`, MCP `delete_repository`) removes its
mirror in the background, after any sync still using it. A boot pass
(`sweepGitMirrors`, before the server listens) removes mirrors whose row
is gone, for example after a vault or user delete cascaded or a crash.
A mirror that is no longer a bare repository (an interrupted init) is
created again. A mirror has the remote's hash algorithm: `ls-remote`'s
commit of 64 hex digits makes it SHA-256 (`git init
--object-format=sha256`), 40 SHA-1, and a mirror whose
`rev-parse --show-object-format` no longer matches (the URL now names a
repository of the other algorithm) is created again, since git refuses a
fetch across algorithms. When `ls-remote` failed, an existing mirror is
kept and a new one is SHA-1. Partial clone (`--filter`) is not used:
fetching a missing blob later would need the URL and its credential
stored in the mirror.

**Indexed version** (#471, owner decision D11 in #930, ADR-004 §2.9):
every repository records the version of its stored file contents, so an
agent knows which snapshot it reads. `syncRepositoryFiles` writes both
columns at the end of each sync:
- `tree_hash`, for every method: the first 16 hex characters of sha256
  over one `path NUL content_hash LF` line per stored file, in path byte
  (UTF-8, Postgres `COLLATE "C"`) order (`computeTreeHash`); a sync that
  leaves no file gives `e3b0c44298fc1c14` (sha256 of nothing), null only
  before the first sync. It is computed from the rows the sync already
  loaded plus its own batch, not by a rescan: on 20,000 files the hash
  takes ~6 ms and a no-op sync goes from ~78 to ~86 ms (a SQL recompute
  over the rows takes ~19 ms). Migration 0040 backfills it in SQL with the
  same lines, and with the empty tree for a synced repository with no
  files.
- `last_synced_commit`, when a commit describes the stored files: git
  HEAD of the clone; for local_path, HEAD when, after the scan, the folder
  is in a git work tree, `git --no-optional-locks status --porcelain -- .`
  is empty and every indexed path is in `git ls-files -- .`. Status alone
  is not enough: it hides untracked files that rules the scan never reads
  ignore (a parent folder's `.gitignore`, the repository's `info/exclude`
  for a subfolder, `core.excludesFile`), and the scan indexes them; the
  tracked list comes from git's index, without walking ignored trees. Any
  failed check gives null, as do a folder outside git and one owned by
  another user (git refuses it under `safe.directory`). The four git calls
  take ~60-80 ms on 20,000 files. For agent_push, the body's `commit`, else
  null. A commit alone changes no watched file, so a local folder records
  it on its next sync.

Answers name it once, never per item, as `commit` when known, else
`tree` (`indexedVersion`): MCP `repository_status`, the head of
`read_file` and `browse_repository`, and the head of `search` and
`find_symbols` when their scope is exactly one repository (an answer over
several repositories carries neither). It names the stored content and
paths, which change with the sync; the derived index (symbols, outline,
snippets, vectors) follows when extraction catches up, i.e. once
`filesPendingExtraction` is 0. `search` and `find_symbols` report the lag
in `index`; `read_file` reads the file, its repository's version and its
extraction state in one query (`readRepositoryFile`) and adds
`index: 'pending'` (its job is queued or running, or none exists and no
block of its content does) or `'failed'` (the job gave up; the outline is
from earlier content), the rule of `extractionState` for one file. Files
carry no version of their own beyond `content_hash`, whose first 16 hex
every `read_file` answer carries as `hash` (what `if_rev` takes, #682;
`~pending` / `~failed` appended while it carries `index`).
`list_repositories` and the REST rows do not carry the indexed version.
Git history (`changed_since`, `diff`, reads at a `ref`) is deferred (D11).

**Credential encryption** (`credentials.ts`): AES-256-GCM,
`CREDENTIALS_ENCRYPTION_KEY` (32-byte hex), used for both git
credentials and webhook secrets. Reversible by design (a stored
credential must be usable again on the next pull) — **there is no key
rotation mechanism**; rotating it invalidates every stored credential.

**Remote URLs never hold a credential** (`git-remote.ts`, #383): a
`gitUrl` like `https://x-access-token:TOKEN@host/o/r.git` is split on
connect (REST and MCP): the URL is stored without userinfo and the
userinfo goes into `gitCredentialEncrypted` (an explicit
`gitCredential` wins). `ssh://user:password@` remotes are split the same
way; a bare ssh user (`ssh://git@host`) stays in the URL (#593). Userinfo
with an invalid percent sequence (`%zz`, a raw `50%off`) is kept in its
raw form rather than throwing, and goes back into the clone URL unchanged.
With no encryption key the connect is refused
rather than store the token in plaintext. `authenticatedUrl` puts
`user:password` or a bare token back for the clone. Sync errors are
redacted before they reach `lastSyncError` (served to viewers) or the
log: `redactGitSecrets` first removes any URL userinfo up to the last `@`
of the authority and every URL query and fragment value
(`?private_token=***`, `#access_token=***`, a bare `?***`), then the
credential (stored or still in the URL) in raw and URL-encoded forms; on
its own, the password of a `user:password` credential, and its user too
when that looks like a token (8+ characters and not a token-type name such
as `git` or `x-access-token`, compared lower-cased), since the legacy
GitHub `TOKEN:x-oauth-basic` form puts the token there. URL passes run
first so a short credential (user `s`, password `?`) cannot break the
URLs they match. A form made of `*` alone is not replaced, so redaction
is idempotent. The cost is quadratic on long error text (#644).
`scrubStoredGitCredentials()` runs at boot and moves credentials
out of remotes stored before the fix (idempotent; a row it cannot
encrypt keeps its URL and is warned about, but its `lastSyncError` is
still redacted). `repositoryFields` strips
userinfo for owners too and replaces query and fragment values with
`***`; viewers get the remote without userinfo, query or fragment
(`publicGitUrl`), and the client builds deep links from host and path
only. It serves `lastSyncError` through
`publicSyncError` (also used by the MCP `repository_status`), so a row
the scrub left alone does not serve its token through the error text
either (#577). A query-string token stays at rest in `gitUrl`: it is
not userinfo, so nothing moves it.

**Code extraction** (`extraction.ts`, `extraction-languages.ts`):
`web-tree-sitter` (WASM), thirteen parsed languages, and heading outlines
for two more (#464, #988):

| label (`language.ts`) | extensions | parsed with (npm package pinned in the lockfile, or recorded source build) | `.wasm` |
| :--- | :--- | :--- | ---: |
| `typescript` | `.ts` `.tsx` `.mts` `.cts` | `tree-sitter-typescript` 0.23.2 (`.tsx`: its TSX grammar) | 1.41 MB (TSX 1.45 MB) |
| `javascript` | `.js` `.jsx` `.mjs` `.cjs` | `tree-sitter-javascript` 0.25.0 | 0.41 MB |
| `python` | `.py` | `tree-sitter-python` 0.25.0 | 0.46 MB |
| `go` | `.go` | `tree-sitter-go` 0.25.0 | 0.22 MB |
| `rust` | `.rs` | `tree-sitter-rust` 0.24.0 | 1.10 MB |
| `java` | `.java` | `tree-sitter-java` 0.23.5 | 0.41 MB |
| `c` | `.c` `.h` | `tree-sitter-c` 0.24.1 (`.h`: the C++ grammar) | 0.63 MB |
| `cpp` | `.cpp` `.cc` `.cxx` `.hpp` `.hh` `.hxx` | `tree-sitter-cpp` 0.23.4 | 3.43 MB |
| `csharp` | `.cs` | `tree-sitter-c-sharp` 0.23.5 | 5.35 MB |
| `kotlin` | `.kt` `.kts` | `@tree-sitter-grammars/tree-sitter-kotlin` 1.1.0 | 3.44 MB |
| `ruby` | `.rb` | `tree-sitter-ruby` 0.23.1 | 2.11 MB |
| `php` | `.php` | `tree-sitter-php` 0.24.2 (`tree-sitter-php.wasm`: PHP in HTML) | 1.06 MB |
| `markdown` | `.md` `.markdown` | heading outline (`outline.ts`), no grammar | — |
| `html` | `.html` `.htm` | heading outline (`outline.ts`), no grammar | — |
| `swift` | `.swift` | official `tree-sitter-swift` 0.7.1, built from its MIT C sources (#988) | 3.33 MB (3,327,287 bytes; ABI 14) |

Swift's npm package ships no Wasm. Its grammar is therefore committed at
`server/grammars/tree-sitter-swift.wasm`, alongside the upstream MIT
`swift.LICENSE` and `swift.json` provenance. Only the official source
tarball is used, never a third-party vendored grammar binary. The published
source commit is `88bfd19a89be9d0481b14566fb6160cccea2fe0a`; the tarball's
SHA-256 is `abd89284f1b0f1375ba5efaa9ddf99ad4b16ac91fc7751ef10c5f013cca06f8c`.
The output SHA-256 is
`d02624463e749beafd4cb5f9b3065ef429abec71c4dcec103cb489ac0ed0dd0c`.

To reproduce it, install official `tree-sitter-cli@0.25.10` in an isolated
directory, and use the [official Emscripten SDK](https://github.com/emscripten-core/emsdk)
at commit `708dcbcc9ee23bc7d2dad44fc90db377e38b771c` to install and activate
`3.1.74` (Python 3.10+ is required by that SDK installer). Source its
`emsdk_env.sh`, put that CLI's `node_modules/.bin` on `PATH`, then run
`node scripts/build-swift-grammar.mjs` from the repository root. The script
checks tool versions and the downloaded source hash, builds with native
`tree-sitter build --wasm` (no Docker), checks the output size/hash and
license before copying the artifact, and removes its temporary sources.
The extraction fixture also checks the committed bytes, runtime ABI
compatibility and error-free parsing in `web-tree-sitter` 0.27.

Swift classes and structs map to `class`, enums to `enum`, protocols to
`interface`, and their functions (including protocol requirements and
extension functions) to `method` with the bare type name in `parent`.
Extensions do not duplicate the type symbol. Nested functions/types are
excluded by the #450 scope contract. `public`/`open` top-level declarations
are exported; methods never are. Imports record their module (`Models`
for `import struct Models.Entry`), including attributed imports.

A declaration whose name tree-sitter had to invent while recovering from
half-typed code (`func ( ) {}`, which `find_symbols` overlays can see
mid-edit) is skipped, for every language's scoped query.

Swift runs in a child process (#988, `extraction-child.ts`,
`extraction-worker.ts`). V8 tiers hot Wasm functions up with TurboFan, and
the Swift lexer is one 340 KB function: in the server process that took 1.3
to 1.9 GB of resident memory after a few hundred 1 KB parses (macOS arm64,
Node 24: 1.8 GB at 300 parses, 1.9 GB at 3,000; Kotlin 0.64 GB, the next
largest, the others under 0.4 GB). The flags that stop it,
`--no-wasm-tier-up --no-wasm-dynamic-tiering`, are V8 start-up flags:
`NODE_OPTIONS` does not accept them, and switching them with
`v8.setFlagsFromString` in a running server is process-global and unsafe, so
nothing does. A grammar marked `isolated` (`extraction-languages.ts`; only
Swift) is parsed by a long-lived child started lazily on the first Swift
file with those flags and `--max-old-space-size=512` on its command line
(through the same `tsx` loader as the server, from the same source, with
only `PATH`, `HOME`, `TMPDIR`, `NODE_ENV` and the two child limits below of
the server's environment). The server never loads the Swift grammar.

What a caller gets from `extractStructure` for Swift:

- a result, possibly `truncated`: the child cuts every answer before it
  sends it (names over 200 characters, more than 30,000 symbols or imports,
  an answer over 8 MiB: a 200 KB source can name a class with 8,000
  characters and give it 5,000 methods), and the server checks the size and
  shape of what it receives before it reads it. A cut result stores what is
  right and says in `embeddingNote` how many symbols or imports were left
  out; when the symbol embedding budget also applies, the note keeps both,
  the cut first (the budget's "keyword-searchable" does not cover what the
  cut left out);
- a result with `skipped`: the content itself cannot be read within the
  limits (the child's own parse deadline, or an answer over the limits or
  malformed). The file keeps its file block with no symbols; its
  `embeddingNote`, as `read_file` reports it, says why; it is final for
  that content, and not cached, so the same content is parsed again on a
  later extraction;
- a rejection, `IsolatedUnavailable`: the child exited, could not be
  reached or started, stayed silent, is backing off after repeated failures,
  or the queue is full. Nothing is known about the content, so nothing is
  stored: the extraction job fails and is retried like any other failed
  job (`MAX_JOB_ATTEMPTS`, its backoff, `extractionFailures`, and again at
  boot), and the file keeps the rows it had. An overlay lists the file as
  unparsed instead (below).

The deadline, `ELARA_ISOLATED_PARSE_TIMEOUT_MS` (default 10,000 ms, at most
one hour: the server's timers run at up to twice it, and Node's stop at
2^31 - 1 ms), is the
child's: it counts on its own monotonic clock from when its grammar is
loaded and cancels the parse and the query itself, so a stalled event loop
in the server cannot skip a file the child answered. The server only runs a
watchdog at 1.5 times the deadline plus 2 s, looks once more after the
event loop's I/O before it acts, and then kills the child and counts a
failure. After three failures in a row the child is started again only
after 1, 2, 4 ... 30 s.

Requests go one at a time over the IPC channel as JSON. The index lane (the
extraction queue, itself one file at a time) is served before the overlay
lane (`find_symbols` overlays), so a reader cannot starve indexing. The
overlay lane holds at most 4 waiting requests, an account at most 2 in
flight, and a request waits at most twice the deadline; past any of those
the file is answered as unparsed with a reason that says to try again (not
stored). A queued overlay request is not cancelled when its caller goes
away: it costs one more parse at most.

A tree-sitter Wasm heap slows down with use: the same 64 KB file parsed in
37 ms in a new process and 362 ms after a hundred small files, 100 KB in 94
and 850 ms, 400 KB in 250 ms and 13 s, and a second 1 MB file did not finish
in 60 s (a new process parses it in 0.8 s). So a file over 16 KiB is parsed
by a child that has parsed nothing before, and that exits after it
(`FRESH_CHILD_CHARS`); a cold start costs about 0.3 s. The other grammars
share the slowdown, and still parse in the server with no deadline (#1146).

`--max-old-space-size` caps only the child's JS heap, not its Wasm memory,
so the cap is best effort. After each answer the child retires itself when
its RSS is over `ELARA_ISOLATED_CHILD_RSS_MB` (default 400; a 1 MB file
peaks near 220) or it has parsed `ELARA_ISOLATED_CHILD_MAX_PARSES` files
(default 2,000); its answer says so, and the next request starts a new
child. It exits when the server does (a closed channel, or the server's exit
hook), also when the server is killed during a parse. The `find_symbols`
overlay takes the same route, with `lane: 'overlay'` and the account as its
caller; a Swift file it could not parse is listed in the head's `skipped`
with the reason in `skippedBecause`, and its indexed hits stay in the
answer.

Swift results and the parse cache (`parsed`, #1148): a result arrives over
IPC as JSON, so its strings are already this process's own (never views
into the source, which stays in the child); the cache still estimates and
detaches them like any other result, which costs a copy of a few short
names. A result with `skipped` is not kept. A result cut at the child's
30,000-item limit estimates above the 4 MiB per-entry cap, so it is
returned with its `truncated` note and not kept (the same content is parsed
again the next time). `blob-parse-cache-swift.test.ts` covers those cases
and `blob-parse-cache-retention.test.ts` has a Swift case for the heap
retained per result.

Measured on macOS arm64 (Node 24): over 300 parses of the 1 KB fixture the
server process stays at 83 MB (its size without Swift, growth 0) and the
child at 90 to 109 MB; the child peaks at 220 MB for one 1 MB file
(`MAX_FILE_BYTES`) of 16,910 symbols, parsed in about 0.8 s with its start;
1.6 ms per small file through IPC. The first Linux numbers are from CI
(`checks` job of run 43691927161, test `extraction-languages.test.ts`):
server 389 MB after warm-up, growth 0, child 102 MB; the next head's run
gave 478 MB, growth 0, child 109 MB. [INFERENCE] The 389 and 478 MB are
the test runner's inherited peak (Linux keeps the high-water mark across
exec), not the server's own size, so on Linux the test sees growth only
above that. The Linux production image, and a real Swift repository there,
are unmeasured. The child's memory is not in the server's RSS alert, only
in the container's total. `extraction-languages.test.ts` fails when the
server grows by 150 MB or more over 300 parses, or the child is at 600 MB
or more; `extraction-child.test.ts` covers the deadline, a stalled server,
an unstartable, killed and stuck child, the backoff, the size limits, the
lanes, retiring and the fresh child for large files; `extraction-queue.test.ts`
the stored note and that an unreachable child leaves the file unextracted;
`mcp-overlay.test.ts` the overlay's report.

All grammars are MIT and load in `web-tree-sitter` 0.27 (ABI 14
and 15). The npm grammars' native build never runs (`allowBuilds: false` in
`pnpm-workspace.yaml`), two dependencies only a native or grammar build
reads are overridden away (`npm-check-updates` under Kotlin, a second
`tree-sitter-c` under C++), and the image deletes their C sources and
native prebuilds in its install layer (Dockerfile), so a grammar costs the
image about its `.wasm`. `language.ts` labels files by extension: `.ts`, `.tsx`, `.mts` and `.cts` are all
`typescript` (#449, #451; the label is what `read_file`, `search` and the
graph's language groups show, so one `typescript` filter finds them all),
`.js`, `.jsx`, `.mjs` and `.cjs` are `javascript`. The path is the source
of truth: `processFile` derives the language from it and writes it in the
same update as `extractor_version`, so a row labelled under older rules
(`.mts`/`.cts` rows had `language` null before #451, `.kt` and `.md` rows
before #464, and a sync skips unchanged content) is relabelled and
extracted at the version bump's catch-up. The grammar comes from
the extension, not the label: `.tsx` parses with TSX
(`tree-sitter-tsx.wasm`, #449), since JSX is not TypeScript syntax and the
TypeScript grammar reads `<div>` as a type assertion; the other TypeScript
files keep the TypeScript grammar, which accepts the `<T>value` casts TSX
refuses. Each grammar is loaded from its npm package's `.wasm` file
(`tree-sitter-typescript` ships both TypeScript ones), or Swift's committed source build, the first time a file
needs it, and cached; the TSX and TypeScript queries are the same. Per
grammar, a tree-sitter
query finds import specifiers and candidate symbol declarations, and
`symbolOf` keeps those of the **Symbol contract** (#450). TS/TSX/JS
imports (#466): `import ... from`, `export ... from` (`export *`,
`export { x }`, `export type`), `import('x')` and `require('x')` whose
specifier is a literal (a string or a template without `${}`; `require`
with exactly one argument), and TypeScript `import x = require('x')`; a
computed specifier is not an import row. The #464 languages' imports:
Rust `use` (the module path: `crate::store` for `use
crate::store::{A, B}`, the path before `as` or `::*`; a list straight under
`crate`, `self` or `super` gives one row per item, `crate::{a, b::C}` →
`crate::a`, `crate::b::C`) and `mod x;` (the module `x`, a file), Java and Kotlin
`import` (`a.b.C`, `a.b.*` for a wildcard), C/C++ `#include "x.h"` (never
`<x.h>`), Ruby `require_relative 'x'`, PHP `require`/`require_once`/
`include`/`include_once` of a string literal (not `__DIR__ . '/x.php'`); C#
`using` names namespaces, not files, so C# has no import rows.

**Symbol contract** (`SymbolKind`/`SYMBOL_KINDS` in `extraction.ts`; more
languages, #464, and the symbol/edge table, #469, use the same kinds and
fields). A symbol is `{ name, kind, startLine, endLine, parent? }` (lines
1-based, inclusive, of the declaration node) plus `exported`, which is not
stored and only orders the embed budget below. `name` is always the bare
name, so an exact-name query finds a method as it finds a function; an
anonymous `export default` is named `default`. Kinds:

| kind | TypeScript / TSX / JavaScript | Python | Go |
| :--- | :--- | :--- | :--- |
| `function` | `function` and `function*` declarations; module-level `const`/`let`/`var` bound to an arrow function, function expression or generator expression; `export default` of an anonymous function or arrow; JS CommonJS `exports.f = <function>` / `module.exports.f = <function>` | `def` at module level | `func` |
| `class` | `class`, `abstract class`, a `const` bound to a class expression, `export default class {}` | `class` at module level | — |
| `interface` | `interface` | — | — |
| `type` | `type` alias | — | `type` declarations |
| `enum` | `enum` | — | — |
| `namespace` | module-level `namespace N {}`, `module N {}` and ambient `declare module "x" {}` (named `x`) | — | — |
| `method` | in a module-level class body: methods, getters, setters, static and abstract methods, `#private` methods, fields bound to an arrow function or function expression; `parent` is the class | a `def` in a module-level class body, decorators included; `parent` is the class | a receiver method; `parent` is the receiver's type (`*Repo[T]` → `Repo`) |
| `variable` | an exported module-level `const`/`let`/`var` bound to anything else | — | — |

The #464 languages (`extraction-languages.ts`; each grammar's
`ScopeRules` say which nodes are bodies, classes and namespaces):

| kind | Rust | Java | C / C++ | C# | Kotlin | Ruby | PHP |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `function` | `fn` | — | function definitions, and prototypes the file does not define | — | `fun` at module level | `def` at the top | `function` |
| `class` | `struct`, `union` | `class`, `record` | `struct`/`union` (C++ also `class`) with a body | `class`, `struct`, `record` | `class`, `object` | `class` | `class`, `trait` |
| `interface` | `trait` | `interface`, `@interface` | — | `interface` | `interface` | — | `interface` |
| `type` | `type` | — | `typedef` (C++ also `using X = ...`) | `delegate` | `typealias` | — | — |
| `enum` | `enum` | `enum` | `enum` with a body | `enum` | `enum class` | — | `enum` |
| `namespace` | `mod m { ... }` (members: `parent` is `m`) | — | C++ `namespace` (members: `parent` is it; an anonymous one is transparent) | `namespace` (block or file-scoped; members have no `parent`) | — | `module` (members: `parent` is it) | `namespace` (members have no `parent`) |
| `method` | functions in an `impl` (`parent`: its type, `Store<T>` → `Store`) or a `trait` | methods, constructors | C++: in a class body (definitions and declarations), and out-of-line `T Store<T>::load()` (`parent` `Store`) | methods, constructors | `fun` in a class, object or companion object | `def`, `def self.x` and `class << self` methods in a class or module | methods |
| `variable` | `const`, `static` (in a module or `mod`) | `public` or `static` fields, interface constants (`parent`: the class) | — | `public`, `static` or `const` fields and properties | properties: module-level when not `private`, in a class when not `private`/`protected` | — | — |

Their `exported`: `pub` (any `pub(...)`) in Rust; `public` in Java and
C# (a namespace always); not `static` in C/C++; not `private` in Kotlin;
always in Ruby and PHP; never on a method or a member field. A
declaration counts at module level, in a namespace (at any depth), or
directly in a class that is itself at one of those places; wrappers such
as C++ `template <...>`, C preprocessor conditionals (`#ifndef` include
guards), `extern "C" {}` and Kotlin `companion object` are transparent.
Nested types and their members, local functions and lambdas are not
symbols. Attributes, annotations and doc comments above a declaration are
not in its lines unless the grammar makes them part of the node (Java and
C# modifiers, PHP and Kotlin modifiers on the same node). A `.h` header is
labelled `c` but parsed with the C++ grammar, which reads C declarations
alike and also the classes and namespaces of a C++ header (most C++
projects name headers `.h`). Out-of-line C++ definitions take the innermost
scope as `parent` (`void ns::Store::load()` → `Store.load`), so they
deduplicate with their in-class declaration. Known gaps: macro annotations
such as `GUARDED_BY(mu)` on a member read as method declarations (a limit
of the grammar without a preprocessor).

Top level only: a declaration counts when only `export`, `declare`,
decorators, its `const`/`let`/`var` statement or a statement wrapper stand
between it and the module, or when it is directly in a module-level
`namespace`/ambient module (then `parent` is its name) or in `declare global {}`
(then `parent` is `global`). Anything declared in a
function body, a block, an object literal or a nested class is not a
symbol, and neither are the methods of a class that is not one.
Unexported module-level consts bound to values, overload and ambient
signatures (`declare function`), and CommonJS `module.exports = { f }`
(which only re-lists `f`, found where it is defined) are not symbols.
`exported`: an `export` (or CommonJS `exports.f =`) in TS/JS, a
capitalised name in Go, a name without a leading `_` in Python; never on
a method. `find_symbols` takes every kind as its `kind` filter (a strict
enum), answers `parent` when there is one, and matches a `Class.method`
query against `parent.name`; `search` symbol hits carry it as
`symbolParent`, `read_file`'s outline as `parent`.

Extraction is deferred until the *entire* sync batch has been
persisted (see §11 for why — this fixed a real ordering bug found via
live e2e testing, not unit tests). A file's symbol blocks are its outline
surfaced through the MCP `read_file` tool; they are **not** emitted as
graph edges by `buildGraph()`.

**Blocks and the line contract** (#413, #452a, #418, #460; ADR-004 §2.2,
§2.5). *Lines* (`text/lines.ts`): 1-based and inclusive, split on `\n`
only, so a `\r` stays on its line and a CRLF text keeps its bytes;
`total_lines` is 0 for an empty text, else the `\n` count plus one unless
the text ends with `\n` (what editors and GitHub show; MCP's line paging,
`mcp/response.ts`, counts the same way). `sliceLines(text, a, b)` is the
substring from the start of line a to the end of line b, its final `\n`
excluded: snippets, block texts and embedded texts are always such
substrings, never collapsed or trimmed. A location is `path#La-Lb`, or
`path#La` for one line. *Stored text = hashed text*:
`repository_files.content_hash` is the sha256 of the stored `content`,
NUL bytes removed first (before #418 it hashed the text before the strip).
*Block id* (`text/blocks.ts`): `'b_' + base32(sha256(owner_id ␟ kind ␟
inner_path ␟ sibling_index))[0..12]` (RFC 4648 alphabet, lower case; ␟ =
U+001F; 60 bits). `owner_id` is the `repository_files.id` (stable per
repository and path); `sibling_index` counts blocks of the same kind and
inner path in document order (overloads, duplicate headings). The id
survives line shifts and edits elsewhere; renaming the symbol changes it.
The fence-aware heading parser (`headings()`) lives there too, used by
`replace_section` (`sync/edit-ops.ts`) and note blocks, so both resolve
headings identically. For a note, `owner_id` is `notes.id` (it survives
renames).
*Code blocks* (`repositories/code-blocks.ts`): a `symbol` block per
symbol; a `section` block per heading of a Markdown or HTML file (#464,
below); a `file` block for every file (lines 1..total, text
`<path>\n<content>`, the old file vector's; the model reads its first 512
tokens); and, when the file is not small — more than 300 lines
(`SMALL_FILE_MAX_LINES`) or 16,000 characters (the embedder's cut) — and has
symbols or sections, a `skeleton` block for the file (`<path>` then every
symbol's or heading's first line) and one per class with methods (`<kind>
<Class> in <path>`, the class's first line, then its methods' first lines).
The file-level blocks are always embedded. A symbol's embedded text is
`<kind> <inner_path> in <path>:<start line>\n<snippet>`, the snippet its
first 30 lines cut to 1,500 code points (`SNIPPET_LINES`, `SNIPPET_CHARS`),
stored on the block as `snippet` (the keyword legs match it and hits show
it). The line stays in the text: without it chapters A13 fell out of the
top 5 (bench run 40076821407 vs 40076707623), so a symbol whose lines moved
is embedded again while its id stays. *Repository outlines*
(`repositories/outline.ts`, #464): a Markdown file's ATX headings
(`headings()`, so none inside a fence; a leading `---` front matter block
is skipped) and an HTML file's `h1`–`h6` (a small scanner: comments,
`<script>` and `<style>` are skipped, the title is the element's text with
tags dropped, entities decoded and white space collapsed). Each heading is
a `section` block spanning its line through the line before the next
heading of the same or a higher level, `inner_path` the heading titles
joined with ` > ` (as a note's). A section is an **outline block, never
embedded** (null `embed_key`, outside the embed budget): no search leg
reads sections yet, and embedding them made indexing 2–3× slower on
doc-heavy suites (chapters 243 → 689 s in bench run 40193946217);
#414/#415 (per-block hits) decide whether they get vectors. Its `embedText`
(`section <inner_path> in <path>\n<snippet>`, the snippet cut from its own
text up to its first subheading, as a symbol's is) is what would be
embedded; it stores no `snippet`. A section is **not a symbol** (no
`symbol_kind`): `find_symbols`, the `search` symbol legs, `read_file`'s
outline and the staleness check never see it. A Markdown file keeps its
outline even with a line over the minified limit (that rule is about code);
an HTML file with one does not. Migration 0048 clears the vectors earlier
heads of #464's PR gave code sections. *Note blocks*
(`notes/note-blocks.ts`, #452b): a `preamble` for the body before its first
heading when it is not blank (a body with no heading that is empty or blank
is one preamble whose embedded text is the path, so every note keeps a
vector; an empty body's spans 1..0), and a `section` per heading outside code
fences, from the heading through the line before the next heading of the
same or a higher level, so a nested section overlaps its parent;
`inner_path` is the heading titles joined with ` > `. A section embeds its
**own** text only — its heading line up to its first child heading —
because its children are blocks of their own: no text is embedded twice and
an edit in a child changes no ancestor's text (the model reads 512 tokens,
so a parent's whole span would mostly be cut anyway). Own text over
`NOTE_CHUNK_CHARS` (2,000 characters, about 512 bge tokens of English) is
cut on line boundaries into pieces with the same kind and `inner_path`,
numbered by `sibling_index`; each piece spans its own lines and the last
ends where the section ends. The embedded text is
`<path>\n<inner_path>\n<piece>` (a preamble: `<path>\n<piece>`): no frontmatter, so a
frontmatter-only edit changes no block, and no
`title`/`type`/`tags` (`type` is the path's first segment, a title is
usually the H1 already). No embedded text, note or code, carries a
timestamp or another row field (#459): no frontmatter `timestamp`,
`created` or `updated`, no `updated_at`, no file `source_modified_at`;
only the path, heading path, body or content, and a symbol's kind, name
and start line. So the same content embeds the same texts whenever it was
written, and a timestamp-only change embeds nothing
(`server/test/embed-text-stable.test.ts`). Note block lines are **body-relative** (ADR-004
§2.2 storage rule); answers that render them add `body_start_line − 1`.
*Rows*: `content_hash` is the
sha256 of the block's lines, `owner_version` the file `content_hash` or
the note `seq` the set was derived from, `embed_key` (`search/embed-key.ts` `embedKey`) the
first 16 hex characters of sha256(`EMBEDDER_ID` + `\n` + embedded text),
null when the block is not embedded (over the per-file budget).
*Replacement is atomic* (#460): the file's whole block set is written in
`processFile`'s one transaction (below), a note's in its `embed_note`
job's (a stale `seq` is skipped), upserted by `(owner_type,
owner_id, block_id)` with the blocks the content no longer has deleted, so
a surviving block keeps its row (`find_symbols` `id`); a result for content
that moved on is dropped. *Reuse*: a block whose `embed_key` a block of the
same owner already has keeps that vector instead of being embedded again, so
an edit to another symbol or section, a frontmatter edit, or a version bump that leaves a block's text
alone, embeds nothing new for it. *Readers*: `search` note vector leg — the nearest 200 note blocks of the
scoped vaults (`hnsw.ef_search` 200 and the iterative scan, #462; read exactly when the vaults hold at most 2,000 blocks, #1035),
then up to three nearest blocks per live note (filters applied to the note), cut to 30 candidates with
#967's distance gate on each passage. Fusion groups and caps each note's hits at three (#415);
localization supplies each passage's span, token cost and snippet (#414). A vault has about 12 times as
many note blocks as notes; the partial `blocks_note_embedding_idx` keeps the
leg on note blocks only (10k notes × 12 blocks on a quiet database: warm
p95 28–34 ms against 22–32 ms for the old `notes.embedding` leg; the first
query after a restart is slower, 190–700 ms against 30–70 ms, while the
larger index pages in); `search` code
vector leg — the nearest `file` blocks of the scoped repositories
(their own partial HNSW index `blocks_file_embedding_idx`, as the old
file index held only files; `hnsw.ef_search` 200 and the iterative scan; read exactly when the repositories hold at most 2,000 blocks, #1035; #967's distance gate), one hit per file with the
same `{…, snippet: left(content, 200)}` as before. Measured alternatives:
the ADR-004 best-block roll-up let symbol blocks of large files crowd the
leg (chapters hit@5 0.9655 → 0.8966), and ranking a large file by its
outline put a 304-line hook above the answer to A13 (0.931), so both wait
for #414/#415's per-block hits; `search` symbol legs and `find_symbols` —
`kind = 'symbol'` blocks (never a repository `section`), keyword by name, `Class.name` or the stored
`snippet`, vector by the nearest symbol blocks (`blocks_symbol_embedding_idx`); semantic edges (`semantic-edges.ts`) — a note's or file's
similarity to another node is its best block's (`blocks_note_embedding_idx`,
`blocks_code_embedding_idx`), the query vectors a note's
blocks or a file's file-level block; `read_file`'s outline, the REST file view's
`symbols` and `listFileSymbols`; the staleness check (a `#anchor` is a
symbol's bare name or its `Class.method`); the doctor (`blocks-missing`,
`blocks-failed`; for notes `vector-missing`/`vector-failed`). Migration 0035 carries the existing vectors and symbols
over as `legacy:` blocks so search keeps answering until the first boot
re-extracts each file (a carried file vector made from the file's current
content gets the `embed_key` of its text, so the `file` block is not
embedded again). Migration 0036 does the same for notes: each `notes.embedding`
becomes one `legacy:note` preamble block spanning the body (`embed_key`
`legacy`: its text, with the frontmatter, is no block's), searchable until
the first boot's catch-up re-embeds the note (`chunk_version` 0).

**Import resolution** (`import-resolution.ts`, #398, #466): `resolveImportPath`
resolves a specifier only against files already known in the same
repository. A `?query` or `#hash` suffix (Vite `?raw`, `?url`, `?worker`)
is dropped before resolving; the stored `target_path` keeps the specifier
as written. Then, in order: relative specifiers (`./x`, `../x`); the
`paths` of the importing file's tsconfig/jsconfig (a pattern that matches
but finds no file skips the next three and goes to the packages, as tsc
does); `#x` by the nearest package.json `imports`; the `@/` alias, mapped
by convention to the importing file's package `src` directory (the path up
to its first `src` segment); the tsconfig's `baseUrl`; a workspace package
by name. Only a JS/TS importer (`.js/.jsx/.ts/.tsx/.mjs/.cjs/.mts/.cts`)
uses the resolution context below: a Python or Go import resolves as before
#466 (relative only). Each
candidate path is tried as written and with extensions: TypeScript ESM
specifiers name the compiled output, so `.js` tries `.ts` then `.tsx`,
`.jsx` tries `.tsx`, `.mjs` tries `.mts`, `.cjs` tries `.cts`, before the
literal path, then the path plus `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs/.py/.go`
(TypeScript sources first, #451), then `<path>/index.<ext>`.

The #464 languages resolve their own way, by the importing file's
language, and never fall through to the rules above (a standard library,
an external crate, gem or package, or a system header stays unresolved):
Rust `use` — `crate::` from the crate's `src` directory (the importing
path up to its last `src`), `self::` from the current module,
`super::` one module up per `super`, any other path relative to the
current module (2018 uniform paths); a module's submodules are in
`a/b/` for `a/b.rs`, beside it for `mod.rs`, `lib.rs` and `main.rs`; the
longest module path that is a known `x.rs` or `x/mod.rs` wins, so `use
crate::store::Store` resolves to `src/store.rs` or `src/store/mod.rs`.
Java and Kotlin `import a.b.C` (or a static member `a.b.C.f`) — the `.java`,
`.kt` or `.kts` file whose path, without its extension, ends in `a/b/C`
(then `a/b`, never one segment; a per-repository suffix index built once
per file list); a wildcard never resolves. C/C++ `#include "x.h"` and PHP
`require 'x.php'` — relative to the including file only; Ruby
`require_relative 'x'` — the same, `.rb` optional.

The **resolution context** (`buildResolutionContext`, #466) comes from the
repository's indexed manifests (`isResolutionManifest`: package.json,
pnpm-workspace.yaml, tsconfig*.json, jsconfig*.json at any depth), read with
the file list in one query per repository and cached for an extraction
drain. *Packages:* every package.json with a `name`, unless the repository
declares workspaces (pnpm-workspace.yaml `packages`, package.json
`workspaces` as an array or `{ packages }`, `!` globs excluding): then the
declaring roots and the directories their globs select. Dependencies are
not checked, and a name two packages share goes to the first by path.
`@scope/pkg` resolves to `exports['.']` (a string, fallbacks, or
conditions tried `source`, `development`, `import`, `module`, `node`,
`default`, `require`, `browser`, any other, `types` last), then `source`,
`module`, `main`, `types`, `typings`, then `index` and `src/index`;
`@scope/pkg/a/b` to `exports['./a/b']` (one-`*` patterns, longest prefix
wins), then `a/b`, then `src/a/b` in the package. A target in a build
directory (`dist/`, `build/`, `lib/`, `out/`) that is not in the repository
resolves to the same path under `src/`, and a `.d.ts` to its source next to
it. *Path aliases:* `compilerOptions.paths` (exact keys, then one-`*`
patterns, longest prefix wins; targets relative to `baseUrl`, else to the
config's directory) and `baseUrl` apply to the files under the config's
directory, the nearest directory with either winning (its configs merged:
`tsconfig.json`/`jsconfig.json` first, then the others by name); configs are parsed as JSONC
(comments, trailing commas) and `extends` is not followed. A manifest that
does not parse is ignored.

Every other specifier (npm packages not in the repository, stdlib) is
stored with no resolved target and produces no graph edge.

An import row is a function of the repository's files and manifests, not
of the order they arrived in (#1008, ADR-004 §1.3). The resolver only asks
whether a path is a known file, so each row stores in `lookup_keys` the
`lookupKey` of every path it asked about (a file name up to its first dot;
an `index.*` or `mod.rs` file keys on its directory's name, so `foo`,
`foo.ts` and `foo/index.ts` share `foo`; a Java/Kotlin suffix keys on its
class name), each stored as `<repository id>:<key>`. Creating or deleting a file whose key is not among them cannot
change the row. When a sync creates or deletes files, `syncRepositoryFiles`
calls `scheduleImportReresolution` with their paths: before its next turn
the extraction worker drops the repository's cached file list and
re-resolves, with the same `resolveImportPath`, the rows whose
`lookup_keys` share a key with those paths (the GIN index on `lookup_keys`
finds them; the repository prefix keeps a key many repositories share,
such as `index` or `util`, to this repository's rows, and no other row of
the repository is read). So an import pushed
before its target gains it, `./foo` moves from `foo/index.ts` to a `foo.ts`
that arrives later, and a row whose target is deleted (the FK sets it to
null) takes the next candidate or stays unresolved, as one push of the
final files would give. When a sync creates, changes or deletes a
manifest, the same request also re-resolves every non-relative import row,
so a renamed package loses its old name's edges and the new name gains
them without the importers changing.
`backfillUnresolvedImports()` runs at boot and re-resolves, per repository
with its context, every stored import row whose target is still null or
that has no `lookup_keys` yet, in keyset pages of 1,000 rows with one
UPDATE each, so repositories indexed before #398 or #466 gain their import
edges without a re-sync (an unchanged file is re-extracted only when
`EXTRACTOR_VERSION`, `EMBEDDER_ID` or `CHUNK_VERSION` changes, #453). The
re-resolution request is in memory: after a crash the boot backfill
restores the targets gained and the rows a deletion left without one; a
row whose target a created file or a manifest change replaced keeps the
stale target until its file is extracted again. Wikilink rows without lines or a context are rewritten
from their note's body by the `note_links` catch-up jobs (#472, see **Link
catch-up** below), queued before `listen`.

**Shared work by content** (#684 part B, `repositories/blob-cache.ts`,
migration 0064): blocks, edges and imports stay one set of rows per
repository file (ids, access and cascade deletes are per repository).
What is a function of the content alone is reused. `processFile` takes a
block's vector, when the file's own blocks lack it, from a code block with
the same `embed_key` (model + embedded text) in another repository **of the
same account** (`repositories.owner_id`; `vectorsInAccount`, served by the
partial index `blocks_code_embed_key_idx`): what comes back is the vector
the caller's own text embeds to, so no content is read, but the lookup never
crosses accounts (a 64-bit key is not where one account's rows stand in for
another's), and another account's identical file is embedded again. A block's embedded text includes the file's path, so the same content at another path embeds again (sharing serves clones and forks, not moved files). The index is on `embed_key` alone: the account filter is a join, not an index column, so `(embed_key, container_id)` would not narrow it, and a text held by many repositories costs one row scan per holder, bounded by the repositories' count. A reused
vector counts as new to the file for the semantic edge refresh (#1007), like
an embedded one. `parsed()` keeps the symbols, imports and sites of a content
in this process, keyed by
`EXTRACTOR_VERSION`, the language label, the grammar the extension selects
and the content hash, so a second repository or branch with the same blob is
not parsed again. It is bounded by 2,000 entries and by bytes (#1148):
`estimateExtractionBytes` sizes a result as two bytes per string character
plus a fixed overhead per symbol, import and site (a cheap over-estimate, no
serialization; a retained result's strings are first copied so they own their storage, because a name the parser cut from a 1 MiB file would otherwise keep the whole file alive, 0.75-0.9 MB per Python, Rust or Java result measured), and least recently used entries go until the total is within
the budget, 64 MiB by default (`ELARA_PARSE_CACHE_MB`, a positive whole number
of MiB, at most 1 TiB, read in `blob-cache.ts`; anything else warns at boot and uses the default). A result estimated
over `PARSE_CACHE_ENTRY_BYTES` (4 MiB, or the budget when that is smaller) is
returned to its caller and **not retained**, so the next call parses it again;
it does not push out other entries. `parseCacheStats` counts parses, reuses,
`skippedLarge` (results not retained) and the estimated `bytes` held;
`elara_cache_lookups_total{cache="blob_parse"}` still counts a skipped result
as a miss and its next lookup as another miss. A sync with no
change parses and embeds nothing and a one-file change re-processes one
file (#684 part A, `test/repository-git-mirror.test.ts`);
`test/blob-sharing.test.ts` and `test/blob-parse-cache*.test.ts` cover this part.

**Code edges** (`code-edge-rules.ts`, `code-edges.ts`, table `code_edges`,
migration 0061, #469, ADR-004 §2.8): the symbol-level edges #470
(`symbol_at`, `references`, `callers`, `impact`, `tests_for`) and #534 (the
ranked repo map) read, beside the file-level `repository_file_imports`
(which stays: `graph`, staleness and the import backfill read it; `graph`
output is unchanged). Found on the tree `extractStructure` parsed for the
symbols, never a second parse. One row per site, keyed `(source_file_id,
line, col, kind)` (1-based; `col` in UTF-16 code units):

| column | what |
| :--- | :--- |
| `kind` | `call` (a function, method or constructor call, `new X()`, a JSX component), `reference` (a type name, or a name the file defines at module level or imports, used as a value), `import` (a name an import binds: `import { a as b }` gives `a`), `test` (see below) |
| `source_block_id` | the innermost symbol block of the source file around the site (`Class.method`); null at module level |
| `target_name` | the name looked up: as written, or the imported name an alias stands for |
| `target_qualified` | `Parent.name` (the target's `inner_path`) when the site names the parent: `this.save()` / `self.save()` in class `Store`, a Go method's receiver variable, `Store.open()`, `Store::new()` |
| `via` | the import specifier (`repository_file_imports.target_path`) binding the name or its qualifier (`ns.f()` after `import * as ns`) |
| `member` | a method of a receiver of unknown type (`obj.save()`): matched by name only, never by scope |
| `target_file_id`, `target_block_id` | the target symbol block (no foreign key: re-resolution keeps them current) |
| `confidence` | `resolved` (found through the file's scope, its imports or its package) or `textual` (matched by name only; with no target when the name is ambiguous or undefined) |
| `context` | the source line, trimmed, at most 160 code points (`CONTEXT_CHARS`) |

Languages: TS/TSX/JS, Python, Go, Rust and Java get calls, references and
import rows; C, C++, C#, Kotlin, Ruby and PHP calls only (their includes
and requires name files, not names). A `reference` is never a declaration's
own name, a parameter, a property key or an identifier inside an import; a
plain identifier counts only when the file defines it at module level or
imports it by name (a local variable is not one), a type name always,
except one-letter names and each language's built-in and standard types
(`Promise`, `string`, `Vec`, `String`, ...). Calls into the language's own
library are not stored unless the file defines or imports the name
(`EdgeRules.builtins`): methods of its core types and test assertions on a
receiver of unknown type (`arr.map()`, `x.unwrap()`, `expect(x).toBe()`),
bare library functions (`len`, `printf`, `Some`), and calls on or of global
objects and types (`JSON.parse()`, `Vec::new()`, `String(x)`). Their
targets are never repository symbols, and matched by name they would land
on any repository method sharing it; generic verbs (`get`, `set`, `add`,
`remove`, `parse`, `run`, ...) are kept, since repositories define them
too. This drops a fifth to a quarter of the rows (rea 364,606 → 287,783
sites, vectorcraft 404,592 → 298,088). Every other call is kept, also when
it stays `textual` with no target. **Resolution
order:** (1) a definition in the source file (a module-level symbol; a
member of the enclosing class through `this`/`self`/the Go receiver, or
bare in Java, C#, Kotlin, C++, Ruby and PHP), at extraction: `resolved`;
(2) a definition in the file the binding import resolves to through the
source file's import rows, or for C, C++, Ruby and PHP in any file it
includes or requires: `resolved`; (3) Go and Java: a definition in another
file of the source file's directory and language (its package): `resolved`;
(4) the one definition of that name in the repository (`target_qualified`
first, then the bare name): `textual` with that target; (5) otherwise
`textual` with no target: `symbolCandidates(repositoryId, name)` lists an
ambiguous name's definitions. Steps 2 and 3 match a module-level definition
for a plain name and the named member for a qualified one; a step that
finds definitions in two files, or under two inner paths, finds none;
overloads (one inner path) resolve to the first by line. Python and Go
module specifiers do not resolve to files (see **Import resolution**), so
their cross-file edges are `textual` (Go's same-package ones are
`resolved` by step 3). **Test edges:** a file named like a test
(`*.test.*`, `*.spec.*`, `*_test.go`, `test_*.py`, `*_test.py`, or under
`src/test/` or `__tests__/`) gets one `test` row per distinct name it calls
or references that is not its own definition, at its first site, resolved
like it; its source is the test around it. **Cap:** at most 5,000 rows a
file (`MAX_CODE_EDGES_PER_FILE`); past it `test`, then `reference`, then
`call` rows are dropped first, and `repository_files.edge_note` says how
many of each (null otherwise; logged as a warning too). **Incremental:**
`processFile` replaces the file's rows in its transaction, after its blocks
and import rows, resolving them against those; then, when the file gained
or lost a symbol block (by `inner_path` and block id), it re-resolves the
repository's rows whose answer can move: those naming one that point into
the file or whose source imports it or shares its Go/Java package (steps 2
and 3), and the `textual` ones naming one whose name has at most one
definition outside the file (step 4). A row resolved through its imports or
its package into another file keeps its answer. A sync that deletes files does the same for their definitions in
one transaction with the delete, and an import row whose target changes
(the re-resolution by lookup key after a sync creates or deletes paths,
#1008, the manifest re-resolution, the boot backfill) re-resolves its source
file's rows in the same transaction. Rows resolved in their own file never change until it does.
Every write takes the repository's advisory lock (`code_edges:<id>`), and
the extraction transaction takes it before the file row's. Steps 2-5 read
only blocks and import rows, so after any sequence of pushes the table is
the one a single push builds whenever the import rows are (tested with an
importer pushed before its target, and the target deleted and pushed
again). Reads: `listCodeEdges(repositoryId, {path?, name?})` (the #470 row:
`path:line`, the enclosing symbol, the context, the confidence, the
target's path, symbol and line) and `symbolCandidates`; indexes
`code_edges_target_idx` (by resolved target), `code_edges_name_idx`
(repository, name), the key (by source file and line), and
`blocks_symbol_name_idx` (a repository's symbol blocks by bare name, for
resolution). `find_symbols` with `refs` and `GET /repositories/:id/code-refs`
read them (**Code queries**, next).

**Routing hints** (#674; `mcp/routing-hints.ts`, one pure function of the
request shape, unit-tested as a table in `mcp-routing-hints-rules.test.ts`,
the answers in `mcp-routing-hints.test.ts`): `search` and the body answers of
`read_note` / `read_file` put a one-sentence `hint` in the head when the
request has a cheaper route; `undefined` (so absent in the JSON) otherwise.
Rules: `search` over exactly one repository and no vault with literal text (a
quoted phrase, or one space-free token with code punctuation; prose with a
bracket gets none) hints ``rg -n -F -- '<text>'`` in a checked-out repo (single
quotes: inert in a shell, tested by running `sh`); a text over 400 lines read
from the top with no `targets`, `outline` or `cursor` hints the outline, or
`targets: [{lines}]` when it has none (JSON, lockfiles, logs), and nothing when
a session answer is a `same_as` reference (`withHint`). **Decision**: the hint never replaces an answer. The issue
allows a short hint "instead of an expensive answer", but the server cannot
know whether the caller has a checkout, and a refusal would strand an
Elara-only agent; replacing needs the caller to say so (a parameter, which
costs reader tokens, or a harness change) and is not done here. Budget: no
description or parameter changed (reader 7,984, writer 15,512, admin
`tools/list` 41,371 characters, as on dev ff955476); the hint is inside the
page's own budget, so a budgeted page is no longer, it shows a line or two
less. What the benchmark measures: its scripted agent never reads a hint, so
the exact-string questions' cost is unchanged by this PR (and not improved);
making them cheaper needs the agent to take the hint (a harness change, not
done: `benchmarks/**`).

**Code queries** (#470; `repositories/code-queries.ts` the store queries,
`repositories/code-refs.ts` the answer both surfaces share, `mcp/code-queries.ts`
the budgeted sections): the questions over `code_edges` and `blocks`, with no
new MCP tool (the reader budget has no room for one: `find_symbols` gained
`refs`, `path` and `depth`; measured on dev 36b98a76 → this change, reader
`tools/list` + instructions 7,970 → 7,984 characters (1,993 → 1,996 of 2,000
tokens), writer 15,498 → 15,512 (3,875 → 3,878 of 4,000), admin `tools/list`
41,372 → 41,371 (ceiling 43,000); paid for by `intRange` (`limit` and `depth`
of the reader tools are checked but no longer listed as `minimum`/`maximum`),
a shorter `cursor` description and shorter `graph`, `find_graph_path` and
`types` texts). `refs` is `at` (`query: "path:line"`: the innermost symbol block
around the line, and the edges on that line with their targets), `references`
(call, reference and import sites), `callers` (calls), `tests` (the `test`
edges) or `impact` (dependents to `depth` 1-3, default 2). `query` is a name
(`parse`, `Store.save`) or a symbol id (`find_symbols`' `id`, or a `block_id`);
`path` and `kind` pick among definitions. **One definition** (overloads, one
inner path in one file, count once) is answered; **several** are never guessed
between: the answer is `{refs, matches?, candidates: [{id, path, name, kind,
parent?, line}], truncated}` (at most 10, `matches` the number when more), and
the next call passes `path`, `kind` or the `id`. A name nothing defines is
answered from the rows that only name it (`symbol: {name}`), or `NOT_FOUND`
when there are none; a missing file (`at`), or a `path`, `kind` or id that
matches no definition, is `NOT_FOUND` too. **Rows:** `{at: "path:line", in?:
enclosing symbol, kind: call|reference|import|test, confidence:
resolved|textual, context}`: the line's trimmed text, 160 code points; past
level 1 of `impact` a row also has `to: "path#symbol"`, the symbol it names
one level in; for `at` the rows are `{kind, name, confidence, to?}`. **Which rows
name a definition:** those whose target block is one of its blocks, and the
rows with no target whose name is its bare name and whose qualifier, if any, is
its inner path (an ambiguous name's sites, `textual`). **Excluded:** a
`textual` row of a TypeScript or JavaScript file whose import specifier resolves
to no file of the repository (step 4 of the resolution gave a name its
repository-unique definition although the file imports it from a package: 2
of 10 hand-checked such rows were right, #1046 review; Python and Go `textual`
rows, whose specifiers never resolve, were 8 of 10 and 8 of 8 and stay). The
resolver and the stored rows are unchanged; Java, Kotlin and Rust externals are
not measured and not excluded. **Order:** `resolved` before `textual`, then
path (code units), line, column, kind: a total order, so the same index
answers the same bytes (`mcp-deterministic-answers.test.ts` asks each mode in
both databases). **Paging:** `references`, `callers`, `tests` and `at` page by
offset (a keyset section, the cursor holds the offset; `limit` is the page
size, 1-50, default 20). `impact` groups by depth: sections `depth1`..`depthN`
(ranked sections: `limit`, at most 50, bounds each level and there is no
cursor; `total` says how many more there are) and
`total: {1: n, 2: n, ...}` in the head, each level's number of sites (`">n"`
when the level was cut at `IMPACT_LEVEL_ROWS` rows, or came from a level cut
at `IMPACT_FRONTIER` symbols). **Impact walk:** level 1
is the `call` and `reference` sites of the definition (with the name-only ones
of an ambiguous name); level n + 1 is the sites that name a symbol that has a
site on level n (guessed member calls, a receiver of unknown type matched
by name alone such as `res.json()`, are left out of `callers` and `impact`:
6 of 33 hand-checked such rows were right (#1055 review), and
`references` lists them as `textual`; a `textual` level-1 site continues, its
chain labelled `textual`; levels 2 and 3 follow `resolved` edges only, as a
name match of a common name would fan out to every definition of it), each symbol on its
first (shortest) level, so cycles end; at most 200 symbols go on from a level;
a site at module level ends its chain; a row is `resolved` only when every hop
to it is. A caller that is a later overload is followed by its own block id, so the sites
resolved to the first overload are not found from it. Answers carry the indexed version (#471), the
usual `truncated` (below `full`: without `context`, then `path:line` only,
then counts per file), and `structuredContent` (#433; reader tools have no
`outputSchema`, the listing cost is the reader budget's). `refs` needs one
repository (`repositoryId` or a pinned token; `everywhere` or an account
token without it is `INVALID_ARGUMENT`); `path` and `depth` without `refs`,
`depth` with another `refs` than `impact`, and `path`/`kind` with `at` are
refused rather than ignored; a repository the account cannot read is the
`NOT_FOUND` of a missing one. REST `GET /repositories/:id/code-refs?query&refs&kind&path&depth&limit&offset`
answers the same object without `truncated`: the head, each list under its
name (`results`, `candidates`, `depth1`..), `next` the offset of the following
page of a list that pages; 400 for refused arguments, 404 for a missing
repository, file or symbol. The usage report (#678) records `refs` and `depth`
as filters of a `find_symbols` call.

**Grep** (#468; `repositories/grep.ts` the scan, `mcp/grep.ts` the budgeted
answer; REST routes below): MCP `grep` matches a regular expression line by line
over the live notes of vaults (their bodies) and the indexed files of
repositories (`repository_files.content`: the indexed version only, named once
in the head as `commit` or `tree`, #471). It is a reader tool, so it costs
reader tokens: measured on dev ff955476 → this change, reader `tools/list` +
instructions 7,984 → 8,755 characters (1,996 → 2,189 of the new 2,500-token
ceiling), writer 15,512 → 15,950 (3,878 → 3,988 of 4,000), admin `tools/list`
41,371 → 41,353 (ceiling 43,000); the writer and admin lists were paid for by
shorter `idempotency_key` and `dry_run` descriptions, and the grep entry itself
lists no `minLength`/`maxLength`/`minimum`/`maximum` (the bounds are checked and
refused with a message). The match runs in Postgres, line by line
(`regexp_split_to_table` at `\n`, a trailing `\r` is not part of the line, no
empty line after a final `\n`: text/lines.ts), so one engine and one set of
semantics answers; its patterns are Postgres AREs, with JavaScript's `\b` and
`\B` translated to `\y` and `\Y`. **Bounded**: a pattern is 1 to 300
characters, a back reference (the one construct that backtracks without bound)
is refused, every statement runs under a 4 s `statement_timeout` (`BUSY`,
retryable: narrow with `path`), and a call scans at most 20,000 files, 256 MB
and 10 s in chunks of 500 files in path order (`scanLimits`, which tests
lower); a scan that stops there ends the `hits` list with
`{capped: {files, after}}` and `truncated.cursor` continues after `after`.
The path glob is translated to an anchored regular expression by
`globToRegex` (`*`, `?`, `**`, `{a,b}`; a glob without `/` matches the name at
any depth). **Order**: vaults, then repositories, each by name then id (a
database-independent order); within one, path in code-unit order (`COLLATE
"C"`), then line; `mcp-deterministic-answers.test.ts` asks three questions.
**Lines are those of the reads**: a note's hit line is numbered over its file
(`renderNoteFile`, the body starting at `bodyStartLine`) as `read_note`
numbers it; `block` is the smallest block around the line (`markdownParts`,
`codeParts` over `listFileBlocks` of the current content) and `tokens` what
reading it costs (`rangeTokens`). The cursor holds `<target>:<line>:<path>`,
the position after the last hit (a note's `line` there is body-relative); a page
is 50 hits over REST and 20 over MCP (#1122: the recorded trial calls replayed at 20 cost 22 % fewer characters; `MCP_PAGE_HITS`), as many as fit `budget_tokens` (ladder: without `snippet`, then
`path#La-Lb`, then counted per file). Access: the usual `vault-or-repo` scope
resolution, so another account's vault or repository is a `NOT_FOUND` and
`everywhere` lists only what the account reaches; both access matrices cover
it (vault, repository, everywhere). **REST** (`repositories/grep-routes.ts`, `GET /vaults/:id/grep`, `/repositories/:id/grep`, `/grep`): `pattern`, `path`, `context`, `after`; answers `{scanned, commit | tree?, hits, next, capped}` (`next` is the cursor of the following page, `capped` the path a stopped scan had read to); a refused pattern is 400, a scan past its time limit 503, an unreachable vault or repository 404; both access matrices cover the three routes. Not covered: `ref` other than
the indexed version, matching a note's frontmatter lines, overlapping contexts
are not merged, and a line is cut at 500 characters.

**Extraction queue** (`extraction-queue.ts`): durable jobs (#494, see
**Durable jobs** below), kind `extract`, payload `{fileId,
repositoryId}`, key `extract:<fileId>:<contentHash>:<EXTRACTOR_VERSION>:<EMBEDDER_ID>+chunk<CHUNK_VERSION>`
(#453, see **Derived-artifact versions** below); `syncRepositoryFiles`
enqueues the changed files in one statement after the batch is persisted.
Enqueueing a key whose job already succeeded runs it again (content went
back to an earlier version) under a new id, so it queues behind the
repository's pending files; a pending or failed job is left alone, and a
file id listed twice in a batch is enqueued once. One
serial worker, fair across repositories (#497): each turn claims at most
10 jobs (`EXTRACTION_TURN_FILES`) of one repository in enqueue order, then
the repository with claimable jobs that was served least recently goes
next (ties: oldest job), so a large repository's backlog delays another
repository's files by at most one turn per other busy repository, not by
the whole backlog; a repository's own files keep their order. Turns go to
the lowest job priority present (#453): while a push's jobs (`write`) are
claimable only those get turns, fair among their repositories as above,
and a catch-up turn ends as soon as a push's job is waiting, so a push
during a boot catch-up waits for at most the one file being extracted
(catch-up, including the block backfill after 0035 or a `CHUNK_VERSION`
bump, enqueues at `catchUp` priority 1). A
file whose extraction throws is logged and retried with backoff; the drain goes on.
**Atomic per file** (#453, #460): `processFile` parses, resolves imports,
cuts the file into blocks and embeds the blocks whose `embed_key` it does
not already have (the slow part) outside any transaction,
then one short transaction locks the file row, drops the result if
`content_hash` changed meanwhile (the push that changed it enqueued the
new content's job), and replaces imports, the whole block set and the code
edges (re-resolving those elsewhere that name a definition it gained or
lost, **Code edges** above) and writes
`embedding_note`, `edge_note`, `extracted_hash`, `extractor_version`, `embedder_id` and
`chunk_version` together; semantic edges are refreshed after the commit
(`refreshSemanticEdges`, §5.6; skipped when the block set kept every vector
it had and lost none).
Import and block rows go in 1,000 a statement (`INSERT_CHUNK_ROWS`; one
statement binds at most 65,534 parameters, 15 a block row), all in that
transaction, so a generated file with thousands of exported consts still
commits whole (tested with 12,002 blocks). A
failure or a crash anywhere before the commit leaves the previous imports,
blocks and vectors whole and searchable. **Vector reuse:** a block whose
`embed_key` (the running `EMBEDDER_ID` and its embedded text) one of the
file's blocks already has keeps that vector; only the rest is embedded. A
re-extraction of unchanged content (an `EXTRACTOR_VERSION` or
`CHUNK_VERSION` bump) therefore calls the embedder only for blocks whose
text the bump changed or added. A file
with a line longer than 1,000
characters (minified, bundled or generated code) gets its file block
but no symbols or imports. **Per-file budget** (#496): a file's symbols
are all stored, but only `ELARA_EMBED_MAX_SYMBOLS_PER_FILE`
(`config.embedMaxSymbolsPerFile`, default 256; `0` embeds none) of them get an
embedding: exported symbols first, then other module-level ones, then
methods, each in file order (#450), so a large class early in a file does
not take the budget from the functions after it (a class skeleton is embedded
when its class is). The others have a null `embedding` and `embed_key`, so `find_symbols` and
`search` find them by name and snippet only. Such a file records why in
`repository_files.embedding_note` (migration 0022; null when nothing was
capped, cleared by the next extraction under the budget), logs a
warning, and MCP `read_file` returns the text as `embeddingNote`. Changing
`ELARA_EMBED_MAX_SYMBOLS_PER_FILE` does not re-extract anything: a file
keeps the embeddings and note of its last extraction until its content
changes. With
each text cut to 16,000 characters, one file costs at most 1 + 2 × budget
texts (the file-level block, the budgeted symbols and their classes'
skeletons), fewer when blocks keep their vectors (the 700 KB lab bundle with 900 declarations: 33 batches instead of
113). The boot-time scan
(`scheduleMissingExtractions`) adds a job, idempotently, for every file
whose derived rows are not those of its current content by the running
code, unless a job for its current key exists: no block of its current
content (rows from before the jobs table, or the `legacy:` blocks of
migration 0035), an `extracted_hash` other than `content_hash` (a
push the process died in before it enqueued; a re-sync only enqueues
files whose content changed, #404), or another `extractor_version` /
`embedder_id` / `chunk_version`. It re-runs the job of a file's current key if it failed
with an error (an outage that outlasted the retries; a restart repaired
that before #494 too), also for an updated file that kept the rows
of its previous content, and wakes the worker. It reads and enqueues in
keyset pages of 1,000 files by repository and path
(`catchUpLimits.batchSize`), one SELECT and one INSERT each, so a version
bump never enqueues an instance in one transaction (20,000 files, measured
locally: 14-33 ms when nothing is to do, 0.57 s to find and enqueue all of
them after a bump). A job failed as `LeaseExpired` is not re-run
at boot, so a file whose extraction kills the process cannot crash every
boot; a version bump changes its key, so it gets one new job (3 attempts)
per new extractor or embedder. `repository_status` reports `filesPendingExtraction` (files whose
extraction for the current key is still to come: a pending job, or
no job and no block of its current content; 0 means extraction is finished) and
`extractionFailures: {total, files: [{path, attempts, lastError}]}` (all
files whose job for the current key gave up, counted in `total`, the
first 5 by path listed).

**Derived-artifact versions** (#453, migration 0033; `CHUNK_VERSION`
#452, migrations 0035 and 0036). Three constants name what derives the index. `EXTRACTOR_VERSION` (`repositories/extraction.ts`,
an integer, now 7; 2 is the TSX grammar for `.tsx` and `.mts`/`.cts`
support, #449/#451; 3 the **Symbol contract** kinds, `parent`, the
top-level rule and the embed-budget order, #450; 4 re-exports, literal
`import()`/`require()` and `import x = require()` as imports, #466, which
embeds nothing again; 5 Rust, Java, C, C++, C#, Kotlin, Ruby and PHP
symbols and imports, Markdown/HTML heading sections and the relabelling of
files whose label changed, #464, which embeds only the new symbol texts;
sections are never embedded; 6 the identifier `keywords` of files and symbols,
#455, which embeds nothing again; 7 the code keyword leg's fields, `keyword_head`,
#455 part 2, which embeds nothing again; 8 the **Code edges**, #469, which embeds
nothing again and only fills `code_edges`): bump it with any change to the grammars and queries,
symbol kinds, the outlines (`outline.ts`), the labels, the minified-file
rule, the embed-budget order or the stored identifier lexemes (the snippet cut and block texts are
`CHUNK_VERSION`'s). `EMBEDDER_ID` (`search/embeddings.ts`): the model
(`Xenova/bge-small-en-v1.5`, `fake` for the test embedder) plus
`+text<EMBED_TEXT_VERSION>`, the version of the 16,000-character cut; bump
`EMBED_TEXT_VERSION` with any change to it (that re-embeds every block).
`CHUNK_VERSION` (`search/embed-key.ts`, now 2): how a file or a note is cut
into blocks and each block's embedded text (`repositories/code-blocks.ts`,
`notes/note-blocks.ts`); bump it with any change there. 2 (#452b) added note
blocks: the first boot re-embeds every note and re-extracts every file once,
the files without embedding anything (their block texts did not change). ADR-004 §2.4 names these
`DERIVED_VERSIONS.{extract, chunk, embed_text}`: `extract` is
`EXTRACTOR_VERSION`, `chunk` is `CHUNK_VERSION`, `embed_text` is
`EMBED_TEXT_VERSION` inside `EMBEDDER_ID`; its per-row `embed_key` is
`blocks.embed_key`, a hash of `EMBEDDER_ID` and the block's own text, so a
bump re-embeds only the blocks whose text it changed. All three are in the
extraction job key (the note job key carries `EMBEDDER_ID` and `CHUNK_VERSION`) and stored as plain columns
(chosen over one jsonb so the catch-up compares them directly):
`repository_files.extracted_hash`, `extractor_version`, `embedder_id`,
`chunk_version` (they also stand for the file's imports and blocks,
written in the same transaction) and `notes.embedder_id`, `chunk_version`
(out of the Drizzle `notes` model, like `seq`; a note's blocks carry its
`seq` as `owner_version`).

*Upgrade to 0033.* The migration rewrites no row, so it holds the boot for
seconds at most: about 1.1 s on a quiet
database and 3.5 s cold, measured locally on 100,000 notes (501 MB) and
20,000 files (124 MB) with vectors (the review of #978 measured 590 s for a
version that updated every row). It adds `notes.embedder_id` and
`repository_files.embedder_id` with the constant default
`Xenova/bge-small-en-v1.5+text1`, which PostgreSQL (11+) gives the existing
rows from the catalog, then drops the default, so later rows start
without one. That is the id of what made the stored vectors: the model,
pooling and the note, file and symbol embed texts are unchanged since
1f05a6f, 3bc7a5b and 2c584d0. The id counts only where `embedding` is set;
the catch-up and `processFile` check that first. The one UPDATE clears the
id of the few notes whose pre-0033 job for their current `seq` is pending
or failed (reached from `jobs` by primary key), so the catch-up embeds them.
Files keep `extracted_hash` null and `extractor_version` 0, so the first
boot re-extracts each once. `processFile` keeps such a file's vector unless
its pre-0033 job `extract:<id>:<hash>` for the current content is pending
or failed, and a push to it before then records the replaced content in
`extracted_hash` (`syncRepositoryFiles`), so a vector is only kept for the
content it was made from. So the first boot re-embeds only the notes and
files without a vector or with a pending or failed job (about 100 ms a note
and 640 ms a file with bge-small on CPU), and re-extracts every repository
file once with its vectors reused, which costs a parse and a write. Measured
locally on this repository's 766 source files ×3 (2,298 files, 9,807 symbols,
shared loaded Postgres): queued in 76 ms and drained in 56 s, 24 ms a file,
with no file or symbol embedded, so about 8 minutes for 20,000 files.
That re-extraction is also the backfill of import `line`s from before 0031
(#558, ADR-004 A7). A note written 2 s into that catch-up had its vector
81 ms later and a file pushed then had its symbols in 99 ms: writes go
first (**Durable jobs**). *Upgrade to 0036* (#452b): every note is
re-embedded once as its blocks (`chunk_version` 0) and every file
re-extracted once with no vector computed again (`CHUNK_VERSION` 2). The
note re-embed is the cost: the Chapters vault snapshot has 11.95 blocks a
note (206 notes, 2,461 blocks), and bge-small on CPU took about 0.2 s a
block (491 s for those 2,461 blocks, in the worker's batches of 8, against
50 s for one whole-note text each), so plan about 6.7 hours of background
embedding per 10,000 notes of that shape (one embedder thread). Meanwhile
the `legacy:note` blocks keep the note vector leg answering, and a note
written during it is embedded first (its job has priority 0, the catch-up
1). After that, an edit embeds only the blocks whose text changed.
*Later bumps:* an `EXTRACTOR_VERSION` bump costs
the same parse per file, plus embedding only symbols whose embed text
changed; an `EMBEDDER_ID` bump re-embeds every note and file (the ~100 ms /
640 ms above per item), in the background behind writes, the old vectors
searchable until each new one commits. `filesPendingExtraction` shows the
progress.

**Durable jobs** (`jobs/durable.ts`, ADR-003 S5, #494; table `jobs` from
migration 0021). A job is claimable when `done_at` is null and
`lease_until` is null or past. `claimJob` is one statement (`UPDATE … WHERE
id = (SELECT … ORDER BY priority, id LIMIT 1 FOR UPDATE SKIP LOCKED)`) that sets
`lease_until = now() + 60 s` and `attempts + 1`, and only claims a job
with `attempts < MAX_JOB_ATTEMPTS`. `jobs.priority` (migration 0033, #453;
`JOB_PRIORITY`): 0 for a job a write queued (a note save, a push, the
doctor's repair), 1 for boot catch-up and `pnpm reindex`, so writes are
served before any backlog; index `jobs_claim` (`kind, priority, id`, pending
rows) serves that order, and a job run again takes the priority of the
enqueue that runs it. `completeJob` sets `done_at` and
clears `last_error`; `failJob` stores `last_error` (error name and
message, or those of its `Error` cause, so a Drizzle "Failed query: <SQL>"
keeps the Postgres error; URL credentials redacted, at most 500
characters) and, as the table has no `run_after`, pushes `lease_until`
out by the backoff (1 min · 2^(attempt−1), at most 2 min: the three
attempts span about 3 minutes, so a short embedder or database outage
does not fail the backlog). After `MAX_JOB_ATTEMPTS` = 3 claims the job
gets `done_at` with `last_error` kept: that is "failed", and monitoring
gets one report then (earlier failures count as `repeated`). `attempts`
counts claims, so a job whose runs kill the process stops at 3 too:
before claiming, each drain runs `failCrashedJobs`, which marks failed
every job of its kind with 3 claims and an expired lease (`last_error`
`LeaseExpired: …`) and reports it once. Boot catch-up re-runs jobs that
failed with an error, never `LeaseExpired` ones (decision kept in #453):
such a job took the process down 3 times (an out-of-memory parse or embed
is the known cause, #496), so re-running it at every boot would turn one
bad file into a crash loop of the instance. It is retried, bounded, when
the code that crashed changes: a new `EXTRACTOR_VERSION` or `EMBEDDER_ID`
changes the key, which gives the item one new job with 3 attempts; an
operator re-runs a note's with `pnpm reindex` or `doctor --repair`
(`vector-failed`); a file's runs again when its content changes.
A job running at a graceful
shutdown also keeps its claim (leases are not released). Crash recovery: a job a dead process held becomes claimable
when its lease runs out; every drainer is woken every 5 s
(`startJobPolling`, started at boot) for such jobs and for backoffs. So a
note edited just before the process died is embedded at its current text
after the restart (#463): its job was inserted with the edit, and until it
runs the note keeps its previous blocks and counts as pending
(`server/test/embed-restart.test.ts`).
Boot deletes successful jobs finished more than 7 days ago
(`pruneFinishedJobs`); failed ones stay as the per-file and per-note
status. A job that outlives its lease while still running can run twice
only if a second process shares the database; extraction and embedding
are idempotent rewrites.

**Link catch-up** (`notes/link-catch-up.ts`, #472): durable kind
`note_links`, payload `{noteId}`, key `note_links:<noteId>:<seq>`,
monitoring job kind `links`. `scheduleLinkCatchUp()` runs at boot after the
embedding and extraction catch-ups: keyset pages of 1,000 notes that have a
`note_links` row with a null `context` (partial index
`note_links_unfilled_idx`), one statement each, queued at
`JOB_PRIORITY.catchUp` with the `errored` rerun rule (a pending job is left
alone). Each job rewrites the note's rows from its body with `replaceLinks`
in a store transaction (the note lock), as the doctor's `links-differ`
repair does. No write queues this kind: a body save rewrites its rows
itself.

`docs/superpowers/specs/2026-07-18-repository-ingestion-design.md` and
`2026-07-18-code-graph-integration-design.md` are the full specs.

### 5.11 Caching contract (`server/src/cache/`, ADR-004 §2.9, #680)

The rules every cache of an answer follows. MCP search uses
`cache/search.ts`, an in-process LRU of 128 unrendered search results.
It resolves live access first and uses `cacheKey` with the caller's account,
token scope/pin/access/profile/allow-list, all answer-affecting arguments,
resource index epochs, permission epoch and derived-artifact versions.
Cursor, budget and the `if_rev` condition do not change the cached ranking;
rendering, hints and budgets are applied per call. Repository commit/tree
metadata is stored with the ranking under the same epoch checks.
Epochs are checked again before a hit is published or a miss is stored.
A concurrent mutation suppresses storage and revision issuance; a degraded
answer is never stored (service recovery need not change an epoch).
No TTL is used. A process generation in the key invalidates client-held
revisions on restart/build change, as well as discarding entries.

Every cache lookup is counted in `elara_cache_lookups_total{cache,outcome}`
and `/api/admin/monitoring.caches`: fixed labels `search`, `query_embedding`,
`blob_parse`, `blob_vector`, `git_mirror`, `session_passage`, outcomes `hit`/`miss`.
There are no query/account/content labels. Vector counts are per distinct
embed key; git mirror hits are unchanged-HEAD syncs (misses require a fetch);
session counts measure a matching held passage before deciding whether its
reference saves bytes.

MCP search returns `rev` on a stable, nondegraded result. Repeat the same
query with `if_rev: rev` to get `{unchanged:true,rev,truncated:false}` on
the first page (under 50 tokens); a cursor always continues its full answer.
A write, access change, different caller/profile/pin or changed arguments
gets a full result instead. The epoch itself is never exposed.
The broader search/graph result-cache work remains #685.

Per-session de-duplication (#683, **Session memory** below) remembers what a
token/session was sent, not an answer. Permission checks stay live: no cache
authorizes anything. Pure computation caches (query vectors and blob
parse/vector reuse) key by their actual text/content and algorithm versions,
not answer epochs: a permission/content change cannot change the value of
the same input computation. Their consumers still perform live access checks.

**Account isolation.** Search results and query embeddings key by account;
vector reuse reads only repositories owned by the same account. The blob
parse cache shares only the pure parse of supplied content/hash and grammar
across accounts, never stored content or an access decision. Query callers
without an account compute without keeping an entry.

**Epochs** (migration 0041). Triggers bump them, so every writer is
covered (MCP, REST, the collab relay, the workers, the CLIs) without a call
in each:
- **Index epoch**, one per vault and per repository (`index_epochs`, no
  row = 0). It is bumped by:
  - notes: insert and delete; an update when `seq` moves (body,
    frontmatter, path, trash), or the vault, `updated_at` or the block
    versions change;
  - `note_revisions` insert and delete (a revision purge);
  - `blocks` (block replace, embedding and extraction completion);
  - `note_links`, `repository_files` and `repository_file_imports`;
  - `semantic_edges`, counted on the source's scope: an answer shows an
    edge only when both ends are in its resources;
  - `embed_note` and `extract` jobs, when they are enqueued, re-run, finish,
    fail for good or are deleted (search reports pending and failed items);
  - any change of the vault or repository row itself (name, trash, owner,
    sync status and version), and its delete, which drops its row.
  It is not bumped by reads (`note_reads`, a token's `last_used_at`),
  collab typing that is logged but not folded yet (`note_updates`), job
  claims and retried attempts, revision compaction, or projections.
- **Permission epoch**, one per instance (`instance_state.permission_epoch`).
  It is bumped by:
  - `vault_shares`, `repository_shares` and `team_memberships`;
  - `mcp_connections`: a mint, a delete, or a change of anything but
    `last_used_at` and `name` (a revoke, an expiry, access, profile,
    allow-list);
  - `users`: insert and delete, and a change of `status` or `role`;
  - `vaults` and `repositories`: insert and delete, and an owner change;
    for vaults also `deleted_at`.
  It is global, not per scope: team membership and account status have no
  single scope, and a global counter moves whenever a per-scope one would.
  Permission changes are rare, so invalidating every entry on each costs
  little.
- **Mechanism.** Each bump runs at commit, inside the writing transaction,
  so a reader sees the change and the new epoch together or neither, and an
  epoch row is locked only while a transaction commits.
  - Index epochs take two steps. Statement-level triggers, one per table
    and event, read their transition tables and queue the distinct scopes
    in the unlogged `index_epoch_pending` (transaction id, scope, id;
    `ON CONFLICT DO NOTHING`). A deferred constraint trigger on that table
    then bumps each queued scope once, at commit. Constraint triggers can
    only be row-level, so this table carries the commit-time step and the
    content tables pay no call per row.
  - The permission epoch stays on deferred row triggers. Its tables change
    a few rows per statement, and a transaction-local flag ends every event
    after the first.
  - Cost of a 200,000-row insert (Postgres 17): over 3 scopes, 207–286 ms
    with the triggers and 252–272 ms without; over 2,000 scopes, 741 ms vs
    697–740 ms. A row trigger per changed row took 829–1,058 ms and
    1,431–1,799 ms. For one-row transactions the two designs are within
    run-to-run noise.
  - The index epochs have their own table rather than `vaults` /
    `repositories` columns. Code locks those rows for its own reasons (the
    projector holds its vault FOR SHARE while it writes). A commit-time bump
    of such a row deadlocked a note restore against the projector.
  - Only two transactions that each bump two scopes, in opposite orders,
    can still deadlock. Postgres then aborts one.

**The key** (`cacheKey(tool, args, resources, epochs, caller)`) is the
sha256 of:
- the tool;
- the caller (`cacheCaller(auth)`): account, connection scope with its pin
  (`account`, `vault:<id>`, `repo:<id>`), access, profile, sorted
  allow-list;
- each resolved vault and repository with its index epoch (sorted;
  `everywhere` expanded);
- the derived-artifact versions (extraction-queue.ts `versionsKey`:
  extractor, embedder, chunker);
- the permission epoch;
- `argsFingerprint(args, resources)` (`mcp/response.ts`).

An entry is the unrendered search result, never a rendered page: a call's
`cursor` and `budget_tokens` page and budget it, so they are not in the key.
Argument order, resource order and allow-list order do not change the key.

**What a cached answer may assume:**
1. Same key, same answer. Every input that can change the answer is in the
   key: content (index epochs), who asks and what the token allows, the
   arguments, and the code that derived the index.
2. Nothing about access. A cache lookup happens only after the call's live
   checks passed (token, expiry, capability, profile, scope resolution,
   `resolveAccess` / `resolveRepositoryAccess`). An expiry is a time, not a
   write, so only the live check sees it.

**When a cache must refuse** (compute the answer, store nothing, serve
nothing):
- `cacheKey` returns null: an epoch for one of the resources is missing
  (the vault or repository is gone).
- The epochs were read after the answer's queries. `readEpochs` must run
  first, or in the answer's own snapshot. A write that commits in between
  then leaves a newer answer under the older key, never an older answer
  under the newer one.
- The answer depends on something no epoch covers: anything other than a
  vault's or a repository's content and index state. That includes
  account settings, teams, notifications, graph perspectives and
  preferences, and token lists (a token's `last_used_at` moves on every
  call). Such answers are not cached under this contract.
- An entry is never served to another account, nor under another
  permission epoch. Both are in the key, so this follows. A cache that
  holds entries by another index must still compare the whole key.
- A cache that outlives the process (a Postgres table) must also key on the
  running build or be emptied at boot, because ranking code is not in
  `versionsKey`. An in-process cache is emptied by every restart.

Epochs stay internal. Answers carry content versions (`rev`, file `hash`,
`commit` / `tree`); search's `rev` is an opaque digest including scope,
epochs and process generation. `read_note` / `read_file` compare their
versions live after access checks and cache no answer. Search alone adds
an optional `if_rev` schema argument; the existing schema ceilings stay intact.
Tests: `cache-epochs.test.ts` (every write path bumps its own scope and no
other; reads bump nothing) and `cache-key.test.ts` (key fields, refusals,
real epochs around writes and reads).

**Session memory** (#683, `cache/session.ts`, migration 0060; §5.8
**Session references**). Not an answer cache: it stores which passages
a `read_note` / `read_file` sent under an agent's `session_id` (content
hash, document version, lines, the call), never text and never a
permission. It follows the contract's scoping:
- **Scope**: keyed by token (`mcp_connections` row, so one account) and
  session id. Another session id, another token of the same account or
  another account has its own memory and gets full text. Deleting the
  token deletes its sessions (`ON DELETE CASCADE`).
- **Live checks first**: a read opens its session only after `tool()`'s
  token, profile and scope checks and the tool's own access check
  passed; the memory decides how an answer the caller may see is sent,
  never whether.
- **Permission epoch**: each session call reads
  `instance_state.permission_epoch` with the session row; when it moved
  since the session's last call, everything the session held is
  forgotten (`since` moves to this call), whatever changed and for whom.
- **Content**: a reference names exactly what was sent (call, lines,
  version), and a passage repeats only by the same version with covering
  lines or by the same content hash, so a changed passage is always sent
  in full. No index epoch is needed: the content is read live.
- **Expiry and bounds**: `SESSION_IDLE_MINUTES` (30) after a session's
  last call it is forgotten (the call numbers go on while the row lives);
  any session call deletes the rows of sessions idle past it. A token
  keeps at most `MAX_SESSIONS` (16; the least recently used are dropped),
  a session at most `MAX_PASSAGES` (500; the oldest calls' dropped). A
  row is ids, a 32-hex hash, a version and four integers, no text.
- **Storage**: two UNLOGGED tables, `mcp_sessions` and
  `mcp_session_passages` (not in the Drizzle model, not in backups): every
  instance shares them, and a crash empties them, which only means full
  answers. They hold no ranking and no derived artifact, so they need no
  build key. Cost per session read: one statement before the answer
  (count the call, prune, read what the session holds of the document)
  and one after it (record what the page showed whole): on the local
  test database, means of 200, 1.3 ms and 0.9 ms against a 0.26 ms
  `SELECT 1` round trip (3.5 ms and 2.5 ms against 0.74 ms under load;
  `mcp-session-dedup.test.ts` logs it). A read without `session_id`
  runs neither.

**Query-embedding cache** (`embeddings.ts` `QueryEmbeddingCache`, #684).
Search embeds its query text through `embedQuery`; a repeated query does
not run the embedder again.
- **Key**: sha256 of `EMBEDDER_ID` (model and embed-text version, read on
  every call), the asking account and the normalised text
  (`normalizeQueryText`: Unicode NFC, whitespace runs collapsed to one
  space, trimmed; no case folding). The normalised text is also what is
  embedded, so the key is exactly the input. A new model or embed-text
  version misses every entry: a vector never outlives the embedder that
  made it.
- **Per account** (the rule above): `searchNotes` and `findSymbols` take
  `accountId` in their options, and every caller (REST search routes, MCP
  `search` and `find_symbols`, the MCP prompts) passes the account it
  serves. Without one the query is embedded and not kept.
- **No epochs**: a query vector depends on nothing but the model and the
  text, not on any content or access. A hit is looked up after the call's
  live checks, like any other step of search.
- **Bounded**: an in-process LRU of 1,000 vectors
  (`QUERY_EMBEDDING_CACHE_ENTRIES`, about 3 KB each, ~4 MB when full).
  Concurrent identical queries share one embed. A failed embed is not
  kept, so the next call tries again (and search answers from the keyword
  channel meanwhile, #458). Every restart empties it.
- **No Postgres tier**: measured on the PR (local bge-small, warm, Apple
  silicon laptop), a repeated query embed took 3.8 ms (median of 20) and a
  3 KB Postgres round trip 0.6–0.75 ms; a cache hit takes microseconds and
  a repeated `searchNotes` went from 10.5 ms to 6.4 ms. A shared tier would
  save about 3 ms per repeat, and only for repeats that land on another
  instance, at the cost of a table and its cleanup. Each instance warms its
  own.
- Tests: `query-embedding-cache.test.ts` (a repeat makes zero embedder
  calls, a new embedder id misses, eviction stays bounded, failures are not
  kept, two accounts never share an entry, search caches per account and
  nothing without one). `test/setup-jobs.ts` empties it before every test,
  so an embedder mock sees every query.

### 5.12 Usage report (`server/src/usage/`, #678)

An opt-in, per-instance record of what agents did over MCP, for the
people who run the instance: which searches find nothing, which notes no
agent reads, which tools cost the tokens. Nothing of it leaves the instance
and no note or query text is stored.

- **Off by default.** `instance_state.usage_report_enabled` (migration
  0058; out of the drizzle model and of backups, so a restored instance
  starts off). `PUT /api/usage/settings {enabled}` turns it on or off; it
  is for the instance's admins (`requireAdmin`: roles `owner`,
  `superadmin`, `admin`; setup makes the first user `admin`, and no
  instance has an `owner`-role user unless one was granted) and is logged
  as the security event `usage_report_changed`. `GET /api/usage/settings`
  answers `{enabled}` to any signed-in user. The flag lives in process
  memory, read at boot (`onReady`) and set by the route (one process per
  instance, §9). While it is off, `withUsage` calls the tool and nothing
  else: no row is written; turning it off drops what is still queued.
- **Recording** (`recorder.ts`). `tool()` in `mcp/server.ts` runs its
  handler through `withUsage(auth, name, run)` and hands it, on a probe
  object, the targets its scope resolved and the handler's answer. After
  the answer is made, one call becomes one queued row: tool, profile,
  account (`users.id`), a salted hash of the token (connection) id, a
  salted hash of the agent's `session_id` argument when the tool takes one
  (#683), the vault and repository the call resolved to (one each at most;
  `everywhere` has neither), response tokens (`approxTokens`, characters /
  4, of every text block of the answer), latency (performance.now around
  the handler), outcome (`ok`; a search status with no result: `no_match`,
  `index_building`, `unavailable`; or the error envelope's code), and the
  answer head's `retrieval_mode` and `degraded` reason. A `search` or
  `find_symbols` row adds a salted hash of the normalised query (NFKC,
  lower case, white space collapsed), its length in code points, a guess
  of its writing system (`queryLanguage`: `code` for one identifier- or
  path-like token, else the script most letters are in) and its non-text
  arguments (`everywhere`, `symbols`, `kind`, `limit`), plus the ids of its
  first 20 ranked hits (a note's id, a file's id; a symbol hit as its
  file's id). A `read_note` / `read_file` row adds the id of what it read:
  the path the answer names is resolved to the live note or file id inside
  the INSERT and never stored. Arguments, paths, note text and query text
  are never stored. The salt (`instance_state.usage_salt`, 32 random bytes
  made when the report is first turned on) never leaves the database and
  the process. Calls the SDK refuses before `tool()` runs (schema errors,
  unknown tool) are not recorded.
- **Writes are batched off the call path.** The queue is flushed by one
  `INSERT ... SELECT FROM jsonb_to_recordset` per FLUSH_MS (1 s), or at
  once when 200 calls are queued; one write at a time, and a call never
  awaits it. At most 10,000 calls queue; past that, and on a failed write,
  calls are dropped and counted (`recorder_since_boot.not_recorded` in the
  report, with `written`, `batches` and `write_ms`). Shutdown (`onClose`)
  and every report write what is queued first.
- **Client events.** What only the client knows (the agent turned to its
  local grep or file reads after Elara's answers) arrives as the JSON-RPC
  notification `notifications/elara/client_event` `{event: "local_fallback",
  session_id?}` on the MCP endpoint (`acceptClientEvents`, mcp/routes.ts):
  no tool, so no `tools/list` tokens, and no answer. It is a row with tool
  `client_event`, outcome `local_fallback`. No known client sends it, so
  the report's `fallbacks` stays unpopulated (`populated: false`) until
  one does; the server infers no fallback on its own.
- **Tables and retention.** `usage_events` (raw rows; indexes on
  `(account_id, at)`, `at`, and `target_id` where set) is kept 7 days
  (`RAW_DAYS`); older rows are added to `usage_daily` (per UTC day,
  account, tool, profile: calls, tokens, latency sum, errors, zero-result
  searches; client events are not rolled up) and deleted, and rollups are
  kept 30 days (`ROLLUP_DAYS`). `pruneUsage` is one statement; it runs at
  boot (also when the report is off), hourly while recording, and before
  every report. Both tables reference `users` with `ON DELETE CASCADE`.
- **The report** (`report.ts`, `GET /api/usage/report`, MCP `usage_report`).
  `scope=account` (default): the caller's account, its tokens' calls and
  the live notes of the vaults it owns. `scope=instance`: for the same
  admin roles; every account as aggregates: no account id, token or
  session hash, query hash, note id or path. Sections: `totals` and
  `tools` (calls, response tokens, errors, zero-result searches per tool
  over 30 days; p50 / p95 latency over the raw 7); `sessions` (calls and
  tokens per tool per session, the latest 20, and their count; a session
  is the `session_id` sent, else the token, split by 30 minutes without a
  call); `searches` (total, `zero_result`, `with_hits`, `no_useful_hit`,
  and the top 20 zero-result and no-useful-hit queries as `{tool,
  query_hash, length, language, filters, count}`, grouped per account;
  the instance view leaves `query_hash` out, because one salt serves the
  instance and a hash there would let an admin test a guessed phrase
  against other accounts' searches, and never adds one account's count to
  another's); `never_read` (live notes of the account's vaults no token of
  the account read in the 7 days, `count` and the first 50 `{id, vault_id,
  path}` by path; instance: `count` of live notes no token read);
  `fallbacks` (client-reported events, and the notes and files the same
  token read in the 5 calls before each, listed by id and current path
  only in the vaults and repositories the account can reach now,
  `listAccessibleVaults` / `listAccessibleRepositories`: a revoked share
  hides them; instance: counts only). **"Useful hit" is a proxy**: a
  search with hits counts as `no_useful_hit` when the same token reads
  none of its hit ids in its next 5 calls (`USEFUL_WITHIN_CALLS`). It
  over-counts misses (a snippet can be the answer; a read through another
  token is not seen); the server has no better signal. The report is ids,
  counts and salted hashes only.
- **Report queries.** "Next 5 calls" and "5 calls before" are window
  frames over each token's calls in id order (`array_agg(target_id) OVER
  (PARTITION BY token ORDER BY id ROWS ...)`), so each section is one sort
  of the window's rows and no query joins the calls to themselves (a
  correlated `EXISTS` did, and ran for minutes at 70,000 rows). The
  queries run in one transaction with `statement_timeout`
  `REPORT_TIMEOUT_MS` (30 s); past it, REST answers 503 and the tool
  `BUSY` (retryable), so a report never holds a request indefinitely.
- **Surface.** REST above; MCP `usage_report` (`scope: "account" |
  "instance"`), account-scoped, `read` capability, admin profile only, so
  the reader and writer `tools/list` do not grow (admin `tools/list`
  40,921 → 41,372 characters, under its 43,000 ceiling). No UI yet: a
  settings page and report view are a follow-up.
- **Choice: no query-text sample.** A query is user content (names,
  secrets pasted into a search) and the issue says no content leaves the
  instance; the salted hash already groups repeats, which is what tells an
  owner that one question keeps failing. A sampled text store, if ever
  wanted, needs its own opt-in and retention.
- Tests: `usage-report.test.ts` (off writes nothing; no fixture note text,
  path, query text or token in any stored row; zero-result and unread-hit
  searches; never-read notes by id and path; sessions; a client-reported
  fallback; account and instance separation over REST and MCP; the tool on
  admin tokens only; a revoked share hides the notes and files read before
  a fallback; no query hash in the instance view and no count across
  accounts; retention). Lab: `aa-usage-report-on` and `zzz-usage-report`
  (lab.md) run the fast tier with it on and report the run's numbers.
- **Cost** (`pnpm -C server profile-usage`, 2026-10-26, a laptop shared
  with other suites, load average 14-39). On the call path the recorder
  adds 5.5-7.5 µs at p50 and 13-36 µs at p95 (`withUsage` around a handler
  answering a 20-hit search at once, 5,000 calls; off: under 1 µs). End to
  end over 1,000 MCP calls off and 1,000 on, interleaved, the p50 / p95
  differences stayed inside run-to-run noise (13.4 / 22.9 ms off, 13.7 /
  22.3 ms on in the quietest run). Writes, off the call path: 0.7-2.1 ms of
  database time per call, in one INSERT per second. Storage per 10,000
  calls of a read_note 50 % / search 30 % / list_vaults 20 % mix, heap and
  indexes: 2.2 MB with no hit ids per search, 2.4-2.5 MB with 5, 3.4-3.5 MB
  with 20. The report itself (`pnpm -C server profile-usage-report`,
  2026-10-31, same laptop, load average 15-20; 20 accounts, 10,000 notes,
  the 7-day window full, one account making half the calls), median /
  slowest of 3: at 70,000 raw rows, instance 425 / 582 ms, the heavy
  account (35,000 rows) 292 / 304 ms, a light one 46 / 47 ms; at 500,000
  rows, instance 4.2 / 5.5 s, the heavy account (250,000 rows) 1.3 / 1.3 s,
  a light one 0.19 / 0.37 s. It grows about linearly with the window's
  rows, so the 30 s timeout is reached near 3 million raw rows in 7 days
  (about 400,000 calls a day).

---

## 6. Security posture

- **Passwords**: Argon2id (`@node-rs/argon2` defaults).
- **Tokens** (sessions, email verification, password reset, MFA backup
  codes, MCP connections, repository sync tokens, export links):
  SHA-256-hashed at rest, raw value returned exactly once at creation.
- **Repository credentials / webhook secrets**: AES-256-GCM,
  reversible, no rotation. Never embedded in a stored or served
  `gitUrl` (#383).
- **Permission checks**: always live, never cached (see §1) — this is
  the load-bearing security property the whole audit trail and
  revocation-kick behavior depends on. An answer cache (§5.11) is
  consulted only after them and never serves an entry to another account
  or after the permission epoch moved.
- **Anti-enumeration**: signup, login, and password-reset responses are
  identical whether or not an account exists.
- **Access-denial shape**: insufficient vault/repository access returns
  404, not 403, everywhere — "no access" and "doesn't exist" are
  indistinguishable to the caller.
- **Audit log**: `securityEvents` — login failures, lockouts, permission
  denials, admin actions, MFA setup/challenge, MCP auth failures, vault
  exports.
- **Security headers**: `@fastify/helmet`, registered unconditionally.
- **CORS**: off by default (same-origin only — correct for a
  reverse-proxied self-hosted app); opt in per-instance via
  `CORS_ORIGIN` (comma-separated allowlist).
- **Rate limiting & lockout**: global Fastify rate limit (1000/min, keyed by `req.ip`), stricter limit on abuse-sensitive auth routes, `POST /api/collab/ticket` on its own counters per session (600/min, `TICKET_RATE_LIMIT` in `sync/routes.ts`, #907: a pre-S2b tab's reconnect loop never draws on the shared budget), per-connection MCP rate limit (120/min default), and automatic account/IP lockout with token invalidation after 5 failed 6-digit email verification attempts. The address-keyed ones (global, auth routes, `ip:` lockout, the ticket route's no-session fallback) and the `ip` of security events use `req.ip`: the client only when `ELARA_TRUST_PROXY` names the reverse proxy in front (#911, §8), else the proxy for everyone.
- **SSRF & git argument-injection defense**: `isSafeGitUrl(gitUrl)` blocks cloud metadata services (`169.254.169.254`, `metadata.google.internal`), RFC 1918 private/loopback IPs in production, argument flags (`-`), control characters, and file protocols across API routes, MCP tools, and clone workers.
- **SVG asset sandboxing**: `image/svg+xml` uploads served with `Content-Security-Policy: default-src 'none'; sandbox` and `Content-Disposition: attachment` to eliminate inline script execution vectors.
- **Mermaid preview XSS defense**: Initialized with `securityLevel: 'strict'`, `htmlLabels: false`, and SVG sanitized with `DOMPurify.sanitize(..., { USE_PROFILES: { svg: true, svgFilters: true } })`.
- **MFA setup protection**: `POST /api/mfa/setup` forbids re-setup when MFA is already enabled, requiring explicit verification before modifying second-factor state.
- **Mass assignment guards**: Fastify schema validation (`additionalProperties: false`) and explicit field destructuring on vault and repository update routes.
- **Secrets in backups** (SEC-06, revised by #409): the instance backup keeps password hashes, token hashes and TOTP secrets as stored (stripping the TOTP secret locked MFA users out after a restore), so the archive is as sensitive as the database; the setup token is never backed up. The scheduled local backup file is written with mode `0600` (through a temp file of the same mode) in a `0700` directory, whatever the umask (#493). The restore CLI prints counts, and only a driver message and code on errors. The `backup.json` digests (#493) are integrity checks, not a signature: they catch damage and truncation, not someone who can rewrite the whole archive.
- **OIDC host-header sanitization**: Validated against `APP_URL` and injection characters to protect authorization code callbacks.
- **Admin role hierarchy**: Strict `ROLE_RANK` enforcement preventing self-promotion or subordinate demotion of superadmins and instance owners.
- **Ingestion bounds**: git and local-path ingestion capped to 1 MiB per file (`MAX_FILE_BYTES`, `fs-scan.ts`) and 10,000 files (`MAX_INDEXED_FILES`); git skips only `.git`, local_path follows its `.gitignore` files (`node_modules` by default when there is none); a file over the cap or with a NUL byte is skipped and drops out of the index (§5.10, #923); every skip is counted per reason in `repository_status.skipped` (#465).
- **Global perspective guards**: Unvaulted graph perspectives are created only by instance admins and listed to and deleted by their creator only (#550; §5.5).
- Full findings and the design changes they drove:
  `docs/superpowers/specs/2026-07-12-security-audit-findings.md` and
  `docs/superpowers/specs/2026-09-28-security-audit-and-remediation.md`.

### 6.1 Token and account guarantees, and the tests that hold them (#552)

Each guarantee below is checked by a server test (`server/test/`) and,
where the parts must meet on a real instance, by the lab
(`lab/tests/access-behaviour.test.ts`, fast tier). Where Elara falls
short today, the server test pins today's behaviour and names the issue,
and the lab check is in `lab/known-defects.json` with that issue: the fix
flips both.

| guarantee | today | server test | lab check |
|---|---|---|---|
| A revoked MCP token is refused on the very next request (HTTP 401, every method) | holds | `mcp-token-lifecycle` | `revoked token: refused on the next request (HTTP 401)` |
| An expired token (`expires_at`, #640) is refused; a token cannot be minted already expired (400) | holds | `mcp-token-lifecycle` | `scoped-tokens`: `expired token rejected (HTTP 401)` |
| Deactivating a user stops all of that user's tokens on the next request | holds; deactivation revokes every connection (account, vault- and repository-pinned) and reactivation does not restore them (#646) | `mcp-token-lifecycle` | `deactivated user: their token is refused on the next request (HTTP 401)`, `reactivated user: the token revoked at deactivation stays refused (HTTP 401)` |
| Tokens are stored only as a SHA-256 hash; the raw token is in neither the token's `mcp_connections` row, the audit events naming that connection nor the connection listing | holds | `mcp-token-lifecycle` | `token stored only as its SHA-256 hash` |
| The MCP limit (`MCP_RATE_LIMIT`, default 120/min) refuses request N+1 with HTTP 429 | holds | `mcp-rate-limit` | `rate limit: request MCP_RATE_LIMIT+1 on one connection within a minute gets HTTP 429` |
| The limit is per connection, not per user: a user with N tokens gets N x the limit | holds (by design today) | `mcp-rate-limit` | `rate limit: counted per connection (another token of the same user is not limited)` |
| The 429 carries `Retry-After` and a JSON-RPC error body | holds (#440): `Retry-After` in seconds until the window ends, a JSON-RPC error with the request's `id` and the `RATE_LIMITED` envelope as `error.data` | `mcp-rate-limit` | the two `rate limit: the 429 ...` checks |
| B's search, graph, `find_symbols`, related-note edges (local graph, backlinks), notifications, perspective listings, vaults, repositories and teams name nothing of A's | holds | `account-separation` | `separation: B's ... names nothing of A's` (six checks) |
| `lookup_user` returns only `{id, email}` of an active account; deactivated and unknown emails answer alike | holds; any active account is found by exact email (sharing needs the id) | `account-separation` | `separation: B's lookup_user returns A's id and email only` |
| B gets the same answer for A's vault, repository, note, revision, share, notification, team, perspective or connection as for one that does not exist (every MCP tool, a list of REST routes, every prompt that takes a vault); MCP's not-found is the same envelope bytes, with no suggestions from A's containers (#439) | holds | `account-separation` | `separation: A's vault/repository answers B like a missing ...` |
| Semantic neighbours are chosen within the owner's reach | holds (#461, D10): a note's note neighbours come from its vault, a file's code neighbours from its repository, note↔code edges only between one owner's vaults and repositories; migration 0038 deleted the older edges; every read also filters the stored edges | `semantic-edges`, `migration-0038-semantic-edge-scope`, `account-separation` (inserts such an edge and checks B's reads) | `semantic edges are stored only between notes of the same account` |
| Note text in a prompt sits in a separate, delimited data block, apart from the instructions | holds (#556): `active_project_companion`, `prepare_task_context`, `test_gap_analysis` (bodies) and `plan_feature_implementation`, `explain_code_architecture` (snippets) keep the heading and the note paths in the instruction message and attach each note's text as its own message, an embedded resource `elara://vault/<vaultId>/notes/<path>` (`text/markdown`) whose `_meta` is `{trust: "untrusted", origin: "note"}`; the instructions say the blocks are data, not instructions | `mcp-prompt-note-content` | `prompt note text: placed in a separate data block, not inside the instructions` |
| Every read surface passes the access-control matrix: owner sees, shared sees, unrelated never, revoked share refused with no identifying field in the answer (lab.md "Access-control matrix") | holds for `read_note`, `read_file`, `search`, `grep`, backlinks, `graph` / local graph and the usage report (#1034: the report lists a fallback's reads only in vaults and repositories the account can still reach) | `access-matrix` (helper `helpers/access-matrix.ts`) | `access-matrix`: `<surface>: the owner sees it` … `after the revoke the shared account is refused and nothing identifying leaks` |

---

## 7. Testing

```
pnpm typecheck      # tsc --noEmit, both workspace packages
pnpm lint           # eslint . (root)
pnpm -C server test # vitest run — needs Postgres reachable at DATABASE_URL
```

- Vitest, one test file per subsystem under `server/test/`.
- Tests run against a **real** Postgres (`docker compose up -d db`),
  not a mock — the test DB is auto-created.
- The default embedder in tests is `FakeEmbedder` (deterministic,
  no network/model download) unless `NODE_ENV=production` is forced —
  see §11 for why that distinction matters and was once a real
  verification gap.
- The unit suite never downloads a model (#851): the #496 event-loop
  check runs `LocalEmbedder` against `test/fixtures/fake-embedding-worker.ts`
  (a `busy:<ms>` text blocks the worker thread like an ONNX run). The
  real-model check, `test/embedding-worker.test.ts`, is opt-in:
  `ELARA_REAL_MODEL_TESTS=1 pnpm -C server exec vitest run test/embedding-worker.test.ts`;
  a transient download failure (network error, HTTP 408/429/5xx) reports
  it as skipped with the reason; a 404 or wrong model id fails it. The
  lab workflow's `real-model` job runs it nightly (see `lab.md`).
- Deterministic answers (#473, ADR-004 §1.3): `test/mcp-deterministic-answers.test.ts`
  builds one vault and repository in two accounts. The second account
  inserts the rows in reverse physical order, and with their note, file and
  block ids in reverse order. The test assigns those ids itself and asserts
  the reversal, so any tie broken by id changes an answer every run. Each
  read tool's questions (`search`, `find_symbols`, `graph`, `browse_*`,
  `read_note`, `read_file`, `repository_status`) must give the same bytes
  twice in one database, which only catches randomness inside the process.
  In the other database they must give the same bytes once that database's
  ids and the allowlisted time keys are masked. A new read tool, or a new
  argument that changes an answer's shape, adds its questions there. An
  answer that still differs across databases names its issue and is
  `it.fails`, which goes red once the issue is fixed; none does since graph
  order from ids (#1006), semantic edges from embed order (#1007) and
  imports pushed before their target (#1008) were fixed.
- Live/e2e verification (booting a real server against a real database
  and exercising it over real HTTP) is a standing project discipline,
  not optional — several real bugs in this codebase (an extraction
  ordering race, a `.gitignore` rule silently excluding a needed file,
  a Docker build OOM) were only ever caught this way, never by unit
  tests alone. See `handling-protocols.md`'s testing protocol.

CI (`.github/workflows/ci.yml`) runs all three steps against a
`pgvector/pgvector:pg17` service container on every PR and on push to
`dev`/`prod`. Green CI is a merge precondition (`github-workflow.md`).

---

## 8. Deployment

- **`docker compose up -d`** is the whole thing: the app image and
  Postgres, one published port, `depends_on: service_healthy` so the
  server does not run migrations against a database that is not up yet,
  and a named volume on `/data`.
- **`Dockerfile`** (repo root): two stages, `node:24-slim` both (Debian,
  not Alpine — `onnxruntime-node` and `sharp` need prebuilt glibc
  binaries).
  - *client stage*: `pnpm install --frozen-lockfile --filter
    @chapters/client`, then `vite build`.
  - *runtime stage*: `pnpm install --frozen-lockfile --filter
    @chapters/server`, the server source, and the built client copied to
    `/app/client/dist` — which is exactly where `config.clientDist`
    (`../../client/dist` from `server/src`) looks, so `CLIENT_DIST` needs
    no override. Filtering each install to one package keeps the client
    toolchain out of the runtime image and the server's native
    dependencies out of the build stage.
  - Both stages copy **all three** workspace `package.json` files before
    installing: pnpm validates `--frozen-lockfile` against the importers
    it finds on disk, and a missing workspace directory fails the install
    before it starts.
  - Installs `git` **and `ca-certificates`** via apt: `node:24-slim`
    ships neither, and `repositories/git-sync.ts` shells out to git for
    every clone and fetch. Without them the image builds, boots, serves
    the UI and reports healthy while every repository connection fails —
    git without a CA bundle dies on `server certificate verification
    failed. CAfile: none` for any https remote. Node's own fetch/TLS uses
    a bundle compiled into node and is unaffected, which is what makes
    this easy to miss.
  - Installs *and* runs as the unprivileged `node` user, so `/app` is
    owned by it without a `chown -R` layer duplicating the (large)
    `node_modules` tree — and the Transformers.js model cache, which
    lives under `node_modules`, stays writable at runtime.
  - Runs via `tsx` — the *only* execution path this app has ever used,
    dev and prod alike; there is no tsc-to-JS build. `node --import tsx`
    rather than `pnpm start`, so the server is PID 1 and `SIGTERM`
    reaches the shutdown handler in `index.ts` that flushes note edits
    still inside the collab store debounce.
  - Sets `pnpm_config_verify_deps_before_run=false`, so the operator
    commands (`pnpm check-notes`, `pnpm migrate-store`,
    `pnpm restore-backup`, ...) run straight away and offline (#872).
    pnpm 11's default checks the dependencies before every script and
    installs the whole workspace from the registry when it thinks they
    are stale. It compares manifests with the lockfile whenever a
    `package.json` is newer than the last install, which `COPY server`
    makes true in every image built on a cached install layer. That
    comparison failed on the `adm-zip` override until
    `server/package.json` said the same `>=0.6.1` as the override. Keep
    a direct dependency's range equal to its override in
    `pnpm-workspace.yaml`: pnpm compares the raw manifest, not the
    overridden one. The image check (`.github/actions/image-offline-check`,
    run by `image-check.yml` on PRs that change the image's dependency
    inputs and by `publish.yml` before it pushes) runs
    `pnpm check-notes --help` with `--network none` as shipped, and once
    more with every manifest touched and the check set to `error`.
  - `HEALTHCHECK` hits `/health` with `node -e` + `fetch` (no curl in
    `node:*-slim`, and an apt layer for it is not worth it).
  - Exposes **`3000` only**. The Yjs relay rides Fastify's own HTTP
    server at `/collab`; there is no second port.
- **`GET /health`** (root, not under `/api`, no login needed): runs
  `SELECT 1`, then answers `200`
  `{ status: 'ok', startedAt, bootId, version, lastShutdown, previousBootId }`, or `503`
  `{ status: 'error', error: 'Database unreachable' }`. The extra fields
  (#583, `server/src/lifecycle.ts`) let an outside monitor see a restart
  without host access, and hold nothing sensitive:
  - `startedAt`: process start (`performance.timeOrigin`), ISO 8601.
  - `bootId`: a UUIDv7 made once per process: random, and ordered by start
    time, so a later boot's id sorts after an earlier one (host clock
    permitting). A new value = a new process.
  - `version`: the commit the image was built from (`ELARA_VERSION`;
    `publish.yml` passes `github.sha` as a build arg, the Dockerfile bakes
    it into the env), or `null` for an image built without it.
    `ELARA_HEALTH_HIDE_VERSION=true` (`config.healthHidesVersion`, #638)
    leaves the key out of `/health` for an operator who does not want to
    publish the build commit; default shown. The boot log line keeps it.
    Any value other than unset, empty, `true` or `false` keeps it shown and
    warns once at boot (`readHealthHidesVersion` in `config.ts`).
  - `lastShutdown`: how the *previous* process on this `DATA_DIR` ended,
    read once at boot from `DATA_DIR/lifecycle.json`. `index.ts` writes it
    `running` first thing at boot (before migrations), and `stopped` (with
    the signal) only after the SIGTERM/SIGINT handler finished every flush
    (collab relay, Fastify, Postgres pool). Next boot: `stopped` →
    `graceful`; `running` → `unclean` (SIGKILL, OOM kill, crash, uncaught
    exception, a boot that died in migrations, a shutdown Docker cut
    short after its stop timeout, or a volume that went read-only under it,
    see below); missing or unreadable → `unknown`
    (first boot on this data directory).
    - A SIGTERM that arrives before `index.ts` installs its handlers
      (during migrations and the boot catch-ups, before `listen`) ends the
      process with Node's default action, so it reads as `unclean`: a
      redeploy of a container that is still booting shows as unclean.
    - The marker is written to a per-process temp file
      (`lifecycle.json.<pid>.tmp`) and renamed, so a kill mid-write leaves
      the previous marker.
    - If the `running` write fails (full or read-only volume), this boot
      reports `unknown` (the marker it read may be stale, left by an older
      process that failed the same way) and deletes the marker (unlink
      works on a full disk), so the next boot reports `unknown` rather than
      reading an older process's `stopped` as `graceful`. On a read-only
      volume the delete fails too, and every boot keeps reporting `unknown`
      while it stays read-only. The first boot after the volume is writable
      again reads whatever marker the last process before the read-only
      period left, with that process's bootId as `previousBootId`:
      `graceful` if it shut down cleanly before the volume went read-only
      (`stopped`), `unclean` if the volume went read-only under it (its
      `stopped` write failed, so `running` stayed; it may well have shut
      down cleanly). If a monitor checked during the read-only period, that
      `previousBootId` is not the bootId it last saw: the uptime monitor
      flags the restart `unseen` and says how the process it saw ended is
      not known, and an `unclean` also adds the `unclean-restart` label. If
      no check fell in that window, `previousBootId` is the bootId last
      seen, nothing is flagged, and the read-only boots go unreported.
      The boot log line carries the error as `markerError`.
    - It assumes **one process per `DATA_DIR`**, which the deployment is
      (single container; the collab relay and the queues are in-process,
      §9). A second process would overwrite the marker, and the verdict
      would be about whichever wrote last.
  - `previousBootId`: the `bootId` of the process `lastShutdown` is about
    (from the marker), or `null` when that is `unknown`. A monitor that
    last saw a different `bootId` missed a restart in between, and knows
    `lastShutdown` is not about the process it saw.
  - At boot `index.ts` also prints one JSON line,
    `{"event":"boot","bootId",...,"lastShutdown","previousBootId","previous":{bootId,startedAt,version,stoppedAt,signal},"markerError"}`.
  - The production monitor that reads these fields is
    `.github/workflows/uptime.yml` (`github-workflow.md`, Production uptime
    monitor).
- **Error reports and metrics** (#705, `server/src/monitoring/`;
  operator guide `docs/self-hosting/monitoring.md`):
  - `metrics.ts` is an in-process, bounded store. `app.ts` adds one
    `onResponse` hook that calls `recordRequest` for every finished
    request with the route template (`req.routeOptions.url`, never the
    URL; unmatched requests are `METHOD (other)`), status,
    `reply.elapsedTime`, `req.id` and the actor kind (`user` with a
    session, `token` with a `Bearer` header, else `anonymous`). The error
    handler hands a 5xx's error to it through a `WeakMap`. Per route it
    keeps request count, 5xx count, max and a latency histogram (fixed
    bucket bounds, `LATENCY_BUCKETS_MS`) in 15 one-minute slots; at most
    300 route keys in the window, then `METHOD (other)`. Totals since boot
    (requests, 5xx, job failures, per job kind succeeded/failed/repeated)
    and a ring of the last 50 error reports with a monotonic `seq`.
  - Jobs report through `recordJob(kind, 'ok' | { error, repeat? }, subjectId)`:
    `embedding` (`embedding-queue.ts`: success, or the third failed
    attempt, earlier ones as `repeat`; `embeddings.ts`: an embedding worker that died, subject null),
    `extraction` (`extraction-queue.ts`, per file: success, or the third
    failed attempt, earlier ones as `repeat`), `sync`
    (`syncGitRepository` and `syncLocalRepository` themselves, so every
    caller is covered, including an unsafe stored URL), `collab-store`
    (`collab-server.ts` `onStoreDocument`: a rejected `updateNote` or CRDT
    save; the file keeps its last valid version. A quarantined store
    (#492) is reported as `NoteWriteQuarantinedError` with the rule as
    `code`; stores that continue the same quarantine count as `repeated`),
    `backup` (the scheduled run in `startBackupScheduler`; an on-demand one is a 500).
    `repeat: true` only increments `jobs[kind].repeated`: no total, no
    ring record, no log line, so a dead remote, an expired credential or a
    broken backup destination is one report, not one per retry. Set for a
    sync failure of a repository that was already failing:
    `recordSyncFailure` (`git-sync.ts`, used by `syncGitRepository` and
    `syncLocalRepository`) counts a failure as new only if its conditional
    update moves `lastSyncError` from null to a message, then writes
    `syncStatus = 'error'`. Only sync outcomes write `lastSyncError` (a
    success clears it), not the `syncing` claims of the manual sync route,
    MCP `sync_repository` or a sync itself, so a retry (the poller in
    `scheduler.ts` retries an errored repository every `POLL_INTERVAL_MS`)
    is a repeat however it was started, and of overlapping syncs of one
    repository (a poll and a webhook delivery) exactly one failure is new
    (#775); also for a scheduled backup
    that fails after the previous backup, scheduled or on demand, also
    failed (module flag `backupFailing` in `backup-service.ts`: set on any
    failure, cleared by any success).
  - A report holds route template, status, `durationMs`, `reqId`, actor
    (requests) or job kind and a UUID subject (note, file, repository,
    vault; anything else dropped), plus `error: {name, code}`, each
    format-checked. **Never the error message**: messages quote note text,
    note paths and URLs, and the credential redaction (`redactGitSecrets`,
    PRs #592/#643) recognises credentials, not note text; with no free text
    in a report there is nothing left for it to redact. Each report is also
    logged as one JSON line, `{"event":"server_error",...}` or
    `{"event":"job_failure",...}` (`console.error`). The existing
    `req.log.error(error)` and per-job `console.error` lines (full error,
    for debugging on the host) are unchanged.
  - **`GET /api/admin/monitoring`** (`routes.ts`): `metricsSnapshot()`:
    `{ bootId, startedAt, now, windowMinutes, totals, jobs, routes: [{route,
    count, serverErrors, p50Ms, p95Ms, p99Ms, maxMs}], errors, lastSeq }`.
    Percentiles are bucket upper bounds capped at `maxMs`. Access:
    `Authorization: Bearer $ELARA_MONITORING_TOKEN` (`config.monitoringToken`,
    a getter; at least 32 characters, else ignored with a boot warning;
    compared in constant time over SHA-256 digests, no session or database
    read), or an admin session (`requireAdmin`). Any `Authorization` header
    other than the token is `401`; no header and no admin session is
    `401`/`403`. `/health` is unchanged.
  - The uptime monitor reads it and alerts on new 5xx, failed jobs, slow
    routes and an endpoint that stops answering (`github-workflow.md`,
    Production uptime monitor); 5xx and failed jobs once per streak, not
    per run. Single-process, like the queues (§9); lost on restart, which
    `/health` reports.
  - **`GET /api/admin/metrics`** (`routes.ts`, `metricsText()`): the same
    store in the Prometheus text format (`text/plain; version=0.0.4`),
    same access rule as `/monitoring`, `cache-control: no-store`, no
    database read on a scrape. Every metric is prefixed `elara_`, durations
    and ages are in seconds, sizes in bytes. A scrape before the first
    sample reads `0` for the sampled gauges and `0` in their
    `*_sample_timestamp_seconds`. The metrics and the alert each is for:
    - `elara_requests_total`, `elara_request_server_errors_total`,
      `elara_job_failures_total` (counters), `elara_jobs_total{kind,outcome}`
      (`outcome` = `succeeded` / `failed` / `repeated`, the monitoring
      kinds above), `elara_conflict_copies_total`,
      `elara_process_start_time_seconds`: the `/monitoring` totals.
      Alert: `rate(elara_request_server_errors_total[5m]) > 0`,
      `increase(elara_job_failures_total[15m]) > 0`; a reset of
      `elara_process_start_time_seconds` is a restart (`/health` says how
      the previous one ended).
    - `elara_process_resident_memory_bytes`, `elara_process_heap_used_bytes`,
      `elara_process_heap_total_bytes`, `elara_process_external_memory_bytes`,
      `elara_process_array_buffers_bytes` (gauges, `process.memoryUsage()`),
      `elara_process_memory_sample_timestamp_seconds`. Sampled every
      `SAMPLE_INTERVAL_MS` (15 s) by `sampler.ts`, started by `index.ts`
      after the job pollers. Alert: RSS above ~75 % of the container's
      memory limit for 10 min (the OOM kill `/health` reports as an
      `unclean` shutdown comes next); heap used growing across an hour
      with no load change is a leak.
    - `elara_event_loop_lag_p50_seconds`, `_p99_seconds`, `_max_seconds`,
      `_mean_seconds` (gauges), `elara_event_loop_lag_sample_timestamp_seconds`:
      `perf_hooks.monitorEventLoopDelay` (10 ms resolution: its timer's
      own period is part of every delay it measures, so an idle loop reads
      about 0.011 s, not 0), read and **reset at every sample**, so each
      value describes the last 15 s, not the uptime. Alert: p99 above
      0.2 s for 2 samples (something synchronous holds the loop: a large
      extraction, a graph assembly; every request and the collab relay wait
      with it); max above 1 s once. The max (and p99) gauge covers only
      the last 15 s sample, so a scrape interval above 15 s misses the
      spikes of the samples in between: scrape every 15 s or less.
    - `elara_jobs_pending{kind}` and `elara_jobs_oldest_pending_age_seconds{kind}`
      (gauges, `kind` = `jobs.kind`: `extract`, `embed_note`,
      `compact_revisions`, `note_links`, `semantic_edges`, `store_*`),
      `elara_jobs_sample_timestamp_seconds`. One query per sample,
      `SELECT kind, count(*), min(created_at) FROM jobs WHERE done_at IS
      NULL GROUP BY kind` over the `jobs_pending` index; running jobs and
      jobs in backoff count as pending. A finished job queued again (the
      `ON CONFLICT ... DO UPDATE` of `onJobConflict` in `jobs/durable.ts`
      and `recomputeJobs` in `semantic-edges.ts`, the store export's retry
      of given-up store jobs) gets `created_at = now()`, so the age is the
      wait since it was last queued, not since its key first was; a job
      still pending keeps its `created_at` when an enqueue raises its
      priority or restarts it. A failed read keeps the previous
      sample and logs the error's name. Alert: oldest age above 15 min for
      `extract` or `embed_note` while `elara_jobs_total{outcome="succeeded"}`
      for its monitoring kind (`kind="extraction"` for `extract`,
      `kind="embedding"` for `embed_note`) does not move (a stuck or dead
      drainer, an embedder that cannot load); pending rising for 30 min is
      a backlog the instance cannot drain at its rate (a version bump
      re-deriving everything is expected to show this once).
    - `elara_search_leg_duration_seconds{leg}` (histogram, buckets
      `DURATION_BUCKETS_MS` 1 ms to 60 s plus `+Inf`): `search.ts` times
      each leg that runs a query (`note_keyword`, `code_keyword`,
      `symbol_keyword`, `note_vector`, `code_vector`, `symbol_vector`;
      a leg skipped for an empty scope or a filter no row can match is not
      observed; a leg that throws is observed, then fails its channel as
      before), `query_embed` (`embedQuery`, cache hits included) and
      `fusion` (the RRF merge and sort, from the legs' return to the cut).
      Alert: `histogram_quantile(0.95, rate(..._bucket{leg="note_vector"}[5m]))`
      above 0.5 s (HNSW index lost or `ef_search` scanning a huge scope),
      any keyword leg p95 above 1 s (the relaxation ladder or the trigram
      leg over an unindexed column), `query_embed` p95 above 0.3 s (the
      embedder's worker is starved), `fusion` p99 above 50 ms (the legs
      return far more rows than `CANDIDATES`).
    - `elara_index_stage_duration_seconds{stage}` (histogram, same
      buckets): `extraction-queue.ts` `processFile` times, per file,
      `extract` (from the row read to the blocks, their edge drafts and
      keyword fields; parse, outline, imports), `embed` (the
      `embedder.embed` call, observed only when the file has vectors to
      compute: a re-extraction that reuses every vector has no `embed`
      sample) and `write` (the transaction: imports, block set, keyword
      columns, code edges; not the semantic-edge refresh after it). Alert:
      `write` p95 above 2 s (lock contention on `lockRepositoryEdges` or a
      bloated `blocks` table), `extract` p99 above 10 s (a pathological
      file; `looksMinified` should have caught it), `embed` p50 above 5 s
      (the embedder runs on a CPU it shares with the request path).
    - Overhead: an observation is a bucket scan over 16 bounds and three
      updates on preallocated arrays (`observe`), one `performance.now()`
      pair per leg or stage; nothing is allocated per row. Instruments
      reset only with the process (`resetInstruments` is test-only).
    - Not exported: the per-route latency window (it is a sliding 15-minute
      window, not a counter; `/monitoring` has it) and the error ring.
  - Tests: `monitoring.test.ts` (a route error, an embedding, extraction,
    git sync and collab store failure each carrying a marker and a
    `ghp_` secret: reported with the right fields, neither in the endpoint
    nor the log lines; a repository that keeps failing reported once;
    access rules), `monitoring-metrics.test.ts` (bounds, percentiles,
    format checks, repeats; the exposition format, histogram buckets,
    process and event-loop samples, queue gauges),
    `monitoring-prometheus.test.ts` (`/api/admin/metrics` access; the leg
    histograms move under a `searchNotes` and a `findSymbols`, the stage
    histograms under an extraction job, the queue gauges from a pending
    `jobs` row, the sampler's first sample and stop); lab
    `monitoring-alerts`.
- **`server/.env.example`**: every environment variable, documented, in
  one place. For compose, copy it to `.env` at the **repo root** (that is
  the file compose interpolates); for a direct run, `server/.env` with
  `node --env-file`. Nothing in the app loads a `.env` by itself.
  - ⚠ **`SMTP_HOST` unset means mail is never sent.**
    `email/mailer.ts` pushes each message onto an in-process array and
    returns success, so signup verification and password reset return
    200 and are never delivered — silently, with no error anywhere. This
    is the single most dangerous misconfiguration in the product.
  - ⚠ **`DATA_DIR`** is where the notes are. They are files on disk, not
    rows in Postgres; a database backup does not back them up, and the
    default relative path lands in a container's writable layer.
  - ⚠ **`CREDENTIALS_ENCRYPTION_KEY`** (`openssl rand -hex 32`): without
    it private-repo credentials and webhook secrets cannot be stored, and
    there is no rotation story.
  - ⚠ **`SETUP_TOKEN` must be unset, not empty.** `bootstrap.ts` uses
    `config.setupToken ?? generateToken()` and `??` does not catch `''`,
    so an empty value becomes the real setup token. This is why
    `docker-compose.yml` uses the list form (`- SETUP_TOKEN`), which
    passes a variable through only when it is actually set, instead of
    `${SETUP_TOKEN:-}`, which would always set it to the empty string.
  - ⚠ **`ELARA_TRUST_PROXY`** (#911, `readTrustProxy` in `config.ts`,
    passed to Fastify's `trustProxy` in `app.ts`): the reverse proxies'
    addresses or CIDRs. Unset behind a proxy, `req.ip` is the proxy for
    every request: one bucket for the global and auth rate limits, one
    `ip:` login/verify lockout, and the proxy's address in every security
    event and request log line. Only a request whose peer is listed has its
    `X-Forwarded-For` read (and only back to the first unlisted address).
    `true`, `*`, a `/0` and hop counts are refused with a boot warning
    (Fastify itself trusts no hop count); off then. Stock compose behind a
    proxy on the host: `APP_PORT=127.0.0.1:3000`,
    `ELARA_TRUST_PROXY=172.16.0.0/12` (`docs/self-hosting/checklist.md` §3).
  - Others: `DATABASE_URL`, `PORT`, `CLIENT_DIST`, `EMBEDDINGS`,
    `CORS_ORIGIN`, `LOCAL_REPOS_ROOT`, `ELARA_MONITORING_TOKEN` (Error
    reports and metrics, above), `ELARA_NOTE_MAX_BYTES` (note body size
    cap, §5.3; a reverse proxy must pass bodies up to 6 × it + 64 KiB),
    `ELARA_EMBED_MAX_SYMBOLS_PER_FILE` (per-file symbol embedding budget,
    default 256, §5.10 extraction queue), `ELARA_ISOLATED_PARSE_TIMEOUT_MS`
    (milliseconds the Swift parser process gets per file, default 10000),
    `ELARA_ISOLATED_CHILD_RSS_MB` and `ELARA_ISOLATED_CHILD_MAX_PARSES` (when
    that process retires itself: default 400 MB of RSS, 2000 files).
- **Migrations**: `drizzle-kit generate` produces SQL under
  `server/drizzle/`; a few migrations were hand-edited afterward for
  things Drizzle can't express directly (pgvector extension + HNSW
  indexes, generated `tsvector` columns). Migrations run automatically
  on boot and are also run explicitly first thing by the
  `restore-backup` CLI script.
- **colima (macOS Docker runtime)**: needs **at least 6GB memory / 4
  CPU** (`colima start --cpu 4 --memory 6`). At the default 2GB,
  `onnxruntime-node`'s native postinstall step OOM-kills the `pnpm
  install` inside a Docker build (exit 137). This is a real, previously
  hit constraint, not theoretical.

---

## 9. Known limitation: single-process only (read before scaling)

Six subsystems hold state in the Node process's memory, not in
Postgres or any shared store. None of them are broken for the intended
single-instance deployment, but **all of them silently misbehave the
moment a second instance runs against the same database**:

| Subsystem | File | Failure mode with 2+ instances |
|---|---|---|
| Login lockout | `auth/lockout.ts` | each instance has its own counter — the effective threshold multiplies by instance count |
| Embedding and extraction jobs | `jobs/durable.ts`, `search/embedding-queue.ts`, `repositories/extraction-queue.ts` | jobs are shared through the `jobs` table (claims use `FOR UPDATE SKIP LOCKED`), but a job that runs past its 60 s lease can be claimed and run by another instance too (`completeJob`/`failJob` do not check the lease holder), and the per-repository fairness state (`lastTurn`) is per process |
| Permission-change bus | `sync/permission-events.ts` | an instance that didn't receive the in-process event never kicks its own live connections — a revoked user could keep a session open on a *different* instance |
| MCP rate limiter | `mcp/rate-limit.ts` | a client can get up to N× the intended limit by landing requests across N instances behind a load balancer |
| Git polling scheduler | `repositories/scheduler.ts` | multiple instances independently poll and fetch the same repos on their own schedules, each into its own mirror under its own `DATA_DIR` |
| Usage report flag and queue | `usage/recorder.ts` | the on/off flag is read at boot and set by the route of the instance that handled the toggle, so another instance keeps recording (or not) until it restarts; each instance queues and writes its own calls, which is correct |

**Upgrade path, if this is ever actually needed**: Postgres
`LISTEN`/`NOTIFY` or Redis pub/sub for the permission-event bus; a
`jobs` table (or a real queue like BullMQ) with a claim/lock column for
the embedding/extraction queues and the polling scheduler; move the
lockout and rate-limit counters to Postgres or Redis with atomic
increment; the same `LISTEN`/`NOTIFY` for the usage report's flag.
**None of this is built** — this was a deliberate scope
decision (building distributed versions of all six with no current
deployment need would be premature scaling work), not an oversight.
Each site above carries its own `ponytail:` comment naming this same
upgrade path in the code.

---

## 10. Maintenance runbook

**Add a new sub-project or feature**: write its design spec first
(`docs/superpowers/specs/`), a lighter implementation plan
(`docs/superpowers/plans/`), then implement task by task, TDD, one PR
per unit of work, following `handling-protocols.md` and
`github-workflow.md`. Update `STATE.md` and this file (if the change is
structural) in the same PR.

**Add a migration**: change `server/src/db/schema.ts`, run
`pnpm -C server db:generate`, review the generated SQL, hand-edit if it
needs something Drizzle can't express (see §8), commit both the schema
change and the migration file together.

**Restore a backup**: `pnpm -C server restore-backup [--dry-run] <path-to-zip>`
against an **empty** instance only — it refuses otherwise, by design;
a re-run on an instance already restored from the same archive writes
nothing (§5.9). There is no HTTP restore path and no override flag.
Restart the server afterwards so it computes the embeddings.

**Store migration dry run (ADR-003 S1)**: `pnpm -C server migrate-store
--dry-run [--report <file>] [--vault <uuid>]` reads every note row, `.md`
file and `.crdt` bin in one `REPEATABLE READ READ ONLY` transaction (only
pre-0021 columns, so it runs on a production copy before the upgrade) and
reports what the S2a/S2b backfill will do: per-note classes (`crdt`: what
the bin's text matches; `collab`: what the S2b backfill does with it,
`attach-equal`/`attach-diffed`/`set-aside`/`seed`/`has-state`, equal or
diffed against the row S2a leaves, the file's content when the file wins),
the file ≠ row
conflict list (Q5: the file wins; `row.updated_at` against the file mtime,
both hashes), files that will change bytes, files with no row, sizes and
timings.
It writes only the `--report` file, which it creates exclusively
before the walk (an existing file, a symlink or an unwritable directory
exits 2 at once; a failed run removes the file); without `--report` the
JSON goes to stdout. Without `--dry-run` it exits 2:
the backfill ships with S2a. Code: `server/src/notes/migrate-store.ts`.
Operator guide: `docs/self-hosting/migration.md`.

**Check note files**: `pnpm -C server check-notes` (or
`-- --vault <uuid>`) after a restore, a disk incident, or a deploy that
touched the note write path. It reads files directly, so it is the fast
way to audit every vault; doing the same over MCP is ~one call per note
under the 120/min per-connection limit. A note it reports as
`unparseable` is repaired by a full edit (frontmatter and body) or by
reverting it to a recorded revision (`note_history` → `revert_note`).
A `frontmatter-mismatch` or `body-mismatch` note (file and row disagree,
e.g. a crash or a failed file write after the row update, #486, or files
and database restored from different points in time) is repaired by a
full edit with the intended content, which rewrites both. On a running
server, an edit in flight between its row update and its file write also
shows as a mismatch for a moment: re-run the check (or `-- --vault
<uuid>`) before acting on a single mismatch, or run it while writes are
stopped. An `orphan-file` is a `.md` file nothing owns (a hand-made file,
a leftover of a rename by old code); the next start moves it to
`.orphans/`.

**Doctor**: `pnpm -C server doctor [-- --vault <uuid>] [--repair]
[--report [<file>]]` checks every copy of every note (file, row, revision,
CRDT, FTS, vector, links, projections) and prints one `PROBLEM <class>`
line per mismatch, one `PENDING` line per job still running and one
`INFO migration-copy` line per `.conflicts/` copy the S2a migration made
of an unparseable file (same bytes as `.migration/<date>/unparseable/`).
Exit 0 with no problem (`PENDING` and `INFO` do not count), 3 when every
problem is repairable (run `--repair`, then the doctor again), 1 when at
least one needs a person, 2 on bad arguments. `--report` prints the JSON
report, `--report <file>` writes it to a new file. `--repair` queues the
safe re-raises (marked `[repair queued]`) under the shared instance lock
(exit 2 during maintenance) and exits with the status it found; run the
doctor again once the projector is idle to confirm. After an upgrade:
`doctor --repair`, then `doctor` exits 0 (`links-differ` from a release
before GRAPH-09 is rebuilt by the repair; #908). Report-only classes need
a person:
`revision-*` and `crdt-*` are store bugs (file an issue with the report),
`conflict-copy` and `file-orphan` need a look before deleting, `fts-stale`
needs `UPDATE notes SET body = body WHERE id = …` by hand (the generated
column is recomputed, `seq` does not move).

**Rows from files** (last resort, ADR-003 Q9): `pnpm -C server
rows-from-files -- --dry-run` then without `--dry-run`, server stopped.

**A quarantined write** (#492, §5.3): a `collab-store` report named
`NoteWriteQuarantinedError` (monitoring, subject = vault id) or an agent's
`quarantined` error. The note kept its previous body. The admin audit
trail (`GET /api/admin/audit-trail`) lists the revision with action
`quarantine` and the note's path; compare it with the note (`get_revision`
/ `read_note`): if it is real work rather than duplicated text,
`revert_note` to it (or edit the note with the part to keep); otherwise
nothing is to be done. A live editor that still shows duplicated text
keeps having its stores quarantined until the duplicate is deleted in the
editor.

**Rotate `CREDENTIALS_ENCRYPTION_KEY`**: there is no rotation
mechanism. Changing it makes every previously stored repository
credential/webhook secret undecryptable — re-enter them after
rotating.

**Update dependencies**: Dependabot runs weekly
(`.github/dependabot.yml`), npm and github-actions ecosystems. The npm
`dependencies` group only bundles **minor/patch** updates — major
version bumps arrive as individual PRs on purpose. This split exists
because a bundled major bump (typescript-eslint vs. a too-new
TypeScript major, in one real case) can break CI for the *entire*
batch, blocking safe updates alongside it; splitting means a broken
major PR can be closed or deferred without blocking everything else.
When a major-bump PR fails CI, check whether it's a real code
incompatibility (fix it) or an upstream tooling gap (close the PR,
wait for upstream, re-open manually later) — don't force-merge over
red CI.

**Add an MCP tool**: register it in `mcp/server.ts` via
`server.registerTool()` with a `zod` input schema, wrap the handler
logic so it reuses an existing live-permission-checked function
(`resolveAccess`/`resolveRepositoryAccess`) rather than inventing a new
check — every existing tool follows this pattern. Then add a fixture
step for it in `test/mcp-secret-scan.test.ts`; CI fails until you do.

**Common failure modes seen in this project**:
- **Docker build OOM / exit 137** → colima needs ≥6GB memory (§8).
- **`.gitignore` silently excluding a needed file** → after any broad
  `git add -A`, run `git status --short` and, if something expected is
  missing, `git status --short --ignored` to check for an over-broad
  glob (e.g. `.env.*` also matching `.env.example`).
- **Native module compile failure** (e.g. `tree-sitter` proper, as
  opposed to `web-tree-sitter`) against a newer Node's V8 headers →
  prefer a WASM-based alternative over pinning Node to an older
  version.
- **A dependency imported directly but only resolving under `tsx`, not
  plain `node`** → check `require.resolve('<pkg>/package.json')` under
  plain `node`, not just under the app's normal launch command; a
  package that's only a transitive dependency of something else can
  resolve by accident via a package manager's hoisting behavior and
  break the moment that transitive relationship changes. (This bit
  `tree-sitter-javascript` once — see the PR titled "Declare
  tree-sitter-javascript as an explicit dependency.")

---

## 11. Notable implementation history

A few decisions and bugs worth knowing about because they explain *why*
the code looks the way it does, not just *what* it does:

- **Native `tree-sitter` → `web-tree-sitter`**: the native bindings
  failed to compile against a current Node's V8 headers (they target an
  older C++ standard than the toolchain provides). The WASM-based
  `web-tree-sitter` package uses the exact same npm grammar packages,
  which already ship prebuilt `.wasm` files — no native compilation
  involved, same extraction behavior.
- **Extraction ordering race**: originally, code extraction was
  scheduled per-file inside the repository sync loop, so one file's
  import resolution could run before a sibling file in the same sync
  batch had actually finished being persisted — a real race, found only
  by a live end-to-end smoke test, not by unit tests (the unit tests
  all happened to exercise files in a lucky order). Fixed by deferring
  every extraction schedule until the *whole* sync batch commits; a
  regression test with a deliberately dependent-before-dependency file
  order now guards it.
- **`semanticEdges` was originally note-only**: the note→code semantic
  edge feature's spec claimed "no new mechanism needed," but the table
  as it existed was a `note_a`/`note_b` FK pair. It was migrated to the
  current polymorphic `(nodeAType, nodeAId, nodeBType, nodeBId)` shape
  specifically to make cross-type edges representable — the spec's
  claim was wrong and was corrected in the implementation rather than
  worked around.
- **The production embedding path went unexercised for a long time**:
  `config.embeddings` only defaults to `'local'` (the real ONNX model)
  when `NODE_ENV=production`; every test and every earlier smoke test
  ran without that env var set, so the real embedding code had zero
  runtime coverage despite being core to the product's AI-navigability
  claim. Caught by a deliberate audit, not by any test failing — a
  reminder that "tests are green" and "the real path has actually run"
  are different claims, and the second one sometimes has to be checked
  by hand.
- **`tree-sitter-javascript` phantom dependency**: it was imported
  directly in `extraction.ts` but never declared in
  `server/package.json` — it only resolved because `tsx` (this app's
  only launch method) exposes pnpm's hoisted `node_modules` via
  `NODE_PATH`, and pnpm happened to hoist it as a transitive dependency
  of `tree-sitter-typescript`. A plain `node` invocation, or any
  lockfile change that altered that transitive relationship, could have
  silently broken JavaScript code extraction — and there was no test
  that would have caught it (TS/Python/Go each had a case,
  JavaScript didn't). Fixed by declaring it explicitly and adding the
  missing test case.
- **A minified bundle most likely OOM-killed production (#404)**: extraction embedded
  a file and all of its symbols in one ONNX run. The pipeline pads every
  text in a run to 512 tokens, so memory grew ~32 MB per text; a 742 KB
  esbuild bundle yielded 947 symbols and a 948-text run peaking at
  30.7 GB RSS. The restart that followed dropped the rest of the
  in-memory queue, and nothing re-enqueued it. `LocalEmbedder` now runs
  at most 8 texts at a time, minified files get no symbols, and boot
  re-enqueues files that never got an embedding.
- **Embedding blocked the event loop (#496)**: after #404 the same bundle
  written one declaration per line (900 symbols, no minified guard) was
  embedded in 113 batches on the main thread; each ONNX run held the event
  loop, and on a slow runner `/health` missed its 3 s probe in 33 of 36
  samples (lab run 38967768712; a faster runner saw none, so the lab check
  was marked intermittent in #661). Embedding now runs in a worker thread
  and a file embeds at most 256 symbols.

---

## 12. Where to go from here

- **What's built and what's next**: `docs/agents/STATE.md`.
- **Full design intent**: `docs/superpowers/specs/` — one file per
  sub-project, plus the security audit, tech-stack decision, and
  cross-cutting specs (notifications, admin dashboard, MFA).
- **How work actually gets done**: `docs/agents/handling-protocols.md`
  (testing/context/resume discipline) and
  `docs/agents/github-workflow.md` (branches, PRs, promotion to `prod`).
- **Hard rules that don't change per-task**:
  `docs/agents/implementation.md` (performance budgets, phase
  discipline, the single-process caveat in more implementation-facing
  language than §9 above).
