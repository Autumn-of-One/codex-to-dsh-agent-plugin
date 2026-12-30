import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitor } from '../lib/monitor.js';

const turn = (seq, rpcId, kind = 'completed') => [
  { seq, type: 'turn/start' },
  { seq: seq + 1, type: 'user/message', data: { source: { rpcId } } },
  { seq: seq + 2, type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: 'hidden' }, { type: 'text', text: rpcId },
  ] } } },
  { seq: seq + 3, type: 'turn/end', data: { reason: { kind } } },
];

const codexId = suffix => `dsh-agent-codex-00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;

test('delegation history marks overlap and persists across rejection, ack and restart', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-delegation-history-')));
  const alpha = join(dir, 'alpha'), beta = join(dir, 'beta'), file = join(dir, 'events.json');
  mkdirSync(alpha); mkdirSync(beta);
  writeFileSync(file, JSON.stringify({ watches: [], events: [] }));
  const logs = { main: turn(1, codexId(1)), child: turn(1, codexId(2)), other: turn(1, codexId(3)) };
  const open = () => monitor({}, file, async id => logs[id] ?? []);
  let m = open();
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  const empty = { pending: 0, finished: 0, children: 0, parallel: 0, records: [] };
  assert.deepEqual(m.delegation(alpha), empty, 'legacy state without delegation loads');
  const w = (sessionId, n, projectRoot, extra = {}) => ({ sessionId, requestId: codexId(n), projectRoot, baselineSeq: 0, writeScope: ['**'], ...extra });
  const main = w('main', 1, alpha, { writeScope: ['src/**'] });
  const child = w('child', 2, alpha, { parentId: 'main', writeScope: [] });
  const denied = w('denied', 9, alpha, { writeScope: ['x.js'] });
  m.add(main); m.beginChild(child); m.add(denied);
  assert.equal(m.delegation(alpha).pending, 3);
  m.rejected(denied);
  m.add(w('other', 3, beta));
  assert.deepEqual(m.delegation(alpha), { ...empty, pending: 2 }, 'rejected and other project are excluded');
  assert.equal(m.delegation(beta).pending, 1);
  m.settledChild(child);
  await m.refresh('child');
  for (let i = 0; m.delegation(alpha).finished === 0 && i < 100; i++) await new Promise(resolve => setImmediate(resolve));
  let d = m.delegation(alpha);
  assert.equal(d.pending, 1);
  assert.deepEqual(d.records, [{ requestId: codexId(2), sessionId: 'child', parentId: 'main', status: 'completed', parallel: true, writeScope: [] }]);
  await m.refresh('main');
  d = m.delegation(alpha);
  assert.deepEqual([d.pending, d.finished, d.children, d.parallel], [0, 2, 1, 1]);
  assert.deepEqual(d.records[1], { requestId: codexId(1), sessionId: 'main', status: 'completed', parallel: false, writeScope: ['src/**'] });
  assert.deepEqual(m.delegation(beta), { ...empty, pending: 1 }, 'other project keeps its own request');
  for (const e of (await m.handle('/events/get', {})).events) await m.handle('/events/ack', { eventId: e.eventId });
  assert.deepEqual(m.delegation(alpha), d, 'ack retains history');
  m.close(); m = open();
  assert.deepEqual(m.delegation(alpha), d, 'restart retains history');
});

test('delegation history keeps only the latest 100 finished records', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-delegation-cap-')));
  const root = join(dir, 'project'), file = join(dir, 'events.json');
  mkdirSync(root);
  const m = monitor({}, file, async id => turn(1, id));
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  for (let i = 1; i <= 101; i++) {
    const id = codexId(i);
    m.add({ sessionId: id, requestId: id, projectRoot: root, baselineSeq: 0, writeScope: ['**'] });
    await m.refresh(id);
  }
  const d = m.delegation(root);
  assert.deepEqual([d.pending, d.finished, d.children, d.parallel], [0, 100, 0, 0]);
  assert.deepEqual(d.records.map(r => r.requestId), Array.from({ length: 100 }, (_, i) => codexId(i + 2)));
  const saved = JSON.parse(readFileSync(file, 'utf8')).delegation;
  assert.equal(saved.length, 100);
  assert.equal(saved[0].requestId, codexId(2));
  assert.equal(saved.at(-1).requestId, codexId(101));
});
