import test from 'node:test';
import assert from 'node:assert/strict';
import { supervise, review } from '../lib/supervision.js';

const MINUTE = 60_000;
const writeIdlePrompts = w => w.supervision.history.filter(entry => entry.type === 'raised' && entry.cause === 'writeIdle5').length;

test('review resets the write-idle clock for correct, progress and continue', () => {
  for (const action of ['correct', 'progress', 'continue']) {
    const startedAt = 1_000_000;
    const w = { startedAt, writeScope: ['src/example.js'], supervision: {} };
    const firstWrite = startedAt + 10_000;
    supervise(w, { type: 'workspace/changes' }, firstWrite);
    assert.equal(w.supervision.lastWriteAt, firstWrite, action + ': real write time recorded');
    const promptedAt = firstWrite + 5 * MINUTE;
    supervise(w, null, promptedAt);
    assert.equal(w.supervision.level, 'check', action + ': write idle prompt after five minutes');
    assert.match(w.supervision.reason, /写入任务5分钟无落盘/);
    const signal = w.supervision.signal;
    const raised = writeIdlePrompts(w);
    assert.equal(raised, 1, action + ': one write idle prompt');
    review(w, action, promptedAt);
    supervise(w, null, promptedAt);
    assert.equal(w.supervision.signal, signal, action + ': immediate supervise must not raise again');
    assert.equal(w.supervision.level, 'normal', action + ': immediate supervise returns to normal');
    assert.equal(writeIdlePrompts(w), raised, action + ': no duplicate write idle prompt');
    assert.equal(w.supervision.lastWriteAt, firstWrite, action + ': review must not forge the last write time');
    assert.equal(w.supervision.firstWriteAt, firstWrite, action + ': first write time stays real');
    const later = promptedAt + 5 * MINUTE;
    supervise(w, null, later);
    assert.ok(w.supervision.signal > signal, action + ': five more idle minutes raise again');
    assert.notEqual(w.supervision.level, 'normal', action + ': later idle is prompted');
    assert.equal(w.supervision.lastWriteAt, firstWrite, action + ': later prompt must not forge the last write time');
    if (action !== 'correct') {
      assert.equal(w.supervision.level, 'check', action + ': later warning is still write idle');
      assert.match(w.supervision.reason, /写入任务5分钟无落盘/);
      assert.equal(writeIdlePrompts(w), raised + 1, action + ': later write idle prompt is raised once');
    }
  }
});
