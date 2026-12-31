import test from 'node:test';
import assert from 'node:assert/strict';
import { supervise, finishSupervision } from '../lib/supervision.js';

const MIN = 60000;
const START = 1700000000000;
const SECRET = 'TOP-SECRET-STAGE-CONTENT';
const call = (seq, name, args, time, id = 'call-' + seq) => ({
  type:'tool/call', seq, time,
  data:{ turn:1, step:1, callId:id, name, arguments:JSON.stringify(args) },
});
const result = (seq, time, id, { isError = false, error = null, text = 'ok', meta = null } = {}) => {
  const data = { turn:1, step:1, message:{ role:'tool', toolCallId:id, isError, content:[{ type:'text', text }] } };
  if (meta) data.meta = meta;
  if (error) data.error = error;
  return { type:'tool/result', seq, time, data };
};

test('taskType follows writeScope and every lifecycle starts in reading', () => {
  for (const [writeScope, expected] of [[[], 'review'], [['src/**'], 'write'], [undefined, 'unknown']]) {
    const w = { startedAt:START };
    if (writeScope !== undefined) w.writeScope = writeScope;
    const s = supervise(w, null, START);
    assert.equal(s.taskType, expected);
    assert.equal(s.phase, 'reading');
    assert.equal(s.firstWriteAt, null);
    assert.equal(s.changedFiles, 0);
    assert.equal(s.lastWriteAt, null);
    assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  }
});

test('only successful distinct changes count; firstWriteAt and phases follow the work', () => {
  const w = { writeScope:['src/**'], startedAt:START };
  let s = supervise(w, null, START);
  assert.equal(s.taskType, 'write');
  let seq = 0;
  const t1 = START + 1000;
  const firstId = 'write-notes';
  s = supervise(w, call(++seq, 'write', { file_path:'./notes.md', content:SECRET }, t1, firstId), t1);
  assert.equal(s.phase, 'editing');
  assert.equal(s.firstWriteAt, null, 'a call alone is not a successful write');
  assert.equal(s.changedFiles, 0);
  s = supervise(w, result(++seq, t1, firstId, {
    meta:{ operation:'update', path:'./notes.md', diffs:[{ path:'./notes.md', oldText:'old', newText:SECRET }] },
  }), t1);
  assert.equal(s.phase, 'editing');
  assert.equal(s.firstWriteAt, t1);
  assert.equal(s.lastWriteAt, t1);
  assert.equal(s.changedFiles, 1);
  assert.equal(s.lastProgressAt, t1);

  const t2 = t1 + 1000;
  const failedId = 'edit-failed';
  s = supervise(w, call(++seq, 'edit', { file_path:'src/never.js', content:SECRET }, t2, failedId), t2);
  s = supervise(w, result(++seq, t2, failedId, { isError:true, error:{ kind:'FileError' }, text:'denied' }), t2);
  assert.equal(s.changedFiles, 1, 'a failed write must not be counted');
  assert.equal(s.firstWriteAt, t1);
  assert.equal(s.lastWriteAt, t1);

  const t3 = t2 + 1000;
  const multiId = 'write-multi';
  s = supervise(w, call(++seq, 'write', { file_path:'src/app.js', content:SECRET }, t3, multiId), t3);
  s = supervise(w, result(++seq, t3, multiId, {
    meta:{ operation:'update', diffs:[{ path:'src/app.js' }, { path:'src/ui.js' }] },
  }), t3);
  assert.equal(s.changedFiles, 3, 'all unique successful paths in a result count');
  assert.equal(s.firstWriteAt, t1);
  assert.equal(s.lastWriteAt, t3);

  const t4 = t3 + 1000;
  const againId = 'edit-again';
  s = supervise(w, call(++seq, 'edit', { file_path:'SRC/APP.JS', content:SECRET }, t4, againId), t4);
  s = supervise(w, result(++seq, t4, againId, { meta:{ operation:'update', diffs:[{ path:'SRC/APP.JS' }] } }), t4);
  assert.equal(s.changedFiles, 3, 'case variants and repeats of one path are not new files');
  assert.equal(s.firstWriteAt, t1);
  assert.equal(s.lastWriteAt, t4);

  const t5 = t4 + 1000;
  const testId = 'test-call';
  s = supervise(w, call(++seq, 'bash', { command:'npm test' }, t5, testId), t5);
  assert.equal(s.phase, 'testing');
  s = supervise(w, result(++seq, t5, testId, { text:'pass' }), t5);
  assert.equal(s.phase, 'testing');
  assert.equal(s.changedFiles, 3);
  assert.equal(s.firstWriteAt, t1);
  const serialized = JSON.stringify(s);
  assert.deepEqual(JSON.parse(serialized), s);
  for (const raw of [SECRET, 'notes.md', 'src/app.js', 'src/ui.js', 'SRC/APP.JS', 'npm test']) {
    assert.ok(!serialized.includes(raw), 'supervision caches keep digests only: ' + raw);
  }
  const done = finishSupervision(w, null, t5 + 1000);
  assert.equal(done.phase, 'finished');
  assert.equal(done.changedFiles, 3);
  assert.equal(done.firstWriteAt, t1);
  assert.equal(supervise(w, null, t5 + 2000).phase, 'finished');
});

test('review reads advance only on new successful evidence, never on repeated reads', () => {
  const w = { writeScope:[], startedAt:START };
  let s = supervise(w, null, START);
  assert.equal(s.taskType, 'review');
  let seq = 0;
  const t1 = START + MIN;
  const readId = 'read-a-1';
  s = supervise(w, call(++seq, 'read', { file_path:'src/a.js', offset:0, limit:20 }, t1, readId), t1);
  s = supervise(w, result(++seq, t1, readId), t1);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  assert.equal(s.lastProgressAt, t1);
  assert.equal(s.phase, 'reading');
  assert.equal(s.firstWriteAt, null);
  assert.equal(s.changedFiles, 0);

  const t2 = START + 5 * MIN;
  s = supervise(w, null, t2 - 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  const readB = 'read-b';
  s = supervise(w, call(++seq, 'read', { file_path:'src/b.js', offset:0, limit:20 }, t2, readB), t2);
  s = supervise(w, result(++seq, t2, readB), t2);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  assert.equal(s.lastProgressAt, t2);

  s = supervise(w, null, t2 + 5 * MIN - 1000);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  assert.equal(s.lastProgressAt, t2);

  const t3 = t2 + 5 * MIN;
  const repeatId = 'read-a-repeat';
  s = supervise(w, call(++seq, 'read', { file_path:'src/a.js', offset:40, limit:20 }, t3, repeatId), t3);
  s = supervise(w, result(++seq, t3, repeatId), t3);
  assert.equal(s.lastProgressAt, t2, 'rereading the same file with a new window must not refresh progress');
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.match(s.reason, /无进展5分钟/);
  assert.doesNotMatch(s.reason, /落盘|写入/);

  const t4 = t3 + 1000;
  const readC = 'read-c';
  s = supervise(w, call(++seq, 'read', { file_path:'src/c.js', offset:0, limit:20 }, t4, readC), t4);
  s = supervise(w, result(++seq, t4, readC), t4);
  assert.equal(s.lastProgressAt, t4);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 1);
  assert.equal(s.history.at(-1).type, 'auto-recovery');
  assert.equal(s.history.at(-1).cause, 'effective-progress');

  const t5 = t4 + MIN;
  const failedRead = 'read-failed';
  s = supervise(w, call(++seq, 'read', { file_path:'src/never.js', offset:0, limit:20 }, t5, failedRead), t5);
  s = supervise(w, result(++seq, t5, failedRead, { isError:true, error:{ code:'E_READ' }, text:'denied' }), t5);
  assert.equal(s.lastProgressAt, t4, 'a failed read is not evidence');
  assert.equal(s.level, 'normal');
  const t6 = t5 + MIN;
  const retryRead = 'read-retry';
  s = supervise(w, call(++seq, 'read', { file_path:'src/never.js', offset:0, limit:20 }, t6, retryRead), t6);
  s = supervise(w, result(++seq, t6, retryRead), t6);
  assert.equal(s.lastProgressAt, t6, 'a successful retry is new evidence');
  assert.equal(s.phase, 'reading');
  assert.equal(s.firstWriteAt, null);
  assert.equal(s.changedFiles, 0);
  const serialized = JSON.stringify(s);
  assert.deepEqual(JSON.parse(serialized), s);
  for (const raw of ['src/a.js', 'src/b.js', 'src/c.js', 'src/never.js']) assert.ok(!serialized.includes(raw));
});

test('effective read progress still keeps the legacy repeatRead check', () => {
  const w = { writeScope:[], startedAt:START };
  let s = supervise(w, null, START);
  let seq = 0;
  const t = START + 1000;
  for (let i = 0; i < 4; i++) {
    const id = 'repeat-read-' + i;
    s = supervise(w, call(++seq, 'read', { file_path:'src/same.js', offset:i * 10, limit:10 }, t, id), t);
    s = supervise(w, result(++seq, t, id), t);
    assert.equal(s.level, 'normal');
    assert.equal(s.signal, 0);
  }
  const lastId = 'repeat-read-4';
  s = supervise(w, call(++seq, 'read', { file_path:'src/same.js', offset:40, limit:10 }, t, lastId), t);
  s = supervise(w, result(++seq, t, lastId), t);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.match(s.reason, /同一文件/);
});

test('writing tasks get a no-disk-write prompt; reads do not reset it, a successful write does', () => {
  const w = { writeScope:['src/**'], startedAt:START };
  let s = supervise(w, null, START);
  let seq = 0;
  const tRead = START + 4 * MIN;
  const readId = 'writer-reads';
  s = supervise(w, call(++seq, 'read', { file_path:'docs/notes.md' }, tRead, readId), tRead);
  s = supervise(w, result(++seq, tRead, readId), tRead);
  assert.equal(s.level, 'normal');
  assert.equal(s.lastProgressAt, START, 'research reads do not satisfy a write task timer');

  const tAlert = START + 5 * MIN;
  s = supervise(w, null, tAlert);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.match(s.reason, /写入任务5分钟无落盘/);
  assert.equal(s.history.at(-1).cause, 'writeIdle5');
  assert.equal(s.firstWriteAt, null);
  assert.equal(s.changedFiles, 0);

  const tWrite = tAlert + 1000;
  const wroteId = 'writer-writes';
  s = supervise(w, call(++seq, 'write', { file_path:'src/a.js', content:SECRET }, tWrite, wroteId), tWrite);
  s = supervise(w, result(++seq, tWrite, wroteId, { meta:{ operation:'create', path:'src/a.js' } }), tWrite);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 1);
  assert.equal(s.reviewedSignal, 1);
  assert.equal(s.firstWriteAt, tWrite);
  assert.equal(s.changedFiles, 1);
  assert.equal(s.lastProgressAt, tWrite);

  const tRead2 = tWrite + 4 * MIN;
  const read2 = 'writer-reads-again';
  s = supervise(w, call(++seq, 'read', { file_path:'src/other.js' }, tRead2, read2), tRead2);
  s = supervise(w, result(++seq, tRead2, read2), tRead2);
  assert.equal(s.level, 'normal');
  assert.equal(s.lastProgressAt, tWrite);

  const tAlert2 = tWrite + 5 * MIN;
  s = supervise(w, null, tAlert2);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 2);
  assert.match(s.reason, /写入任务5分钟无落盘/);
  assert.equal(s.firstWriteAt, tWrite);
  assert.equal(s.changedFiles, 1);
});

test('the write-idle clock pauses while waiting for authorization', () => {
  const w = { writeScope:['src/**'], startedAt:START };
  let s = supervise(w, null, START);
  s = supervise(w, null, START + 4 * MIN);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  const pauseAt = START + 4 * MIN + 30000;
  s = supervise(w, null, pauseAt, true);
  assert.equal(s.level, 'normal');
  assert.match(s.reason, /等待授权/);
  assert.equal(s.signal, 0);
  s = supervise(w, null, START + 20 * MIN, true);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  s = supervise(w, null, START + 21 * MIN, false);
  assert.equal(s.level, 'normal');
  assert.equal(s.signal, 0);
  s = supervise(w, null, START + 21 * MIN + 30000, false);
  assert.equal(s.level, 'check');
  assert.equal(s.signal, 1);
  assert.match(s.reason, /写入任务5分钟无落盘/);
});
