# dsh-memories

Persistent session memory for DeepSeek Harness, a port of the `opencode-memories` architecture. It archives every user, assistant and tool-result message in SQLite, keeps a decision board and a list of open problems per memory, injects the full `MEMORY_RULES` into the system prompt, and gives the agent a `memories` tool for state, recall and read-only SQL.

## What it does

- Archives messages of every session through the `session/event` feed, with FTS5 search.
- Runs the `[SESSION-SELECT]` protocol on a new session: the agent asks whether to attach an existing memory, create one, or skip, using `ask_user_question`. Direct commands `/attach "name"`, `/new "name"`, `/continue`, `/cancel` and `/skip` are handled by the plugin.
- Injects the full `MEMORY_RULES` into the system prompt, plus a pointer to the current memory file and, after a compaction, a standing reminder to re-read it in full and keep it up to date.
- Binds each session to a named memory; messages sent while the selection is pending are buffered and archived once a memory is chosen.
- Creates and maintains `MEMORIES/MEMORY_<name>.md`; the agent owns its contents after creation.
- Exposes the `memories` tool:

  ```
  state | list | add-decision | resolve-decision | add-problem | close-problem
  rename | new | attach | switch | detach | skip | delete | search | sql | cleanup
  ```

## Where data lives

Per workspace, under `MEMORIES/`:

- `MEMORIES/session-memory/dsh-memories.db` — SQLite archive, decisions, problems and session bindings (WAL mode).
- `MEMORIES/MEMORY_<name>.md` — the human-readable memory file.

## Limitations in this MVP

- Compaction is not intercepted. The plugin only observes `compaction/end` and keeps a standing reminder in the prompt afterwards: re-read the memory file in full, then keep it current.
- There is no `[SESSION-START]` message channel in DSH; `[SESSION-SELECT]` is delivered in the system prompt.
- The archive is filled from the session event feed, plus a one-time backfill of the live session when it is first seen. Sessions that never appear in this Host are not imported.
- One memory belongs to exactly one session: attaching it in another session takes it over and detaches the previous one.
- No web UI panel yet. All interaction goes through the `memories` tool and the memory file.
- The `.md` file is not deleted by `delete`; it stays as the agent's document.
- The archive contains the text of your conversations, including tool output. Treat `MEMORIES/` like the session log itself and keep it out of version control if that matters.

## Development

Run the test suite with the Node.js that ships with DSH:

```sh
node --test
```
