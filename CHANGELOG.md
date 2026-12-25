# Changelog

All notable changes to `dsh-memories` are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.2.0] — 2026-12-25

First public release (prepared and validated on 2026-12-19; published on GitHub on 2026-12-25).

### Added

- DeepSeek Harness bundle `@local/dsh-memories` with a native SQLite storage layer (`node:sqlite`, WAL mode, FTS5) and zero external runtime dependencies.
- Port of the `opencode-memories` architecture: injected `MEMORY_RULES`, `[SESSION-SELECT]` with the `ask_user_question` quiz, agent-owned `MEMORIES/MEMORY_<name>.md` dashboards, buffered messages while a memory is being selected, and a sticky post-compaction reminder to re-read the memory file in full.
- The `memories` tool with 16 commands: `state`, `list`, `add-decision`, `resolve-decision`, `add-problem`, `close-problem`, `rename`, `new`, `attach`, `switch`, `detach`, `skip`, `delete`, `search`, `sql`, `cleanup`.
- Direct unbound-session commands `/attach "<name>"`, `/new "<name>"`, `/continue`, `/cancel`, `/skip` and the `@MEMORIES/MEMORY_<name>.md` attach shortcut.
- Strict one-to-one memory ownership: `UNIQUE(memory_name)` on `session_bindings`, takeover in `bind()`, and a takeover notice shown to the displaced session.
- Automatic snapshot backfill on first bind with reset on rebind, detach, takeover and memory deletion.
- Configurable plugin options (`memoriesDir`, `dbFile`, `maxTextChars`, `stateMessageLimit`, `stateTextChars`, `sectionOrder`, `sessionSelectAttempts`, `sessionBufferLimit`, `injectMemoryRules`).
- Full documentation: expanded README, FAQ, SECURITY, CONTRIBUTING, CODE_OF_CONDUCT, MIT LICENSE, issue and pull-request templates, and GitHub Actions CI.

### Changed / Fixed

- Subagents no longer receive the memory prompt section and cannot bind, switch, detach, delete, rename or clean up memories.
- The archive is unique per `(memory_name, session_id, seq)` (schema v3, FTS preserved), so a session's history can be archived into a second memory after rebinding.
- Backfill is marked done only after a successful snapshot and runs again after rebinding.
- `detach` during `[SESSION-SELECT]` keeps buffered messages for the next selection; direct commands still work after `/skip`.
- Selection errors are surfaced in the `[SESSION-SELECT]` prompt block.
- `cleanup` keeps bindings of sessions that have an archive, since they may be alive in another DSH instance.
- Migration is atomic and keeps the session with the latest archived activity (`MAX(messages.created_at)`, then `updated_at`, then `rowid`); the real unique binding index is verified on every open via `PRAGMA index_list` instead of trusting `user_version`.
- `bind()` is transactional (`BEGIN IMMEDIATE`); `busy_timeout` is set before WAL mode.
- `/new` no longer adopts a `MEMORY_<name>.md` file that has no database row; `attach` remains the explicit way to adopt an orphan file.

### Verification

- 35/35 tests pass with `node --test` on Node 24.16.0.
- Manual GUI verification: Attach / Create / Skip, takeover, detach during pending selection and the compaction reminder.
- Live database migration to schema `user_version = 3` verified.
