import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { summarize } from '../lib/dashboard.js';

test('short turn-start gap keeps only the verified direct child; manual takeover clears it', () => {
  const requestId = 'dsh-agent-codex-' + randomUUID();
  const record = {
    header: { id: 'main' },
    projections: { values: { subagentCatalog: [{ id: 'child-ours' }, { id: 'child-other' }] } },
    events: [
      { type: 'user/message', time: 1, data: { source: { kind: 'user', rpcId: requestId } } },
      { type: 'subagent/catalog', time: 2, data: { childId: 'child-ours', childCreatedAt: 2 } },
      { type: 'subagent/catalog', time: 3, data: { childId: 'child-other', childCreatedAt: 3 } },
      { type: 'turn/end', time: 4, data: { reason: { kind: 'completed' } } },
      // The next turn started but its user/message has not arrived yet.
      { type: 'turn/start', time: 5 },
    ],
  };
  const directParent = id => (id === 'child-ours' ? 'main' : 'other-main');
  const read = () => summarize({...record, events:record.events.map((e,seq)=>({...e,seq}))}, false, directParent);
  const gap = read();
  assert.equal(gap.children.length, 1);
  assert.match(JSON.stringify(gap.children), /child-ours/);
  assert.doesNotMatch(JSON.stringify(gap.children), /child-other/);

  record.events.push({ type: 'user/message', time: 6, data: { source: { kind: 'user' } } });
  assert.equal(read().children.length, 0);
});
