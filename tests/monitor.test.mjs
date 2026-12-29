import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitor, outcomes } from '../lib/monitor.js';

const turn = (seq, rpcId, kind = 'completed') => [
  { seq, type: 'turn/start' },
  { seq: seq + 1, type: 'user/message', data: { source: { rpcId } } },
  { seq: seq + 2, type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: 'hidden' }, { type: 'text', text: rpcId },
  ] } } },
  { seq: seq + 3, type: 'turn/end', data: { reason: { kind } } },
];

test('queued task ignores other turns and hidden content', () => {
  const watch = { sessionId: 's', requestId: 'b', baselineSeq: 0 };
  assert.deepEqual(outcomes(turn(1, 'a'), watch), []);
  const results = outcomes([...turn(1, 'a'), ...turn(5, 'b'), ...turn(9, 'c')], watch);
  assert.equal(results.length, 1);
  assert.equal(results[0].messages[0].text, 'b');
  assert.equal(outcomes(turn(5, 'b', 'aborted'), watch)[0].status, 'failed');
});

test('take over a running turn, receive native event, replay across restart and acknowledge', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-watch-'));
  let events = [...turn(1, 'old'), ...turn(5, 'new').slice(0, 3)];
  let emit;
  const open = () => monitor({ on(name, fn) { assert.equal(name, 'session/event'); emit = fn; } }, join(dir, 'events.json'), async () => events);
  let m = open();
  t.after(() => { m.close(); rmSync(dir, { recursive: true }); });
  const args = { sessionId: 's', timeoutSec: 1 };
  await m.handle('/watches/add', args);
  const pending = m.wait(args);
  events.push(turn(5, 'new').at(-1));
  emit({ id: 's' }, events.at(-1));
  assert.equal((await pending).eventId, 's/8');
  m.close();
  events.push(...turn(9, 'offline'));
  m = open();
  assert.equal((await m.wait(args)).eventId, 's/8');
  await m.handle('/events/ack', { eventId: 's/8' });
  assert.equal((await m.wait(args)).eventId, 's/12');
  await m.handle('/events/ack', { eventId: 's/12' });
  await m.refresh('s');
  assert.deepEqual((await m.handle('/events/get', args)).events, []);
});

test('event wait defaults to twelve hours, caps longer waits and accepts shorter ones', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'dsh-timeout-'));
  const m = monitor({}, join(dir, 'events.json'), async () => []);
  t.after(() => { m.close(); rmSync(dir, { recursive: true }); });
  for (const [timeoutSec, seconds] of [[undefined, 43200], [50000, 43200], [1, 1]]) {
    let result;
    const pending = m.wait({ timeoutSec }).then(value => { result = value; });
    t.mock.timers.tick(seconds * 1000 - 1);
    await Promise.resolve();
    assert.equal(result, undefined);
    t.mock.timers.tick(1);
    await pending;
    assert.equal(result.status, 'timeout');
  }
});

test('PowerShell is blocked for delegated work only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tools-'));
  let execute;
  const m = monitor({ on(name, fn) {
    if (name === 'tools/execute') execute = fn;
    return () => {};
  } }, join(dir, 'events.json'), async () => []);
  t.after(() => { m.close(); rmSync(dir, { recursive: true }); });
  m.enableInteractions();
  m.add({ sessionId: 'main', requestId: 'r', baselineSeq: 0 });
  m.add({ sessionId: 'child', parentId: 'main', requestId: 's', baselineSeq: 0 });
  const invoke = (id, name) => execute({ agent: { session: { id } }, name }, () => 'allowed');
  for (const id of ['main', 'child']) {
    for (const name of ['pwsh', 'PowerShell', 'powershell.exe', 'pwsh.exe']) {
      assert.throws(() => invoke(id, name), /禁止使用 PowerShell/);
    }
    assert.equal(invoke(id, 'write'), 'allowed');
  }
  assert.equal(invoke('manual', 'pwsh'), 'allowed');
});
