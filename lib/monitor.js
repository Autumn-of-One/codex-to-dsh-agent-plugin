import { interactions } from './interactions.js';
import { waitSeconds } from './timeout.js';
import { readFileSync } from 'node:fs';
import { writeDiscoveryAtomic } from './discovery.js';

function visible(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '';
}

export function outcomes(events, watch) {
  const { sessionId, requestId, baselineSeq } = watch;
  const results = [];
  let matched = !requestId;
  let messages = [];
  for (const event of events) {
    const { type, seq, data } = event;
    if (seq <= baselineSeq) continue;
    if (type === 'turn/start') {
      matched = !requestId;
      messages = [];
    }
    if (type === 'user/message' && requestId && (data?.source?.rpcId === requestId || (watch.legacy && !data?.source))) {
      matched = true;
      messages = [];
    }
    if (!matched) continue;
    if (type === 'assistant/message') {
      const text = visible(data?.message?.content);
      if (text) messages.push({ seq, text, time: event.time ?? null });
    }
    if (type !== 'turn/end') continue;
    const kind = data?.reason?.kind;
    const ok = kind === 'completed' && messages.length > 0;
    results.push({ sessionId, requestId, baselineSeq, lastSeq: seq, eventId: sessionId + '/' + seq,
      ok, status: ok ? 'completed' : 'failed', reason: kind, messages,
      error: ok ? undefined : data?.reason?.error?.message || (kind === 'completed' ? 'No visible reply' : kind || 'Unknown turn outcome') });
    if (requestId) break;
    messages = [];
  }
  return results;
}

export function monitor(ctx, file, read) {
  let state = { watches: [], events: [] };
  try { state = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const listeners = new Set();
  const errors = new Map();
  const busy = new Set();
  const dirty = new Set();
  let closed = false;
  function save(watches, events = state.events) {
    if (closed) throw new Error('Monitor closed');
    writeDiscoveryAtomic(file, { watches, events });
    state = { watches, events };
    for (const notify of listeners) notify();
  }
  async function refresh(id) {
    if (closed || !state.watches.some(w => w.sessionId === id)) return;
    if (busy.has(id)) { dirty.add(id); return; }
    busy.add(id);
    const snapshot = state.watches.filter(w => w.sessionId === id);
    try {
      const events = await read(id);
      if (closed) return;
      errors.delete(id);
      let watches = state.watches;
      const pending = new Map(state.events.map(e => [e.eventId, e]));
      for (const w of snapshot) {
        if (!watches.includes(w)) continue;
        const found = outcomes(events, w);
        if (!found.length) continue;
        watches = watches.filter(item => item !== w);
        if (!w.requestId) watches.push({ ...w, baselineSeq: found.at(-1).lastSeq });
        for (const e of found) {
          const previous = pending.get(e.eventId);
          const requestIds = [...new Set([...(previous?.requestIds || []), ...(e.requestId ? [e.requestId] : [])])];
          pending.set(e.eventId, { ...(previous?.requestId ? previous : e), requestIds });
        }
      }
      if (watches !== state.watches) save(watches, [...pending.values()]);
    } catch (error) { errors.set(id, error.message); }
    finally {
      busy.delete(id);
      if (dirty.delete(id)) void refresh(id);
    }
  }
  const recover = () => {
    for (const id of new Set(state.watches.map(w => w.sessionId))) void refresh(id);
  };
  const off = ctx.on?.('session/event', (session, event) => {
    if (event.type === 'turn/end') setImmediate(() => void refresh(session.id));
  }, { global: true });
  recover();
  const inputs = interactions(ctx, read, () => state.watches, () => {
    for (const notify of listeners) notify();
  });
  function get({ sessionId, requestId }) {
    return [...inputs.events(), ...state.events].filter(e => (!sessionId || e.sessionId === sessionId) && (!requestId || e.requestIds.includes(requestId)));
  }
  function wait(args, signal) {
    return new Promise(resolve => {
      function finish(value) {
        clearTimeout(timeout);
        listeners.delete(check);
        signal?.removeEventListener('abort', cancel);
        resolve(value);
      }
      function cancel() { finish({ ok: false, status: 'disconnected' }); }
      function check() {
        const event = get(args)[0];
        if (closed || signal?.aborted) return cancel();
        if (event) finish({ ...event, requestId: args.requestId || event.requestId });
      }
      const timeout = setTimeout(() => finish({ ok: true, status: 'timeout', sessionId: args.sessionId,
        requestId: args.requestId, errors: Object.fromEntries(errors) }), waitSeconds(args.timeoutSec) * 1000);
      listeners.add(check);
      signal?.addEventListener('abort', cancel, { once: true });
      check();
    });
  }
  return {
    enableInteractions: inputs.enable,
    add(w) { save([...state.watches, w]); }, refresh, wait,
    async handle(path, args, signal) {
      const { sessionId, eventId, requestId } = args;
      if (path === '/events/respond') return inputs.respond(args);
      if (path === '/events/wait') return wait(args, signal);
      if (path === '/events/get') return { ok: true, events: get(args) };
      if (path === '/events/ack') {
        if (inputs.events().some(e => e.eventId === eventId)) throw new Error('Use dsh_respond instead');
        if (!eventId) throw new Error('eventId required');
        save(state.watches, state.events.filter(e => e.eventId !== eventId));
      } else if (path === '/watches/add') {
        if (!sessionId) throw new Error('sessionId required');
        const events = await read(sessionId);
        const baselineSeq = events.findLast(e => e.type === 'turn/end')?.seq ?? -1;
        if (!state.watches.some(w => w.sessionId === sessionId && !w.requestId)) {
          save([...state.watches, { sessionId, baselineSeq }]);
          void refresh(sessionId);
        }
      } else if (path === '/watches/remove') {
        if (!sessionId) throw new Error('sessionId required');
        save(state.watches.filter(w => w.sessionId !== sessionId || w.requestId !== requestId));
        inputs.releaseUnwatched();
      } else if (path !== '/watches/list') throw new Error('Unknown monitor operation');
      return { ok: true, watches: state.watches, errors: Object.fromEntries(errors) };
    },
    close() {
      closed = true;
      inputs.close();
      if (typeof off === 'function') off();
      for (const notify of listeners) notify();
    },
  };
}
