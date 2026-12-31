import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { monitor } from '../lib/monitor.js';
import { scope } from '../lib/coordination.js';

const choice = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' };

test('0.4.0 review correct injects one instruction and refuses repeat or stale events', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-correction-v4-'));
  const file = join(dir, 'events.json');
  const logs = new Map();
  const handlers = new Map();
  const injected = [];
  const agents = new Map();
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn); handlers.set(name, list);
      return () => { const index = list.indexOf(fn); if (index >= 0) list.splice(index, 1); if (!list.length) handlers.delete(name); };
    },
    get(name) { return name === 'agents' ? agents : undefined; },
  };
  const m = monitor(ctx, file, async id => logs.get(id) ?? []);
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  m.enableInteractions();
  const sessionId = 'main-correction';
  const requestId = 'dsh-agent-codex-' + randomUUID();
  const log = [];
  logs.set(sessionId, log);
  agents.set(sessionId, { status: 'running', session: { id: sessionId }, inject(message) { injected.push(message); }, inbox: { remove() {} } });
  const watch = { sessionId, requestId, baselineSeq: 0, expected: { ...choice }, ...scope(dir, { writeScope: ['**'], duty: 'main' }) };
  m.add(watch);
  const emit = (type, data) => {
    const event = { seq: log.length + 1, type, time: Date.now(), ...(data !== undefined && { data }) };
    log.push(event);
    for (const fn of [...(handlers.get('session/event') ?? [])]) fn({ id: sessionId }, event);
    return event;
  };
  emit('turn/start');
  emit('user/message', { source: { kind: 'user', rpcId: requestId } });
  const calls = count => { for (let i = 0; i < count; i += 1) emit('tool/call', { name: 'grep', arguments: JSON.stringify({ path: 'src', query: 'same' }), callId: 'call-' + log.length }); };
  calls(5);
  const alert = (await m.handle('/events/get', { requestId })).events.find(event => event.status === 'supervision');
  assert.ok(alert);
  assert.equal(alert.supervision.signal, 1);
  await assert.rejects(m.handle('/events/ack', { eventId: alert.eventId }), /dsh_review_progress/);
  await assert.rejects(m.handle('/events/ack', { eventId: 'unknown-event' }), /No matching final result/);

  const instruction = '只修改测试，核对证据后再续派。';
  const reviewed = await m.handle('/events/review', { eventId: alert.eventId, action: 'correct', instruction });
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.delivery, 'queued');
  assert.equal(reviewed.requestId, requestId);
  assert.equal(reviewed.supervision.reviewedSignal, 1);
  assert.equal(injected.length, 1);
  assert.ok(injected[0].content[0].text.includes(instruction));

  await assert.rejects(m.handle('/events/review', { eventId: alert.eventId, action: 'correct', instruction: '再注入一次' }), /current|已处理|过期/);
  assert.equal(injected.length, 1);

  // A later signal makes the earlier event stale; reviewing or correcting it again is refused.
  calls(5);
  const next = (await m.handle('/events/get', { requestId })).events.find(event => event.status === 'supervision');
  assert.ok(next);
  assert.equal(next.supervision.signal, 2);
  await assert.rejects(m.handle('/events/review', { eventId: alert.eventId, action: 'correct', instruction: '过期指令' }), /current|已处理|过期/);
  assert.equal(injected.length, 1);
});

test('a queued correction rejects another instruction on a newer signal and preserves both states', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-correction-v4-queued-'));
  const file = join(dir, 'events.json');
  const logs = new Map();
  const handlers = new Map();
  const injected = [];
  const agents = new Map();
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn); handlers.set(name, list);
      return () => { const index = list.indexOf(fn); if (index >= 0) list.splice(index, 1); if (!list.length) handlers.delete(name); };
    },
    get(name) { return name === 'agents' ? agents : undefined; },
  };
  const m = monitor(ctx, file, async id => logs.get(id) ?? []);
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  m.enableInteractions();
  const sessionId = 'main-correction-queued';
  const requestId = 'dsh-agent-codex-' + randomUUID();
  const log = [];
  logs.set(sessionId, log);
  agents.set(sessionId, { status: 'running', session: { id: sessionId }, inject(message) { injected.push(message); }, inbox: { remove() {} } });
  const watch = { sessionId, requestId, baselineSeq: 0, expected: { ...choice }, ...scope(dir, { writeScope: ['**'], duty: 'main' }) };
  m.add(watch);
  const emit = (type, data) => {
    const event = { seq: log.length + 1, type, time: Date.now(), ...(data !== undefined && { data }) };
    log.push(event);
    for (const fn of [...(handlers.get('session/event') ?? [])]) fn({ id: sessionId }, event);
    return event;
  };
  emit('turn/start');
  emit('user/message', { source: { kind: 'user', rpcId: requestId } });
  const calls = count => { for (let i = 0; i < count; i += 1) emit('tool/call', { name: 'grep', arguments: JSON.stringify({ path: 'src', query: 'same' }), callId: 'queued-' + log.length }); };
  calls(5);
  const alert = (await m.handle('/events/get', { requestId })).events.find(event => event.status === 'supervision');
  assert.equal(alert.supervision.signal, 1);
  const first = await m.handle('/events/review', { eventId: alert.eventId, action: 'correct', instruction: '第一次纠偏' });
  assert.equal(first.delivery, 'queued');
  assert.equal(injected.length, 1);
  const original = structuredClone(watch.correction);
  assert.equal(original.delivery, 'queued');

  calls(5);
  const next = (await m.handle('/events/get', { requestId })).events.find(event => event.status === 'supervision');
  assert.ok(next);
  assert.equal(next.supervision.signal, 2);
  assert.equal(watch.correction.delivery, 'queued');
  await assert.rejects(m.handle('/events/review', { eventId: next.eventId, action: 'correct', instruction: '第二次纠偏' }), /already being delivered/);
  assert.equal(injected.length, 1);
  assert.deepEqual(watch.correction, original);

  const still = (await m.handle('/events/get', { requestId })).events.find(event => event.status === 'supervision');
  assert.ok(still);
  assert.equal(still.eventId, next.eventId);
  assert.equal(still.supervision.signal, 2);
  assert.equal(still.supervision.reviewedSignal, 1);
  assert.equal(still.supervision.corrections, 1);
});
