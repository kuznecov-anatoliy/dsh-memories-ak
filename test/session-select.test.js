import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '../src/store.js';
import { SessionSelect } from '../src/session-select.js';

const OPTIONS = {
  memoriesDir: 'MEMORIES',
  dbFile: 'select.db',
  maxTextChars: 20000,
  sessionSelectAttempts: 3,
};

const temporaryDirs = [];
const openStores = [];

function makeStore() {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-select-'));
  temporaryDirs.push(dir);
  const store = new MemoryStore(dir, OPTIONS);
  openStores.push(store);
  return { dir, store };
}

function session(id) {
  return { id, header: {} };
}

function event(type, seq, data) {
  return { type, seq, time: Date.now(), data };
}

function userMessage(seq, text) {
  return event('user/message', seq, { role: 'user', content: [{ type: 'text', text }] });
}

function assistantMessage(seq, text) {
  return event('assistant/message', seq, { message: { role: 'assistant', content: [{ type: 'text', text }] } });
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

test('the first message is buffered and enables [SESSION-SELECT]', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  const s = session('s1');

  const result = select.handleEvent(s, userMessage(1, 'Do the task'), store, OPTIONS);
  assert.equal(result.bound, false);
  assert.equal(store.memoryForSession('s1'), null);
  assert.match(select.promptBlock('s1'), /\[SESSION-SELECT\]/);
  assert.match(store.search('Do the task'), /Nothing found/);
});

test('/attach binds an existing memory and flushes the buffer', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  store.createMemory('existing-memory');

  select.handleEvent(session('s1'), userMessage(1, 'Task one'), store, OPTIONS);
  const result = select.handleCommand('s1', store, '/attach "existing-memory"');

  assert.equal(result.bound, true);
  assert.equal(store.memoryForSession('s1'), 'existing-memory');
  assert.match(store.search('Task one'), /existing-memory/);
  assert.equal(select.promptBlock('s1'), '');
});

test('/attach accepts a memory that only has an md file', () => {
  const { dir, store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  fs.mkdirSync(path.join(dir, 'MEMORIES'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'MEMORIES', 'MEMORY_orphan.md'), '# MEMORY_orphan\n', 'utf8');

  const result = select.handleCommand('s1', store, '/attach "orphan"');
  assert.equal(result.bound, true);
  assert.equal(store.memoryForSession('s1'), 'orphan');
  assert.equal(store.memoryExists('orphan'), true);
});

test('/new does not adopt a memory file without a database row', () => {
  const { dir, store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  fs.mkdirSync(path.join(dir, 'MEMORIES'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'MEMORIES', 'MEMORY_orphan.md'), '# MEMORY_orphan\n', 'utf8');

  const result = select.handleCommand('s1', store, '/new "orphan"');

  assert.equal(result.bound, true);
  assert.equal(store.memoryForSession('s1'), 'orphan-2');
  assert.equal(fs.readFileSync(path.join(dir, 'MEMORIES', 'MEMORY_orphan.md'), 'utf8'), '# MEMORY_orphan\n');
});

test('/new creates a uniquely named memory', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  store.createMemory('fresh');

  const result = select.handleCommand('s1', store, '/new "fresh"');
  assert.equal(result.bound, true);
  assert.equal(store.memoryForSession('s1'), 'fresh-2');
});

test('a displaced session is told why it has to select again', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  store.createMemory('shared-memory');
  store.bind('s1', 'shared-memory');

  select.handleCommand('s2', store, '/attach "shared-memory"');

  assert.equal(store.memoryForSession('s1'), null);
  assert.match(select.promptBlock('s1'), /taken over by another session/);
  assert.match(select.promptBlock('s1'), /shared-memory/);
});

test('selection errors stay in the prompt block', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  select.handleEvent(session('s1'), userMessage(1, 'Do the task'), store, OPTIONS);

  const result = select.handleCommand('s1', store, '/attach "missing-memory"');
  select.note('s1', result.message);

  assert.match(select.promptBlock('s1'), /not found/);
});

test('/attach still works after /skip', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  store.createMemory('after-skip');
  select.handleEvent(session('s1'), userMessage(1, 'Task'), store, OPTIONS);

  select.handleCommand('s1', store, '/skip');
  assert.equal(store.memoryForSession('s1'), null);

  const result = select.handleEvent(session('s1'), userMessage(2, '/attach "after-skip"'), store, OPTIONS);
  assert.equal(result.bound, true);
  assert.equal(store.memoryForSession('s1'), 'after-skip');
});

test('detach keeps buffered messages for the next selection', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  store.createMemory('detach-target');
  select.handleEvent(session('s1'), userMessage(1, 'Buffered text'), store, OPTIONS);

  select.detach('s1');
  const { flushed } = select.bind('s1', store, 'detach-target');

  assert.equal(flushed, 1);
  assert.match(store.search('Buffered text'), /detach-target/);
});

test('three invalid commands force auto-naming', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  select.handleEvent(session('s1'), userMessage(1, 'Task'), store, OPTIONS);

  assert.equal(select.handleCommand('s1', store, '/bogus').bound, false);
  assert.equal(select.handleCommand('s1', store, '/bogus').bound, false);
  const third = select.handleCommand('s1', store, '/bogus');
  assert.equal(third.bound, true);
  assert.match(store.memoryForSession('s1'), /^Session/);
  assert.equal(select.isPending('s1'), false);
});

test('/skip clears the selection without creating a memory', () => {
  const { store } = makeStore();
  const select = new SessionSelect(OPTIONS);
  select.handleEvent(session('s1'), userMessage(1, 'Task'), store, OPTIONS);

  const result = select.handleCommand('s1', store, '/skip');
  assert.equal(result.bound, false);
  assert.equal(select.isPending('s1'), false);
  assert.equal(store.memoryForSession('s1'), null);

  select.handleEvent(session('s1'), userMessage(2, 'After skip'), store, OPTIONS);
  assert.equal(select.isPending('s1'), false);
  assert.equal(select.handleEvent(session('s1'), assistantMessage(3, 'Reply'), store, OPTIONS).archived, false);
});
