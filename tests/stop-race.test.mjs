import test from 'node:test';
import assert from 'node:assert/strict';
import { stopAgent } from '../lib/direct.js';

const sessionId = 'child';
const requestId = 'dsh-agent-codex-race';
const watch = { sessionId, requestId, baselineSeq: 0 };
const active = [
  { type: 'turn/start', seq: 1 },
  { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId } } },
];
const record = status => ({ sessionId, requestId, status });
const completed = terminalStatus => ({ status: 'already_completed', stopped: false, retrySafe: false, requestId, sessionId, terminalStatus });

function context({ events = active, cancel } = {}) {
  const calls = [];
  const ctx = { get(name) {
    if (name === 'sessionQuery') return { async readSession() { calls.push('read'); if (events instanceof Error) throw events; return { events }; } };
    if (name === 'subagents') return { async interruptByUser() { calls.push('interrupt'); return { ok: true, status: 'interrupted' }; } };
    if (name === 'sessionController') return { async cancel() { calls.push('cancel'); return cancel ? cancel() : { ok: true, status: 'cancelled' }; } };
  } };
  return { ctx, calls };
}

test('a finished request is already_completed without reading or cancelling again', async () => {
  const { ctx, calls } = context();
  const watcher = { pending: () => undefined, finishedRequest: () => record('completed'), refresh: () => assert.fail('refresh not needed') };
  assert.deepEqual(await stopAgent(ctx, watcher, { sessionId, requestId }), completed('completed'));
  assert.deepEqual(calls, []);
});

test('a request finishing during the read never stops the successor turn', async () => {
  let pending = watch;
  let finished;
  let refreshes = 0;
  let stops = 0;
  let discover = true;
  const ctx = { get(name) {
    if (name === 'sessionQuery') return { async readSession() { pending = { sessionId, requestId: 'dsh-agent-codex-next' }; return { events: [{ type: 'turn/end', seq: 3 }] }; } };
    if (name === 'sessionController') return { async cancel() { stops += 1; return { ok: true, status: 'wrong-stop' }; } };
  } };
  const watcher = { pending: () => pending, finishedRequest: () => finished, async refresh() { refreshes += 1; if (discover) finished = record('completed'); } };
  assert.deepEqual(await stopAgent(ctx, watcher, { sessionId, requestId }), completed('completed'));
  assert.equal(refreshes, 1);
  assert.equal(stops, 0);

  // If no matching terminal record exists, the ambiguity is still an error and the newer request is not cancelled.
  discover = false; pending = watch; finished = undefined;
  await assert.rejects(stopAgent(ctx, watcher, { sessionId, requestId }), /无法确认当前回合仍由该请求执行/);
  assert.equal(stops, 0);
});

test('a terminal turn already read but not yet recorded is settled by refresh', async () => {
  let finished;
  let refreshes = 0;
  const watcher = { pending: () => watch, finishedRequest: () => finished, async refresh() { refreshes += 1; finished = record('failed'); } };
  const { ctx, calls } = context({ events: [{ type: 'turn/end', seq: 9 }] });
  assert.deepEqual(await stopAgent(ctx, watcher, { sessionId, requestId }), completed('failed'));
  assert.equal(refreshes, 1);
  assert.deepEqual(calls, ['read']);
});

test('a read error is returned as already_completed only when the same request finished', async () => {
  let readCalled = false;
  const watcher = { pending: () => watch, finishedRequest: () => readCalled ? record('failed') : undefined, refresh: async () => {} };
  const { ctx, calls } = context({ events: new Error('read failed') });
  const get = ctx.get;
  ctx.get = name => {
    const service = get(name);
    if (name !== 'sessionQuery') return service;
    return { ...service, async readSession(...args) { readCalled = true; return service.readSession(...args); } };
  };
  assert.deepEqual(await stopAgent(ctx, watcher, { sessionId, requestId }), completed('failed'));
  assert.deepEqual(calls, ['read']);
});

test('a stop error becomes already_completed for a matching terminal record, otherwise is preserved', async () => {
  let finished;
  let cancelCalls = 0;
  let race = true;
  const { ctx, calls } = context({ cancel: () => { cancelCalls += 1; if (race) { race = false; finished = record('unverified'); throw Error('cancel raced'); } throw Error('cancel lost'); } });
  const watcher = { pending: () => watch, finishedRequest: () => finished, refresh: async () => {} };
  assert.deepEqual(await stopAgent(ctx, watcher, { sessionId, requestId }), completed('unverified'));
  assert.equal(cancelCalls, 1);
  assert.deepEqual(calls, ['read', 'cancel']);
  finished = undefined;
  await assert.rejects(stopAgent(ctx, watcher, { sessionId, requestId }), /cancel lost/);
  assert.equal(cancelCalls, 2);
});

test('old success responses are unchanged and unknown request IDs are still rejected', async () => {
  const ok = { ok: true, status: 'cancelled' };
  const { ctx } = context({ cancel: () => ok });
  const watcher = { pending: () => watch, finishedRequest: () => undefined, refresh: async () => {} };
  assert.equal(await stopAgent(ctx, watcher, { sessionId, requestId }), ok);
  await assert.rejects(stopAgent(ctx, watcher, { sessionId, requestId: 'dsh-agent-codex-unknown' }), /没有匹配/);
  await assert.rejects(stopAgent(ctx, watcher, { sessionId, requestId: 'forged' }), /没有匹配/);
});
