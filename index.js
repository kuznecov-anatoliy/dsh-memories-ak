import path from 'node:path';
import { MemoryStore } from './src/store.js';
import { runMemoryCommand } from './src/tool.js';
import { MEMORY_RULES } from './src/memory-rules.js';
import { SessionSelect } from './src/session-select.js';

export const inject = ['tools', 'systemPrompt', 'sessions', 'workingDirectory'];

const DEFAULTS = Object.freeze({
  memoriesDir: 'MEMORIES',
  dbFile: 'dsh-memories.db',
  maxTextChars: 20000,
  stateMessageLimit: 8,
  stateTextChars: 400,
  sectionOrder: 100,
  sessionSelectAttempts: 3,
  sessionBufferLimit: 2000,
  injectMemoryRules: true,
});

const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result']);

function report(error) {
  console.error('[dsh-memories]', error);
}

export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const stores = new Map();
  const compacted = new Set();
  const sessionSelect = new SessionSelect(options);

  function workspaceOf(session) {
    try {
      const directory = ctx.workingDirectory.get(session);
      if (directory) return path.resolve(directory);
    } catch {}
    const cwd = session?.header?.cwd;
    return path.resolve(cwd || process.cwd());
  }

  function storeOf(directory) {
    const key = path.resolve(directory);
    let store = stores.get(key);
    if (!store) {
      store = new MemoryStore(key, options);
      stores.set(key, store);
    }
    return store;
  }

  function isSubagent(session) {
    return Boolean(session?.header?.parentSession);
  }

  function bindMemory(sessionId, store, name, session) {
    const flushed = sessionSelect.bind(sessionId, store, name);
    if (session) store.backfill(session, options);
    return flushed;
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event) return;
      if (event.type === 'compaction/end') {
        if (!isSubagent(session)) compacted.add(session.id);
        return;
      }
      if (!MESSAGE_EVENTS.has(event.type)) return;

      const store = storeOf(workspaceOf(session));
      if (isSubagent(session)) {
        if (store.memoryForSession(session.id)) {
          store.archiveEvent(session.id, event, options);
          store.backfill(session, options);
        }
        return;
      }

      const hadMemory = Boolean(store.memoryForSession(session.id));
      const result = sessionSelect.handleEvent(session, event, store, options);
      if (hadMemory || result.bound) store.backfill(session, options);
      sessionSelect.note(session.id, result.message);
    } catch (error) {
      report(error);
    }
  });

  ctx.effect(() => {
    const disposeTool = ctx.tools.register(createTool());
    const disposeSection = ctx.systemPrompt.section(createSection());
    return () => {
      disposeTool();
      disposeSection();
    };
  });

  ctx.effect(() => () => {
    for (const store of stores.values()) {
      try {
        store.close();
      } catch {}
    }
    stores.clear();
    sessionSelect.states.clear();
  });

  function createSection() {
    return {
      name: 'dsh-memories',
      order: options.sectionOrder,
      text: (context) => {
        try {
          const session = context?.session;
          if (!session || isSubagent(session)) return '';

          const store = storeOf(workspaceOf(session));
          const memory = store.memoryForSession(session.id);
          const parts = [];
          if (options.injectMemoryRules) parts.push(MEMORY_RULES);

          if (!memory) {
            sessionSelect.ensurePending(session.id);
            const block = sessionSelect.promptBlock(session.id);
            if (block) parts.push(block);
            return parts.join('\n\n');
          }

          const reminder = compacted.has(session.id);
          parts.push(store.promptText(memory, { reminder }));
          return parts.join('\n\n');
        } catch (error) {
          report(error);
          return '';
        }
      },
    };
  }

  function createTool() {
    return {
      name: 'memories',
      description: `Persistent session memory: state, decision board, problems, recall and read-only SQL over an archive of past messages.
Use it to remember decisions and problems, to inspect the memory file, or to search earlier context after a compaction.`,
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description:
              'state | list | add-decision | resolve-decision | add-problem | close-problem | rename | new | attach | switch | detach | skip | delete | search | sql | cleanup',
          },
          text: {
            type: 'string',
            description: 'Payload: decision or problem text, id, name, search query, or SQL query.',
          },
          severity: {
            type: 'string',
            enum: ['critical', 'major', 'minor'],
            description: 'Problem severity for add-problem. Defaults to major.',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render(_args, value) {
          return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
        },
      },
      execute: async (args, exec) => {
        try {
          const sessionId = exec?.agent?.id;
          if (!sessionId) return 'memories: no active session.';
          const session = ctx.sessions.get(sessionId);
          const directory = session ? workspaceOf(session) : path.resolve(exec?.host?.cwd || process.cwd());
          const store = storeOf(directory);
          const memory = store.memoryForSession(sessionId);
          const liveSessionIds = ctx.sessions.list().map((item) => String(item.id));
          const hooks = {
            allowManage: !isSubagent(session),
            bindMemory: (name) => bindMemory(sessionId, store, name, session),
            detachMemory: () => {
              store.unbind(sessionId);
              sessionSelect.detach(sessionId);
            },
            skipSelection: () => sessionSelect.skip(sessionId),
          };
          return runMemoryCommand(store, memory, sessionId, args || {}, liveSessionIds, hooks);
        } catch (error) {
          report(error);
          return `memories error: ${error?.message || String(error)}`;
        }
      },
    };
  }
}
