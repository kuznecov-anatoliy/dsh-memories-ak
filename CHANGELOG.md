# Changelog

## 0.2.0 — 2026-12-19

- Memory bindings are strictly one-to-one: a memory belongs to exactly one session. Attaching it elsewhere takes it over and detaches the previous session.
- A displaced session is told why `[SESSION-SELECT]` is shown again.
- Subagents can no longer bind, switch, detach, delete, rename or clean up memories.
- The archive is unique per memory, session and sequence, so a session's history can be archived into a second memory after rebinding.
- Backfill runs again after a session is rebound and is marked as done only after a successful snapshot.
- Detaching during `[SESSION-SELECT]` keeps buffered messages for the next selection; direct commands still work after `/skip`.
- Selection errors are surfaced in the `[SESSION-SELECT]` block.
- `cleanup` no longer removes bindings of sessions that have an archive: they may be alive in another DSH instance.
- Migration is atomic and keeps the session with the latest archived activity. The unique binding index is verified on every open instead of trusting `user_version`.
- `bind()` is fully transactional; `busy_timeout` is set before WAL mode.
- `/new` no longer adopts a `MEMORY_<name>.md` file that has no database row.
- Tests: 35.
