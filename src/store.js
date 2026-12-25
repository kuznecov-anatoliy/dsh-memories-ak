import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  name       TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_bindings (
  session_id  TEXT PRIMARY KEY,
  memory_name TEXT NOT NULL REFERENCES memories(name) ON DELETE CASCADE,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bindings_memory_unique ON session_bindings(memory_name);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  memory_name TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  role        TEXT NOT NULL,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE(memory_name, session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_memory ON messages(memory_name);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize='unicode61');

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
  INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TABLE IF NOT EXISTS decisions (
  id          TEXT NOT NULL,
  memory_name TEXT NOT NULL,
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY(memory_name, id)
);

CREATE TABLE IF NOT EXISTS problems (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_name TEXT NOT NULL,
  text        TEXT NOT NULL,
  severity    TEXT NOT NULL DEFAULT 'MAJOR',
  status      TEXT NOT NULL DEFAULT 'OPEN',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_problems_memory ON problems(memory_name);
`;

const SEVERITIES = new Map([
  ['critical', 'CRITICAL'],
  ['major', 'MAJOR'],
  ['minor', 'MINOR'],
]);

const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result']);

function compareRanks(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export function sanitizeMemoryName(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 60);
}

export function autoMemoryName(text) {
  const source = String(text ?? '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_>#]+/g, ' ');
  const words = source.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [];
  const base = words.slice(0, 3).map((word) => word.slice(0, 24)).join('_');
  return sanitizeMemoryName(base).slice(0, 50);
}

export function memoryTemplate(name) {
  return `# MEMORY_${name}

> **Last updated:** ${new Date().toISOString()}
> **Brief:** memory created by dsh-memories.

---

## 1️⃣ CURRENT STATE

_Not recorded yet._

---

## 2️⃣ DECISION BOARD

| ID | Decision | Made | Status | Superseded/Replaced |
|----|----------|------|--------|---------------------|
| — | _No decisions recorded._ | — | — | — |

---

## 3️⃣ CHANGE HISTORY

_No changes recorded._

---

## 4️⃣ KNOWN ISSUES

_No known issues._

---

## 5️⃣ FULL CHRONOLOGY

_The full message archive lives in SQLite. Use the \`memories\` tool with \`search\` or \`state\` to read it._
`;
}

export function messageOfEvent(event) {
  if (event.type === 'user/message') return event.data;
  if (event.type === 'assistant/message' || event.type === 'tool/result') return event.data?.message;
  return null;
}

export function textOfMessage(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function oneLine(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

function severityLabel(severity) {
  if (severity === 'CRITICAL') return '🔴 CRITICAL';
  if (severity === 'MINOR') return '🟡 MINOR';
  return '🟠 MAJOR';
}

function stripLiterals(sql) {
  return String(sql)
    .replace(/'[^']*(?:''[^']*)*'/g, "''")
    .replace(/"[^"]*(?:""[^"]*)*"/g, '""')
    .replace(/\[[^\]]*(?:\]\][^\]]*)*\]/g, '[]')
    .replace(/`[^`]*(?:``[^`]*)*`/g, '``')
    .replace(/--.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

export function guardSelect(sql) {
  const source = String(sql ?? '').trim();
  if (!source) return null;
  const stripped = stripLiterals(source).replace(/;\s*$/, '');
  if (stripped.includes(';')) return null;
  if (!/^\s*(?:WITH\b[\s\S]*?\bSELECT\b|SELECT\b)/i.test(stripped)) return null;
  if (/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|REINDEX|ATTACH|DETACH|PRAGMA|LOAD|LOAD_EXTENSION|WRITEFILE)\b/i.test(stripped)) return null;
  if (/\bLIMIT\s+\d+/i.test(stripped)) return source;
  return `${source} LIMIT 100`;
}

export class MemoryStore {
  constructor(workspace, options) {
    this.workspace = path.resolve(workspace);
    this.options = options;
    this.memoriesDir = path.join(this.workspace, options.memoriesDir);
    this.dbPath = path.join(this.memoriesDir, 'session-memory', options.dbFile);
    this.backfilled = new Set();
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.mkdirSync(this.memoriesDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.migrate();
    } catch (error) {
      try {
        this.db.close();
      } catch {}
      throw error;
    }
  }

  migrate() {
    const row = this.db.prepare('PRAGMA user_version').get();
    const version = Number(row?.user_version ?? 0);
    if (version < 1) {
      this.db.exec(SCHEMA);
      this.db.exec('PRAGMA user_version = 3;');
      return;
    }
    // Don't trust user_version alone: a restored or hand-edited database can
    // claim a version while the unique invariants are missing.
    if (version < 2 || !this.hasUniqueBindingIndex()) {
      this.enforceBindingUniqueness(version);
    }
    if (version < 3 && this.tableExists('messages')) {
      this.enforceMessagesUniqueness();
    }
  }

  tableExists(name) {
    return Boolean(
      this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  }

  hasUniqueBindingIndex() {
    return (
      this.db
        .prepare('PRAGMA index_list(session_bindings)')
        .all()
        .some((index) => index.name === 'idx_bindings_memory_unique' && Number(index.unique) === 1)
    );
  }

  enforceBindingUniqueness(version = 2) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.collapseDuplicateBindings();
      this.db.exec('DROP INDEX IF EXISTS idx_bindings_memory_unique');
      this.db.exec('CREATE UNIQUE INDEX idx_bindings_memory_unique ON session_bindings(memory_name)');
      this.db.exec(`PRAGMA user_version = ${Math.max(version, 2)}`);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  enforceMessagesUniqueness() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        DROP TRIGGER IF EXISTS messages_ai;
        DROP TRIGGER IF EXISTS messages_ad;
        DROP TRIGGER IF EXISTS messages_au;
        CREATE TABLE messages_v3 (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id  TEXT NOT NULL,
          memory_name TEXT NOT NULL,
          seq         INTEGER NOT NULL,
          role        TEXT NOT NULL,
          text        TEXT NOT NULL,
          created_at  INTEGER NOT NULL,
          UNIQUE(memory_name, session_id, seq)
        );
        INSERT INTO messages_v3 (id, session_id, memory_name, seq, role, text, created_at)
          SELECT id, session_id, memory_name, seq, role, text, created_at FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_v3 RENAME TO messages;
        CREATE INDEX IF NOT EXISTS idx_messages_memory ON messages(memory_name);
        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
        END;
        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = old.id;
        END;
        CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = old.id;
          INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
        END;
        DELETE FROM sqlite_sequence WHERE name = 'messages';
        INSERT INTO sqlite_sequence (name, seq) SELECT 'messages', COALESCE(MAX(id), 0) FROM messages;
        DELETE FROM sqlite_sequence WHERE name = 'messages_v3';
        PRAGMA user_version = 3;
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // One memory belongs to exactly one session. Keep the session that actually
  // worked in the memory: the latest archived message wins, then the freshest
  // binding, then the newest row.
  collapseDuplicateBindings() {
    const rows = this.db
      .prepare('SELECT session_id, memory_name, updated_at, rowid AS row_id FROM session_bindings')
      .all();
    if (rows.length < 2) return;

    const lastActivity = new Map();
    const hasMessages = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
      .get();
    if (hasMessages) {
      for (const row of this.db
        .prepare('SELECT session_id, MAX(created_at) AS last_at FROM messages GROUP BY session_id')
        .all()) {
        lastActivity.set(row.session_id, Number(row.last_at) || 0);
      }
    }

    const rank = (row) => [
      lastActivity.get(row.session_id) ?? -1,
      Number(row.updated_at) || 0,
      Number(row.row_id) || 0,
    ];
    const winners = new Map();
    for (const row of rows) {
      const current = winners.get(row.memory_name);
      if (!current || compareRanks(rank(row), rank(current)) > 0) winners.set(row.memory_name, row);
    }

    const keep = new Set([...winners.values()].map((row) => row.session_id));
    const remove = this.db.prepare('DELETE FROM session_bindings WHERE session_id = ?');
    for (const row of rows) {
      if (!keep.has(row.session_id)) remove.run(row.session_id);
    }
  }

  close() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    this.db.close();
  }

  // ── archiving ────────────────────────────────────────────────

  archiveEvent(sessionId, event, options) {
    const message = messageOfEvent(event);
    const text = message ? textOfMessage(message) : '';
    const memory = this.memoryForSession(sessionId);
    if (!message || !text || !memory) return false;

    const limit = Number(options.maxTextChars) || 20000;
    const clipped = text.length > limit ? text.slice(0, limit) + '\n…[truncated]' : text;
    const result = this.db
      .prepare('INSERT OR IGNORE INTO messages (session_id, memory_name, seq, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, memory, Number(event.seq), String(message.role || 'unknown'), clipped, Number(event.time) || Date.now());
    this.touch(memory);
    return result.changes > 0;
  }

  backfill(session, options) {
    if (this.backfilled.has(session.id)) return;
    if (!this.memoryForSession(session.id)) return;
    let events = [];
    try {
      events = session.snapshotEvents();
    } catch {
      return;
    }
    for (const event of events) {
      if (!MESSAGE_EVENTS.has(event.type)) continue;
      try {
        this.archiveEvent(session.id, event, options);
      } catch {}
    }
    this.backfilled.add(session.id);
  }

  createMemory(name) {
    const now = Date.now();
    this.db.prepare('INSERT OR IGNORE INTO memories (name, created_at, updated_at) VALUES (?, ?, ?)').run(name, now, now);
    this.ensureMemoryFile(name);
  }

  bind(sessionId, memoryName) {
    let displaced = [];
    let previous = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      previous = this.memoryForSession(sessionId);
      displaced = this.db
        .prepare('SELECT session_id FROM session_bindings WHERE memory_name = ? AND session_id <> ?')
        .all(memoryName, sessionId)
        .map((row) => row.session_id);
      this.db.prepare('DELETE FROM session_bindings WHERE memory_name = ? AND session_id <> ?').run(memoryName, sessionId);
      this.db
        .prepare(
          `INSERT INTO session_bindings (session_id, memory_name, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET memory_name = excluded.memory_name, updated_at = excluded.updated_at`,
        )
        .run(sessionId, memoryName, Date.now());
      this.touch(memoryName);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (previous !== memoryName) this.backfilled.delete(sessionId);
    for (const id of displaced) this.backfilled.delete(id);
    return displaced;
  }

  unbind(sessionId) {
    this.db.prepare('DELETE FROM session_bindings WHERE session_id = ?').run(sessionId);
    this.backfilled.delete(sessionId);
  }

  memoryForSession(sessionId) {
    const row = this.db.prepare('SELECT memory_name FROM session_bindings WHERE session_id = ?').get(sessionId);
    return row?.memory_name ?? null;
  }

  memoryExists(name) {
    return Boolean(this.db.prepare('SELECT 1 AS found FROM memories WHERE name = ?').get(name));
  }

  uniqueMemoryName(raw) {
    const clean = sanitizeMemoryName(raw) || 'Session';
    let candidate = clean;
    let suffix = 1;
    while (this.memoryExists(candidate) || this.memoryFileExists(candidate)) {
      suffix += 1;
      candidate = `${clean}-${suffix}`;
    }
    return candidate;
  }

  touch(memoryName) {
    this.db.prepare('UPDATE memories SET updated_at = ? WHERE name = ?').run(Date.now(), memoryName);
  }

  // ── memory files ────────────────────────────────────────────

  memoryFilePath(name) {
    return path.join(this.memoriesDir, `MEMORY_${name}.md`);
  }

  memoryFileExists(name) {
    return fs.existsSync(this.memoryFilePath(name));
  }

  listMemoryNames() {
    const names = new Set(this.db.prepare('SELECT name FROM memories').all().map((row) => row.name));
    try {
      for (const file of fs.readdirSync(this.memoriesDir)) {
        const match = file.match(/^MEMORY_(.+)\.md$/i);
        if (match) names.add(match[1]);
      }
    } catch {}
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  ensureMemoryFile(name) {
    const file = this.memoryFilePath(name);
    if (fs.existsSync(file)) return file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, memoryTemplate(name), 'utf8');
    return file;
  }

  // ── decisions and problems ──────────────────────────────────

  addDecision(memoryName, text) {
    const count = Number(this.db.prepare('SELECT COUNT(*) AS c FROM decisions WHERE memory_name = ?').get(memoryName)?.c ?? 0);
    let n = count + 1;
    let id = `D${String(n).padStart(2, '0')}`;
    while (this.db.prepare('SELECT 1 AS found FROM decisions WHERE memory_name = ? AND id = ?').get(memoryName, id)) {
      n += 1;
      id = `D${String(n).padStart(2, '0')}`;
    }
    this.db.prepare('INSERT INTO decisions (id, memory_name, text, status, created_at) VALUES (?, ?, ?, ?, ?)').run(id, memoryName, text, 'ACTIVE', Date.now());
    this.touch(memoryName);
    return id;
  }

  resolveDecision(memoryName, id) {
    const result = this.db.prepare("UPDATE decisions SET status = 'SUPERSEDED' WHERE memory_name = ? AND id = ?").run(memoryName, id.toUpperCase());
    this.touch(memoryName);
    return Number(result.changes) > 0;
  }

  addProblem(memoryName, text, severity) {
    const label = SEVERITIES.get(String(severity || '').toLowerCase()) || 'MAJOR';
    const result = this.db.prepare("INSERT INTO problems (memory_name, text, severity, status, created_at) VALUES (?, ?, ?, 'OPEN', ?)").run(memoryName, text, label, Date.now());
    this.touch(memoryName);
    return Number(result.lastInsertRowid);
  }

  closeProblem(memoryName, id) {
    const result = this.db.prepare("UPDATE problems SET status = 'CLOSED' WHERE memory_name = ? AND id = ?").run(memoryName, id);
    this.touch(memoryName);
    return Number(result.changes) > 0;
  }

  activeDecisions(memoryName, limit = 50) {
    return this.db
      .prepare("SELECT id, text, created_at FROM decisions WHERE memory_name = ? AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT ?")
      .all(memoryName, limit);
  }

  openProblems(memoryName, limit = 50) {
    return this.db
      .prepare("SELECT id, text, severity, created_at FROM problems WHERE memory_name = ? AND status = 'OPEN' ORDER BY created_at DESC LIMIT ?")
      .all(memoryName, limit);
  }

  // ── rendering ──────────────────────────────────────────────

  promptText(memoryName, { reminder } = {}) {
    const lines = [
      '## Session memory (dsh-memories)',
      `Memory file: \`MEMORIES/MEMORY_${memoryName}.md\``,
      'This file is the dashboard of the session: read it before acting and update it with `edit` (append), never overwrite it.',
    ];
    if (reminder) {
      lines.push(
        '',
        `This session was compacted. Read \`MEMORIES/MEMORY_${memoryName}.md\` in full with the read tool before continuing. It is the dashboard: keep CURRENT STATE, the decision board, known issues and the chronology up to date as work continues.`,
      );
    }
    lines.push('', 'Record decisions with `memories add-decision`, problems with `memories add-problem`; `memories search <text>` recalls earlier context.');
    return lines.join('\n');
  }

  stateText(memoryName) {
    const file = this.memoryFilePath(memoryName);
    const md = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : memoryTemplate(memoryName);
    const stats = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM messages WHERE memory_name = ?) AS messages,
           (SELECT COUNT(*) FROM decisions WHERE memory_name = ? AND status = 'ACTIVE') AS active_decisions,
           (SELECT COUNT(*) FROM decisions WHERE memory_name = ?) AS total_decisions,
           (SELECT COUNT(*) FROM problems WHERE memory_name = ? AND status = 'OPEN') AS open_problems,
           (SELECT COUNT(*) FROM problems WHERE memory_name = ?) AS total_problems`,
      )
      .get(memoryName, memoryName, memoryName, memoryName, memoryName);

    const recent = this.db
      .prepare('SELECT role, text FROM messages WHERE memory_name = ? ORDER BY id DESC LIMIT ?')
      .all(memoryName, this.options.stateMessageLimit);

    const lines = [
      md.trim(),
      '',
      '---',
      '### Archive',
      `- Memory: \`${memoryName}\``,
      `- Messages: ${stats.messages}`,
      `- Decisions: ${stats.active_decisions} active / ${stats.total_decisions} total`,
      `- Problems: ${stats.open_problems} open / ${stats.total_problems} total`,
    ];
    if (recent.length) {
      lines.push('', '### Recent messages');
      for (const message of recent.reverse()) {
        lines.push(`- **${message.role}:** ${oneLine(message.text, this.options.stateTextChars)}`);
      }
    }
    return lines.join('\n');
  }

  listMemories() {
    const rows = this.db
      .prepare(
        `SELECT m.name, m.updated_at,
           (SELECT COUNT(*) FROM messages msg WHERE msg.memory_name = m.name) AS messages,
           (SELECT COUNT(*) FROM decisions d WHERE d.memory_name = m.name AND d.status = 'ACTIVE') AS active_decisions,
           (SELECT COUNT(*) FROM problems p WHERE p.memory_name = m.name AND p.status = 'OPEN') AS open_problems,
           (SELECT COUNT(*) FROM session_bindings b WHERE b.memory_name = m.name) AS sessions
         FROM memories m ORDER BY m.updated_at DESC`,
      )
      .all();
    if (!rows.length) return 'No memories yet. Start a conversation or create one with `memories new <name>`.';
    const lines = ['| Memory | Messages | Active decisions | Open problems | Sessions | Updated |', '|---|---|---|---|---|---|'];
    for (const row of rows) {
      lines.push(
        `| \`${row.name}\` | ${row.messages} | ${row.active_decisions} | ${row.open_problems} | ${row.sessions} | ${new Date(Number(row.updated_at)).toLocaleString()} |`,
      );
    }
    return lines.join('\n');
  }

  // ── search and SQL ─────────────────────────────────────────

  search(keyword, limit = 10) {
    const raw = String(keyword ?? '').trim();
    if (!raw) return 'Specify a search query.';
    const clean = raw.replace(/['"*()<>+\-^:]/g, ' ').replace(/\s+/g, ' ').trim();
    try {
      if (clean) {
        const rows = this.db
          .prepare(
            `SELECT m.memory_name, m.role, snippet(messages_fts, 0, '[', ']', '…', 12) AS text
             FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
             WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?`,
          )
          .all(clean, limit);
        if (rows.length) return this.formatSearch(rows);
      }
    } catch {}
    const like = `%${raw.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.db
      .prepare('SELECT memory_name, role, substr(text, 1, 240) AS text FROM messages WHERE text LIKE ? ESCAPE \'\\\' ORDER BY id DESC LIMIT ?')
      .all(like, limit);
    return rows.length ? this.formatSearch(rows) : `Nothing found for «${raw}».`;
  }

  formatSearch(rows) {
    return rows.map((row) => `- **${row.memory_name}** (${row.role}): ${oneLine(row.text, 320)}`).join('\n');
  }

  select(sql) {
    const safe = guardSelect(sql);
    if (!safe) return 'Only one SELECT query (optionally WITH … SELECT) is allowed.';
    try {
      const rows = this.db.prepare(safe).all();
      if (!rows.length) return 'Query executed, 0 rows.';
      const columns = Object.keys(rows[0]);
      const lines = [`| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`];
      for (const row of rows.slice(0, 100)) {
        lines.push(`| ${columns.map((column) => oneLine(row[column] == null ? '—' : String(row[column]), 300).replace(/\|/g, '\\|')).join(' | ')} |`);
      }
      if (rows.length > 100) lines.push(`_… and ${rows.length - 100} more row(s)._`);
      return lines.join('\n');
    } catch (error) {
      return `SQL error: ${error?.message || String(error)}`;
    }
  }

  // ── lifecycle of memories ─────────────────────────────────

  renameMemory(oldName, newName) {
    const target = sanitizeMemoryName(newName);
    if (!target) return 'Invalid name.';
    if (target === oldName) return `Name unchanged (\`${oldName}\`).`;
    if (this.memoryExists(target)) return `Name \`${target}\` is already taken.`;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT INTO memories (name, created_at, updated_at) VALUES (?, ?, ?)').run(target, Date.now(), Date.now());
      this.db.prepare('UPDATE messages SET memory_name = ? WHERE memory_name = ?').run(target, oldName);
      this.db.prepare('UPDATE decisions SET memory_name = ? WHERE memory_name = ?').run(target, oldName);
      this.db.prepare('UPDATE problems SET memory_name = ? WHERE memory_name = ?').run(target, oldName);
      this.db.prepare('UPDATE session_bindings SET memory_name = ? WHERE memory_name = ?').run(target, oldName);
      this.db.prepare('DELETE FROM memories WHERE name = ?').run(oldName);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      return `Rename failed: ${error?.message || String(error)}`;
    }
    const oldFile = this.memoryFilePath(oldName);
    const newFile = this.memoryFilePath(target);
    try {
      if (fs.existsSync(oldFile) && !fs.existsSync(newFile)) fs.renameSync(oldFile, newFile);
    } catch {}
    return `Renamed \`${oldName}\` → \`${target}\`.`;
  }

  deleteMemory(name) {
    name = sanitizeMemoryName(name);
    if (!this.memoryExists(name)) return `Memory \`${name}\` not found.`;
    for (const row of this.db.prepare('SELECT session_id FROM session_bindings WHERE memory_name = ?').all(name)) {
      this.backfilled.delete(row.session_id);
    }
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM messages WHERE memory_name = ?').run(name);
      this.db.prepare('DELETE FROM decisions WHERE memory_name = ?').run(name);
      this.db.prepare('DELETE FROM problems WHERE memory_name = ?').run(name);
      this.db.prepare('DELETE FROM session_bindings WHERE memory_name = ?').run(name);
      this.db.prepare('DELETE FROM memories WHERE name = ?').run(name);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      return `Delete failed: ${error?.message || String(error)}`;
    }
    return `Memory \`${name}\` deleted from the database (its .md file is kept).`;
  }

  cleanup(liveSessionIds = []) {
    const live = new Set(liveSessionIds.map(String));
    const bindings = this.db.prepare('SELECT session_id, memory_name FROM session_bindings').all();
    let removed = 0;
    let kept = 0;
    for (const binding of bindings) {
      if (live.has(String(binding.session_id))) continue;
      // The session may be alive in another DSH instance; its archive is the
      // evidence that it existed. Only drop bindings with nothing behind them.
      const archived = this.db.prepare('SELECT 1 AS ok FROM messages WHERE session_id = ? LIMIT 1').get(binding.session_id);
      if (archived) {
        kept += 1;
        continue;
      }
      this.db.prepare('DELETE FROM session_bindings WHERE session_id = ?').run(binding.session_id);
      this.backfilled.delete(binding.session_id);
      removed += 1;
    }
    const keptNote = kept ? `, kept ${kept} archived session(s)` : '';
    return `Cleanup complete: removed ${removed} stale binding(s)${keptNote}.`;
  }
}
