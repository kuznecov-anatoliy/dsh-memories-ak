# FAQ — dsh-memories

> Frequently asked questions about the DeepSeek Harness memory plugin: one-to-one memory sessions, the SQLite/FTS5 archive, the agent-owned `MEMORY_*.md` dashboard, prompt protocols, guarded SQL, and known trade-offs.

For installation, the command reference and configuration, see [README.md](README.md).

---

## 🧱 Architecture

### "Is dsh-memories a port of opencode-memories?"

**Answer:** Yes. The architecture — injected `MEMORY_RULES`, `[SESSION-SELECT]` with buffered messages, the `MEMORY_<name>.md` dashboard and a read-only SQL surface — was ported from `opencode-memories` to DSH's native plugin API. It is an independent implementation:

- the runtime uses DSH's `systemPrompt.section`, `tools.register` and `session/event` instead of OpenCode transform hooks;
- storage uses Node's built-in `node:sqlite` (`DatabaseSync`) in WAL mode instead of the WASM `sql.js-fts5` package;
- one-to-one ownership is enforced in the database with `UNIQUE(memory_name)` and takeover semantics;
- the port keeps the decision board and open-problems tables and exposes 16 commands, while `opencode-memories` 2.0.2 exposes nine.

The two plugins use different database files (`dsh-memories.db` vs `opencode-memories.db`); there is no shared binding table or archive.

### "Who actually writes the memory file?"

**Answer:** The **agent**, following the injected `MEMORY_RULES`. The runtime only creates an initial template when `memories new <name>` (or `/new`, `/continue`, `/cancel` or auto-naming) creates a memory and the file does not exist. After that:

- `edit`/append is the agent's job;
- `rename` may move the file on disk;
- `delete` deliberately leaves the `.md` file in place;
- no code path regenerates or overwrites the content of an existing memory file.

The runtime's role is storage, archiving, selection and prompt context.

### "Does the plugin guarantee the state is saved before compaction?"

**Answer:** No mechanical guarantee exists for the markdown file. Compaction is handled by DSH and is **not intercepted** by this plugin. There is no compaction hook, no prompt rewrite and no blocking save gate.

What the plugin does provide:

1. **Automatic archive writes** for every text-bearing `user/message`, `assistant/message` and `tool/result` event while the session is bound. Those inserts happen as events arrive, before compaction runs.
2. A **sticky reminder** after `compaction/end`: the system-prompt section asks the agent to read the memory file in full and keep CURRENT STATE, the decision board, known issues and chronology up to date.
3. **Behavioural rules** in `MEMORY_RULES`: the agent proposes saving at milestones and after compaction.

The markdown dashboard is only as current as the agent's last update. If exact state matters before a manual `/compact`, tell the agent to save now.

---

## 🔗 Bindings and sessions

### "What does one-to-one binding mean in practice?"

**Answer:** A session is bound to at most one memory, and a memory is bound to at most one session. `session_bindings.session_id` is the primary key and there is a `UNIQUE` index on `session_bindings.memory_name`.

Consequences:

- binding a memory that belongs to another session **takes it over** and deletes the other session's binding;
- the displaced session is marked pending and its next prompt explains that its memory was taken over;
- `attach` and `switch` are aliases — both use takeover;
- there is no way to share one memory between two active sessions at the same time.

### "What happens to the displaced session?"

**Answer:** Its binding is removed, its buffered/pending selection state is reset, and `takeoverFrom` is set to the memory name. Its next message is buffered (not archived) while the `[SESSION-SELECT]` block explains:

> Your memory `NAME` was taken over by another session. Select a memory again.

Its already archived messages remain in the database under the old memory. The session can attach to another memory (or the same one again, taking it back) or skip.

### "Where does `[SESSION-SELECT]` come from? I expected `[SESSION-START]`."

**Answer:** DSH has no separate `[SESSION-START]` message channel. `[SESSION-SELECT]` is delivered as part of the `dsh-memories` system-prompt section for unbound root sessions. The agent is expected to start the selection quiz with `ask_user_question` (Attach / Create / Skip) or accept the direct slash commands. Subagents never see this section.

### "What happens to messages sent while I am still choosing a memory?"

**Answer:** While a root session is unbound and pending:

- `user/message` and `assistant/message` events are buffered (up to `sessionBufferLimit`, default 2000; the oldest are dropped when full);
- `tool/result` events are not buffered;
- nothing is written to `messages`.

When you bind (`attach`, `/attach`, `/new`, `/continue`, auto-naming after three invalid attempts, or `@MEMORIES/MEMORY_<name>.md`), the buffer is replayed into the archive in order and the bind result reports how many buffered messages were archived. A one-time snapshot backfill also runs on bind.

### "What is the difference between `detach`, `skip`, and `/skip`?"

**Answer:**

- **`detach`** (tool command, root only): removes the current binding and sets the selection to pending. The message buffer is **kept** so messages buffered before the next choice still land in the next memory.
- **`skip`** (tool command) / **`/skip`** (direct command): only works while selection is pending. It dismisses `[SESSION-SELECT]`, marks the session as declined and **clears** the buffer. Ordinary messages after `/skip` are not buffered or archived.
- After a skip, direct slash commands and the `memories` tool still work, so a later `attach`/`new` binds the session and a snapshot backfill runs.

### "Why did `/new` create `Session-2` instead of using my existing file?"

**Answer:** `/new` and `memories new` never adopt an existing orphan `.md` file. `uniqueMemoryName()` checks both the `memories` table and `MEMORIES/MEMORY_<candidate>.md` on disk and appends `-2`, `-3`, … until the name is free. This prevents accidentally overwriting or merging an existing memory file. If you want to adopt an orphan file, use `attach <name>` or `/attach "<name>"`: it creates the database row for an existing `.md` without rewriting the file.

### "Can subagents use memory?"

**Answer:** Subagents (`session.header.parentSession` is set) do not receive the `dsh-memories` system-prompt section, including `MEMORY_RULES`. They cannot manage bindings: `attach`, `switch`, `new`, `detach`, `delete`, `rename` and `cleanup` return `Subagents cannot manage memory bindings.`

If a subagent somehow has a binding row (it is not created through the tool), message events are archived to that binding. Normal subagents stay unbound and their messages are not archived by this plugin.

### "What does `cleanup` actually clean?"

**Answer:** It iterates `session_bindings`. A binding is skipped if its session ID is in `ctx.sessions.list()`. If the session is not live but has at least one row in `messages`, the binding is kept too — the session may still be alive in another DSH process. Only bindings with a non-live session **and** no archived messages are removed. The response reports how many were removed and how many archived bindings were kept.

---

## 💾 Archive and storage

### "Where is my data? How do I back it up?"

**Answer:** Under the workspace root:

```
MEMORIES/
├── MEMORY_<name>.md
└── session-memory/
    ├── dsh-memories.db
    ├── dsh-memories.db-wal
    └── dsh-memories.db-shm
```

The database contains all archives, bindings, decisions and problems. The `.md` files contain the agent-maintained dashboards.

For a consistent manual backup, close DSH (the plugin runs `wal_checkpoint(TRUNCATE)` on unload) and copy the whole `MEMORIES/` directory. Copying only the main `.db` file while DSH is open can miss recent transactions still in `-wal`.

### "What exactly is archived?"

**Answer:** Only events of type `user/message`, `assistant/message` and `tool/result` that carry **text content parts** (`content` array items with `type: 'text'` and a string `text`). The text parts are joined with newlines, trimmed, and skipped if empty.

- Not archived: reasoning/thinking blocks, images, attachments, tool-call arguments that are not text content, or metadata.
- The message's `role` is stored (`user`, `assistant`, `tool`, …), together with `session_id`, `memory_name`, event `seq`, event `time` (or current time if missing) and the text.
- Text longer than `maxTextChars` (default 20 000 characters) is clipped and marked `\n…[truncated]` before insertion.
- Each row is inserted with `INSERT OR IGNORE`; `UNIQUE(memory_name, session_id, seq)` makes repeated or forked events idempotent for the same memory.

### "Are archived messages ever compressed, summarized or rewritten?"

**Answer:** No. The archive stores the message text as received (subject only to the length clip above). There is no summarizer, no compression and no rewriting of text. `rename` updates the `memory_name` column of existing rows to follow the memory's new name; migrations rebuild table structure while copying values. `delete` removes the rows permanently.

### "How does backfill work exactly?"

**Answer:** When a bound root session is first seen with an event, or when a binding is created through the tool, `store.backfill(session)` takes `session.snapshotEvents()` and archives its user/assistant/tool-result events once. A `backfilled` Set prevents repeats per store/session pair. It is cleared:

- when `bind` changes a session to a different memory;
- on `unbind` (detach);
- for every displaced session after a takeover;
- for every bound session when its memory is deleted.

So a session can backfill history into a second memory after being rebound. Sessions that never appear in this DSH process's `sessions` registry are not imported.

### "What happens on `delete` and `rename`?"

**Answer:**

- **`delete <name>`** (root only; any memory in the workspace database can be targeted by name, whether or not the caller is bound to it): inside a transaction it deletes the memory's `messages`, `decisions`, `problems`, `session_bindings` and `memories` row. FTS entries are removed by the `messages_ad` trigger. The file `MEMORIES/MEMORY_<name>.md` is **kept**. The command targets the memory name argument, not a path; names are sanitized for lookup.
- **`rename <new-name>`** (root only, current memory): sanitizes the target name; refuses if unchanged or if a `memories` row with the target name exists; in a transaction inserts the new `memories` row, updates `messages`, `decisions`, `problems` and `session_bindings` to the new name, and deletes the old row; then moves the `.md` file if the old file exists and the destination does not. It never overwrites an existing file and does not move `session-memory/`.

### "Does the plugin add `MEMORIES/` to my project's `.gitignore`?"

**Answer:** No. The plugin never edits your project configuration. The repository's own `.gitignore` excludes internal memory files and databases, but you should add `MEMORIES/` and `*.db*` to your project's `.gitignore` yourself.

---

## 🔎 Search and SQL

### "How is `search` different from `sql`?"

**Answer:**

- `memories search <text>` is the quick recall path: FTS5 match (top 10 by rank) with snippets; if that finds nothing or errors, it falls back to a `LIKE %text%` scan ordered by newest first, also top 10. Results span all memories.
- `memories sql <query>` runs one guarded `SELECT`/`WITH … SELECT` against the SQLite schema and renders a Markdown table (up to 100 displayed rows). Use it for counts, filters by memory/session/time, joins with `messages_fts`, grouping, etc.

### "What exactly does the SQL guard allow and deny?"

**Answer:** After removing comments and quoted string/identifier literals, the guard:

1. rejects multiple statements (a `;` remains inside the stripped SQL; one trailing `;` is allowed);
2. requires the statement to begin with `SELECT` or `WITH … SELECT`;
3. rejects the keywords `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `REPLACE`, `VACUUM`, `REINDEX`, `ATTACH`, `DETACH`, `PRAGMA`, `LOAD`, `LOAD_EXTENSION`, `WRITEFILE`;
4. appends `LIMIT 100` unless the query already contains a numeric `LIMIT <n>`.

The query is executed with a prepared statement's `.all()`. This is a lexical guard, not a SQL sandbox; do not expose it to hostile prompts or rely on it as an access-control boundary.

### "Can I query FTS5 directly?"

**Answer:** Yes:

```sql
SELECT m.memory_name, m.role, snippet(messages_fts, 0, '[', ']', '…', 12) AS hit
FROM messages_fts
JOIN messages m ON m.id = messages_fts.rowid
WHERE messages_fts MATCH 'migration'
ORDER BY rank
LIMIT 20
```

`messages_fts` is an FTS5 virtual table (`unicode61` tokenizer) kept in sync by triggers. Queries with no numeric LIMIT are capped at 100 rows.

### "Is there semantic/vector search?"

**Answer:** No. Recall is deterministic keyword search over SQLite FTS5 with a LIKE fallback. No embedding model, API key or network access is required. Semantic search is not implemented in 0.2.0.

### "Are SQL results attributed to my session?"

**Answer:** No. All memories in a workspace share one database, and `memories sql` / `memories search` read across all of them without an attribution guard. Rows from `messages` include `memory_name`, `session_id` and `role`; include those columns or filter with `WHERE memory_name = '…'` when you need to know whose data you are reading.

---

## ⚙️ Configuration and performance

### "How do I configure directories, limits or rules injection?"

**Answer:** Through the DSH plugin config for the `dsh-memories` bundle row (`apply(ctx, config)`), not through a JSON file in `MEMORIES/`. Available options and defaults:

| Option | Default |
|--------|---------|
| `memoriesDir` | `MEMORIES` |
| `dbFile` | `dsh-memories.db` |
| `maxTextChars` | `20000` |
| `stateMessageLimit` | `8` |
| `stateTextChars` | `400` |
| `sectionOrder` | `100` |
| `sessionSelectAttempts` | `3` |
| `sessionBufferLimit` | `2000` |
| `injectMemoryRules` | `true` |

Numeric options use `Number(value) || default`, so `0` is not a valid override. Keep `dbFile` distinct from other runtimes' databases (see interoperability below).

### "How many tokens does `MEMORY_RULES` cost?"

**Answer:** The embedded ruleset in `src/memory-rules.js` is **16 280 characters in 383 lines** at 0.2.0, roughly **4–4.5k tokens** for a root-session request. It is injected into every root request as part of the system-prompt section. The text is static and sits in a stable system section, so provider prompt caching can reuse its KV prefix after the first request (DSH itself sends the section each time). Subagents do not receive it.

If that cost is unacceptable for a workspace, set `injectMemoryRules: false`; the memory pointer, selection block and sticky compaction reminder are still emitted.

---

## 🔀 Interoperability and concurrency

### "What if the same project is open in OpenCode with opencode-memories and in DSH with dsh-memories at the same time?"

**Answer:** They are two independent runtimes sharing only the `MEMORIES/` directory:

- databases differ (`opencode-memories.db` vs `dsh-memories.db`), so bindings, archives, searches and cleanup are separate;
- both scan `MEMORIES/MEMORY_*.md`, so each can attach a memory created by the other;
- 1:1 ownership is enforced only inside each runtime's own database — OpenCode does not see DSH bindings and vice versa, so one memory can be active in both runtimes at once;
- both agents may edit the same `.md` file with ordinary file tools and no lock — last writer wins, lost updates are possible.

Additional risk on the OpenCode side: `sql.js-fts5` keeps the whole database in memory and rewrites the database file on persist, so two OpenCode windows in one project can overwrite each other's archive and bindings. DSH uses native SQLite WAL and `busy_timeout`, but no cross-runtime locking exists for the markdown file.

Do not point both runtimes at the same `.db` file: a WASM SQLite rewrite would clobber the native WAL database. Practical recommendation: use one runtime per memory at a time, or use separate memories and avoid concurrent edits to the same `.md`.

### "Can two DSH instances or tabs use the same workspace database?"

**Answer:** They can open the same database; SQLite WAL mode with `busy_timeout = 5000` serializes writers and the 1:1 binding table still applies across them (a takeover by a session in another DSH process is visible in the shared DB, though the displaced process only learns about it when it next resolves its binding or renders context). `cleanup` deliberately keeps bindings that have an archive because the owning session may be alive in another DSH instance. Automated tests do not cover concurrent multi-process opening; treat simultaneous edits of the same `.md` from two sessions as unsafe.

### "How do I move memory to another machine?"

**Answer:** Copy the workspace's `MEMORIES/` directory (with DSH closed) to the same relative location in the target workspace. Paths are computed from the workspace root, so no adjustment is needed. There is no dedicated export/import command in 0.2.0.

---

## 🔒 Security and data safety

### "Is the archive encrypted? Does the plugin send anything over the network?"

**Answer:** No encryption and no network activity. The plugin imports only `node:fs`, `node:path` and `node:sqlite`; there is no telemetry, no update check and no API call. Text is stored in plain SQLite, and `MEMORY_*.md` files are plain UTF-8. Anyone with file access (or a backup copy) can read the conversation archive.

### "What should I not commit to git?"

**Answer:** Never commit `MEMORIES/`, `session-memory/`, `*.db`, `*.db-wal`, `*.db-shm` or real `MEMORY_*.md` files from private projects. The plugin does not write your `.gitignore`.

### "Is `memories sql` safe against prompt injection?"

**Answer:** It restricts the query to a single read-only-looking SELECT and adds a row cap, but it is a lexical filter, not a permission system. It is meant to protect against accidental writes from agent-generated SQL. Do not treat it as protection against a malicious party who can already control the agent's tool calls.

---

## 📌 Compatibility, limits and status

### "Why 16 commands when the reference repo lists 9?"

**Answer:** The port preserved the earlier memory model: `decisions` and `problems` tables plus the commands that maintain them (`add-decision`, `resolve-decision`, `add-problem`, `close-problem`), and convenience commands `list` and `search`. The README documents all of them. Note that these tables are separate from the markdown dashboard: `memories add-decision` writes a row to SQLite and tells the agent to update `MEMORY_<name>.md` to match; it does not edit the file itself.

### "Why does attaching from another session take the memory over instead of refusing?"

**Answer:** It is a deliberate ownership policy for this port: a memory belongs to exactly one session, and attaching it elsewhere transfers ownership while notifying the displaced session. `attach` and `switch` currently share the same implementation. There is no mode that refuses on conflict.

### "What are the main known limitations?"

**Answer:** See the full list in [README.md](README.md#limitations-and-roadmap). Highlights: no web UI panel; compaction is not intercepted (only a sticky post-compaction reminder); no `[SESSION-START]` channel in DSH; archive covers only text content parts and clips at 20 000 characters; `/skip` pauses archiving until the session is bound again; `delete` keeps the `.md`; `rename` moves the `.md` best-effort; no import/export; no cross-session attribution guard in SQL; concurrent multi-process behavior lacks automated coverage.

### "What was verified for 0.2.0?"

**Answer:** 35/35 automated tests on Node 24.16.0 (`node --test`), manual GUI checks of Attach/Create/Skip, takeover, detach during pending selection and the compaction reminder, and migration of a live database to schema version 3 with data preserved. The release is published at [github.com/kuznecov-anatoliy/dsh-memories-ak](https://github.com/kuznecov-anatoliy/dsh-memories-ak).

---

> **Still have questions?** Open an issue on [GitHub](https://github.com/kuznecov-anatoliy/dsh-memories-ak/issues).
