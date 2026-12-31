import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitor } from '../lib/monitor.js';

const R1 = 'dsh-agent-codex-status-a';
const R2 = 'dsh-agent-codex-status-b';
const R3 = 'dsh-agent-codex-status-old';
const R4 = 'dsh-agent-codex-status-other';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-status-v4-'));
  const root = realpathSync.native(dir);
  const other = join(dir, 'other-project');
  const metric = (requestId, projectRoot, sessionId) => ({
    requestId, projectRoot, sessionId, model: { provider:'p', model:'m', reasoningEffort:'high' },
    outcome: 'accepted', executionMs: 100, waitMs: 0, elapsedMs: 100, verified: true,
  });
  const record = (requestId, projectRoot, sessionId, schedulerId) => ({
    requestId, projectRoot, sessionId, schedulerId, status: 'completed', writeScope: [],
    metric: metric(requestId, projectRoot, sessionId),
  });
  const event = (requestId, sessionId, projectRoot) => ({
    eventId: sessionId + '/10', requestId, requestIds: [requestId], sessionId, projectRoot, status: 'completed',
  });
  const state = {
    watches: [], direct: [], teams: [],
    delegation: [
      record(R1, root, 's1', 'scheduler-a'),
      record(R2, root, 's2', 'scheduler-a'),
      record(R3, root, 's3', 'scheduler-old'),
      record(R4, other, 's4', 'scheduler-a'),
    ],
    events: [
      event(R1, 's1', root), event(R2, 's2', root),
      event(R3, 's3', root), event(R4, 's4', other),
    ],
  };
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify(state));
  return { dir, root, other, file };
}

function open(t, f) {
  const m = monitor({ on() { return () => {}; } }, f.file, async () => []);
  t.after(() => { m.close(); rmSync(f.dir, { recursive: true, force: true }); });
  return m;
}

test('status returns a reusable cursor and isolates the project log', async t => {
  const f = fixture();
  const m = open(t, f);
  const base = { root: f.root, schedulerId: 'scheduler-a' };
  const first = await m.handle('/events/status', base);
  assert.equal(first.ok, true);
  assert.ok(Number.isSafeInteger(first.cursor));
  assert.notEqual(first.unchanged, true);
  assert.equal(first.finished, 2);
  assert.equal(first.historicalEvents, 1);
  assert.equal(first.historicalFinished, 1);
  assert.deepEqual(first.events.map(event => event.requestId).sort(), [R1, R2].sort());
  assert.ok(first.events.every(event => event.historical === false));
  assert.ok(!JSON.stringify(first).includes(R3));
  assert.ok(!JSON.stringify(first).includes(R4));
  const second = await m.handle('/events/status', { ...base, since: first.cursor });
  assert.equal(second.unchanged, true);
  assert.deepEqual(second.events, []);
  assert.ok(Number.isSafeInteger(second.cursor));
});

test('status filters by request and gates historical events and detail records', async t => {
  const f = fixture();
  const m = open(t, f);
  const filtered = await m.handle('/events/status', {
    root: f.root, requestIds: [R3], schedulerId: 'scheduler-a', detail: true,
  });
  assert.equal(filtered.finished, 1);
  assert.equal(filtered.historicalEvents, 1);
  assert.deepEqual(filtered.events.map(event => event.requestId), [R3]);
  assert.equal(filtered.events[0].historical, true);
  assert.deepEqual(filtered.records.map(record => record.requestId), [R3]);
  assert.equal(filtered.records[0].historical, true);
  const hidden = await m.handle('/events/status', { root: f.root, schedulerId: 'scheduler-b' });
  assert.equal(hidden.finished, 0);
  assert.deepEqual(hidden.events, []);
  assert.equal(hidden.historicalEvents, 3);
  assert.equal(hidden.historicalFinished, 3);
  const history = await m.handle('/events/status', {
    root: f.root, schedulerId: 'scheduler-b', includeHistory: true, detail: true,
  });
  assert.equal(history.finished, 3);
  assert.equal(history.historicalEvents, 3);
  assert.deepEqual(history.events.map(event => event.requestId).sort(), [R1, R2, R3].sort());
  assert.ok(history.events.every(event => event.historical === true));
  assert.equal(history.records.length, 3);
  assert.ok(history.records.every(record => record.historical === true));
  assert.ok(!JSON.stringify(history).includes(R4));
});
