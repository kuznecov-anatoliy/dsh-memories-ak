# dsh-memories

> **Persistent session memory plugin for DeepSeek Harness — named one-to-one memory sessions, a SQLite/FTS5 conversation archive, agent-owned `MEMORY_*.md` dashboards, and a guarded read-only SQL surface.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-blue)](#installation)
[![Node.js](https://img.shields.io/badge/Node.js-24.x-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/fts5.html)

---

## Overview

`dsh-memories` gives a DSH agent **permanent context across sessions and compactions**. It is a port of the [`opencode-memories`](https://github.com/kuznecov-anatoliy/opencode-memories) architecture to the DeepSeek Harness plugin API.

Each workspace gets its own `MEMORIES/` directory:

- every root session is bound **one-to-one** to a named memory;
- every user, assistant and tool-result message is archived in SQLite with FTS5 search;
- the **agent** maintains `MEMORIES/MEMORY_<name>.md` as the human-readable dashboard of the session;
- the runtime injects the full `MEMORY_RULES` into the system prompt, runs the `[SESSION-SELECT]` protocol for unbound sessions, and exposes a `memories` tool for state, decisions, problems, recall and read-only SQL.

The runtime is **storage, archiving, prompt context and selection UX**. The **agent** is the single writer of memory *content*. The plugin never summarizes or rewrites a memory file behind the agent's back; after creating the initial template it only moves the file on `rename`.

Questions about design choices, trade-offs and known limits are answered in [FAQ.md](FAQ.md).

### 🧠 1. Named sessions with 1:1 ownership — *one memory per session*

Each task gets its own named memory: `auth-refactor`, `bug-42-fix`, `release-0.2.0`. A session is bound to one memory, and a memory belongs to **exactly one session** (`UNIQUE(memory_name)`). Attaching it from another session **takes it over** and detaches the previous owner; the displaced session is told why it has to select again.

### 💾 2. SQLite archive — *append-only conversation history*

Every `user/message`, `assistant/message` and `tool/result` text message is written to `MEMORIES/session-memory/dsh-memories.db` with `INSERT OR IGNORE` on a natural unique key. Messages are never compressed or summarized. Full-text search is available through FTS5 (`memories search`) and directly through `memories sql`.

Only `text` content parts are archived. Reasoning blocks, images, attachments and tool-call arguments are not stored by this plugin. Each message is clipped at `maxTextChars` (default **20 000** characters) before storage.

### 📂 3. Agent-owned dashboard — *`MEMORY_<name>.md`*

`MEMORIES/MEMORY_<name>.md` is the session dashboard: current state at the top, decision board, change history, known issues and chronology at the bottom. The plugin creates a template on `new` when the file is absent and never overwrites an existing file. The agent updates it with `edit`, following the injected `MEMORY_RULES`.

### 🛡️ 4. Guarded SELECT-only SQL — *read the archive safely*

`memories sql` accepts one `SELECT` (or `WITH … SELECT`) statement, rejects multiple statements and a list of write/DDL/PRAGMA keywords, and appends `LIMIT 100` when the query has no numeric `LIMIT`. Results are rendered as a Markdown table. The archive is shared across all memories in the workspace database: SQL and `search` are cross-memory by design and do not filter by the current binding.

---

## Why dsh-memories?

| Problem | Solution |
|---------|----------|
| Agent forgets context after a session ends or is compacted | **On-disk memory** — SQLite archive and `MEMORY_*.md` outlive the chat; a new session attaches them by name |
| A new session/compaction loses the plan and decisions | **`MEMORY_RULES` + dashboard** — the agent reads the memory file and keeps CURRENT STATE, the decision board and known issues current |
| History is needed weeks later | **SQLite + FTS5** — `memories search <text>` or `memories sql` over the whole workspace archive |
| Two tabs silently overwrite each other's memory | **One-to-one binding** — `attach`/`switch`/`new` take the memory over; the displaced session is notified and must re-select |
| A subagent accidentally rebinds the parent's memory | **Subagent guard** — subagents never receive the memory section and cannot call binding-management commands |
| A message arrives before the user has picked a memory | **Session buffer** — user/assistant messages are buffered (up to 2000) and replayed into the archive when a memory is bound |
| Forked or duplicated events | **Natural uniqueness** — `UNIQUE(memory_name, session_id, seq)` plus idempotent archive writes |
| One DSH process restarts, old bindings linger | **`cleanup` + `backfilled` reset** — dead bindings without an archive are removed; sessions with an archive are kept because they may be alive in another DSH instance |
| Lost history after rebinding to a second memory | **Unique per memory** — the same session sequence can be archived under a new memory after a rebind |

---

## Table of Contents

- [Overview](#overview)
- [Why dsh-memories?](#why-dsh-memories)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Commands](#commands)
- [Direct slash commands](#direct-slash-commands)
- [How It Works](#how-it-works)
- [Storage layout](#storage-layout)
- [Data model](#data-model)
- [Protocols](#protocols)
- [Configuration](#configuration)
- [Search and SQL](#search-and-sql)
- [Security and data safety](#security-and-data-safety)
- [Limitations and roadmap](#limitations-and-roadmap)
- [Compatibility with opencode-memories](#compatibility-with-opencode-memories)
- [Development and testing](#development-and-testing)
- [FAQ](FAQ.md)
- [License](#license)

---

## Installation

### Requirements

- DeepSeek Harness with plugin bundle support (tested with DSH **0.3.0-rc.4** and verified running on **0.3.0-rc.5**; supported range `>=0.3.0-rc.4 <0.4.0-0`).
- Node.js **24.x** with the built-in `node:sqlite` module (tested with Node **24.16.0**). DSH ships a compatible runtime.
- No npm dependencies, no build step, no native addons.

### Install as a local DSH bundle

1. Clone the repository:

   ```sh
   git clone https://github.com/kuznecov-anatoliy/dsh-memories-ak.git dsh-memories
   ```

2. Install the directory as a local bundle in your DSH profile:
   - in the desktop app: open **Plugins → Add plugin** and select the `dsh-memories` directory; or
   - from an agent session with the plugin manager: `plugin_manager` → `install_bundle` with the absolute path to the directory.

   The package name inside the bundle is `dsh-memories-ak`; its `cordis.patch.yml` inserts the `dsh-memories` plugin row. The unscoped `dsh-memories` name on npm belongs to an unrelated project, so this package uses the `-ak` suffix.

3. Confirm that the `dsh-memories` plugin row is present and enabled. Start a **new session** in the workspace where memory should live.

For a local link installation, changes to the checkout become active after the profile recomposes or DSH restarts. Other already-open sessions continue on the previously loaded module until then.

> **Note:** `MEMORIES/session-memory/config.json` is not read by this plugin. Options are passed as DSH plugin configuration (see [Configuration](#configuration)).

---

## Quick Start

Start a new root session in your project. On the first message the plugin injects `[SESSION-SELECT]` and the agent asks you, via `ask_user_question`, what to do:

```
💾 MEMORIES

📎 Attach   — bind this session to an existing memory
🆕 Create   — create a new memory and its MEMORY_*.md template
⏭ Skip     — continue without a memory
```

After you choose:

- **Attach** → the agent calls `memories attach <name>`. The session is bound to that memory; messages buffered while you were choosing are archived and a one-time snapshot backfill runs.
- **Create** → the agent calls `memories new <name>`. A new memory row and `MEMORIES/MEMORY_<name>.md` are created and bound to this session.
- **Skip** → the agent calls `memories skip`. Selection is dismissed and the session continues without a memory file.

You can also use direct slash commands while the session is unbound (see [Direct slash commands](#direct-slash-commands)), or let the agent call the `memories` tool directly:

```
memories state                 # current memory, archive stats, recent messages
memories list                  # memories in this workspace
memories new feature-dark-mode # create and bind a new memory
memories search "migration"    # search the archive across memories
```

Once the session is bound, the system prompt shows:

```
Memory file: `MEMORIES/MEMORY_<name>.md`
```

and the agent reads that file before acting and keeps it updated as work proceeds.

---

## Commands

All commands are exposed through the single `memories` DSH tool:

```json
{ "command": "<command>", "text": "<payload>", "severity": "critical | major | minor" }
```

`text` carries the payload for the command; `severity` is only used by `add-problem`.

| Command | Description |
|---------|-------------|
| `state` | Show the current memory's `.md` content, archive counters and the most recent archived messages |
| `list` | List memories in this workspace with message, active-decision, open-problem and bound-session counts |
| `add-decision <text>` | Insert a decision into the `decisions` table with the next ID (`D01`, `D02`, …) and status `ACTIVE` |
| `resolve-decision <id>` | Mark a decision as `SUPERSEDED` (for example `D03`) |
| `add-problem <text> [severity]` | Insert a problem with status `OPEN`; severity `critical`, `major` (default) or `minor` |
| `close-problem <n>` | Mark problem `#n` as `CLOSED` |
| `rename <new-name>` | Rename the current memory in the database and move its `.md` file when possible |
| `new <name>` | Create a new memory (auto-suffixed if the name or `.md` file exists) and bind this session to it |
| `attach <name>` | Bind this session to an existing memory; takes it over from any other session |
| `switch <name>` | Alias of `attach` — rebind this session to another memory |
| `detach` | Unbind this session and start a new selection on the next message/request |
| `skip` | Continue without a memory while `[SESSION-SELECT]` is pending |
| `delete <name>` | Delete a memory and its archive/decisions/problems/bindings from the database; its `.md` file is kept |
| `search <text>` | Search archived messages across all memories in the workspace |
| `sql <SELECT …>` | Run one guarded read-only SQL query and render a Markdown table |
| `cleanup` | Remove bindings whose session is no longer live and has no archived messages |

Notes:

- `attach`, `switch`, `new`, `detach`, `delete`, `rename` and `cleanup` are **denied for subagent sessions** (`Subagents cannot manage memory bindings.`).
- If a command requires a bound memory and the session is not bound, the tool replies with instructions and the list of existing memories.
- `attach` accepts a memory that exists only as `MEMORIES/MEMORY_<name>.md`; it creates the database row and then binds. `new` never adopts an existing orphan `.md` — it chooses a unique suffixed name instead.
- `rename` moves the `.md` file only when the source exists and the destination does not. It never overwrites an existing destination file.
- `delete` cascades `memories` → `session_bindings`, and explicitly deletes the memory's `messages`, `decisions` and `problems` rows. `messages_fts` rows are removed by triggers. The `.md` file is intentionally left in place.
- `state` includes the full `.md` file followed by an `### Archive` block and up to `stateMessageLimit` recent messages (each clipped to `stateTextChars`).

---

## Direct slash commands

When a root session has no bound memory, a user message that starts with `/` is handled by the `SESSION-SELECT` state machine before it reaches the agent:

| Input | Effect |
|-------|--------|
| `/attach "name"` | Attach an existing memory (or an orphan `.md`); replay buffered messages; returns a confirmation message |
| `/new "name"` | Create a memory with a unique name (`Session` if omitted) and attach it |
| `/continue` | Immediately create/attach a new auto-named memory (`Session`, `Session-2`, …) |
| `/cancel` | Same auto-naming fallback as `/continue`, with a cancellation message |
| `/skip` | Dismiss selection without a memory; stops buffering; the run continues without a memory |
| `@MEMORIES/MEMORY_<name>.md` | Shortcut equivalent to `/attach "<name>"` |

Rules:

- Invalid selection input increments an attempt counter. The error is shown in the `[SESSION-SELECT]` prompt block and in the chat. After **3** invalid attempts (`sessionSelectAttempts`), the session is auto-bound to a unique new `Session*` memory.
- `/skip` is persistent until the session is bound again (`attach`/`new` or tool command). A plain message after `/skip` is not archived or buffered. Direct commands (and the `memories` tool) still work after `/skip`.
- Slash commands are handled only while the session is **unbound**. Once bound, ordinary messages are archived and `/…` text is just a message.

---

## How It Works

`dsh-memories` is a Host-only DSH bundle. It injects four services and registers one event listener, one system-prompt section and one tool:

```js
export const inject = ['tools', 'systemPrompt', 'sessions', 'workingDirectory'];
```

### Source layout

| File | Responsibility |
|------|----------------|
| `index.js` | DSH plugin entry: workspace store cache, `session/event` listener, system-prompt section, `memories` tool registration, disposal |
| `src/store.js` | SQLite storage (`node:sqlite`), migrations, archive/backfill, search, guarded SQL, memory file creation/rename, decision/problem tables, prompt and state rendering |
| `src/session-select.js` | `[SESSION-SELECT]` protocol: pending/declined state, message buffering, slash commands, invalid-attempt counting, binding/takeover state transitions |
| `src/tool.js` | Command dispatch and help text for the `memories` tool |
| `src/memory-rules.js` | The injected `MEMORY_RULES` (ported from opencode-memories, adapted for DSH) |
| `cordis.patch.yml` | Bundle patch that inserts the `dsh-memories` plugin row |
| `locale/en.json`, `locale/ru.json` | Plugin metadata (title and description) for DSH |
| `test/` | Node built-in test suite (35 tests) |

### DSH integration points

1. **`ctx.on('session/event', …)`** listens to the session event feed:
   - `user/message`, `assistant/message` and `tool/result` go through `SessionSelect.handleEvent` (root sessions) or `store.archiveEvent` (subagents that already have a binding);
   - `compaction/end` marks a root session as compacted so the prompt reminder becomes sticky.
2. **`ctx.systemPrompt.section({ name: 'dsh-memories', order: 100, text })`** builds the prompt context on demand:
   - for subagents returns an empty string;
   - for unbound root sessions includes `MEMORY_RULES` (if enabled) and the pending `[SESSION-SELECT]` block;
   - for bound root sessions includes `MEMORY_RULES` and the `Memory file: …` pointer; after compaction it appends the standing reminder to re-read the memory file in full.
3. **`ctx.tools.register({ name: 'memories', … })`** exposes the command surface. The tool resolves the active session from `exec.agent.id`, finds its workspace via `ctx.workingDirectory.get(session)` (falling back to `session.header.cwd`), and returns `ctx.sessions.list()` IDs to `cleanup`.
4. **Workspace stores** are cached per resolved workspace path (`Map<directory, MemoryStore>`). Each store opens `<workspace>/MEMORIES/session-memory/dsh-memories.db`.
5. **`ctx.effect` disposers** close stores on unload, running `PRAGMA wal_checkpoint(TRUNCATE)` so the WAL is folded back into the main database file.

### Message lifecycle

```
DSH session event
      │
      ├─ compaction/end ──────────────► mark session compacted (sticky reminder)
      │
      └─ user / assistant / tool-result
               │
               ├─ subagent? ──► archive only if it has a binding
               │
               ├─ root bound? ──► INSERT OR IGNORE into messages (+ FTS via trigger)
               │                 first event also triggers one-time snapshot backfill
               │
               └─ root unbound?
                        ├─ '/attach …' etc. ──► SessionSelect slash-command handler
                        ├─ '@MEMORIES/MEMORY_…' ──► attach
                        └─ ordinary user/assistant message ──► buffer (up to 2000)
                                                                  │
                                                       bind() ────┴──► replay buffer into archive
```

### Backfill

When a root session is first seen with a binding, or is rebound, `store.backfill(session)` calls `session.snapshotEvents()` and archives every message event in it once per store/session pair. The `backfilled` set is reset on `bind` (when the memory changes), `unbind`, takeover of a displaced session, and `delete` of the memory, so a later bind can archive the full snapshot again under the new memory. Sessions that never appear in this DSH Host are not imported.

---

## Storage layout

Everything is local to the workspace:

```
<workspace>/
└── MEMORIES/
    ├── MEMORY_<name>.md                 agent-owned dashboard (template created on `new`)
    └── session-memory/
        ├── dsh-memories.db              SQLite database (WAL mode)
        ├── dsh-memories.db-wal          WAL sidecar while open
        └── dsh-memories.db-shm          shared-memory sidecar while open
```

- `memoriesDir` (default `MEMORIES`) and `dbFile` (default `dsh-memories.db`) are bundle options.
- The database is opened with:
  - `PRAGMA busy_timeout = 5000`
  - `PRAGMA journal_mode = WAL`
  - `PRAGMA synchronous = NORMAL`
  - `PRAGMA foreign_keys = ON`
- On open, schema migrations run automatically and are wrapped in `BEGIN IMMEDIATE … COMMIT` with rollback on failure.
- The `.md` file is plain UTF-8 markdown and can be read or edited with ordinary tools.

---

## Data model

Schema version: `PRAGMA user_version = 3`.

| Table / index | Definition | Purpose |
|---------------|------------|---------|
| `memories` | `name PK`, `created_at`, `updated_at` | One row per named memory |
| `session_bindings` | `session_id PK`, `memory_name REFERENCES memories(name) ON DELETE CASCADE`, `updated_at` | Current binding of a DSH session |
| `idx_bindings_memory_unique` | `UNIQUE INDEX ON session_bindings(memory_name)` | Enforces **one memory ↔ one session** |
| `messages` | `id INTEGER PK AUTOINCREMENT`, `session_id`, `memory_name`, `seq`, `role`, `text`, `created_at`; `UNIQUE(memory_name, session_id, seq)` | Append-only archive of text messages |
| `idx_messages_memory` | index on `messages(memory_name)` | Per-memory queries |
| `messages_fts` | FTS5 virtual table over `messages.text` (`unicode61`) | Full-text search |
| `decisions` | `id`, `memory_name`, `text`, `status` (`ACTIVE`/`SUPERSEDED`), `created_at`; `PK(memory_name, id)` | Decision board data for the `memories` commands |
| `problems` | `id INTEGER PK AUTOINCREMENT`, `memory_name`, `text`, `severity` (`CRITICAL`/`MAJOR`/`MINOR`), `status` (`OPEN`/`CLOSED`), `created_at` | Open/closed problem tracking |
| `messages_ai` / `messages_ad` / `messages_au` | triggers | Keep `messages_fts` synchronized on insert, delete and text update |
| `meta` | `key PK`, `value` | Reserved schema metadata table (not used by runtime commands) |

### Migrations

- **v1/fresh database** — `SCHEMA` is created and `user_version` is set to `3`.
- **v2 — binding uniqueness.** If `user_version < 2` or the expected unique binding index is missing or non-unique, duplicates are collapsed and `idx_bindings_memory_unique` is recreated. The surviving binding is chosen by highest latest archived message timestamp (`MAX(messages.created_at)`), then newest `session_bindings.updated_at`, then highest SQLite `rowid`.
- **v3 — archive uniqueness.** If `user_version < 3` and a `messages` table exists, it is rebuilt with `UNIQUE(memory_name, session_id, seq)` (rows are copied as-is; a conflicting duplicate would fail and roll back the transaction rather than be dropped silently), FTS triggers are recreated and the `sqlite_sequence` counter is reset to `MAX(id)`. FTS content is preserved.
- On every open, the actual unique binding index is verified through `PRAGMA index_list(session_bindings)`, not trusted from `user_version` alone.

---

## Protocols

### `MEMORY_RULES`

`src/memory-rules.js` holds the full ruleset (about **16 280 characters / 383 lines**, ≈ 4–4.5k tokens) ported from opencode-memories and adapted to DSH:

- what a memory file is and where it lives (`MEMORIES/MEMORY_<name>.md`);
- mandatory `MEMORY_` prefix, `_v2`/`_v3` versioning on restructuring, never renaming or deleting history without permission;
- creating a memory file only on explicit user request;
- the hybrid structure: summary and decision board on top, chronology at the bottom;
- read-only-your-own-memory rule, append via `edit`, never overwrite the whole file;
- how to update the decision board and known issues;
- the `[SESSION-SELECT]` two-level quiz via `ask_user_question`;
- the post-compaction standing reminder to re-read the memory file in full;
- auto-save prompt rules: the agent suggests saving via `ask_user_question` after bug fixes, architecture decisions, rollouts, skeptic reviews and completed tasks.

For root sessions the rules are part of the `dsh-memories` system-prompt section on every request. The text is static; only the memory name and the compaction reminder change. Being a stable prefix makes it cache-friendly for prompt caching. Set `injectMemoryRules: false` to disable the rules injection while keeping the pointer and selection block.

Subagents never receive the memory section, including `MEMORY_RULES`.

### `[SESSION-SELECT]`

When a root session has no binding, the prompt section emits:

```
[SESSION-SELECT]
This is a system command from the MEMORIES plugin for managing memory sessions.
Do not interpret it as a user message.

Select or create a session for this tab.

Use ask_user_question for interactive selection:
  1. Ask for action (Attach / Create / Skip)
  2. If needed — a second question with details (session list or name)
  3. If ask_user_question is unavailable — output options as text

Detailed protocol — in MEMORY RULES (embedded in system prompt).
[/SESSION-SELECT]
```

While pending, the section may also include:

- a takeover notice: `Your memory \`<name>\` was taken over by another session. Select a memory again.`;
- the last selection error/status message;
- `Invalid selection attempts: N/3. After 3 the session is auto-named.`

DSH does not expose an OpenCode-style `[SESSION-START]` message channel; `[SESSION-SELECT]` is delivered entirely through the system-prompt section.

### Memory pointer and compaction reminder

For a bound root session the section contains:

```
## Session memory (dsh-memories)
Memory file: `MEMORIES/MEMORY_<name>.md`
This file is the dashboard of the session: read it before acting and update it with `edit` (append), never overwrite it.
…
Record decisions with `memories add-decision`, problems with `memories add-problem`; `memories search <text>` recalls earlier context.
```

When the session has received `compaction/end`, the following paragraph is appended and stays for the rest of the process lifetime:

```
This session was compacted. Read `MEMORIES/MEMORY_<name>.md` in full with the read tool before continuing. It is the dashboard: keep CURRENT STATE, the decision board, known issues and the chronology up to date as work continues.
```

The plugin **observes** compaction only to set this reminder. It does not register a compaction hook, does not modify the compaction prompt or summary, and does not block compaction. Because the reminder text is fixed (apart from the memory name), it does not churn the prompt prefix.

### Auto-save vs automatic archiving

These are separate mechanisms:

- **Runtime archiving is automatic.** Every text-bearing message event from a bound root session is inserted into `messages` as it arrives. No agent or user action is required.
- **Memory file saving is behavioural.** `MEMORY_RULES` tells the agent when to propose writing the dashboard file (after fixes, architectural decisions, rollouts, reviews, completed tasks) and to wait for user confirmation via `ask_user_question`. The plugin itself does not write memory content into the file.

---

## Configuration

Options are passed to `apply(ctx, config)` through the DSH plugin config (the `config` object of the `dsh-memories` plugin row, currently `{}` in `cordis.patch.yml`). Defaults live in `index.js`:

| Option | Default | Description |
|--------|---------|-------------|
| `memoriesDir` | `'MEMORIES'` | Directory under the workspace root for `.md` files and `session-memory/` |
| `dbFile` | `'dsh-memories.db'` | SQLite database filename inside `<memoriesDir>/session-memory/` |
| `maxTextChars` | `20000` | Maximum characters stored per archived message; longer text is truncated with `…[truncated]` |
| `stateMessageLimit` | `8` | Number of recent messages appended by `memories state` |
| `stateTextChars` | `400` | Per-message preview length in `memories state` |
| `sectionOrder` | `100` | Order of the `dsh-memories` system-prompt section |
| `sessionSelectAttempts` | `3` | Invalid selection attempts before auto-naming |
| `sessionBufferLimit` | `2000` | Maximum buffered user/assistant messages while a selection is pending (oldest dropped) |
| `injectMemoryRules` | `true` | Whether the full `MEMORY_RULES` is injected into root sessions |

Numeric options use `Number(value) || default`, so `0` falls back to the default. There is no JSON config file read from `MEMORIES/`; use DSH bundle configuration to override defaults.

---

## Search and SQL

### `memories search <text>`

1. Strips characters with special meaning in FTS5 (`' " * ( ) < > + - ^ :`) and asks FTS5 for the top **10** matches ordered by `rank`, using `snippet(messages_fts, 0, '[', ']', '…', 12)`.
2. If FTS5 returns nothing (or errors), falls back to a case-insensitive `LIKE %text%` substring query over `messages.text`, ordered by newest first, also limited to **10** rows.
3. Formats each hit as `- **<memory>** (<role>): <text preview>`.

Search spans every memory in the workspace database.

### `memories sql <query>`

`guardSelect(sql)` in `src/store.js` applies a lexical guard after removing string literals, quoted identifiers and comments:

- rejects empty input, multiple statements (`;` after the optional trailing semicolon), and anything that does not start with `SELECT` or `WITH … SELECT`;
- rejects queries containing write/DDL/administrative keywords: `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `REPLACE`, `VACUUM`, `REINDEX`, `ATTACH`, `DETACH`, `PRAGMA`, `LOAD`, `LOAD_EXTENSION`, `WRITEFILE`;
- appends `LIMIT 100` when there is no numeric `LIMIT <n>` clause.

The query is prepared and executed with `DatabaseSync.prepare(...).all()`. Results are rendered as a Markdown table; `NULL` becomes `—`, values are clipped to 300 characters, pipes are escaped, and display is capped at 100 rows (with a note when more rows were returned).

`memories sql` returns raw rows from all memories; use `WHERE memory_name = '<name>'` or include `memory_name` in the projection if you need per-memory attribution. The guard is a convenience boundary for agent-generated queries, **not** a security sandbox against a malicious SQL author.

---

## Security and data safety

- **Local only.** The plugin makes no network requests and has no telemetry. All state is in the workspace `MEMORIES/` directory.
- **Sensitive content.** The archive stores conversation text, including text from tool results, in plain SQLite. It is not encrypted, and WAL/SHM sidecar files may contain recent data until checkpointed. Treat `MEMORIES/` like a session log.
- **Version control.** The plugin does **not** modify your project's `.gitignore`. Add `MEMORIES/` and `*.db*` yourself. This repository's own `.gitignore` excludes internal memory files and databases.
- **File ownership.** The runtime creates a `.md` template only when a memory row is created for a new or orphan name and the file does not exist; it does not overwrite, truncate or append to existing memory text. `rename` moves the file only if the destination is free; `delete` leaves the `.md` file untouched.
- **Archive durability.** SQLite runs in WAL mode with `synchronous = NORMAL`; single-row inserts are committed per statement, multi-row operations (`bind`, migrations, `rename`, `delete`) run inside transactions. `close()` issues `wal_checkpoint(TRUNCATE)`.
- **Concurrency.** WAL mode and `busy_timeout = 5000` let several DSH processes share one workspace database. Binding conflicts are resolved transactionally with `BEGIN IMMEDIATE`. Concurrent multi-process access is not covered by the automated test suite; avoid editing one `.md` file from two sessions at once.
- **Subagent privilege.** Subagents cannot manage bindings through the `memories` tool; only root sessions get the memory prompt section.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

---

## Limitations and roadmap

Known limitations of **0.2.0**:

- **No UI panel.** Interaction goes through the `memories` tool, system prompt context and direct slash commands.
- **Compaction is not intercepted.** The plugin only observes `compaction/end` and shows a sticky reminder afterwards; it does not rewrite or guard the compaction request.
- **No `[SESSION-START]` message channel in DSH.** `[SESSION-SELECT]` lives in the system prompt only.
- **Strict one-to-one binding.** A memory cannot be shared by two active sessions; attaching it elsewhere detaches the previous session.
- **Attach and switch are aliases.** Both take over the target memory; there is no separate “refuse on conflict” behavior.
- **No attribution guard in SQL.** Unlike the original focus on attributed cross-session reads, `memories sql` returns plain rows from the shared workspace database.
- **Archive scope.** Only `text` content parts of `user/message`, `assistant/message` and `tool/result` are stored; messages are capped at `maxTextChars` (default 20 000).
- **Skip pauses archiving.** Messages sent after `/skip` are not buffered; archiving resumes when the session binds to a memory again.
- **Delete keeps the memory file.** Remove `MEMORIES/MEMORY_<name>.md` manually if you want it gone as well.
- **No import/export command.** Copy `MEMORIES/` (or the single `.db` file) manually to move archives between machines.
- **Renaming/moving workspace.** Stores and database paths follow the workspace directory; moving the project moves `MEMORIES/` with it.
- **`rename` edge cases.** The database rename is transactional; the `.md` move is best-effort (it is skipped if the destination file already exists).
- **Concurrent multi-process behavior** is not covered by automated tests.
- **`meta` table** exists in the schema but is not used by any command.

Possible next steps (not committed): split `attach` and `switch` into explicit takeover vs. reject semantics, print a confirmation message in chat for successful `attach`, add rowid tie-break coverage, add a concurrent two-process test, optional UI panel, optional import/export.

---

## Compatibility with opencode-memories

`dsh-memories` is an independent port, not a drop-in database-compatible fork:

| Aspect | `opencode-memories` (OpenCode, v2.0.2) | `dsh-memories` 0.2.0 (DSH) |
|--------|----------------------------------------|----------------------------|
| Runtime | OpenCode plugin (TypeScript single file) | DeepSeek Harness native ES-module bundle |
| SQLite engine | `sql.js-fts5` (WASM, in-memory, rewritten to disk) | `node:sqlite` `DatabaseSync` (native, WAL) |
| Database file | `opencode-memories.db` | `dsh-memories.db` |
| Bindings | One binding per tab/session; shared DB | Strict 1:1 `UNIQUE(memory_name)`; takeover notifies displaced session |
| Commands | 9 commands | 16 commands, including `decisions`/`problems`/`list`/`search` |
| Prompt integration | OpenCode `system.transform` / `messages.transform` | DSH `systemPrompt.section` (root sessions only) |
| Compaction | No hooks | Observes `compaction/end` for sticky reminder; no interception |
| Memory file | `MEMORIES/MEMORY_<name>.md` | Same layout and naming convention |

Both runtimes share the same *format idea* — `MEMORIES/MEMORY_<name>.md` — but keep separate databases and binding tables. Opening one project in OpenCode and DSH at the same time means two runtimes may edit the same markdown file without locking; see [FAQ.md](FAQ.md).

---

## Development and testing

### Run the tests

```sh
node --test
```

The suite uses Node's built-in test runner (`node:test`) and `node:assert/strict`; there are no dev dependencies or build steps.

```
tests 35
suites 0
pass 35
fail 0
```

### Test files

| File | Focus |
|------|-------|
| `test/session-select.test.js` | selection block, buffering, slash commands, invalid attempts, auto-naming, detach/skip, takeover notice |
| `test/store.test.js` | archive uniqueness, rebind to a second memory, backfill reset, prompt section/reminder, `listMemoryNames`, rename/delete, commands, subagent guard, cleanup, migrations v2/v3 and unique-index repair |
| `test/wiring.test.js` | plugin `apply`: `MEMORY_RULES`, `[SESSION-SELECT]`, memory pointer, `state`/decision commands, subagent guards, compaction reminder |

### Manual verification performed for 0.2.0

- GUI flow: Attach / Create / Skip, takeover of a bound memory, detach during pending selection, and compaction reminder.
- Live database migration from the previous schema to `user_version = 3` with bindings and archive preserved.
- Published artifacts: 35/35 automated tests on Node 24.16.0.

### Project structure

```
dsh-memories/
├── .github/                 CI workflow, issue templates, PR template
├── .gitignore, .gitattributes
├── index.js                 DSH bundle entry
├── cordis.patch.yml         bundle patch
├── package.json             dsh-memories-ak, version 0.2.0
├── src/
│   ├── store.js             SQLite store, search, guard, migrations
│   ├── session-select.js    SESSION-SELECT state machine
│   ├── tool.js              memories command router
│   └── memory-rules.js      injected MEMORY_RULES
├── locale/{en,ru}.json      plugin metadata
├── icon.svg
├── test/                    node:test suite (35 tests)
├── README.md, FAQ.md
├── SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, LICENSE
└── CHANGELOG.md
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

---

## License

[MIT](LICENSE) © 2026 kuznecov-anatoliy

Architecture inspired by [opencode-memories](https://github.com/kuznecov-anatoliy/opencode-memories) (MIT).
