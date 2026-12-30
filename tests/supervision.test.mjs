import test from 'node:test';
import assert from 'node:assert/strict';
import { supervise, review } from '../lib/supervision.js';

const MIN = 60000;
const START = 1700000000000;
const watch = () => ({ startedAt: START });
const call = (seq, name, args, time = START) => ({ type: 'tool/call', seq, time, data: { turn: 1, step: 1, callId: 'c' + seq, name, arguments: JSON.stringify(args) } });

test('supervise initializes a JSON-safe state in place', () => {
  const w = watch();
  const s = supervise(w, null, START);
  assert.strictEqual(s, w.supervision);
  assert.equal(s.level, 'normal');
  assert.ok(s.reason.length > 0);
  assert.equal(s.lastProgressAt, START);
  assert.equal(s.corrections, 0);
  assert.equal(s.signal, 0);
  assert.equal(s.steps, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  const missing = {};
  assert.equal(supervise(missing, null, START).level, 'normal');
  assert.equal(missing.startedAt, START);
});

test('no progress escalates at 5, 10 and 15 minutes without duplicate signals', () => {
  const w = watch();
  let s = supervise(w, null, START);
  s = supervise(w, null, START + 5 * MIN - 1);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  s = supervise(w, null, START + 5 * MIN);
  assert.equal(s.level, 'check');
  assert.match(s.reason, /无进展5分钟/);
  assert.equal(s.signal, 1);
  s = supervise(w, null, START + 6 * MIN);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  s = supervise(w, null, START + 10 * MIN);
  assert.equal(s.level, 'warning');
  assert.match(s.reason, /无进展10分钟/);
  assert.equal(s.signal, 2);
  s = supervise(w, null, START + 15 * MIN);
  assert.equal(s.level, 'intervene');
  assert.match(s.reason, /无进展15分钟/);
  assert.equal(s.signal, 3);
  s = supervise(w, null, START + 16 * MIN);
  assert.equal(s.level, 'intervene');
  assert.equal(s.signal, 3);
});

test('cumulative running time checks even when progress keeps arriving', () => {
  const w = watch();
  let s = supervise(w, null, START);
  for (let m = 1; m <= 60; m++) {
    if (m % 2 === 0 && m !== 30 && m !== 60) {
      review(w, 'progress', START + m * MIN);
      continue;
    }
    s = supervise(w, null, START + m * MIN);
    if (m === 15) {
      assert.equal(s.level, 'check');
      assert.match(s.reason, /累计运行15分钟/);
      assert.equal(s.signal, 1);
    }
    if (m === 30) {
      assert.equal(s.level, 'warning');
      assert.match(s.reason, /累计运行30分钟/);
      assert.equal(s.signal, 2);
    }
    if (m === 60) {
      assert.equal(s.level, 'intervene');
      assert.match(s.reason, /累计运行60分钟/);
      assert.equal(s.signal, 3);
    }
  }
});

test('an effective write resets idle steps and loop observations', () => {
  const w = watch();
  let seq = 0;
  let s = supervise(w, null, START);
  for (let i = 1; i <= 10; i++) {
    s = supervise(w, { type: 'step/start', seq: ++seq, time: START, data: { turn: 1, step: i } }, START);
  }
  assert.equal(s.steps, 10);
  assert.equal(s.level, 'normal');
  const secret = 'TOP-SECRET-WRITE-CONTENT';
  s = supervise(w, call(++seq, 'write', { file_path: 'notes.md', content: secret }, START + 4 * MIN), START + 4 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.steps, 10);
  const result = { type: 'tool/result', seq: ++seq, time: START + 4 * MIN, data: {
    turn: 1, step: 10,
    message: { role: 'tool', toolCallId: 'c' + (seq - 1), isError: false, content: [{ type: 'text', text: 'ok' }] },
    meta: { operation: 'update', path: 'notes.md', diffs: [{ path: 'notes.md', oldText: 'old', newText: secret }] },
  } };
  s = supervise(w, result, START + 4 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.steps, 0);
  assert.equal(s.lastProgressAt, START + 4 * MIN);
  assert.equal(s.signal, 0);
  assert.ok(!JSON.stringify(s).includes(secret));
  s = supervise(w, null, START + 9 * MIN - 1);
  assert.equal(s.level, 'normal');
  s = supervise(w, null, START + 9 * MIN);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
});

test('workspace changes reset steps and 30 idle steps trigger a check', () => {
  const w = watch();
  let seq = 0;
  let s = supervise(w, null, START);
  for (let i = 1; i <= 29; i++) {
    s = supervise(w, { type: 'step/start', seq: ++seq, time: START + 1000, data: { turn: 1, step: i } }, START + 1000);
  }
  assert.equal(s.level, 'normal');
  assert.equal(s.steps, 29);
  const changedAt = START + 10000;
  s = supervise(w, { type: 'workspace/changes', seq: ++seq, time: changedAt, data: { turn: 1 } }, changedAt);
  assert.equal(s.level, 'normal');
  assert.equal(s.steps, 0);
  assert.equal(s.lastProgressAt, changedAt);
  assert.equal(s.signal, 0);
  for (let i = 1; i <= 30; i++) {
    s = supervise(w, { type: 'step/start', seq: ++seq, time: changedAt, data: { turn: 2, step: i } }, changedAt);
    assert.equal(s.steps, i);
    assert.equal(s.level, i === 30 ? 'check' : 'normal');
  }
  assert.match(s.reason, /30步/);
  assert.equal(s.signal, 1);
  s = supervise(w, null, changedAt + 1);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
});

test('authorization waiting pauses the clocks and alert dedupe survives resuming', () => {
  const w = watch();
  let s = supervise(w, null, START);
  s = supervise(w, null, START + 4 * MIN);
  assert.equal(s.level, 'normal');
  s = supervise(w, null, START + 4 * MIN + 30000, true);
  assert.equal(s.level, 'normal');
  assert.match(s.reason, /等待授权/);
  assert.equal(s.signal, 0);
  s = supervise(w, null, START + 20 * MIN, true);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  assert.equal(s.lastProgressAt, START);
  s = supervise(w, null, START + 21 * MIN, false);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  s = supervise(w, null, START + 21 * MIN + 30000, false);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
});

test('five identical tool calls are detected across equivalent JSON and a JSON round trip', () => {
  const w = watch();
  const secret = 'TOP-SECRET-ARGUMENT-VALUE';
  const args = [{ path: 'src', query: 'needle', token: secret }, { query: 'needle', token: secret, path: 'src' }];
  const t = START + 10000;
  let s;
  for (let i = 0; i < 4; i++) {
    s = supervise(w, call(i + 1, 'grep', args[i % 2], t + i), t + i);
    assert.equal(s.level, 'normal');
    if (i === 1) w.supervision = JSON.parse(JSON.stringify(w.supervision));
  }
  assert.equal(s.signal, 0);
  s = supervise(w, call(5, 'grep', args[0], t + 4), t + 4);
  assert.strictEqual(s, w.supervision);
  assert.equal(s.level, 'check');
  assert.match(s.reason, /相同工具参数重复5次/);
  assert.equal(s.signal, 1);
  assert.equal(s.steps, 0);
  const duplicate = call(5, 'grep', args[0], t + 4);
  s = supervise(w, duplicate, t + 5);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  s = supervise(w, call(6, 'grep', { query: 'other', path: 'src', token: secret }, t + 6), t + 6);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 1);
  assert.ok(!JSON.stringify(s).includes(secret));
});

test('three identical errors trigger a check without retaining error bodies', () => {
  const w = watch();
  const t = START + 10000;
  const secret = 'TOP-SECRET-ERROR-BODY';
  let seq = 0;
  const failed = (code, detail) => ({ type: 'tool/result', seq: ++seq, time: t, data: {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: 'call-' + seq, isError: true, content: [{ type: 'text', text: secret + detail }] },
    error: { name: 'ToolError', code, reason: secret + detail },
  } });
  let s = supervise(w, failed('E_SAME', ' one'), t);
  assert.equal(s.level, 'normal');
  s = supervise(w, failed('E_SAME', ' one'), t);
  assert.equal(s.level, 'normal');
  s = supervise(w, failed('E_SAME', ' one'), t);
  assert.equal(s.level, 'check');
  assert.match(s.reason, /相同错误重复3次/);
  assert.equal(s.signal, 1);
  assert.ok(!JSON.stringify(s).includes(secret));
});

test('reading the same file five times triggers a check even with different windows', () => {
  const w = watch();
  const t = START + 10000;
  let s;
  for (let i = 0; i < 4; i++) {
    const path = i % 2 === 0 ? './notes.md' : 'notes.md';
    s = supervise(w, call(i + 1, 'read', { file_path: path, offset: i + 1, limit: 10 }, t + i), t + i);
    assert.equal(s.level, 'normal');
  }
  s = supervise(w, call(5, 'read', { file_path: 'notes.md', offset: 50, limit: 10 }, t + 4), t + 4);
  assert.equal(s.level, 'check');
  assert.match(s.reason, /同一文件/);
  assert.equal(s.signal, 1);
  assert.ok(!JSON.stringify(s).includes('notes.md'));
});

test('review progress resets observation and correction counts; repeated stagnation suggests rescheduling', () => {
  const w = watch();
  let seq = 0;
  let s = supervise(w, null, START);
  for (let i = 1; i <= 30; i++) {
    s = supervise(w, { type: 'step/start', seq: ++seq, time: START + 1000, data: { turn: 1, step: i } }, START + 1000);
  }
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  const p = START + 2000;
  s = review(w, 'progress', p);
  assert.strictEqual(s, w.supervision);
  assert.equal(s.level, 'normal');
  assert.equal(s.lastProgressAt, p);
  assert.equal(s.steps, 0);
  assert.equal(s.corrections, 0);
  assert.equal(s.signal, 1);
  s = supervise(w, null, p + 5 * MIN - 1);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
  const q = p + 5 * MIN;
  s = supervise(w, null, q);
  assert.equal(s.level, 'check');
  assert.match(s.reason, /无进展5分钟/);
  assert.equal(s.signal, 2);
  const c = q + 1000;
  s = review(w, 'correct', c);
  assert.equal(s.level, 'normal');
  assert.equal(s.corrections, 1);
  assert.equal(s.lastProgressAt, c);
  assert.equal(s.steps, 0);
  assert.equal(s.signal, 2);
  s = supervise(w, null, c + 5 * MIN - 1);
  assert.equal(s.level, 'normal');
  const r = c + 5 * MIN;
  s = supervise(w, null, r);
  assert.equal(s.level, 'reschedule');
  assert.match(s.reason, /重调度/);
  assert.equal(s.signal, 3);
  s = supervise(w, null, r + 1000);
  assert.equal(s.level, 'reschedule');
  assert.equal(s.signal, 3);
});

test('review continue clears the alert and observation without counting a correction', () => {
  const w = watch();
  let s = supervise(w, null, START);
  const t = START + 5 * MIN;
  s = supervise(w, null, t);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  const c = t + 1000;
  s = review(w, 'continue', c);
  assert.equal(s.level, 'normal');
  assert.equal(s.corrections, 0);
  assert.equal(s.signal, 1);
  assert.equal(s.lastProgressAt, START);
  s = supervise(w, null, c + 5 * MIN - 1);
  assert.equal(s.level, 'normal');
  s = supervise(w, null, c + 5 * MIN);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 2);
  assert.throws(() => review(w, 'unknown', c), /未知审查动作/);
});

test('cumulative tiers fire once and stay quiet after reviews and effective progress', () => {
  const w = watch();
  let seq = 0;
  let s = supervise(w, null, START);
  for (let m = 1; m <= 29; m++) {
    if (m % 2 === 0) s = review(w, 'progress', START + m * MIN);
    else s = supervise(w, null, START + m * MIN);
  }
  assert.equal(s.signal, 1);
  s = supervise(w, null, START + 30 * MIN);
  assert.equal(s.level, 'warning');
  assert.equal(s.signal, 2);
  assert.match(s.reason, /累计运行30分钟/);
  let t = START + 30 * MIN + 1000;
  for (const action of ['continue', 'progress', 'correct']) {
    s = review(w, action, t);
    assert.equal(s.level, 'normal');
    assert.equal(s.signal, 2);
    assert.equal(s.reviewedSignal, 2);
    s = supervise(w, null, t + 1000);
    assert.equal(s.level, 'normal');
    assert.equal(s.signal, 2);
    assert.equal(s.reviewedSignal, s.signal);
    t += 2000;
  }
  s = supervise(w, { type: 'workspace/changes', seq: ++seq, time: t, data: { turn: 1 } }, t);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 2);
  assert.equal(s.reviewedSignal, 2);
  s = supervise(w, null, t + 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 2);
  for (let m = 32; m <= 59; m++) {
    if (m % 2 === 0) s = review(w, 'progress', START + m * MIN);
    else s = supervise(w, null, START + m * MIN);
    assert.equal(s.level, 'normal');
    assert.equal(s.signal, 2);
  }
  s = supervise(w, null, START + 60 * MIN);
  assert.equal(s.level, 'intervene');
  assert.equal(s.signal, 3);
  assert.match(s.reason, /累计运行60分钟/);
  const t60 = START + 60 * MIN + 1000;
  s = review(w, 'continue', t60);
  assert.equal(s.level, 'normal');
  assert.equal(s.reviewedSignal, 3);
  s = supervise(w, null, t60 + 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 3);
  s = supervise(w, { type: 'workspace/changes', seq: ++seq, time: t60 + 2000, data: { turn: 1 } }, t60 + 2000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 3);
  s = supervise(w, null, t60 + 3000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 3);
});

test('a cumulative tier masked by a higher alert is consumed and not replayed after progress', () => {
  const w = watch();
  let seq = 0;
  let s = supervise(w, null, START);
  s = supervise(w, null, START + 15 * MIN);
  assert.equal(s.level, 'intervene');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 0);
  s = supervise(w, { type: 'workspace/changes', seq: ++seq, time: START + 15 * MIN + 1000, data: { turn: 1 } }, START + 15 * MIN + 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 1);
  s = supervise(w, null, START + 15 * MIN + 2000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
});

test('only consecutive identical tool calls accumulate', () => {
  const w = watch();
  let seq = 0;
  const t = START + 10000;
  let s = supervise(w, null, t - 1000);
  const queries = ['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b', 'a', 'b'];
  for (let i = 0; i < queries.length; i++) {
    s = supervise(w, call(++seq, 'grep', { query: queries[i] }, t + i), t + i);
    assert.equal(s.level, 'normal');
  }
  assert.equal(s.signal, 0);
  assert.ok(Object.keys(s._args).length <= 1);
  for (let i = 0; i < 5; i++) s = supervise(w, call(++seq, 'grep', { query: 'loop' }, t + 20 + i), t + 20 + i);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.ok(Object.keys(s._args).length <= 1);
});

test('only consecutive identical errors accumulate', () => {
  const w = watch();
  let seq = 0;
  const t = START + 10000;
  const failed = code => ({ type: 'tool/result', seq: ++seq, time: t, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'err-' + seq, isError: true, content: [{ type: 'text', text: 'hidden' }] }, error: { name: 'ToolError', code } } });
  let s = supervise(w, null, t - 1000);
  for (const code of ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B', 'A']) {
    s = supervise(w, failed(code), t);
    assert.equal(s.level, 'normal');
  }
  assert.equal(s.signal, 0);
  assert.ok(Object.keys(s._errors).length <= 1);
  s = supervise(w, failed('A'), t + 20);
  assert.equal(s.level, 'normal');
  s = supervise(w, failed('A'), t + 21);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.ok(Object.keys(s._errors).length <= 1);
});

test('observation caches stay bounded', () => {
  const w = watch();
  let seq = 0;
  const t = START + 10000;
  let s = supervise(w, null, t);
  for (let i = 0; i < 300; i++) s = supervise(w, call(++seq, 'read', { file_path: 'file-' + i + '.txt', offset: i }, t), t);
  assert.ok(Object.keys(s._reads).length <= 64);
  assert.ok(Object.keys(s._args).length <= 1);
  for (let i = 0; i < 300; i++) {
    s = supervise(w, { type: 'tool/result', seq: ++seq, time: t, data: { message: { isError: true, toolCallId: 'e-' + i, content: [] }, error: { name: 'ToolError', code: 'E' + i } } }, t);
  }
  assert.ok(Object.keys(s._errors).length <= 1);
  for (let i = 0; i < 300; i++) s = supervise(w, call(++seq, 'write', { file_path: 'f' + i + '.txt', content: 'x' }, t), t);
  assert.ok(Object.keys(s._calls).length <= 64);
  assert.ok(Object.keys(s._args).length <= 1);
  assert.equal(s.signal, 0);
});

test('unreviewed cumulative alerts persist on no-progress ticks until reviewed or effective progress', () => {
  const w = watch();
  let seq = 0;
  let s = supervise(w, null, START);
  for (let m = 1; m <= 29; m++) {
    if (m % 2 === 0) s = review(w, 'progress', START + m * MIN);
    else s = supervise(w, null, START + m * MIN);
  }
  s = supervise(w, null, START + 30 * MIN);
  assert.equal(s.level, 'warning');
  assert.equal(s.signal, 2);
  assert.equal(s.reviewedSignal, 1);
  s = supervise(w, { type: 'step/start', seq: ++seq, time: START + 31 * MIN, data: { turn: 1, step: 1 } }, START + 31 * MIN);
  assert.equal(s.level, 'warning');
  assert.equal(s.signal, 2);
  s = supervise(w, null, START + 32 * MIN);
  assert.equal(s.level, 'warning');
  assert.equal(s.signal, 2);
  assert.equal(s.reviewedSignal, 1);
  s = supervise(w, { type: 'workspace/changes', seq: ++seq, time: START + 33 * MIN, data: { turn: 1 } }, START + 33 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 2);
  assert.equal(s.reviewedSignal, 2);
  s = supervise(w, null, START + 34 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 2);
  for (let m = 34; m <= 59; m++) {
    if (m % 2 === 0) s = review(w, 'progress', START + m * MIN);
    else s = supervise(w, null, START + m * MIN);
  }
  s = supervise(w, null, START + 60 * MIN);
  assert.equal(s.level, 'intervene');
  assert.equal(s.signal, 3);
  s = supervise(w, null, START + 61 * MIN);
  assert.equal(s.level, 'intervene');
  assert.equal(s.signal, 3);
  s = supervise(w, null, START + 62 * MIN);
  assert.equal(s.level, 'intervene');
  assert.equal(s.signal, 3);
  assert.equal(s.reviewedSignal, 2);
  s = review(w, 'continue', START + 62 * MIN + 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.reviewedSignal, 3);
  s = supervise(w, null, START + 63 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 3);

  const w2 = watch();
  let s2 = supervise(w2, null, START);
  for (let m = 1; m <= 29; m++) {
    if (m % 2 === 0) s2 = review(w2, 'progress', START + m * MIN);
    else s2 = supervise(w2, null, START + m * MIN);
  }
  s2 = supervise(w2, null, START + 30 * MIN);
  assert.equal(s2.level, 'warning');
  assert.equal(s2.signal, 2);
  s2 = supervise(w2, null, START + 45 * MIN);
  assert.equal(s2.level, 'intervene');
  assert.match(s2.reason, /无进展15分钟/);
  assert.equal(s2.signal, 3);
  s2 = supervise(w2, null, START + 46 * MIN);
  assert.equal(s2.level, 'intervene');
  assert.equal(s2.signal, 3);
  s2 = review(w2, 'correct', START + 46 * MIN + 1000);
  assert.equal(s2.level, 'normal');
  assert.equal(s2.signal, 3);
  assert.equal(s2.reviewedSignal, 3);
  s2 = supervise(w2, null, START + 47 * MIN);
  assert.equal(s2.level, 'normal');
  assert.equal(s2.signal, 3);
  assert.equal(s2.reviewedSignal, 3);
});

test('approval waiting keeps an unreviewed signal available for review after resume', () => {
  const w = watch();
  let s = supervise(w, null, START);
  s = supervise(w, null, START + 5 * MIN);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 0);
  s = supervise(w, null, START + 6 * MIN, true);
  assert.equal(s.level, 'normal');
  assert.match(s.reason, /等待授权/);
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 0);
  s = supervise(w, null, START + 20 * MIN, true);
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 0);
  s = supervise(w, null, START + 21 * MIN, false);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 0);
  assert.ok(s.signal > s.reviewedSignal);
  s = review(w, 'continue', START + 21 * MIN + 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 1);
  s = supervise(w, null, START + 21 * MIN + 2000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
});
