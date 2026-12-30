import test from 'node:test';
import assert from 'node:assert/strict';
import { readSessionConfigOrChildHistory } from '../index.js';
import { choice } from './model-fixture.mjs';

const original = new Error('无法定位普通会话');
function childContext(observe) {
  return {
    get(name) {
      if (name === 'sessionController') return { resolveAgent() { throw original; } };
      if (name === 'sessionQuery') return { observeSession: observe };
    },
  };
}

test('GET child session config reads the last non-inherited request header and releases the observation', async () => {
  let disposed = 0;
  const calls = [];
  let history = {
    header: { id: 'child', parentSession: 'parent' },
    inheritedEventCount: 2,
    events: [
      { type: 'request/header', data: { header: { config: { provider: 'old', model: 'inherited', reasoningEffort: 'low' } } } },
      { type: 'assistant/message', data: { message: { content: 'inherited history' } } },
      { type: 'request/header', data: { header: { config: choice } } },
      { type: 'request/header', data: { header: { config: { ...choice, reasoningEffort: 'high' } } } },
      { type: 'assistant/message', data: { message: { content: 'done' } } },
    ],
    [Symbol.dispose]() { disposed++; },
  };
  const ctx = childContext(async (id, options) => { calls.push({ id, options }); return history; });
  const result = await readSessionConfigOrChildHistory(ctx, 'child');
  assert.deepEqual(result, {
    ok: true, sessionId: 'child', parentId: 'parent', selected: null,
    lastRequest: { ...choice, reasoningEffort: 'high' }, source: 'child-history',
  });
  assert.equal(disposed, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'child');
  assert.equal(calls[0].options.projectionMode, 'all');
  assert.ok(calls[0].options.signal instanceof AbortSignal);

  history = {
    header: { id: 'child', parentSession: 'parent' },
    inheritedEventCount: 1,
    events: [{ type: 'request/header', data: { header: { config: choice } } }],
    [Symbol.dispose]() { disposed++; },
  };
  const inheritedOnly = await readSessionConfigOrChildHistory(ctx, 'child');
  assert.equal(inheritedOnly.lastRequest, null);
  assert.equal(disposed, 2);
});

test('GET non-child session keeps the original resolution error and still releases the observation', async () => {
  let disposed = 0;
  const ctx = childContext(async () => ({
    header: { id: 'main' },
    inheritedEventCount: 0,
    events: [],
    [Symbol.dispose]() { disposed++; },
  }));
  await assert.rejects(readSessionConfigOrChildHistory(ctx, 'main'), error => error === original);
  assert.equal(disposed, 1);
});
