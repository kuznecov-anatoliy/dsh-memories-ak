import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { autoMemoryName, guardSelect, MemoryStore } from '../src/store.js';
import { runMemoryCommand } from '../src/tool.js';

const OPTIONS = {
  memoriesDir: 'MEMORIES',
  dbFile: 'test.db',
  maxTextChars: 20000,
  stateMessageLimit: 5,
  stateTextChars: 200,
};

const temporaryDirs = [];
const openStores = [];

function makeStore() {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-test-'));
  temporaryDirs.push(dir);
  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);
  return { dir, store };
}

function makeLegacyWorkspace(setupSql) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-test-'));
  temporaryDirs.push(dir);
  const memoriesDir = path.join(dir, 'MEMORIES', 'session-memory');
  fs.mkdirSync(memoriesDir, { recursive: true });
  const raw = new DatabaseSync(path.join(memoriesDir, 'test.db'));
  raw.exec(setupSql);
  raw.close();
  return dir;
}

function event(type, seq, data) {
  return { type, seq, time: Date.now(), data };
}

function userMessage(seq, text) {
  return event('user/message', seq, { role: 'user', content: [{ type: 'text', text }] });
}

after(() => {
  for (const store of openStores) {
    try {
      store.close();
    } catch {}
  }
  for (const dir of temporaryDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autoMemoryName ignores URLs and markdown wrappers', () => {
  assert.equal(autoMemoryName('https://github.com/kuznecov-anatoliy/opencode-memories изучи плагин'), 'изучи_плагин');
  assert.equal(autoMemoryName('[link](https://example.com) Build the plugin'), 'link_Build_the');
  assert.equal(autoMemoryName(''), '');
});

test('guardSelect allows one SELECT and rejects writes', () => {
  assert.match(guardSelect('SELECT 1'), /LIMIT 100$/);
  assert.equal(guardSelect('SELECT 1 LIMIT 5'), 'SELECT 1 LIMIT 5');
  assert.equal(guardSelect('SELECT 1; DROP TABLE messages'), null);
  assert.equal(guardSelect('UPDATE messages SET text = 1'), null);
  assert.equal(guardSelect('PRAGMA user_version'), null);
  assert.equal(guardSelect('SELECT load_extension(1)'), null);
  assert.match(guardSelect('WITH a AS (SELECT 1) SELECT * FROM a'), /LIMIT 100$/);
});

test('archive writes only to a bound memory and ignores duplicate seq', () => {
  const { store } = makeStore();
  assert.equal(store.archiveEvent('s1', userMessage(1, 'Build the memory plugin'), OPTIONS), false);
  assert.equal(store.memoryForSession('s1'), null);

  store.createMemory('archive-memory');
  store.bind('s1', 'archive-memory');
  assert.equal(store.archiveEvent('s1', userMessage(1, 'Build the memory plugin'), OPTIONS), true);
  store.archiveEvent('s1', userMessage(1, 'Build the memory plugin'), OPTIONS);

  assert.equal(store.memoryForSession('s1'), 'archive-memory');
  assert.match(store.search('memory'), /archive-memory/);
  assert.match(store.select('SELECT COUNT(*) AS c FROM messages'), /\| 1 \|/);
});

test('a session can archive into a second memory after rebind', () => {
  const { store } = makeStore();
  store.createMemory('first-memory');
  store.createMemory('second-memory');
  store.bind('s1', 'first-memory');
  const event = userMessage(1, 'Shared history');

  assert.equal(store.archiveEvent('s1', event, OPTIONS), true);
  store.bind('s1', 'second-memory');
  assert.equal(store.archiveEvent('s1', event, OPTIONS), true);
  assert.match(store.select("SELECT COUNT(*) AS c FROM messages WHERE session_id = 's1'"), /\| 2 \|/);
});

test('backfill imports snapshot events once', () => {
  const { store } = makeStore();
  store.createMemory('backfill-memory');
  store.bind('s2', 'backfill-memory');
  let reads = 0;
  const session = {
    id: 's2',
    snapshotEvents() {
      reads += 1;
      return [userMessage(1, 'Backfilled context')];
    },
  };
  store.backfill(session, OPTIONS);
  store.backfill(session, OPTIONS);
  assert.equal(reads, 1);
  assert.match(store.search('Backfilled'), /Backfilled/);
});

test('backfill runs again after a session is rebound', () => {
  const { store } = makeStore();
  store.createMemory('first-memory');
  store.createMemory('second-memory');
  store.bind('s3', 'first-memory');
  let reads = 0;
  const session = {
    id: 's3',
    snapshotEvents() {
      reads += 1;
      return [];
    },
  };

  store.backfill(session, OPTIONS);
  store.bind('s3', 'second-memory');
  store.backfill(session, OPTIONS);
  assert.equal(reads, 2);

  store.unbind('s3');
  store.bind('s3', 'second-memory');
  store.backfill(session, OPTIONS);
  assert.equal(reads, 3);
});

test('prompt section points to the memory file and renders the compaction reminder', () => {
  const { store } = makeStore();
  store.createMemory('prompt-memory');
  store.bind('s1', 'prompt-memory');
  const memory = 'prompt-memory';

  const decision = store.addDecision(memory, 'Use node:sqlite');
  assert.equal(decision, 'D01');
  assert.equal(store.resolveDecision(memory, decision), true);

  const problem = store.addProblem(memory, 'No UI yet', 'minor');
  assert.equal(store.closeProblem(memory, problem), true);
  assert.equal(store.addProblem(memory, 'Still open', 'critical'), problem + 1);

  const prompt = store.promptText(memory, { reminder: true });
  assert.match(prompt, /MEMORIES\/MEMORY_prompt-memory\.md/);
  assert.match(prompt, /This session was compacted/);
  assert.match(prompt, /Read `MEMORIES\/MEMORY_prompt-memory\.md` in full with the read tool/);
  assert.doesNotMatch(prompt, /D01/);
  assert.doesNotMatch(prompt, /_Not recorded yet\._/);
  assert.doesNotMatch(prompt, /Open problems/);

  const file = store.memoryFilePath(memory);
  fs.writeFileSync(file, '# MEMORY_x\n\n## 1️⃣ CURRENT STATE\n\nPlugin installed and tested.\n\n## 2️⃣ DECISION BOARD\n', 'utf8');
  assert.doesNotMatch(store.promptText(memory, { reminder: false }), /Plugin installed and tested/);
  assert.match(store.stateText(memory), /Plugin installed and tested/);
});

test('listMemoryNames merges database rows and md files', () => {
  const { store } = makeStore();
  store.createMemory('in-database');
  fs.writeFileSync(path.join(store.memoriesDir, 'MEMORY_only-file.md'), '# MEMORY_only-file\n', 'utf8');
  assert.deepEqual(store.listMemoryNames().sort(), ['in-database', 'only-file']);
  assert.equal(store.memoryFileExists('only-file'), true);
  assert.equal(store.memoryExists('only-file'), false);
});

test('rename moves archive rows and binding, delete keeps the md file', () => {
  const { store } = makeStore();
  store.createMemory('rename-me');
  store.bind('s1', 'rename-me');
  store.archiveEvent('s1', userMessage(1, 'Rename me'), OPTIONS);
  const memory = store.memoryForSession('s1');

  assert.match(store.renameMemory(memory, 'renamed-memory'), /Renamed/);
  assert.equal(store.memoryForSession('s1'), 'renamed-memory');
  assert.ok(fs.existsSync(store.memoryFilePath('renamed-memory')));
  assert.match(store.search('Rename'), /renamed-memory/);

  store.deleteMemory('renamed-memory');
  assert.equal(store.memoryForSession('s1'), null);
  assert.ok(fs.existsSync(store.memoryFilePath('renamed-memory')));
});

test('attach command binds a session to an existing memory', () => {
  const { store } = makeStore();
  store.createMemory('first-memory');
  store.createMemory('second-memory');
  store.bind('s1', 'first-memory');

  const result = runMemoryCommand(store, 'first-memory', 's1', { command: 'attach', text: 'second-memory' }, ['s1']);
  assert.match(result, /bound to `second-memory`/);
  assert.equal(store.memoryForSession('s1'), 'second-memory');

  const missing = runMemoryCommand(store, 'second-memory', 's1', { command: 'attach', text: 'nope' }, ['s1']);
  assert.match(missing, /not found/);
});

test('attach reports a takeover even without custom hooks', () => {
  const { store } = makeStore();
  store.createMemory('taken-memory');
  store.bind('s1', 'taken-memory');

  const result = runMemoryCommand(store, null, 's2', { command: 'attach', text: 'taken-memory' }, ['s1', 's2']);

  assert.match(result, /Detached from 1 other session\(s\)/);
  assert.equal(store.memoryForSession('s1'), null);
  assert.equal(store.memoryForSession('s2'), 'taken-memory');
});

test('subagents cannot manage memory bindings', () => {
  const { store } = makeStore();
  store.createMemory('parent-memory');
  store.bind('parent', 'parent-memory');

  const attach = runMemoryCommand(store, null, 'child', { command: 'attach', text: 'parent-memory' }, ['parent', 'child'], {
    allowManage: false,
  });
  assert.match(attach, /Subagents cannot manage/);
  assert.equal(store.memoryForSession('parent'), 'parent-memory');

  const detach = runMemoryCommand(store, 'parent-memory', 'child', { command: 'detach' }, ['parent', 'child'], {
    allowManage: false,
  });
  assert.match(detach, /Subagents cannot manage/);
});

test('cleanup removes bindings of dead sessions', () => {
  const { store } = makeStore();
  store.createMemory('shared');
  store.createMemory('other');
  store.bind('live', 'shared');
  store.bind('dead', 'other');

  assert.match(store.cleanup(['live']), /removed 1/);
  assert.equal(store.memoryForSession('live'), 'shared');
  assert.equal(store.memoryForSession('dead'), null);
});

test('cleanup keeps bindings of sessions that have an archive', () => {
  const { store } = makeStore();
  store.createMemory('archived-memory');
  store.bind('archived', 'archived-memory');
  store.archiveEvent('archived', userMessage(1, 'Keep me'), OPTIONS);

  assert.match(store.cleanup([]), /kept 1 archived session/);
  assert.equal(store.memoryForSession('archived'), 'archived-memory');
});

test('binding a memory to another session takes it over', () => {
  const { store } = makeStore();
  store.createMemory('one-memory');
  store.bind('s1', 'one-memory');

  const displaced = store.bind('s2', 'one-memory');

  assert.deepEqual(displaced, ['s1']);
  assert.equal(store.memoryForSession('s1'), null);
  assert.equal(store.memoryForSession('s2'), 'one-memory');
});

test('migration collapses duplicate bindings into one per memory', () => {
  const dir = makeLegacyWorkspace(`
    CREATE TABLE session_bindings (
      session_id  TEXT PRIMARY KEY,
      memory_name TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    INSERT INTO session_bindings VALUES ('old', 'shared', 1);
    INSERT INTO session_bindings VALUES ('new', 'shared', 2);
    PRAGMA user_version = 1;
  `);

  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);

  assert.equal(store.memoryForSession('old'), null);
  assert.equal(store.memoryForSession('new'), 'shared');
  assert.throws(
    () => store.db.prepare("INSERT INTO session_bindings VALUES ('third', 'shared', 3)").run(),
    /UNIQUE/,
  );
});

test('migration keeps the session with the latest archived activity', () => {
  const dir = makeLegacyWorkspace(`
    CREATE TABLE session_bindings (
      session_id  TEXT PRIMARY KEY,
      memory_name TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      memory_name TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    INSERT INTO session_bindings VALUES ('working', 'shared', 1);
    INSERT INTO session_bindings VALUES ('idle', 'shared', 100);
    INSERT INTO messages (session_id, memory_name, seq, role, text, created_at)
      VALUES ('working', 'shared', 1, 'user', 'working', 200);
    INSERT INTO messages (session_id, memory_name, seq, role, text, created_at)
      VALUES ('idle', 'shared', 1, 'user', 'idle', 50);
    PRAGMA user_version = 1;
  `);

  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);

  assert.equal(store.memoryForSession('working'), 'shared');
  assert.equal(store.memoryForSession('idle'), null);
});

test('a database claiming v2 without the unique index is repaired on open', () => {
  const dir = makeLegacyWorkspace(`
    CREATE TABLE session_bindings (
      session_id  TEXT PRIMARY KEY,
      memory_name TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    INSERT INTO session_bindings VALUES ('old', 'shared', 1);
    INSERT INTO session_bindings VALUES ('new', 'shared', 2);
    PRAGMA user_version = 2;
  `);

  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);

  assert.equal(store.memoryForSession('old'), null);
  assert.equal(store.memoryForSession('new'), 'shared');
  assert.throws(
    () => store.db.prepare("INSERT INTO session_bindings VALUES ('third', 'shared', 3)").run(),
    /UNIQUE/,
  );
});

test('a non-unique index with the expected name is replaced', () => {
  const dir = makeLegacyWorkspace(`
    CREATE TABLE session_bindings (
      session_id  TEXT PRIMARY KEY,
      memory_name TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX idx_bindings_memory_unique ON session_bindings(memory_name);
    INSERT INTO session_bindings VALUES ('old', 'shared', 1);
    INSERT INTO session_bindings VALUES ('new', 'shared', 2);
    PRAGMA user_version = 2;
  `);

  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);

  assert.equal(store.memoryForSession('old'), null);
  assert.equal(store.memoryForSession('new'), 'shared');
  assert.throws(
    () => store.db.prepare("INSERT INTO session_bindings VALUES ('third', 'shared', 3)").run(),
    /UNIQUE/,
  );
});

test('migration rebuilds messages with per-memory uniqueness and keeps FTS', () => {
  const dir = makeLegacyWorkspace(`
    CREATE TABLE session_bindings (
      session_id  TEXT PRIMARY KEY,
      memory_name TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_bindings_memory_unique ON session_bindings(memory_name);
    CREATE TABLE messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  TEXT NOT NULL,
      memory_name TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      role        TEXT NOT NULL,
      text        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE(session_id, seq)
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='unicode61');
    INSERT INTO messages (session_id, memory_name, seq, role, text, created_at)
      VALUES ('s1', 'm1', 1, 'user', 'hello archive', 1);
    INSERT INTO messages_fts (rowid, text) VALUES (1, 'hello archive');
    PRAGMA user_version = 2;
  `);

  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);

  assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 3);
  assert.match(store.select('SELECT id, text FROM messages'), /\| 1 \| hello archive \|/);
  assert.match(store.search('hello'), /hello/);

  store.db
    .prepare("INSERT INTO messages (session_id, memory_name, seq, role, text, created_at) VALUES ('s1', 'm2', 1, 'user', 'second memory', 2)")
    .run();
  assert.match(store.search('second'), /second/);
  assert.throws(
    () => store.db.prepare("INSERT INTO messages (session_id, memory_name, seq, role, text, created_at) VALUES ('s1', 'm2', 1, 'user', 'duplicate', 3)").run(),
    /UNIQUE/,
  );
});
