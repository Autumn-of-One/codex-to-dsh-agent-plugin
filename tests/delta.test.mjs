import test from 'node:test';
import assert from 'node:assert/strict';
import { createDelta } from '../lib/status-delta.js';

const view = (overrides = {}) => ({
  pending: 2,
  finished: 1,
  historicalEvents: 3,
  historicalFinished: 1,
  metrics: { queued: 2, completed: 1 },
  active: [
    { requestId: 'a', status: 'running', detail: 'private a' },
    { requestId: 'b', status: 'queued', detail: 'private b' },
  ],
  events: [
    { eventId: 'e1', status: 'accepted', message: 'event one' },
    { eventId: 'e2', status: 'completed', message: 'event two' },
  ],
  records: [
    { requestId: 'a', status: 'accepted', summary: 'record a' },
    { requestId: 'b', status: 'completed', summary: 'record b' },
  ],
  ...overrides,
});

test('full snapshot, unchanged delta and summary-only snapshots', () => {
  const delta = createDelta();
  const input = view();
  const first = delta('project-a', input);
  assert.equal(first.ok, true);
  assert.ok(Number.isSafeInteger(first.cursor) && first.cursor > 0);
  assert.deepEqual(first.active, input.active);
  assert.deepEqual(first.events, input.events);
  assert.deepEqual(first.records, input.records);
  assert.deepEqual(first.metrics, input.metrics);
  assert.equal(Object.hasOwn(first, 'reset'), false);
  input.active[0].status = 'mutated';
  input.metrics.queued = 99;
  input.records[0].status = 'mutated';
  const same = delta('project-a', view(), first.cursor);
  assert.equal(same.ok, true);
  assert.equal(same.unchanged, true);
  assert.ok(Number.isSafeInteger(same.cursor) && same.cursor > first.cursor);
  assert.equal(same.pending, 2);
  assert.equal(same.finished, 1);
  assert.deepEqual(same.active, []);
  assert.deepEqual(same.events, []);
  assert.equal(Object.hasOwn(same, 'metrics'), false);
  assert.equal(Object.hasOwn(same, 'records'), false);
  assert.equal(Object.hasOwn(same, 'removed'), false);
  assert.equal(Object.hasOwn(same, 'historicalEvents'), false);
});

test('delta returns only changed rows, removals and changed metrics', () => {
  const delta = createDelta();
  const firstView = view();
  const first = delta('project-a', firstView);
  const nextView = view({
    pending: 1,
    finished: 2,
    historicalEvents: 4,
    historicalFinished: 2,
    metrics: { queued: 1, completed: 2 },
    active: [
      { requestId: 'a', status: 'done', detail: 'private a changed' },
      { requestId: 'c', status: 'running', detail: 'private c' },
    ],
    events: [
      { eventId: 'e1', status: 'accepted', message: 'event one' },
      { eventId: 'e2', status: 'completed', message: 'event two updated' },
      { eventId: 'e3', status: 'completed', message: 'event three' },
    ],
    records: [
      { requestId: 'a', status: 'accepted', summary: 'record a' },
      { requestId: 'c', status: 'running', summary: 'record c' },
    ],
  });
  const changed = delta('project-a', nextView, first.cursor);
  assert.equal(changed.ok, true);
  assert.ok(changed.cursor > first.cursor);
  assert.equal(changed.unchanged, undefined);
  assert.equal(changed.pending, 1);
  assert.equal(changed.finished, 2);
  assert.equal(changed.historicalEvents, 4);
  assert.equal(changed.historicalFinished, 2);
  assert.deepEqual(changed.active, [nextView.active[0], nextView.active[1]]);
  assert.deepEqual(changed.events, [nextView.events[1], nextView.events[2]]);
  assert.deepEqual(changed.records, [nextView.records[1]]);
  assert.deepEqual(changed.removed, { active: ['b'], events: [], records: ['b'] });
  assert.deepEqual(changed.metrics, nextView.metrics);
  const same = delta('project-a', nextView, changed.cursor);
  assert.equal(same.unchanged, true);
  assert.equal(Object.hasOwn(same, 'metrics'), false);
  const metricsOnlyView = { ...nextView, metrics: { queued: 0, completed: 3 } };
  const metricsOnly = delta('project-a', metricsOnlyView, same.cursor);
  assert.equal(metricsOnly.unchanged, undefined);
  assert.deepEqual(metricsOnly.metrics, metricsOnlyView.metrics);
  assert.deepEqual(metricsOnly.active, []);
  assert.deepEqual(metricsOnly.events, []);
  assert.equal(Object.hasOwn(metricsOnly, 'records'), false);
  assert.equal(Object.hasOwn(metricsOnly, 'removed'), false);
  const stable = delta('project-a', metricsOnlyView, metricsOnly.cursor);
  assert.equal(stable.unchanged, true);
  assert.equal(Object.hasOwn(stable, 'metrics'), false);
});

test('invalid, future, cross-scope and restarted cursors never hit a snapshot', () => {
  const delta = createDelta();
  const input = view();
  const first = delta('scope-a', input);
  for (const invalid of ['not-a-cursor', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, first.cursor + 1_000_000]) {
    const result = delta('scope-a', input, invalid);
    assert.equal(result.ok, true);
    assert.equal(result.unchanged, undefined);
    assert.deepEqual(result.active, input.active);
    assert.equal(Object.hasOwn(result, 'reset'), false);
  }
  const cross = delta('scope-b', input, first.cursor);
  assert.equal(cross.unchanged, undefined);
  assert.deepEqual(cross.active, input.active);
  assert.equal(Object.hasOwn(cross, 'reset'), false);
  const stillValid = delta('scope-a', input, first.cursor);
  assert.equal(stillValid.unchanged, true);
  const restarted = createDelta();
  const afterRestart = restarted('scope-a', input, first.cursor);
  assert.equal(afterRestart.unchanged, undefined);
  assert.deepEqual(afterRestart.active, input.active);
  assert.equal(Object.hasOwn(afterRestart, 'reset'), false);
});

test('expired cursors return a full view with reset after the 128 snapshot bound', () => {
  const delta = createDelta();
  const input = view();
  const start = delta('bounded', input);
  let cursor = start.cursor;
  for (let index = 0; index < 128; index++) {
    const same = delta('bounded', input, cursor);
    assert.equal(same.unchanged, true);
    cursor = same.cursor;
  }
  const expired = delta('bounded', input, start.cursor);
  assert.equal(expired.ok, true);
  assert.equal(expired.reset, true);
  assert.equal(expired.unchanged, undefined);
  assert.deepEqual(expired.active, input.active);
  assert.deepEqual(expired.events, input.events);
  assert.deepEqual(expired.records, input.records);
  assert.deepEqual(expired.metrics, input.metrics);
  assert.ok(expired.cursor > start.cursor);
});

test('records stay optional and deletions are reported by old id', () => {
  const { records, ...withoutRecords } = view();
  const delta = createDelta();
  const first = delta('optional-records', withoutRecords);
  assert.equal(Object.hasOwn(first, 'records'), false);
  const changedView = { ...withoutRecords, active: [withoutRecords.active[0]] };
  const changed = delta('optional-records', changedView, first.cursor);
  assert.equal(Object.hasOwn(changed, 'records'), false);
  assert.deepEqual(changed.removed, { active: ['b'], events: [], records: [] });
});
