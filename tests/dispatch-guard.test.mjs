import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitor } from '../lib/monitor.js';

const blocked = ['send_message', 'subagent', 'fork_agent', 'wait_agent', 'stop_agent'];
const realRequest = () => 'dsh-agent-codex-' + randomUUID();

test('Codex delegated main and child agents cannot use agent communication tools', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dispatch-guard-'));
  let execute;
  const m = monitor({ on(name, fn) {
    if (name === 'tools/execute') execute = fn;
    return () => {};
  } }, join(dir, 'events.json'), async () => []);
  t.after(() => { m.close(); rmSync(dir, { recursive: true }); });
  m.enableInteractions();
  m.add({ sessionId: 'main', requestId: realRequest(), baselineSeq: 0 });
  m.add({ sessionId: 'child', parentId: 'main', requestId: realRequest(), baselineSeq: 0 });
  const invoke = (id, name) => execute({ agent: { session: { id } }, name }, () => 'allowed');
  for (const id of ['main', 'child']) {
    for (const name of blocked) assert.throws(() => invoke(id, name), /独立任务由 Codex 调度/);
    assert.equal(invoke(id, 'read'), 'allowed');
  }
  await m.handle('/watches/add', { sessionId: 'watched' });
  for (const id of ['watched', 'manual']) {
    for (const name of ['read', ...blocked]) assert.equal(invoke(id, name), 'allowed');
  }
});
