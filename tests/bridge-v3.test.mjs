import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { monitor } from '../lib/monitor.js';

test('bridge v3: ordinary stream verifies unheadered turn; wait-any filters, ack keeps detail stats, compaction is not proof', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-bridge-v3-')));
  const file = join(dir, 'events.json');
  const handlers = new Map();
  const ctx = {
    logger:{ warn() {} },
    on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn); handlers.set(name, list);
      return () => handlers.set(name, (handlers.get(name) ?? []).filter(item => item !== fn));
    },
  };
  const expected = { provider:'fixture-provider', model:'fixture-model', reasoningEffort:'medium' };
  const sessionId = 'bridge-v3-main';
  const requestId = 'dsh-agent-codex-' + randomUUID();
  const events = [];
  const streams = new Map([[sessionId, events]]);
  const m = monitor(ctx, file, async id => streams.get(id) ?? []);
  m.enableInteractions();
  t.after(() => { m.close(); rmSync(dir, { recursive:true, force:true }); });
  assert.ok(handlers.get('session/event')?.length);
  assert.ok(handlers.get('llm/stream')?.length);
  const emitSession = (id, event) => { for (const fn of handlers.get('session/event') ?? []) fn({ id }, event); };
  const stream = req => {
    let passed = false;
    for (const fn of handlers.get('llm/stream') ?? []) fn(req, () => { passed = true; });
    return passed;
  };

  const startedAt = Date.now() - 10000;
  m.add({ expected, sessionId, requestId, projectRoot:dir, writeScope:[], baselineSeq:0, startedAt });
  events.push({ type:'user/message', seq:1, time:startedAt + 100, data:{ source:{ rpcId:requestId } } });
  emitSession(sessionId, events[0]);
  assert.equal(stream({ sessionId, ...expected }), true);
  assert.equal(m.snapshot().watches.length, 1, 'ordinary stream keeps the watch until turn/end');
  events.push({ type:'assistant/message', seq:2, time:startedAt + 200, data:{ message:{ content:[{ type:'text', text:'ok' }] } } });
  events.push({ type:'turn/end', seq:3, time:startedAt + 300, data:{ reason:{ kind:'completed' } } });
  await m.refresh(sessionId);

  const waited = await m.handle('/events/wait-any', { requestIds:['dsh-agent-codex-other', requestId], timeoutSec:1 });
  assert.equal(waited.requestId, requestId);
  assert.equal(waited.status, 'completed');
  assert.equal(waited.verified, true);
  assert.equal(waited.evidence, 'llm/stream');
  assert.deepEqual(waited.requestIds, [requestId]);
  const missing = await m.handle('/events/wait-any', { requestIds:['dsh-agent-codex-other'], timeoutSec:1 });
  assert.equal(missing.status, 'timeout');

  const ack = await m.handle('/events/ack', { eventId:waited.eventId, quality:{ outcome:'accepted', reason:'验证通过', attempt:1 } });
  assert.equal(ack.ok, true);
  const status = await m.handle('/events/status', { root:dir, detail:true });
  assert.equal(status.ok, true);
  assert.equal(status.finished, 1);
  assert.equal(status.events.length, 0);
  assert.equal(status.metrics.total, 1);
  assert.equal(status.metrics.reviewed, 1);
  assert.equal(status.metrics.outcomes.accepted, 1);
  assert.equal(status.metrics.firstPass, 1);
  assert.equal(status.metrics.verified, 1);
  assert.equal(status.metrics.dispatchMs.total, 100);
  assert.equal(status.metrics.executionMs.total, 200);
  assert.equal(status.metrics.elapsedMs.total, 300);
  assert.equal(status.metrics.byModel[expected.provider + '/' + expected.model + '@' + expected.reasoningEffort].total, 1);
  assert.equal(status.metrics.byAgent[sessionId].total, 1);
  assert.deepEqual(status.metrics.reworkReasons, {});
  assert.deepEqual(status.metrics.takeoverReasons, {});
  assert.equal(status.records.length, 1);
  assert.equal(status.records[0].outcome, 'accepted');
  assert.equal(status.records[0].reason, '验证通过');
  assert.equal(status.records[0].attempt, 1);
  assert.equal(status.records[0].verified, true);

  const sessionId2 = 'bridge-v3-compaction';
  const requestId2 = 'dsh-agent-codex-' + randomUUID();
  const events2 = [];
  streams.set(sessionId2, events2);
  const startedAt2 = Date.now() - 5000;
  m.add({ expected, sessionId:sessionId2, requestId:requestId2, projectRoot:dir, writeScope:[], baselineSeq:0, startedAt:startedAt2 });
  events2.push({ type:'user/message', seq:1, time:startedAt2 + 100, data:{ source:{ kind:'user', rpcId:requestId2 } } });
  emitSession(sessionId2, events2[0]);
  assert.equal(stream({ sessionId:sessionId2, ...expected, purpose:'compaction' }), true);
  assert.equal(m.snapshot().watches.find(w => w.requestId === requestId2).streamEvidence, undefined);
  events2.push({ type:'assistant/message', seq:2, time:startedAt2 + 200, data:{ message:{ content:[{ type:'text', text:'compaction only' }] } } });
  events2.push({ type:'turn/end', seq:3, time:startedAt2 + 300, data:{ reason:{ kind:'completed' } } });
  await m.refresh(sessionId2);
  const unverified = m.snapshot().events.find(e => e.requestIds.includes(requestId2));
  assert.ok(unverified);
  assert.equal(unverified.status, 'unverified');
  assert.equal(unverified.verified, false);
  assert.equal(unverified.evidence, undefined);
  const status2 = await m.handle('/events/status', { root:dir, detail:true });
  assert.equal(status2.finished, 2);
  assert.equal(status2.metrics.total, 2);
  assert.equal(status2.metrics.verified, 1);
  assert.equal(status2.metrics.outcomes.accepted, 1);
  assert.equal(status2.metrics.unreviewed, 1);
  assert.equal(status2.records.find(r => r.requestId === requestId2).verified, false);
});
