import test from 'node:test';
import assert from 'node:assert/strict';
import { outcomes } from '../lib/outcomes.js';
import { choice } from './model-fixture.mjs';

test('a request header before the matching input in the same turn is verified evidence', () => {
  const watch = { sessionId: 'main', requestId: 'target', baselineSeq: 0, expected: choice };
  const events = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'request/header', data: { header: { config: choice } } },
    { seq: 3, type: 'user/message', data: { source: { rpcId: 'target' } } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
    { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  const results = outcomes(events, watch);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].ok, true);
  assert.equal(results[0].verified, true);
  assert.deepEqual(results[0].actual, choice);
  assert.deepEqual(results[0].messages.map(message => message.text), ['done']);
});

test('a header cannot cross a turn boundary or an earlier rpc user to verify this request', () => {
  const watch = { sessionId: 'main', requestId: 'target', baselineSeq: 0, expected: choice };
  const reply = text => ({ type: 'assistant/message', data: { message: { content: text } } });
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } };
  const target = { type: 'user/message', data: { source: { rpcId: 'target' } } };
  const events = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'request/header', data: { header: { config: choice } } },
    { seq: 3, type: 'user/message', data: { source: { rpcId: 'other' } } },
    { ...end, seq: 4 },
    { seq: 5, type: 'turn/start' },
    { ...target, seq: 6 },
    { ...reply('target reply'), seq: 7 },
    { ...end, seq: 8 },
  ];
  const results = outcomes(events, watch);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'unverified');
  assert.equal(results[0].ok, false);
  assert.equal(results[0].verified, false);
  assert.equal(results[0].actual, null);
  assert.deepEqual(results[0].messages.map(message => message.text), ['target reply']);

  const withoutOtherRpc = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'request/header', data: { header: { config: choice } } },
    { ...end, seq: 3 },
    { seq: 4, type: 'turn/start' },
    { ...target, seq: 5 },
    { ...reply('next turn'), seq: 6 },
    { ...end, seq: 7 },
  ];
  assert.equal(outcomes(withoutOtherRpc, watch)[0].status, 'unverified');

  const sameTurnOtherRpc = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'user/message', data: { source: { rpcId: 'other' } } },
    { seq: 3, type: 'request/header', data: { header: { config: choice } } },
    { ...target, seq: 4 },
    { ...reply('other rpc header'), seq: 5 },
    { ...end, seq: 6 },
  ];
  assert.equal(outcomes(sameTurnOtherRpc, watch)[0].status, 'unverified');
});
