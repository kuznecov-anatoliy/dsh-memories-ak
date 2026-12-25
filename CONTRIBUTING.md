# Contributing

Thanks for considering a contribution to `dsh-memories`.

## Getting Started

1. Fork the repository and clone your fork.
2. Make sure you have Node.js 24.x available (the plugin uses the built-in `node:sqlite` module; there are no npm dependencies and no build step).
3. Install the checkout as a local DSH bundle (see [Installation](README.md#installation)) to try changes in the desktop app.
4. Run the tests:

   ```sh
   node --test
   ```

## Development

The plugin is written in plain JavaScript (ES modules) for DeepSeek Harness.

### Structure

- `index.js` — DSH bundle entry point: event listener, prompt section, tool registration, store cache and disposal.
- `src/store.js` — SQLite storage (`node:sqlite`), migrations, archive/backfill, search, guarded SQL, memory files, decisions/problems and rendering.
- `src/session-select.js` — `[SESSION-SELECT]` state machine, buffering, slash commands and binding transitions.
- `src/tool.js` — `memories` command router and help text.
- `src/memory-rules.js` — injected `MEMORY_RULES`.
- `test/` — Node built-in test runner (`node:test`) suite.

### Testing

- Run `node --test` before submitting a PR.
- Add tests for new functionality and bug fixes, including migration paths when changing the schema.
- Keep tests dependent only on Node built-ins; tests create temporary workspaces and clean them up.

### Code Style

- Plain ES modules, no external runtime dependencies; use only Node built-ins (`node:fs`, `node:path`, `node:sqlite`).
- Keep SQL migrations transactional (`BEGIN IMMEDIATE … COMMIT` with rollback) and bump `user_version` when the schema changes.
- Never overwrite, rename away or delete existing user memory files outside explicit commands; keep `.md` content agent-owned.
- Prefer structured return strings and `console.error('[dsh-memories]', error)` reporting over noisy logging.

## Pull Request Process

1. Update `CHANGELOG.md` with your changes.
2. Ensure the full test suite passes (CI runs `node --test` on Node 24).
3. Submit a PR with a clear description of what changed and why.
4. If your change affects prompts, memory files or storage, update `README.md` and `FAQ.md` to match.
