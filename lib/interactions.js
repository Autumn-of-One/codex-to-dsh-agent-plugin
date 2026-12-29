import { randomUUID } from 'node:crypto';

// A new native child receives a DSH agent-message, not a user RPC.
export function matchesInput(event, watch) {
  if (event.type !== 'user/message') return false;
  const { source, id } = event.data || {};
  if (watch.initialChild) return !!watch.messageId && id === watch.messageId &&
    source?.kind === 'agent-message' && source.senderSessionId === watch.parentId;
  return source?.rpcId === watch.requestId || (watch.legacy && !source);
}

function answerBatch(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw new Error('Answer every question once');
  return { answers: questions.map(q => {
    const { selected, custom } = answers.find(a => a?.id === q.id) || {};
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length ||
        (!q.multiSelect && selected.length > 1) ||
        selected.some(label => !q.options?.some(o => o.label === label)) ||
        (custom !== undefined && (typeof custom !== 'string' || !custom.trim())) ||
        (!selected.length && !custom)) throw new Error('Invalid answer for ' + q.id);
    return { id: q.id, selected, ...(custom ? { custom } : {}) };
  }) };
}

// Live waterfall continuations belong to this process and cannot be replayed after restart.
export function interactions(ctx, read, watches, notify) {
  const pending = new Map();
  const disposers = [];
  let closed = false;
  const active = item => item.owners.some(w => watches().includes(w));

  async function receive(req, next, approval) {
    const sessionId = req.agent?.session?.id;
    const candidates = watches().filter(w => sessionId && w.sessionId === sessionId);
    if (!candidates.length || closed) return next();
    let history;
    try { history = await read(sessionId); }
    catch (error) {
      ctx.logger?.warn?.('Interaction returned to desktop: ' + error.message);
      return next();
    }
    const start = history.findLastIndex(e => e.type === 'turn/start' || e.type === 'turn/end');
    const turn = history.slice(start);
    const owners = candidates.filter(w => watches().includes(w) && (!w.requestId ||
      (turn[0]?.type === 'turn/start' && turn.some(e => e.seq > w.baselineSeq &&
        matchesInput(e, w)))));
    if (!owners.length || closed || req.signal?.aborted) return next();
    const requestIds = owners.map(w => w.requestId).filter(Boolean);
    const eventId = randomUUID();
    const event = { ok: true, sessionId, eventId, requestIds, requestId: requestIds[0],
      status: approval ? 'waiting_approval' : 'waiting_input',
      ...(approval ? { toolName: req.toolName, reason: req.reason, callId: req.callId } : { questions: req.questions }) };
    return new Promise((resolve, reject) => {
      function finish(value) {
        if (!pending.delete(eventId)) return;
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', abort);
        if (value === 'desktop') Promise.resolve().then(next).then(resolve, reject);
        else resolve(value);
      }
      const abort = () => {
        if (approval) finish('cancelled');
        else {
          reject(req.signal.reason || new Error('Question cancelled'));
          finish();
        }
      };
      // A disconnected coordinator must not indefinitely block the desktop.
      const timer = setTimeout(() => finish('desktop'), 120000);
      pending.set(eventId, { event, owners, finish, approval });
      req.signal?.addEventListener('abort', abort, { once: true });
      notify();
    });
  }

  return {
    enable() {
      for (const name of ['user-questions/request', 'approval/request']) {
        const off = ctx.on?.(name, (req, next) => receive(req, next, name === 'approval/request'),
          { global: true, prepend: true });
        if (typeof off === 'function') disposers.push(off);
      }
    },
    events: () => [...pending.values()].map(item => item.event),
    respond({ sessionId, eventId, answers, decision }) {
      const item = pending.get(eventId);
      if (!item || item.event.sessionId !== sessionId || !active(item)) throw new Error('No matching live request');
      if (decision === 'desktop' && answers === undefined) item.finish('desktop');
      else if (item.approval && answers === undefined && ['allowed-once', 'rejected'].includes(decision)) item.finish(decision);
      else if (!item.approval && decision === undefined) item.finish(answerBatch(item.event.questions, answers));
      else throw new Error('Invalid response type');
      return { ok: true, sessionId, eventId, status: decision === 'desktop' ? 'deferred' : 'responded' };
    },
    releaseUnwatched() {
      for (const item of pending.values()) if (!active(item)) item.finish('desktop');
    },
    close() {
      closed = true;
      for (const off of disposers) off();
      for (const item of pending.values()) item.finish('desktop');
    },
  };
}
