import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitor, outcomes } from '../lib/monitor.js';
import { matchesStream } from '../lib/models.js';

const expected = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' };
const next = () => 'next';

function streamHook(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-compaction-'));
  let stream;
  const m = monitor({ on(name, handler) {
    if (name === 'llm/stream') stream = handler;
    return () => {};
  } }, join(dir, 'events.json'), async () => []);
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  m.add({ sessionId: 's', expected, baselineSeq: 0 });
  m.enableInteractions();
  assert.equal(typeof stream, 'function');
  return stream;
}

test('compaction stream ignores reasoning effort but requires the same provider and model', t => {
  const stream = streamHook(t);
  const compaction = { sessionId: 's', purpose: 'compaction', provider: expected.provider, model: expected.model };
  assert.equal(stream(compaction, next), 'next');
  assert.equal(stream({ ...compaction, reasoningEffort: 'wrong' }, next), 'next');
  assert.throws(() => stream({ ...compaction, model: 'model-b' }, next), /不匹配/);
  assert.throws(() => stream({ ...compaction, provider: 'provider-b' }, next), /不匹配/);
  for (const key of ['provider', 'model']) {
    const blank = { ...expected, [key]: '' };
    assert.equal(matchesStream({ ...compaction, ...blank }, blank), false);
    assert.equal(matchesStream({ ...compaction, ...blank, [key]: ' ' }, { ...blank, [key]: ' ' }), false);
  }
});

test('ordinary stream still rejects missing or wrong reasoning effort', t => {
  const stream = streamHook(t);
  const ordinary = { sessionId: 's', provider: expected.provider, model: expected.model };
  assert.throws(() => stream(ordinary, next), /不匹配/);
  assert.throws(() => stream({ ...ordinary, reasoningEffort: 'low' }, next), /不匹配/);
  assert.equal(stream({ ...ordinary, reasoningEffort: expected.reasoningEffort }, next), 'next');
});

test('terminal outcomes still require the expected reasoning effort', () => {
  const events = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'user/message', data: { source: { rpcId: 'r' } } },
    { seq: 3, type: 'request/header', data: { header: { config: { provider: expected.provider, model: expected.model } } } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
    { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  const [result] = outcomes(events, { sessionId: 's', requestId: 'r', baselineSeq: 0, expected });
  assert.equal(result.ok, false);
  assert.equal(result.verified, false);
  assert.equal(result.status, 'failed');
});
