# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in dsh-memories, please report it privately by opening a GitHub Security Advisory:

https://github.com/kuznecov-anatoliy/dsh-memories-ak/security/advisories

Do **not** report security vulnerabilities via public issues.

Alternatively, you can report vulnerabilities by email: **kuznecov.anatoly@gmail.com** (PGP fingerprint available on request).

You can expect an acknowledgement within 72 hours and a detailed response within 5 business days.

## Scope

`dsh-memories` stores conversation data from DeepSeek Harness sessions. While it does not handle authentication tokens or credentials by design, users should be aware that:

- `MEMORIES/MEMORY_*.md` and the SQLite database may contain sensitive information discussed during AI sessions, including text from tool results;
- the plugin does not encrypt stored data;
- access to the database file (or its `-wal`/`-shm` sidecars) implies access to stored session history;
- `memories sql` applies a lexical SELECT-only guard and row cap, not a security sandbox against a malicious SQL author;
- the plugin makes no network requests and has no telemetry.

## Recommendations

1. Add `MEMORIES/`, `*.db`, `*.db-wal` and `*.db-shm` to your project's `.gitignore`.
2. Do not commit database files or `MEMORIES/` directories to version control.
3. Review stored content before sharing database dumps, backups or MEMORY files.
4. Close DSH before copying the database directory if you need a consistent snapshot.
