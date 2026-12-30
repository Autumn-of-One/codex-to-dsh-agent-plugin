import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { monitor } from '../lib/monitor.js';
import { scope } from '../lib/coordination.js';

const choice = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-monitor-supervision-'));
  const file = join(dir, 'events.json');
  const logs = new Map();
  const monitors = [];
  t.after(() => {
    for (const m of monitors.reverse()) m.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const handlers = new Map();
    const ctx = { on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {
        const index = list.indexOf(fn);
        if (index >= 0) list.splice(index, 1);
        if (!list.length) handlers.delete(name);
      };
    } };
    const m = monitor(ctx, file, async id => logs.get(id) ?? []);
    monitors.push(m);
    m.enableInteractions();
    return { m, handlers, emit(name, ...args) {
      let result;
      for (const fn of [...(handlers.get(name) ?? [])]) result = fn(...args);
      return result;
    } };
  }
  return { dir, file, logs, open };
}

function addMainWatch(f, live, sessionId) {
  const requestId = 'dsh-agent-codex-' + randomUUID();
  const log = [];
  f.logs.set(sessionId, log);
  const watch = { sessionId, requestId, baselineSeq: 0, expected: { ...choice },
    ...scope(f.dir, { writeScope: ['**'], duty: 'main' }) };
  live.m.add(watch);
  return { watch, log };
}

function pushEvent(log, type, data) {
  const event = { seq: log.length + 1, type, time: Date.now() };
  if (data !== undefined) event.data = data;
  log.push(event);
  return event;
}

function emitEvent(live, sessionId, log, type, data) {
  const event = pushEvent(log, type, data);
  live.emit('session/event', { id: sessionId }, event);
  return event;
}

function startTurn(live, watch, log) {
  emitEvent(live, watch.sessionId, log, 'turn/start');
  emitEvent(live, watch.sessionId, log, 'user/message', { source: { kind: 'user', rpcId: watch.requestId } });
}

async function pendingAlert(m, requestId) { return (await m.handle('/events/get',{requestId})).events.find(e=>e.status==='supervision'); }

function emitCalls(live, watch, log, count) {
  for (let i = 0; i < count; i++) {
    emitEvent(live, watch.sessionId, log, 'tool/call', {
      name: 'grep', arguments: JSON.stringify({ path: 'src', query: 'same' }), callId: 'call-' + log.length + '-' + i,
    });
  }
}

test('turn/end terminal boundary does not emit a supervision alert first', async t => {
  const f = setup(t);
  const live = f.open();
  const { watch, log } = addMainWatch(f, live, 'main-terminal-edge');
  pushEvent(log, 'turn/start');
  pushEvent(log, 'user/message', { source: { kind: 'user', rpcId: watch.requestId } });
  pushEvent(log, 'request/header', { header: { config: { ...choice } } });
  pushEvent(log, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } });
  const end = pushEvent(log, 'turn/end', { reason: { kind: 'completed' } });
  watch.startedAt = Date.now() - 20 * 60 * 1000;

  live.emit('session/event', { id: watch.sessionId }, end);
  const beforeRefresh = await live.m.handle('/events/get', { requestId: watch.requestId });
  assert.equal(beforeRefresh.events.some(event => event.status === 'supervision'), false);
  assert.equal(watch.supervision, undefined);

  await live.m.refresh(watch.sessionId);
  const receipt = (await live.m.handle('/events/get', { requestId: watch.requestId })).events.find(event => event.status === 'completed');
  assert.ok(receipt);
  assert.equal(receipt.eventId, watch.sessionId + '/' + end.seq);
});

test('supervision wakes wait, survives restart, and a corrected signal is handled once', async t => {
  const f = setup(t);
  const first = f.open();
  assert.equal(typeof first.handlers.get('llm/stream')?.[0], 'function');
  const { watch, log } = addMainWatch(f, first, 'main-window');
  const stream = first.handlers.get('llm/stream')[0];
  assert.equal(stream({ sessionId: watch.sessionId, purpose: 'compaction', provider: choice.provider, model: choice.model }, () => 'next'), 'next');
  assert.throws(() => stream({ sessionId: watch.sessionId, provider: choice.provider, model: choice.model }, () => 'next'), /不匹配/);

  startTurn(first, watch, log);
  emitCalls(first, watch, log, 4);
  const waking = first.m.handle('/events/wait', { sessionId: watch.sessionId, requestId: watch.requestId, timeoutSec: 2 });
  emitCalls(first, watch, log, 1);
  const alert = await waking;
  assert.equal(alert.ok, true);
  assert.equal(alert.status, 'supervision');
  assert.equal(alert.sessionId, watch.sessionId);
  assert.equal(alert.requestId, watch.requestId);
  assert.deepEqual(alert.requestIds, [watch.requestId]);
  assert.equal(alert.supervision.signal, 1);
  assert.equal(alert.supervision.level, 'check');

  const viewed = (await first.m.handle('/events/get', { requestId: watch.requestId })).events.find(e => e.status === 'supervision');
  assert.equal(viewed.eventId, alert.eventId);
  const listed = (await first.m.handle('/watches/list', {})).watches.find(item => item.requestId === watch.requestId);
  assert.equal(listed.supervision.signal, 1);

  first.m.close();
  const second = f.open();
  const restored = await pendingAlert(second.m, watch.requestId);
  assert.ok(restored);
  assert.equal(restored.eventId, alert.eventId);
  assert.equal(restored.supervision.signal, 1);

  await assert.rejects(second.m.handle('/events/review', { action: 'correct' }), /eventId required/);
  await assert.rejects(second.m.handle('/events/review', { eventId: alert.eventId, action: 'skip' }), /未知审查动作|Unsupported/);
  const reviewed = await second.m.handle('/events/review', { eventId: alert.eventId, action: 'correct' });
  assert.deepEqual(Object.keys(reviewed).sort(), ['ok', 'requestId', 'supervision']);
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.requestId, watch.requestId);
  assert.equal(reviewed.supervision.signal, 1);
  assert.equal(reviewed.supervision.reviewedSignal, 1);
  assert.equal(reviewed.supervision.corrections, 1);
  assert.equal(reviewed.supervision.level, 'normal');
  assert.equal(await pendingAlert(second.m, watch.requestId), undefined);
  await assert.rejects(second.m.handle('/events/review', { eventId: alert.eventId, action: 'correct' }), /current|已处理|过期/);

  second.m.close();
  const third = f.open();
  assert.equal(await pendingAlert(third.m, watch.requestId), undefined);
  emitCalls(third, watch, log, 5);
  const next = await pendingAlert(third.m, watch.requestId);
  assert.ok(next);
  assert.equal(next.supervision.signal, 2);
  assert.equal(next.supervision.reviewedSignal, 1);
  assert.notEqual(next.eventId, alert.eventId);
  await assert.rejects(third.m.handle('/events/review', { eventId: alert.eventId, action: 'continue' }), /current|已处理|过期/);
});

for (const action of ['progress', 'continue']) {
  test('/events/review accepts ' + action + ' and consumes only the current signal', async t => {
    const f = setup(t);
    const live = f.open();
    const { watch, log } = addMainWatch(f, live, 'main-' + action);
    startTurn(live, watch, log);
    emitCalls(live, watch, log, 5);
    const alert = await pendingAlert(live.m, watch.requestId);
    assert.ok(alert);

    const reviewed = await live.m.handle('/events/review', { eventId: alert.eventId, action });
    assert.deepEqual(Object.keys(reviewed).sort(), ['ok', 'requestId', 'supervision']);
    assert.equal(reviewed.ok, true);
    assert.equal(reviewed.requestId, watch.requestId);
    assert.equal(reviewed.supervision.signal, 1);
    assert.equal(reviewed.supervision.reviewedSignal, 1);
    assert.equal(reviewed.supervision.corrections, 0);
    assert.equal(await pendingAlert(live.m, watch.requestId), undefined);
    await assert.rejects(live.m.handle('/events/review', { eventId: alert.eventId, action }), /current|已处理|过期/);

    emitCalls(live, watch, log, 5);
    const next = await pendingAlert(live.m, watch.requestId);
    assert.ok(next);
    assert.equal(next.supervision.signal, 2);
    assert.notEqual(next.eventId, alert.eventId);
  });
}

test('terminal receipt removes supervision, can be acknowledged, and team persists the model', async t => {
  const f = setup(t);
  const live = f.open();
  const { watch, log } = addMainWatch(f, live, 'main-team');
  live.m.acceptedMain(watch);
  let saved = JSON.parse(readFileSync(f.file, 'utf8'));
  let team = saved.teams[0];
  assert.deepEqual(team.model, { provider: choice.provider, model: choice.model });
  assert.equal(team.history.find(item => item.requestId === watch.requestId).status, 'accepted');

  startTurn(live, watch, log);
  emitCalls(live, watch, log, 5);
  assert.ok(await pendingAlert(live.m, watch.requestId));

  emitEvent(live, watch.sessionId, log, 'request/header', { header: { config: { ...choice } } });
  emitEvent(live, watch.sessionId, log, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } });
  const end = emitEvent(live, watch.sessionId, log, 'turn/end', { reason: { kind: 'completed' } });
  await live.m.refresh(watch.sessionId);

  const afterTerminal = await live.m.handle('/events/get', { requestId: watch.requestId });
  assert.equal(afterTerminal.events.some(event => event.status === 'supervision'), false);
  const receipt = afterTerminal.events.find(event => event.status === 'completed');
  assert.ok(receipt);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.eventId, watch.sessionId + '/' + end.seq);
  assert.equal((await live.m.handle('/watches/list', {})).watches.some(item => item.requestId === watch.requestId), false);

  saved = JSON.parse(readFileSync(f.file, 'utf8'));
  team = saved.teams[0];
  assert.deepEqual(team.model, { provider: choice.provider, model: choice.model });
  assert.equal(team.history.find(item => item.requestId === watch.requestId).status, 'completed');

  assert.equal((await live.m.handle('/events/ack', { eventId: receipt.eventId })).ok, true);
  assert.deepEqual((await live.m.handle('/events/get', { requestId: watch.requestId })).events, []);

  const archive = await live.m.takeover(watch.projectRoot, [watch.sessionId], [
    { sessionId: watch.sessionId, role: 'main', status: 'idle', model: { ...choice } },
  ], []);
  assert.deepEqual(archive.model, { provider: choice.provider, model: choice.model });
  assert.ok(archive.members.some(member => member.sessionId === watch.sessionId && member.role === 'main'));
  assert.ok(archive.history.some(item => item.requestId === watch.requestId && item.status === 'completed'));
  saved = JSON.parse(readFileSync(f.file, 'utf8'));
  assert.deepEqual(saved.teams[0].model, { provider: choice.provider, model: choice.model });
  assert.equal(saved.teams[0].takenOverAt, archive.takenOverAt);
});
