import { messageOfEvent, sanitizeMemoryName, textOfMessage } from './store.js';

export const SESSION_SELECT_BLOCK = [
  '[SESSION-SELECT]',
  'This is a system command from the MEMORIES plugin for managing memory sessions.',
  'Do not interpret it as a user message.',
  '',
  'Select or create a session for this tab.',
  '',
  'Use ask_user_question for interactive selection:',
  '  1. Ask for action (Attach / Create / Skip)',
  '  2. If needed — a second question with details (session list or name)',
  '  3. If ask_user_question is unavailable — output options as text',
  '',
  'Detailed protocol — in MEMORY RULES (embedded in system prompt).',
  '[/SESSION-SELECT]',
].join('\n');

const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result']);
const BUFFERED_EVENTS = new Set(['user/message', 'assistant/message']);

function cleanName(raw) {
  return sanitizeMemoryName(String(raw ?? '').trim().replace(/^["']|["']$/g, '').replace(/^MEMORY_/i, ''));
}

/**
 * Port of the opencode-memories SESSION-SELECT state machine.
 * It decides whether a session is bound to a memory, buffers messages while the
 * user is selecting one, and understands /attach, /new, /continue, /cancel, /skip.
 */
export class SessionSelect {
  constructor(options = {}) {
    this.options = options;
    this.states = new Map();
    this.maxAttempts = Number(options.sessionSelectAttempts) || 3;
    this.bufferLimit = Number(options.sessionBufferLimit) || 2000;
  }

  state(sessionId) {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { pending: false, declined: false, attempts: 0, buffer: [], takeoverFrom: null, lastMessage: null };
      this.states.set(sessionId, state);
    }
    return state;
  }

  isPending(sessionId) {
    return this.state(sessionId).pending;
  }

  reset(sessionId) {
    this.states.delete(sessionId);
  }

  ensurePending(sessionId) {
    const state = this.state(sessionId);
    if (!state.pending && !state.declined) state.pending = true;
    return state.pending;
  }

  promptBlock(sessionId) {
    const state = this.state(sessionId);
    if (!state.pending) return '';
    const lines = [SESSION_SELECT_BLOCK];
    if (state.takeoverFrom) {
      lines.push('', `Your memory \`${state.takeoverFrom}\` was taken over by another session. Select a memory again.`);
    }
    if (state.lastMessage) lines.push('', state.lastMessage);
    if (state.attempts > 0) {
      lines.push('', `Invalid selection attempts: ${state.attempts}/${this.maxAttempts}. After ${this.maxAttempts} the session is auto-named.`);
    }
    return lines.join('\n');
  }

  note(sessionId, message) {
    if (!message) return;
    const state = this.state(sessionId);
    if (state.pending) state.lastMessage = message;
  }

  bufferEvent(sessionId, event) {
    if (!BUFFERED_EVENTS.has(event.type)) return;
    const state = this.state(sessionId);
    state.buffer.push(event);
    if (state.buffer.length > this.bufferLimit) state.buffer.splice(0, state.buffer.length - this.bufferLimit);
  }

  /**
   * Archive a message event, or run the session-selection protocol.
   * Returns { archived, bound, message }.
   */
  handleEvent(session, event, store, options = this.options) {
    if (!MESSAGE_EVENTS.has(event.type)) return { archived: false, bound: false };
    const sessionId = session.id;
    const memory = store.memoryForSession(sessionId);
    if (memory) {
      store.archiveEvent(sessionId, event, options);
      this.reset(sessionId);
      return { archived: true, bound: false };
    }

    const state = this.state(sessionId);

    if (event.type === 'user/message') {
      const text = textOfMessage(messageOfEvent(event)).trim();
      const dnd = text.match(/^@MEMORIES[\\/]MEMORY_(.+)\.md$/i);
      if (dnd) return this.handleCommand(sessionId, store, `/attach "${dnd[1]}"`);
      if (text.startsWith('/')) return this.handleCommand(sessionId, store, text);
    }

    if (state.declined) return { archived: false, bound: false };

    this.ensurePending(sessionId);
    this.bufferEvent(sessionId, event);
    return { archived: false, bound: false };
  }

  handleCommand(sessionId, store, rawText) {
    const text = String(rawText ?? '').trim();
    const state = this.state(sessionId);

    const attach = text.match(/^\/attach(?:\s+(.+))?$/i);
    if (attach) {
      const name = cleanName(attach[1]);
      if (!name) return this.invalid(sessionId, store, '❓ Use /attach "name" — the memory name is missing.');
      if (store.memoryExists(name) || store.memoryFileExists(name)) {
        if (!store.memoryExists(name)) store.createMemory(name);
        const { flushed, displaced } = this.bind(sessionId, store, name);
        const takeover = displaced.length ? ` It was detached from ${displaced.length} other session(s).` : '';
        return { archived: false, bound: true, message: `✅ Memory **${name}** attached to this session (${flushed} buffered message(s) archived).${takeover}` };
      }
      return this.invalid(sessionId, store, `❌ Memory **${name}** not found. Use the \`memories\` tool with command \`list\`.`);
    }

    const create = text.match(/^\/new(?:\s+(.+))?$/i);
    if (create) {
      const requested = cleanName(create[1]) || 'Session';
      const name = store.uniqueMemoryName(requested);
      store.createMemory(name);
      const { flushed } = this.bind(sessionId, store, name);
      return { archived: false, bound: true, message: `✅ New memory **${name}** created and attached (${flushed} buffered message(s) archived).` };
    }

    if (/^\/continue$/i.test(text) || /^\/cancel$/i.test(text)) {
      const cancelled = /^\/cancel$/i.test(text);
      const name = this.autoBind(sessionId, store);
      return {
        archived: false,
        bound: true,
        message: cancelled
          ? `❌ Selection cancelled. Auto-naming: memory **${name}**.`
          : `✅ Auto-naming: memory **${name}**.`,
      };
    }

    if (/^\/skip$/i.test(text)) {
      const skipped = this.skip(sessionId);
      return { archived: false, bound: false, message: skipped ? '⏭ Memory selection skipped. This session continues without a memory file.' : 'No session selection is pending.' };
    }

    return this.invalid(sessionId, store, '❓ Use /attach "name", /new "name", /continue (auto-naming), /cancel or /skip.');
  }

  invalid(sessionId, store, message) {
    const state = this.state(sessionId);
    if (!state.pending) return { archived: false, bound: false, message };
    state.attempts += 1;
    if (state.attempts >= this.maxAttempts) {
      const name = this.autoBind(sessionId, store);
      return { archived: false, bound: true, message: `⚠️ Auto-naming after ${this.maxAttempts} invalid attempts: memory **${name}**.` };
    }
    return { archived: false, bound: false, message: `${message} Attempt ${state.attempts}/${this.maxAttempts}.` };
  }

  bind(sessionId, store, name) {
    const displaced = store.bind(sessionId, name);
    const state = this.state(sessionId);
    const buffered = state.buffer;
    state.buffer = [];
    state.pending = false;
    state.declined = false;
    state.attempts = 0;
    state.takeoverFrom = null;
    state.lastMessage = null;
    for (const id of displaced) {
      const other = this.state(id);
      other.pending = true;
      other.declined = false;
      other.attempts = 0;
      other.takeoverFrom = name;
      other.lastMessage = null;
    }
    let archived = 0;
    for (const event of buffered) {
      try {
        if (store.archiveEvent(sessionId, event, this.options)) archived += 1;
      } catch {}
    }
    return { flushed: archived, displaced };
  }

  detach(sessionId) {
    const state = this.state(sessionId);
    state.pending = true;
    state.declined = false;
    state.attempts = 0;
    state.takeoverFrom = null;
    state.lastMessage = null;
    // Keep state.buffer: buffered messages go to the next selected memory.
  }

  autoBind(sessionId, store) {
    const name = store.uniqueMemoryName('Session');
    store.createMemory(name);
    this.bind(sessionId, store, name);
    return name;
  }

  skip(sessionId) {
    const state = this.state(sessionId);
    if (!state.pending) return false;
    state.pending = false;
    state.declined = true;
    state.attempts = 0;
    state.buffer = [];
    state.takeoverFrom = null;
    state.lastMessage = null;
    return true;
  }
}
