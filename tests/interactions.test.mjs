import test from 'node:test';
import assert from 'node:assert/strict';
import { interactions } from '../lib/interactions.js';

function setup(t) {
  const handlers = new Map();
  const watches = [{ sessionId: 's', requestId: 'r', baselineSeq: 1 }];
  const req = { agent: { session: { id: 's' } }, toolName: 'shell', reason: 'test',
    questions: [{ id: 'q', options: [{ label: 'Blue' }] }] };
  const history = [{ type: 'turn/start', seq: 2 },
    { type: 'user/message', seq: 3, data: { source: { rpcId: 'r' } } }];
  const inputs = interactions({ on(name, fn) {
    handlers.set(name, fn);
    return () => handlers.delete(name);
  } }, async () => history, () => watches, () => {});
  inputs.enable();
  t.after(() => inputs.close());
  const ask = (name = 'user-questions') => handlers.get(name + '/request')(req, () => 'desktop');
  return { inputs, ask, req, watches, history };
}

test('only the current watched turn can receive an answer, exactly once', async t => {
  const { inputs, ask, history } = setup(t);
  const result = ask();
  await Promise.resolve();
  const [event] = inputs.events();
  assert.equal(event.status, 'waiting_input');
  const reply = { sessionId: 's', eventId: event.eventId, answers: [{ id: 'q', selected: ['Blue'] }] };
  assert.throws(() => inputs.respond({ ...reply, sessionId: 'other' }));
  assert.throws(() => inputs.respond({ ...reply, answers: [{ id: 'q', selected: ['Red'] }] }));
  inputs.respond(reply);
  assert.deepEqual(await result, { answers: reply.answers });
  assert.throws(() => inputs.respond(reply));
  history.push({ type: 'turn/start', seq: 4 });
  assert.equal(await ask(), 'desktop');
});

test('approval accepts only a one-time decision or desktop handoff', async t => {
  const { inputs, ask } = setup(t);
  for (const decision of ['allowed-once', 'rejected', 'desktop']) {
    const result = ask('approval');
    await Promise.resolve();
    const [event] = inputs.events();
    assert.equal(event.status, 'waiting_approval');
    assert.equal(event.toolName, 'shell');
    const reply = { sessionId: 's', eventId: event.eventId };
    assert.throws(() => inputs.respond({ ...reply, decision: 'always' }));
    inputs.respond({ ...reply, decision });
    assert.equal(await result, decision);
  }
});

test('cancel, unwatch and timeout release live requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { inputs, ask, req, watches } = setup(t);
  const slow = ask();
  await Promise.resolve();
  t.mock.timers.tick(120000);
  assert.equal(await slow, 'desktop');
  const controller = new AbortController();
  req.signal = controller.signal;
  const cancelled = ask();
  await Promise.resolve();
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  delete req.signal;
  const pending = ask();
  await Promise.resolve();
  watches.pop();
  inputs.releaseUnwatched();
  assert.equal(await pending, 'desktop');
  assert.deepEqual(inputs.events(), []);
});
