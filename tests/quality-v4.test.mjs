import test from 'node:test';
import assert from 'node:assert/strict';
import { finishMetric, applyQuality, summarize } from '../lib/metrics.js';

const START = 1700000000000;

test('finishMetric records task type, supervision phase and write facts', () => {
  const w = {
    requestId: 'r1', projectRoot: 'C:/p', sessionId: 's', startedAt: START, waitMs: 400,
    writeScope: [], firstWriteAt: START + 250,
    changedFiles: [' src/a.js ', 'src/a.js', 'tests/b.mjs'], supervision: { phase: 'verify' },
  };
  const record = finishMetric(w, { status: 'completed', ok: true, reason: 'completed' }, START + 1000);
  assert.equal(record.taskType, 'review');
  assert.equal(record.firstWriteAt, START + 250);
  assert.equal(record.changedFiles, 2);
  assert.equal(JSON.stringify(record).includes('src/a.js'), false);
  assert.equal(finishMetric({ startedAt: START, changedFiles: ['a', 'a', 'b'] }, null, START + 1).changedFiles, 2);
  assert.equal(finishMetric({ startedAt: START, changedFiles: 3.9 }, null, START + 1).changedFiles, 3);
  assert.equal(record.supervision.phase, 'verify');
  assert.equal(finishMetric({ startedAt: START, writeScope: ['lib/a.js'] }, null, START + 1).taskType, 'write');
  const unknown = finishMetric({ startedAt: START }, null, START + 1);
  assert.equal(unknown.taskType, 'unknown');
  assert.equal(unknown.firstWriteAt, null);
  assert.equal(unknown.changedFiles, 0);
  assert.equal(unknown.supervision.phase, null);
});

test('new quality outcomes are accepted, distinct and backward-compatible', () => {
  const record = finishMetric({ startedAt: START }, { status: 'completed', ok: true }, START + 1);
  for (const outcome of ['assisted', 'superseded', 'cancelled']) {
    applyQuality(record, { outcome, reason: '  ' + outcome + '  ' });
    assert.equal(record.outcome, outcome);
    assert.equal(record.reason, outcome);
  }
  assert.throws(() => applyQuality(record, { outcome: 'approved' }), /无效验收结果/);
  const legacy = summarize([{
    projectRoot: 'C:/legacy', model: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    outcome: 'accepted', executionMs: 1, waitMs: 0, elapsedMs: 1,
  }]);
  assert.deepEqual(legacy.outcomes, { accepted: 1, rework: 0, takeover: 0 });
  assert.deepEqual(Object.keys(legacy.outcomes), ['accepted', 'rework', 'takeover']);
});

test('summarize adds task-type and actual-model-effort buckets without assuming wait is disjoint', () => {
  const model = { provider: 'p', model: 'expected', reasoningEffort: 'low' };
  const actualModel = { provider: 'p', model: 'actual', reasoningEffort: 'high' };
  const base = { projectRoot: 'C:/p', sessionId: 's', model };
  const records = [
    { ...base, taskType: 'write', actualModel, outcome: 'assisted', reason: '补充测试', executionMs: 500, waitMs: 800, elapsedMs: 1200 },
    { ...base, taskType: 'review', actualModel, outcome: 'superseded', reason: '重复', executionMs: 300, waitMs: 100, elapsedMs: 1000 },
    { ...base, taskType: 'review', outcome: 'cancelled', reason: '取消', executionMs: 200, waitMs: 200, elapsedMs: 200 },
    { ...base, taskType: 'write', outcome: 'accepted', attempt: 1, executionMs: 400, waitMs: 600, elapsedMs: 1000 },
    { ...base, taskType: 'unknown', outcome: 'rework', reason: '返工', executionMs: 100, waitMs: 0, elapsedMs: 100 },
  ];
  const summary = summarize(records);
  assert.deepEqual(summary.outcomes, { accepted: 1, rework: 1, takeover: 0, assisted: 1, superseded: 1, cancelled: 1 });
  assert.equal(summary.total, 5);
  assert.equal(summary.reviewed, 5);
  assert.equal(summary.unreviewed, 0);
  assert.equal(summary.outcomes.assisted, 1);
  assert.equal(summary.outcomes.superseded, 1);
  assert.equal(summary.outcomes.cancelled, 1);
  assert.equal(summary.firstPass, 1);
  assert.equal(summary.firstPassRate, 1 / 2);
  assert.equal(summary.acceptanceRate, 1 / 2);
  assert.equal(summary.reworkRate, 1 / 2);
  assert.equal(summary.assistedRate, 1 / 5);
  assert.equal(summary.supersededRate, 1 / 5);
  assert.equal(summary.cancelledRate, 1 / 5);
  assert.deepEqual(summary.assistedReasons, { '补充测试': 1 });
  assert.equal(summary.byTaskType.write.total, 2);
  assert.equal(summary.byTaskType.write.outcomes.accepted, 1);
  assert.equal(summary.byTaskType.write.outcomes.assisted, 1);
  assert.equal(summary.byTaskType.review.total, 2);
  assert.equal(summary.byTaskType.review.outcomes.superseded, 1);
  assert.equal(summary.byTaskType.review.outcomes.cancelled, 1);
  assert.equal(summary.byTaskType.unknown.total, 1);
  assert.equal(summary.byTaskEffort.high.total, 2);
  assert.equal(summary.byTaskEffort.low.total, 3);
  assert.equal(summary.byTaskEffort.high.outcomes.assisted, 1);
  assert.equal(summary.byTaskType.write.byEffort.high.total, 1);
  assert.equal(summary.byTaskType.write.byEffort.high.outcomes.assisted, 1);
  assert.equal(summary.byTaskType.write.byEffort.low.total, 1);
  assert.equal(summary.byTaskType.write.byEffort.low.outcomes.accepted, 1);
  assert.equal(summary.byTaskType.write.byEffort.low.acceptanceRate, 1);
  assert.equal(summary.byTaskType.review.byEffort.high.total, 1);
  assert.equal(summary.byTaskType.review.byEffort.high.outcomes.superseded, 1);
  assert.equal(summary.byTaskType.review.byEffort.high.supersededRate, 1);
  assert.equal(summary.byTaskType.review.byEffort.low.total, 1);
  assert.equal(summary.byTaskType.review.byEffort.low.outcomes.cancelled, 1);
  assert.equal(summary.byTaskType.unknown.byEffort.low.total, 1);
  assert.equal(summary.byModel['p/actual@high'].total, 2);
  assert.equal(summary.byModel['p/expected@low'].total, 3);
  assert.equal(summary.executionMs.total, 1500);
  assert.equal(summary.waitMs.total, 1700);
  assert.equal(summary.elapsedMs.total, 3500);
  assert.equal(summary.projects['C:/p'].byTaskType.write.total, 2);
  assert.equal(summary.projects['C:/p'].byTaskType.write.byEffort.high.total, 1);
});
