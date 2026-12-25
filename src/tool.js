import { sanitizeMemoryName } from './store.js';

const HELP = `memories commands:
  state                          show the current memory file and archive stats
  list                           list memories in this workspace
  add-decision <text>            record a decision (D01, D02, …)
  resolve-decision <id>          mark a decision as superseded
  add-problem <text> [severity]   record a problem (critical | major | minor)
  close-problem <n>              close a problem by number
  rename <new-name>              rename the current memory
  new <name>                     create a memory and bind this session to it
  attach <name>                  bind this session to an existing memory (takes it over)
  switch <name>                  rebind this session to another memory (same as attach)
  detach                         unbind this session (the next message starts a new selection)
  skip                           continue without a memory while [SESSION-SELECT] is pending
  delete <name>                  delete a memory from the database (its .md file is kept)
  search <text>                  search archived messages across memories
  sql <SELECT …>                 run one read-only SQL query against the archive
  cleanup                        remove bindings with no live session and no archive`;

function noMemory(store) {
  const names = store.listMemoryNames();
  const list = names.length ? names.map((name) => `  - \`${name}\``).join('\n') : '  (none yet)';
  return [
    'No memory is attached to this session yet.',
    'Existing memories:',
    list,
    'Attach with `memories attach <name>`, create with `memories new <name>`, or answer the [SESSION-SELECT] prompt.',
  ].join('\n');
}

function displacedCount(result) {
  const list = Array.isArray(result) ? result : result?.displaced;
  return Array.isArray(list) ? list.length : 0;
}

export function runMemoryCommand(store, memoryName, sessionId, args, liveSessionIds, hooks = {}) {
  const command = String(args?.command || 'state').trim().toLowerCase();
  const text = typeof args?.text === 'string' ? args.text.trim() : '';
  const bindMemory = hooks.bindMemory || ((name) => store.bind(sessionId, name));
  const detachMemory = hooks.detachMemory || (() => store.unbind(sessionId));
  const manageDenied = hooks.allowManage === false ? 'Subagents cannot manage memory bindings.' : null;

  switch (command) {
    case 'state':
      return memoryName ? store.stateText(memoryName) : noMemory(store);

    case 'list':
      return store.listMemories();

    case 'add-decision': {
      if (!memoryName) return noMemory(store);
      if (!text) return 'Specify a decision text.';
      const id = store.addDecision(memoryName, text);
      return `Decision ${id} added to \`${memoryName}\` (status ACTIVE). Update MEMORY_${memoryName}.md to match.`;
    }

    case 'resolve-decision': {
      if (!memoryName) return noMemory(store);
      if (!text) return 'Specify a decision id (for example D01).';
      return store.resolveDecision(memoryName, text)
        ? `Decision ${text.toUpperCase()} marked as SUPERSEDED.`
        : `Decision ${text} not found in \`${memoryName}\`.`;
    }

    case 'add-problem': {
      if (!memoryName) return noMemory(store);
      if (!text) return 'Specify a problem description.';
      const id = store.addProblem(memoryName, text, args?.severity);
      return `Problem #${id} added to \`${memoryName}\` (status OPEN). Update MEMORY_${memoryName}.md to match.`;
    }

    case 'close-problem': {
      if (!memoryName) return noMemory(store);
      const id = Number.parseInt(text, 10);
      if (!Number.isFinite(id)) return 'Specify a problem number.';
      return store.closeProblem(memoryName, id)
        ? `Problem #${id} closed.`
        : `Problem #${id} not found in \`${memoryName}\`.`;
    }

    case 'rename': {
      if (manageDenied) return manageDenied;
      if (!memoryName) return noMemory(store);
      if (!text) return 'Specify a new memory name.';
      return store.renameMemory(memoryName, text);
    }

    case 'new': {
      if (manageDenied) return manageDenied;
      const name = store.uniqueMemoryName(text || 'Session');
      store.createMemory(name);
      const result = bindMemory(name);
      const count = displacedCount(result);
      const takeover = count ? ` Detached from ${count} other session(s).` : '';
      return `New memory \`${name}\` created and bound to this session.${takeover}`;
    }

    case 'attach':
    case 'switch': {
      if (manageDenied) return manageDenied;
      if (!text) return 'Specify a memory name.';
      const name = sanitizeMemoryName(text);
      if (!store.memoryExists(name) && !store.memoryFileExists(name)) {
        return `Memory \`${text}\` not found. Use \`memories list\` or \`memories new <name>\`.`;
      }
      if (!store.memoryExists(name)) store.createMemory(name);
      const result = bindMemory(name);
      const count = displacedCount(result);
      const takeover = count ? ` Detached from ${count} other session(s).` : '';
      return `This session is now bound to \`${name}\`.${takeover}`;
    }

    case 'detach':
      if (manageDenied) return manageDenied;
      detachMemory();
      return 'This session is detached. The next message starts a new memory selection.';

    case 'skip':
      return hooks.skipSelection?.() ? 'Memory selection skipped. This session continues without a memory file.' : 'No session selection is pending.';

    case 'delete':
      if (manageDenied) return manageDenied;
      if (!text) return 'Specify a memory name.';
      return store.deleteMemory(text);

    case 'search':
      if (!text) return 'Specify a search query.';
      return store.search(text);

    case 'sql':
      if (!text) return 'Specify one SELECT query.';
      return store.select(text);

    case 'cleanup':
      if (manageDenied) return manageDenied;
      return store.cleanup(liveSessionIds);

    default:
      return `Unknown command: ${command}\n\n${HELP}`;
  }
}
