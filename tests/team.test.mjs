import test from 'node:test';
import assert from 'node:assert/strict';
import { remember, takeover } from '../lib/team.js';

const root = 'E:\\Work\\Project';
const model = (provider, name) => ({ provider, model: name });
const watch = (overrides = {}) => ({
  projectRoot: root, sessionId: 'main', parentId: 'main', requestId: 'dsh-agent-codex-1',
  startedAt: 200, expected: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
  writeScope: ['lib/**'], duty: 'review', task: 'SECRET TASK TEXT',
  messages: [{ role: 'user', content: 'SECRET' }], baselineSeq: 1, ...overrides,
});
const state = { level: 'check', kind: 'steps30', reason: '检查进展', lastProgressAt: 9, signal: 1, reviewedSignal: 0,
  corrections: 2, steps: 3, _args: { secret: 'ARG' }, _errors: { secret: 'ERR' }, _alerts: { secret: 1 },
  toolOutput: 'TOOL', private: 'PRIVATE' };

test('remember updates in place and keeps only whitelisted metadata', () => {
  const teams = [];
  const first = remember(teams, watch(), 'accepted');
  assert.equal(teams.length, 1);
  assert.equal(first, teams[0]);
  assert.equal(first.projectRoot, root);
  assert.deepEqual(first.model, model('p1', 'm1'));
  assert.equal(remember(teams, watch({ projectRoot: 'e:/work/project/' }), 'completed'), first);
  assert.equal(teams.length, 1);
  assert.equal(first.history.length, 1);
  assert.equal(first.history[0].status, 'completed');
  assert.equal(first.history[0].duty, 'review');
  assert.deepEqual(first.history[0].writeScope, ['lib/**']);
  const text = JSON.stringify(teams);
  assert.ok(!text.includes('SECRET'));
  assert.ok(!Object.hasOwn(first.history[0], 'task'));
  // A late accepted receipt never reopens a terminal request.
  remember(teams, watch(), 'accepted');
  assert.equal(first.history.length, 1);
  assert.equal(first.history[0].status, 'completed');
});

test('latest model follows dispatch time, ignores out-of-order terminals, and is per project', () => {
  const teams = [];
  remember(teams, watch({ sessionId: 'a', requestId: 'old', startedAt: 100, expected: model('p', 'old') }), 'accepted');
  remember(teams, watch({ sessionId: 'b', requestId: 'new', startedAt: 300, expected: model('p', 'new') }), 'accepted');
  // Terminal receipt without model metadata must not roll the model back.
  remember(teams, watch({ sessionId: 'a', requestId: 'old', startedAt: 100, expected: undefined }), 'completed');
  assert.deepEqual(teams[0].model, model('p', 'new'));
  // Earlier dispatch arriving late cannot replace a newer model.
  remember(teams, watch({ sessionId: 'c', requestId: 'late', startedAt: 200, expected: model('p', 'middle') }), 'accepted');
  assert.deepEqual(teams[0].model, model('p', 'new'));
  // A later dispatch advances the model.
  remember(teams, watch({ sessionId: 'd', requestId: 'latest', startedAt: 400, expected: model('q', 'latest') }), 'accepted');
  assert.deepEqual(teams[0].model, model('q', 'latest'));
  // Another project never contributes its model.
  remember(teams, watch({ projectRoot: '/other/project', sessionId: 'x', requestId: 'x', startedAt: 900, expected: model('z', 'other') }), 'accepted');
  assert.equal(teams.length, 2);
  assert.deepEqual(teams[0].model, model('q', 'latest'));
  assert.deepEqual(teams[1].model, model('z', 'other'));
});

test('history stays bounded, accepted work is retained, and metadata survives trimming', () => {
  const teams = [];
  remember(teams, watch({ sessionId: 'accepted-worker', requestId: 'accepted', startedAt: 0, duty: 'lead', replaces: 'worker-previous', supervision: state }), 'accepted');
  for (let i = 1; i <= 80; i += 1) {
    remember(teams, watch({ sessionId: 's' + i, requestId: 'r' + i, startedAt: i, expected: model('p', 'm' + i) }), 'completed');
  }
  const team = teams[0];
  assert.equal(team.history.length, 50);
  assert.ok(team.history.some(h => h.requestId === 'accepted' && h.status === 'accepted'));
  assert.equal(team.history[0].requestId, 'accepted');
  assert.equal(team.history[1].requestId, 'r32');
  assert.equal(team.history.at(-1).requestId, 'r80');
  assert.ok(!team.history.some(h => h.requestId === 'r1'));
  // Trimmed-session metadata is retained separately from history.
  assert.equal(team.known.find(k => k.sessionId === 'accepted-worker').replaces, 'worker-previous');
  assert.deepEqual(team.model, model('p', 'm80'));
  // The trimmed accepted worker's metadata and supervision survive as historical, not live.
  const trimmed = takeover(teams, root, ['main'], [{ sessionId: 'main', status: 'running' }], [], 501);
  const trimmedWorker = trimmed.historical.find(h => h.sessionId === 'accepted-worker');
  assert.equal(trimmedWorker.duty, 'lead');
  assert.equal(trimmedWorker.replaces, 'worker-previous');
  assert.equal(objectKeysOnly(trimmedWorker.supervision), true);
  // Trimming does not lose a replaced id's availability marker.
  assert.equal(trimmed.historical.find(h => h.sessionId === 'worker-previous').replacedBy, 'accepted-worker');
  // History is bounded to a recent window; live membership changes never depend on that window.
  assert.equal(trimmed.members.find(m => m.sessionId === 'main').status, 'running');
  assert.equal(trimmed.members.some(m => m.sessionId === 'accepted-worker'), false);
  // Live work is still present even though the accepted history entry remains first.
  const live = takeover(teams, root, ['main'], [{ sessionId: 'main', status: 'running' }], [
    watch({ sessionId: 'main', requestId: 'accepted', startedAt: 0.5, duty: 'lead', supervisorNote: 'private' }),
  ], 500);
  assert.ok(live.members.some(m => m.sessionId === 'main' && m.live));
  assert.equal(live.active[0].status, 'accepted');
});

test('takeover rebuilds members only from supplied mainIds and agents and keeps past duties and replacements', () => {
  const teams = [];
  remember(teams, watch({ sessionId: 'main', requestId: 'r1', startedAt: 100, duty: 'base', expected: model('p', 'm') }), 'completed');
  remember(teams, watch({ sessionId: 'child-a', parentId: 'main', requestId: 'r2', startedAt: 200, duty: 'tests', replaces: 'old', supervision: state, expected: model('p2', 'm2') }), 'completed');
  remember(teams, watch({ sessionId: 'retired', parentId: 'main', requestId: 'r3', startedAt: 250, duty: 'docs' }), 'completed');
  const now = 5000;
  const liveAgents = [
    { sessionId: 'main', status: 'running', name: 'lead', model: { provider: 'p', model: 'live', reasoningEffort: 'high' } },
    { sessionId: 'child-a', role: 'child', name: 'tester', status: 'sleep', duty: 'verification' },
    { sessionId: 'child-b', role: 'child', name: 'writer', status: 'sleep', parentId: 'main' },
    { sessionId: 'child-c', parentId: 'main', status: 'sleep', replaces: 'retired' },
  ];
  const watches = [
    watch({ sessionId: 'child-d', parentId: 'main', requestId: 'live-task', startedAt: 700, status: 'running', task: 'SECRET LIVE', duty: 'implementation' }),
    watch({ projectRoot: '/elsewhere', sessionId: 'foreign', requestId: 'foreign', startedAt: 900, task: 'FOREIGN' }),
  ];
  const team = takeover(teams, 'E:/WORK/PROJECT/', ['main', 'not-in-agents'], liveAgents, watches, now);
  assert.equal(team, teams[0]);
  assert.equal(team.takenOverAt, now);
  // Membership needs a real agent snapshot; a bare mainId or watch-only worker is never live.
  assert.deepEqual(team.members.map(m => m.sessionId), ['main', 'child-a', 'child-b', 'child-c']);
  assert.ok(team.members.every(m => m.live && m.available));
  // The existing recorded duty stays authoritative; the display name must not override it.
  assert.equal(team.members.find(m => m.sessionId === 'main').duty, 'base');
  assert.deepEqual(team.members.find(m => m.sessionId === 'main').model, model('p', 'live'));
  assert.ok(team.members.every(m => (m.model ? m.modelSource === 'live' || m.modelSource === 'history' : m.modelSource === null)));
  assert.equal(team.members.find(m => m.sessionId === 'main').modelSource, 'live');
  const childA = team.members.find(m => m.sessionId === 'child-a');
  assert.equal(childA.duty, 'verification');
  assert.equal(childA.replaces, 'old');
  assert.deepEqual(childA.model, model('p2', 'm2'));
  assert.equal(childA.modelSource, 'history');
  assert.deepEqual(childA.lastSupervision, { level: 'check', kind: 'steps30', reason: '检查进展', lastProgressAt: 9, signal: 1, reviewedSignal: 0, corrections: 2, steps: 3 });
  assert.equal(Object.hasOwn(childA, 'supervision'), false);
  assert.equal(team.supervision, undefined);
  // No duty: fall back to the agent name, then to persisted duty.
  assert.equal(team.members.find(m => m.sessionId === 'child-b').duty, 'writer');
  assert.equal(team.members.find(m => m.sessionId === 'child-c').replaces, 'retired');
  assert.equal(team.members.find(m => m.sessionId === 'child-c').model, null);
  assert.equal(team.members.find(m => m.sessionId === 'child-c').modelSource, null);
  // A mainId without an agent snapshot is not a live member.
  assert.equal(team.members.some(m => m.sessionId === 'not-in-agents'), false);
  assert.equal(childA.activeTasks?.length ?? 0, 0);
  assert.equal(Object.hasOwn(team, 'supervision'), false);
  // active restores the watch whose agent is not live, but it is not a live member.
  assert.deepEqual(team.active.map(t => t.sessionId), ['child-d']);
  assert.equal(team.active[0].activity, 'running');
  assert.ok(!team.members.some(m => m.sessionId === 'child-d'));
  assert.ok(team.historical.some(h => h.sessionId === 'child-d' && !h.live && !h.available));
  assert.ok(!team.active.some(t => t.sessionId === 'foreign'));
  // Historical records for old members and replaced ids are unavailable, with their duties retained.
  for (const id of ['old', 'retired', 'child-d']) {
    const item = team.historical.find(h => h.sessionId === id);
    assert.ok(item, id);
    assert.equal(item.live, false);
    assert.equal(item.available, false);
  }
  assert.equal(team.historical.find(h => h.sessionId === 'retired').duty, 'docs');
  assert.equal(team.historical.find(h => h.sessionId === 'retired').replacedBy, 'child-c');
  assert.equal(team.historical.find(h => h.sessionId === 'old').replacedBy, 'child-a');
  const dump = JSON.stringify(team);
  for (const secret of ['SECRET', 'FOREIGN', 'PRIVATE', 'TOOL', 'ARG']) assert.ok(!dump.includes(secret), secret);
  // Last returned members become historical when the next snapshot omits them.
  const next = takeover(teams, root, [], [], [], now + 1);
  assert.equal(next.members.length, 0);
  assert.equal(next.active.length, 0);
  for (const id of ['main', 'child-a', 'child-b', 'child-c']) {
    const item = next.historical.find(h => h.sessionId === id);
    assert.equal(item.live, false);
    assert.equal(item.available, false);
  }
  assert.equal(next.historical.find(h => h.sessionId === 'child-a').duty, 'verification');
  assert.equal(next.historical.find(h => h.sessionId === 'child-b').duty, 'writer');
  assert.equal(next.historical.find(h => h.sessionId === 'child-c').replaces, 'retired');
});

test('membership follows real agents only; historical records never create live members', () => {
  const teams = [];
  remember(teams, watch({ sessionId: 'main-1', requestId: 'a', startedAt: 10 }), 'completed');
  remember(teams, watch({ sessionId: 'child-1', parentId: 'main-1', requestId: 'b', startedAt: 20, duty: 'review' }), 'completed');
  const first = takeover(teams, root, ['main-1'], [
    { sessionId: 'main-1', status: 'idle' }, { sessionId: 'child-1', role: 'child', status: 'idle' },
  ], [], 100);
  assert.deepEqual(first.members.map(m => m.sessionId), ['main-1', 'child-1']);
  // mainIds stays authoritative for role and membership, not a source of unverified agents.
  const second = takeover(teams, root, ['main-2'], [{ sessionId: 'main-2', status: 'running' }, { sessionId: 'child-1', role: 'child', status: 'idle' }], [], 200);
  assert.equal(second.takenOverAt, 200);
  assert.equal(second.members.find(m => m.sessionId === 'main-2').role, 'main');
  assert.equal(second.members.find(m => m.sessionId === 'main-2').status, 'running');
  assert.equal(second.members.find(m => m.sessionId === 'child-1').role, 'child');
  assert.ok(!second.members.some(m => m.sessionId === 'main-1'));
  assert.equal(second.historical.find(h => h.sessionId === 'main-1').live, false);
  // A mainId without an agents snapshot is not live membership; neither are watch-only ids.
  const third = takeover(teams, root, ['main-3'], [], [], 400);
  assert.equal(third.members.length, 0);
  assert.equal(third.members.some(m => m.sessionId === 'main-3'), false);
  assert.ok(third.historical.some(h => h.sessionId === 'main-2' && h.available === false));
  assert.ok(third.historical.every(h => h.live === false && h.available === false));
  // Agents alone can also provide the live roster.
  const cleared = takeover(teams, root, [], [], [], 420);
  assert.equal(cleared.members.length, 0);
  // Agent snapshots supplied by the host decide the rest of the live roster.
  const fourth = takeover(teams, root, ['promoted'], [{ sessionId: 'promoted', role: 'child', status: 'idle' }, { sessionId: 'solo', role: 'child', status: 'idle' }], [], 450);
  assert.deepEqual(fourth.members.map(m => [m.sessionId, m.role]), [['promoted', 'main'], ['solo', 'child']]);
});

test('supervision copies only public fields and is not invented from old terminals', () => {
  const teams = [];
  remember(teams, watch({ sessionId: 'old-agent', requestId: 't1', startedAt: 10, duty: 'audit', supervision: state }), 'completed');
  const result = takeover(teams, root, ['main'], [{ sessionId: 'main', status: 'idle' }], [
    watch({ sessionId: 'watched', requestId: 's1', startedAt: 100, supervision: { level: 'warning', reason: '注意', lastProgressAt: 5, signal: 2, corrections: 1, steps: 4, _args: { a: 1 }, _reads: {}, _calls: {}, _pausedAt: 7, extra: 'PRIVATE' } }),
  ], 20);
  // Fresh watch supervision is projected to the project-level view, never with internal caches.
  assert.deepEqual(result.supervision, { level: 'warning', reason: '注意', lastProgressAt: 5, signal: 2, corrections: 1, steps: 4 });
  assert.equal(result.active[0].supervision.level, 'warning');
  assert.equal(Object.hasOwn(result.active[0].supervision, '_args'), false);
  const dumped = JSON.stringify(teams);
  for (const secret of ['PRIVATE', '_args', '_errors', '_alerts', 'toolOutput', '_pausedAt']) assert.ok(!dumped.includes(secret), secret);
  // Agent-supplied supervision is projected through the same whitelist.
  const withAgent = takeover(teams, root, ['main'], [{ sessionId: 'main', status: 'idle', supervision: state }], [], 25);
  assert.deepEqual(withAgent.members[0].supervision, { level: 'check', kind: 'steps30', reason: '检查进展', lastProgressAt: 9, signal: 1, reviewedSignal: 0, corrections: 2, steps: 3 });
  assert.deepEqual(withAgent.supervision, withAgent.members[0].supervision);
  const dumpedAgain = JSON.stringify(teams);
  for (const secret of ['PRIVATE', '_args', '_errors', '_alerts', 'toolOutput', '_pausedAt']) assert.ok(!dumpedAgain.includes(secret), secret);
  // With no fresh supervision source, the project/member view is empty.
  const after = takeover(teams, root, ['main'], [{ sessionId: 'main', status: 'idle' }], [], 30);
  assert.equal(Object.hasOwn(after, 'supervision'), false);
  assert.equal(Object.hasOwn(after.members[0], 'supervision'), false);
  assert.equal(after.historical.find(h => h.sessionId === 'old-agent').duty, 'audit');
  assert.equal(after.historical.find(h => h.sessionId === 'old-agent').supervision.signal, 1);
  assert.equal(objectKeysOnly(after.historical.find(h => h.sessionId === 'old-agent').supervision), true);
  // With no live members or active work, the project-level view is cleared.
  const gone = takeover(teams, root, ['main'], [], [], 40);
  assert.equal(Object.hasOwn(gone, 'supervision'), false);
  const old = gone.historical.find(h => h.sessionId === 'old-agent');
  assert.deepEqual([old.live, old.available, old.duty, old.model], [false, false, 'audit', model('p1', 'm1')]);
  assert.equal(objectKeysOnly(old.supervision), true);
  assert.equal(gone.members.length, 0);
});

function objectKeysOnly(value) {
  return Object.keys(value).every(key => ['level', 'kind', 'reason', 'lastProgressAt', 'signal', 'reviewedSignal', 'corrections', 'steps'].includes(key));
}

test('inputs are validated and archives are JSON serializable', () => {
  assert.throws(() => remember(null, watch(), 'accepted'), /array/);
  assert.throws(() => remember([], watch(), ''), /status/);
  assert.throws(() => remember([], watch({ startedAt: NaN }), 'accepted'), /startedAt/);
  assert.throws(() => takeover([], root, [], [], [], NaN), /now/);
  const teams = [];
  remember(teams, watch({ task: 'PRIVATE TASK', messages: [{ text: 'PRIVATE' }] }), 'completed');
  const team = takeover(teams, root, ['main'], [{ sessionId: 'main', status: 'idle' }], [watch({ task: 'PRIVATE LIVE' })], 9);
  const dump = JSON.stringify(teams);
  assert.ok(!dump.includes('PRIVATE'));
  assert.deepEqual(JSON.parse(dump), teams);
  assert.equal(team.takenOverAt, 9);
});
