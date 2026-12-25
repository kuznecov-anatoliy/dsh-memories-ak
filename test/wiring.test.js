import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';

const workspace = fs.mkdtempSync(path.join(process.cwd(), '.tmp-wiring-'));
const disposers = [];

after(() => {
  for (const dispose of disposers.reverse()) {
    try {
      dispose();
    } catch {}
  }
  fs.rmSync(workspace, { recursive: true, force: true });
});

function makeContext(sessions) {
  const listeners = {};
  const tools = [];
  const sections = [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ctx = {
    on(name, listener) {
      listeners[name] = listener;
      return () => {};
    },
    effect(callback) {
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
    },
    sessions: {
      get(id) {
        return byId.get(id);
      },
      list() {
        return [...byId.values()];
      },
    },
    workingDirectory: {
      get() {
        return workspace;
      },
    },
  };
  return { ctx, listeners, tools, sections };
}

function makeSession(id, header = {}) {
  return { id, header, snapshotEvents: () => [] };
}

function event(type, seq, data) {
  return { type, seq, time: Date.now(), data };
}

function userMessage(seq, text) {
  return event('user/message', seq, { role: 'user', content: [{ type: 'text', text }] });
}

test('apply injects MEMORY_RULES, runs SESSION-SELECT, then points to the memory file', async () => {
  const session = makeSession('s1');
  const { ctx, listeners, tools, sections } = makeContext([session]);
  apply(ctx, { memoriesDir: 'MEMORIES', dbFile: 'wiring.db' });

  assert.equal(sections.length, 1);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'memories');

  listeners['session/event'](session, userMessage(1, 'Wire the plugin'));
  const prompt = sections[0].text({ session });
  assert.match(prompt, /GLOBAL_MEMORY_RULES/);
  assert.match(prompt, /^\[SESSION-SELECT\]$/m);
  assert.doesNotMatch(prompt, /MEMORY_wiring-memory/);

  const created = await tools[0].execute({ command: 'new', text: 'wiring-memory' }, { agent: { id: 's1' }, host: { cwd: workspace } });
  assert.match(created, /created and bound/);

  const boundPrompt = sections[0].text({ session });
  assert.match(boundPrompt, /Memory file: `MEMORIES\/MEMORY_wiring-memory\.md`/);
  assert.doesNotMatch(boundPrompt, /^\[SESSION-SELECT\]$/m);

  const result = await tools[0].execute({ command: 'add-decision', text: 'Ship the wiring' }, { agent: { id: 's1' }, host: { cwd: workspace } });
  assert.match(result, /Decision D01 added/);

  const state = await tools[0].execute({ command: 'state' }, { agent: { id: 's1' }, host: { cwd: workspace } });
  assert.match(state, /Decisions: 1 active/);
});

test('the section is hidden for subagent sessions', () => {
  const root = makeSession('root');
  const child = makeSession('child', { parentSession: 'root' });
  const { ctx, sections } = makeContext([root, child]);
  apply(ctx, { memoriesDir: 'MEMORIES-2', dbFile: 'wiring.db' });

  assert.equal(sections[0].text({ session: child }), '');
});

test('subagents cannot bind or detach memories through the tool', async () => {
  const root = makeSession('root');
  const child = makeSession('child', { parentSession: 'root' });
  const { ctx, tools } = makeContext([root, child]);
  apply(ctx, { memoriesDir: 'MEMORIES-4', dbFile: 'wiring.db' });

  const created = await tools[0].execute({ command: 'new', text: 'root-memory' }, { agent: { id: 'root' }, host: { cwd: workspace } });
  assert.match(created, /created and bound/);

  const attach = await tools[0].execute({ command: 'attach', text: 'root-memory' }, { agent: { id: 'child' }, host: { cwd: workspace } });
  assert.match(attach, /Subagents cannot manage/);

  const detach = await tools[0].execute({ command: 'detach' }, { agent: { id: 'child' }, host: { cwd: workspace } });
  assert.match(detach, /Subagents cannot manage/);
});

test('compaction keeps the rules and produces a sticky reminder', async () => {
  const session = makeSession('s1');
  const { ctx, listeners, tools, sections } = makeContext([session]);
  apply(ctx, { memoriesDir: 'MEMORIES-3', dbFile: 'wiring.db' });
  await tools[0].execute({ command: 'new', text: 'compact-memory' }, { agent: { id: 's1' }, host: { cwd: workspace } });
  const reminder = /This session was compacted\. Read `MEMORIES\/MEMORY_compact-memory\.md` in full with the read tool/;

  listeners['session/event'](session, event('compaction/start', 2, {}));
  assert.match(sections[0].text({ session }), /GLOBAL_MEMORY_RULES/);
  assert.doesNotMatch(sections[0].text({ session }), reminder);

  listeners['session/event'](session, event('compaction/end', 3, {}));
  assert.match(sections[0].text({ session }), reminder);
  assert.match(sections[0].text({ session }), reminder);
});
