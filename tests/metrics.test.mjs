import test from 'node:test';
import assert from 'node:assert/strict';
import { supervise, review, finishSupervision } from '../lib/supervision.js';
import { finishMetric, applyQuality, summarize } from '../lib/metrics.js';

const MIN = 60000;
const START = 1700000000000;

test('supervision history records signal generation, superseding and automatic progress recovery', () => {
  const w = { startedAt: START };
  let s = supervise(w, null, START);
  assert.deepEqual(s.history, []);
  s = supervise(w, null, START + 5 * MIN);
  assert.equal(s.level, 'check');
  assert.equal(s.history.length, 1);
  assert.deepEqual(s.history[0], { at:START + 5 * MIN, type:'raised', signal:1, level:'check', reason:s.reason, cause:'idle5' });
  const firstReason = s.reason;
  s = supervise(w, null, START + 10 * MIN);
  assert.equal(s.level, 'warning');
  assert.equal(s.signal, 2);
  assert.equal(s.history.length, 3);
  assert.deepEqual(s.history[1], { at:START + 10 * MIN, type:'resolved', signal:1, resolution:'superseded', levelBefore:'check', reason:firstReason, supersededBy:2 });
  assert.deepEqual(s.history[2], { at:START + 10 * MIN, type:'raised', signal:2, level:'warning', reason:s.reason, cause:'idle10' });
  s = supervise(w, { type:'workspace/changes', seq:1, time:START + 11 * MIN }, START + 11 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 2);
  assert.equal(s.reviewedSignal, 2);
  assert.equal(s.history.length, 4);
  assert.deepEqual(s.history[3], { at:START + 11 * MIN, type:'auto-recovery', signal:2, resolution:'auto-recovery', cause:'effective-progress', levelBefore:'warning', level:'normal', reason:s.reason });
  supervise(w, null, START + 11 * MIN + 1000);
  assert.equal(s.history.length, 4, 'normal checks with no open signal do not create history');
});

test('manual review history distinguishes progress, correction and continue, including reschedule', () => {
  const w = { startedAt: START };
  supervise(w, null, START);
  supervise(w, null, START + 5 * MIN);
  let s = review(w, 'correct', START + 6 * MIN);
  assert.equal(s.history.length, 2);
  assert.deepEqual(s.history[1], {
    at:START + 6 * MIN, type:'review', action:'correct', signal:1, reviewedSignal:1,
    resolution:'review-correct', resolved:true, levelBefore:'check', level:'normal', reason:s.reason, corrections:1,
  });
  s = supervise(w, null, START + 11 * MIN);
  assert.equal(s.level, 'reschedule');
  assert.equal(s.signal, 2);
  assert.deepEqual(s.history[2], { at:START + 11 * MIN, type:'raised', signal:2, level:'reschedule', reason:s.reason, cause:'reschedule' });
  s = review(w, 'continue', START + 12 * MIN);
  assert.equal(s.history.length, 4);
  assert.deepEqual(s.history[3], {
    at:START + 12 * MIN, type:'review', action:'continue', signal:2, reviewedSignal:2,
    resolution:'review-continue', resolved:true, levelBefore:'reschedule', level:'normal', reason:s.reason, corrections:1,
  });
  const p = { startedAt: START };
  supervise(p, null, START);
  supervise(p, null, START + 5 * MIN);
  s = review(p, 'progress', START + 6 * MIN);
  assert.equal(s.history.at(-1).resolution, 'review-progress');
  assert.equal(s.history.at(-1).resolved, true);
  assert.equal(s.lastProgressAt, START + 6 * MIN);
  s = review(p, 'progress', START + 7 * MIN);
  assert.equal(s.history.length, 3);
  assert.equal(s.history.at(-1).resolution, 'review-progress');
  assert.equal(s.history.at(-1).resolved, false);
});

test('supervision history stays bounded in chronological order', () => {
  const w = { startedAt: START };
  supervise(w, null, START);
  for (let i = 0; i < 150; i++) review(w, 'continue', START + i);
  const s = w.supervision;
  assert.equal(s.history.length, 100);
  assert.equal(s.history[0].at, START + 50);
  assert.equal(s.history.at(-1).at, START + 149);
  assert.ok(s.history.every(entry => entry.type === 'review' && entry.action === 'continue'));
  assert.equal(typeof s.history[0], 'object');
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s, 'history must remain JSON-safe');
});

test('task end history is appended once and distinguishes unresolved signals from raw turn/end events', () => {
  const w = { startedAt: START, requestId:'req-end', projectRoot:'C:/work/alpha', sessionId:'main' };
  supervise(w, null, START);
  supervise(w, null, START + 5 * MIN);
  const history = w.supervision.history;
  const record = finishMetric(w, { status:'failed', ok:false, reason:'aborted' }, START + 6 * MIN);
  assert.equal(history.length, 2);
  assert.equal(history.at(-1).type, 'task-end');
  assert.equal(history.at(-1).resolution, 'task-end');
  assert.equal(history.at(-1).resolvedSignal, true);
  assert.equal(history.at(-1).status, 'failed');
  assert.equal(history.at(-1).finishReason, 'aborted');
  assert.equal(history.at(-1).signal, 1);
  assert.equal(history.at(-1).corrections, 0);
  assert.equal(w.supervision.reviewedSignal, w.supervision.signal);
  assert.equal(w.supervision._ended, true);
  assert.equal(record.supervision.history.length, 2);
  finishMetric(w, { status:'failed', reason:'aborted' }, START + 7 * MIN);
  assert.equal(history.length, 2, 'finishing twice must not duplicate task-end history');
  const raw = { startedAt: START };
  supervise(raw, null, START);
  finishSupervision(raw, { type:'turn/end', data:{ reason:{ kind:'completed' } } }, START + MIN);
  assert.equal(raw.supervision.history.at(-1).type, 'task-end');
  assert.equal(raw.supervision.history.at(-1).status, 'completed');
  assert.equal(raw.supervision.history.at(-1).finishReason, 'completed');
  assert.equal(raw.supervision.history.at(-1).resolvedSignal, false);
});

test('finishMetric returns one sanitized metric with durations, model, agent and supervision history', () => {
  const expected = { provider:'prov', model:'model-a', reasoningEffort:'high' };
  const w = {
    requestId:'req-m1', projectRoot:'C:/work/alpha', sessionId:'child-1', parentId:'main-1',
    duty:'  复核  ', name:'reviewer', startedAt:START, waitMs:1500, expected,
    task:'TOP-SECRET-TASK-BODY', prompt:'SECRET PROMPT', messages:[{ text:'SECRET REPLY' }], error:'SECRET-ERROR',
  };
  supervise(w, null, START);
  supervise(w, null, START + 5 * MIN);
  const event = {
    status:'completed', ok:true, reason:'completed', expected, actual:{ ...expected },
    messages:[{ text:'SECRET REPLY' }], error:'SECRET-ERROR',
  };
  const now = START + 10 * MIN;
  const record = finishMetric(w, event, now);
  assert.equal(record.requestId, 'req-m1');
  assert.equal(record.projectRoot, 'C:/work/alpha');
  assert.equal(record.sessionId, 'child-1');
  assert.equal(record.parentId, 'main-1');
  assert.equal(record.role, 'child');
  assert.equal(record.duty, '复核');
  assert.deepEqual(record.agent, { sessionId:'child-1', role:'child', name:'reviewer', duty:'复核', parentId:'main-1' });
  assert.deepEqual(record.model, expected);
  assert.deepEqual(record.actualModel, expected);
  assert.equal(record.startedAt, START);
  assert.equal(record.finishedAt, now);
  assert.equal(record.elapsedMs, 10 * MIN);
  assert.equal(record.waitMs, 1500);
  assert.equal(record.executionMs, 10 * MIN - 1500);
  assert.equal(record.status, 'completed');
  assert.equal(record.finishReason, 'completed');
  assert.equal(record.ok, true);
  assert.equal(record.supervision.signal, 1);
  assert.equal(record.supervision.level, 'check');
  assert.equal(record.supervision.history.at(-1).type, 'task-end');
  const serialized = JSON.stringify(record);
  for (const secret of ['TOP-SECRET-TASK-BODY', 'SECRET PROMPT', 'SECRET REPLY', 'SECRET-ERROR']) {
    assert.ok(!serialized.includes(secret), 'metrics must not contain task text or raw errors: ' + secret);
  }
  assert.equal(Object.hasOwn(record, 'task'), false);
  assert.equal(Object.hasOwn(record, 'messages'), false);
  assert.equal(Object.hasOwn(record, 'prompt'), false);
});

test('applyQuality validates first and updates the same record in place', () => {
  const w = { requestId:'req-q', projectRoot:'C:/work/alpha', sessionId:'main', startedAt:START };
  const record = finishMetric(w, { status:'completed', ok:true, reason:'completed' }, START + 1000);
  assert.equal(record.outcome, undefined);
  const returned = applyQuality(record, { outcome:'rework', reason:'  测试失败  ', attempt:1 });
  assert.strictEqual(returned, record);
  assert.equal(record.outcome, 'rework');
  assert.equal(record.reason, '测试失败');
  assert.equal(record.attempt, 1);
  const snapshot = JSON.stringify(record);
  for (const bad of [
    null, { outcome:'approved' }, { outcome:'accepted', task:'SECRET' },
    { outcome:'accepted', reason:123 }, { outcome:'accepted', reason:'   ' },
    { outcome:'accepted', reason:'x'.repeat(201) }, { outcome:'accepted', reason:'a\nb' },
    { outcome:'accepted', attempt:0 }, { outcome:'accepted', attempt:-1 },
    { outcome:'accepted', attempt:1.5 }, { outcome:'accepted', attempt:'2' },
  ]) {
    assert.throws(() => applyQuality(record, bad));
    assert.equal(JSON.stringify(record), snapshot, 'invalid quality must not partially update the record');
  }
  applyQuality(record, { outcome:'takeover', reason:'  范围扩大，由用户接管  ', attempt:2 });
  assert.equal(record.outcome, 'takeover');
  assert.equal(record.reason, '范围扩大，由用户接管');
  assert.equal(record.attempt, 2);
  applyQuality(record, { outcome:'accepted' });
  assert.equal(record.outcome, 'accepted');
  assert.equal(Object.hasOwn(record, 'reason'), false);
  assert.equal(Object.hasOwn(record, 'attempt'), false);
  assert.equal(summarize([record]).firstPass, 1);
});

test('summarize aggregates first-pass, rework, takeover reasons, models, agents and durations per project', () => {
  const A = 'C:/work/alpha', B = 'C:/work/beta';
  const high = { provider:'p', model:'m1', reasoningEffort:'high' };
  const low = { provider:'p', model:'m2', reasoningEffort:'low' };
  const records = [
    { requestId:'a1', projectRoot:A, sessionId:'main-a', agent:{ sessionId:'main-a' }, model:high, outcome:'accepted', attempt:1, executionMs:1000, waitMs:100, elapsedMs:1100 },
    { requestId:'a2', projectRoot:A, sessionId:'child-a', agent:{ sessionId:'child-a' }, model:high, outcome:'rework', reason:'测试未过', attempt:1, executionMs:2000, waitMs:200, elapsedMs:2200 },
    { requestId:'a3', projectRoot:A, sessionId:'child-a', agent:{ sessionId:'child-a' }, model:low, outcome:'accepted', reason:'修复通过', attempt:2, executionMs:3000, waitMs:300, elapsedMs:3300 },
    { requestId:'a4', projectRoot:A, sessionId:'child-a', agent:{ sessionId:'child-a' }, model:low, executionMs:500, waitMs:50, elapsedMs:550 },
    { requestId:'b1', projectRoot:B, sessionId:'child-b', agent:{ sessionId:'child-b' }, model:low, outcome:'takeover', reason:'范围失控', attempt:1, executionMs:4000, waitMs:400, elapsedMs:4400 },
    { requestId:'b2', projectRoot:B, sessionId:'child-b', agent:{ sessionId:'child-b' }, model:low, outcome:'takeover', attempt:1, executionMs:1000, waitMs:100, elapsedMs:1100 },
    { requestId:'b3', projectRoot:B, sessionId:'main-b', agent:{ sessionId:'main-b' }, model:low, outcome:'accepted', attempt:1, executionMs:2000, waitMs:200, elapsedMs:2200 },
  ];
  const input = JSON.stringify(records);
  const summary = summarize(records);
  assert.equal(JSON.stringify(records), input, 'summarize must not mutate records');
  assert.equal(summary.total, 7);
  assert.equal(summary.reviewed, 6);
  assert.equal(summary.unreviewed, 1);
  assert.deepEqual(summary.outcomes, { accepted:3, rework:1, takeover:2 });
  assert.equal(summary.firstPass, 2);
  assert.equal(summary.firstPassRate, 2 / 6);
  assert.equal(summary.acceptanceRate, 3 / 6);
  assert.equal(summary.reworkRate, 1 / 6);
  assert.equal(summary.takeoverRate, 2 / 6);
  assert.equal(summary.executionMs.total, 13500);
  assert.equal(summary.executionMs.count, 7);
  assert.equal(summary.executionMs.average, 13500 / 7);
  assert.equal(summary.waitMs.total, 1350);
  assert.equal(summary.waitMs.average, 1350 / 7);
  assert.equal(summary.elapsedMs.total, 14850);
  assert.equal(summary.elapsedMs.average, 14850 / 7);
  assert.deepEqual(summary.reworkReasons, { '测试未过':1 });
  assert.deepEqual(summary.takeoverReasons, { '范围失控':1, '未说明':1 });
  assert.equal(summary.byModel['p/m1@high'].total, 2);
  assert.equal(summary.byModel['p/m1@high'].firstPass, 1);
  assert.equal(summary.byModel['p/m2@low'].total, 5);
  assert.equal(summary.byModel['p/m2@low'].reviewed, 4);
  assert.equal(summary.byModel['p/m2@low'].unreviewed, 1);
  assert.equal(summary.byModel['p/m2@low'].executionMs.total, 10500);
  assert.equal(summary.byAgent['main-a'].outcomes.accepted, 1);
  assert.equal(summary.byAgent['child-a'].total, 3);
  assert.equal(summary.byAgent['child-a'].outcomes.rework, 1);
  assert.equal(summary.byAgent['child-a'].unreviewed, 1);
  assert.equal(summary.byAgent['child-b'].outcomes.takeover, 2);
  assert.deepEqual(summary.projects[A].outcomes, { accepted:2, rework:1, takeover:0 });
  const a = summary.projects[A];
  assert.equal(a.projectRoot, A);
  assert.equal(a.total, 4);
  assert.equal(a.reviewed, 3);
  assert.equal(a.unreviewed, 1);
  assert.equal(a.firstPass, 1);
  assert.equal(a.firstPassRate, 1 / 3);
  assert.equal(a.acceptanceRate, 2 / 3);
  assert.equal(a.reworkRate, 1 / 3);
  assert.equal(a.takeoverRate, 0);
  assert.deepEqual(a.reworkReasons, { '测试未过':1 });
  assert.deepEqual(a.takeoverReasons, {});
  assert.equal(a.executionMs.total, 6500);
  assert.equal(a.executionMs.average, 1625);
  assert.equal(a.waitMs.total, 650);
  assert.equal(a.waitMs.average, 162.5);
  assert.equal(a.elapsedMs.total, 7150);
  assert.equal(a.elapsedMs.average, 1787.5);
  assert.equal(a.byModel['p/m1@high'].total, 2);
  assert.equal(a.byModel['p/m1@high'].firstPass, 1);
  assert.equal(a.byModel['p/m2@low'].total, 2);
  assert.equal(a.byModel['p/m2@low'].reviewed, 1);
  assert.equal(a.byModel['p/m2@low'].unreviewed, 1);
  assert.equal(a.byModel['p/m2@low'].firstPass, 0);
  assert.equal(a.byAgent['child-a'].total, 3);
  assert.equal(a.byAgent['child-a'].reviewed, 2);
  assert.equal(a.byAgent['child-a'].unreviewed, 1);
  assert.equal(a.byAgent['child-a'].executionMs.total, 5500);
  assert.equal(a.byAgent['child-a'].executionMs.average, 5500 / 3);
  assert.equal(a.byAgent['child-a'].waitMs.total, 550);
  const b = summary.projects[B];
  assert.equal(b.total, 3);
  assert.equal(b.reviewed, 3);
  assert.deepEqual(b.outcomes, { accepted:1, rework:0, takeover:2 });
  assert.equal(b.firstPassRate, 1 / 3);
  assert.equal(b.takeoverRate, 2 / 3);
  assert.deepEqual(b.takeoverReasons, { '范围失控':1, '未说明':1 });
  assert.equal(b.executionMs.total, 7000);
  assert.equal(b.executionMs.average, 7000 / 3);
  assert.equal(b.waitMs.total, 700);
  assert.equal(b.byAgent['child-b'].outcomes.takeover, 2);
  const empty = summarize([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.firstPassRate, null);
  assert.equal(empty.executionMs.average, null);
  assert.deepEqual(empty.projects, {});
});
