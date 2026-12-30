import test from 'node:test';
import assert from 'node:assert/strict';
import { remember, takeover } from '../lib/team.js';

const root = 'E:\\Work\\Project';
const model = (provider, name) => ({ provider, model: name });
const watch = (overrides = {}) => ({
  projectRoot: root, sessionId: 'main', requestId: 'r-user', startedAt: 100,
  expected: { ...model('p', 'chosen'), reasoningEffort: 'high' }, modelSource: 'user', ...overrides,
});
const choice = (overrides = {}) => ({
  provider: 'p', model: 'chosen', startedAt: 100, source: 'user', requestId: 'r-user', sessionId: 'main', ...overrides,
});
const legacyTeam = (overrides = {}) => ({
  projectRoot: root, model: null, modelStartedAt: null, history: [], known: [], takenOverAt: null, ...overrides,
});
const entry = (overrides = {}) => ({
  sessionId: 'main', requestId: 'r-user', startedAt: 100, status: 'completed',
  model: model('p', 'chosen'), modelSource: 'user', ...overrides,
});

test('an explicit user choice records its time and source apart from the executed model', () => {
  const teams = [];
  const first = remember(teams, watch(), 'accepted');
  assert.deepEqual(first.model, model('p', 'chosen'));
  assert.deepEqual(first.modelChoice, choice());
  assert.deepEqual(first.inheritableModel, choice());
  assert.notStrictEqual(first.modelChoice, first.inheritableModel);
  assert.equal(first.history[0].modelSource, 'user');
  assert.equal(JSON.stringify(first).includes('reasoningEffort'), false);

  // Inherited work can change the latest execution model, but not the user's choice.
  const inherited = remember(teams, watch({ requestId: 'r-inherited', sessionId: 'child', startedAt: 200,
    expected: model('q', 'executor'), modelSource: 'inherited' }), 'completed');
  assert.deepEqual(inherited.model, model('q', 'executor'));
  assert.equal(inherited.modelStartedAt, 200);
  assert.deepEqual(inherited.modelChoice, choice());
  assert.deepEqual(inherited.inheritableModel, choice());
  assert.equal(inherited.history.find(h => h.requestId === 'r-inherited').modelSource, 'inherited');

  // Unknown provenance (old watches) is observed as execution metadata only.
  const unknown = remember(teams, watch({ requestId: 'r-unknown', sessionId: 'worker', startedAt: 250,
    expected: model('z', 'observed'), modelSource: undefined }), 'accepted');
  assert.deepEqual(unknown.model, model('z', 'observed'));
  assert.deepEqual(unknown.modelChoice, choice());
  assert.equal(Object.hasOwn(unknown.history.find(h => h.requestId === 'r-unknown'), 'modelSource'), false);

  // An older explicit choice arriving late cannot roll the selection back.
  const stale = remember(teams, watch({ requestId: 'r-stale', startedAt: 50,
    expected: model('p', 'stale-user'), modelSource: 'user' }), 'completed');
  assert.deepEqual(stale.modelChoice, choice());
  assert.deepEqual(stale.inheritableModel, choice());

  // A later explicit choice advances at its own dispatch time; the inherited latest execution stays separate.
  const mid = remember(teams, watch({ requestId: 'r-mid', startedAt: 150,
    expected: model('p', 'mid-user'), modelSource: 'user' }), 'completed');
  const midChoice = choice({ model: 'mid-user', startedAt: 150, requestId: 'r-mid' });
  assert.deepEqual(mid.modelChoice, midChoice);
  assert.deepEqual(mid.inheritableModel, midChoice);
  assert.deepEqual(mid.model, model('z', 'observed'));
  assert.equal(mid.modelStartedAt, 250);

  // A newer explicit user choice replaces the choice and the safe inheritance candidate.
  const fresh = remember(teams, watch({ requestId: 'r-fresh', sessionId: 'other', startedAt: 300,
    expected: model('p', 'fresh'), modelSource: 'user' }), 'accepted');
  const freshChoice = choice({ model: 'fresh', startedAt: 300, requestId: 'r-fresh', sessionId: 'other' });
  assert.deepEqual(fresh.modelChoice, freshChoice);
  assert.deepEqual(fresh.inheritableModel, freshChoice);
  assert.deepEqual(fresh.model, model('p', 'fresh'));

  // A live snapshot describes what the agent runs, not what the user selected.
  const archive = takeover(teams, root, ['main'], [
    { sessionId: 'main', role: 'main', status: 'idle', model: model('q', 'actual-live') },
  ], [], 500);
  assert.deepEqual(archive.modelChoice, freshChoice);
  assert.deepEqual(archive.inheritableModel, freshChoice);
  assert.deepEqual(archive.members[0].model, model('q', 'actual-live'));
  assert.equal(archive.members[0].modelSource, 'live');
});

test('missing, inherited, or unknown provenance never creates an inheritance candidate', () => {
  const teams = [];
  const inherited = remember(teams, watch({ expected: model('p', 'executed'), modelSource: 'inherited' }), 'accepted');
  assert.deepEqual(inherited.model, model('p', 'executed'));
  assert.equal(inherited.modelChoice, null);
  assert.equal(inherited.inheritableModel, null);
  const unknown = remember(teams, watch({ requestId: 'r-old', startedAt: 200, expected: model('q', 'observed'), modelSource: undefined }), 'completed');
  assert.deepEqual(unknown.model, model('q', 'observed'));
  assert.equal(unknown.modelChoice, null);
  assert.equal(unknown.inheritableModel, null);
  const noModel = remember(teams, watch({ requestId: 'r-empty', startedAt: 300, expected: undefined, modelSource: 'user' }), 'accepted');
  assert.equal(noModel.modelChoice, null);
  assert.equal(noModel.inheritableModel, null);
  assert.throws(() => remember([], watch({ modelSource: 'assistant' }), 'accepted'), /modelSource/);
  assert.throws(() => remember([], watch({ modelSource: null }), 'accepted'), /modelSource/);
  // A stored candidate with forged provenance is rejected rather than treated as a user choice.
  const forged = legacyTeam({ model: model('p', 'forged'), modelChoice: { ...choice({ model: 'forged' }), source: 'assistant' } });
  const archive = takeover([forged], root, [], [], [], 9);
  assert.equal(archive.modelChoice, null);
  assert.equal(archive.inheritableModel, null);
});

test('a matching later receipt cannot downgrade explicit user provenance', () => {
  const teams = [];
  remember(teams, watch(), 'accepted');
  assert.equal(teams[0].modelChoice.source, 'user');
  const partial = remember(teams, watch({ modelSource: undefined }), 'completed');
  assert.equal(partial.history.length, 1);
  assert.equal(partial.history[0].status, 'completed');
  assert.equal(partial.history[0].modelSource, 'user');
  assert.equal(partial.history[0].model.model, 'chosen');
  assert.deepEqual(partial.modelChoice, choice());
  assert.deepEqual(partial.inheritableModel, choice());
  // An explicitly inherited receipt with the same expected model still does not rewrite the user choice.
  const replayed = remember(teams, watch({ modelSource: 'inherited' }), 'completed');
  assert.equal(replayed.history.length, 1);
  assert.deepEqual(replayed.modelChoice, choice());
  assert.deepEqual(replayed.inheritableModel, choice());
});

test('the user choice survives bounded history and JSON persistence', () => {
  const teams = [];
  remember(teams, watch({ sessionId: 'original', requestId: 'first-choice', startedAt: 1 }), 'completed');
  for (let i = 2; i <= 70; i += 1) {
    remember(teams, watch({ sessionId: 'worker-' + i, requestId: 'r-' + i, startedAt: i,
      expected: model('q', 'm' + i), modelSource: 'inherited' }), 'completed');
  }
  const team = teams[0];
  assert.equal(team.history.some(h => h.requestId === 'first-choice'), false);
  assert.deepEqual(team.model, model('q', 'm70'));
  const stored = choice({ startedAt: 1, requestId: 'first-choice', sessionId: 'original' });
  assert.deepEqual(team.modelChoice, stored);
  assert.deepEqual(team.inheritableModel, stored);
  const restored = JSON.parse(JSON.stringify(teams));
  const next = remember(restored, watch({ requestId: 'after-reload', startedAt: 80, expected: model('q', 'after'), modelSource: 'inherited' }), 'accepted');
  assert.deepEqual(next.modelChoice, stored);
  assert.deepEqual(next.inheritableModel, stored);
  assert.deepEqual(next.model, model('q', 'after'));
});

test('legacy archives migrate only explicit user evidence from the same project', () => {
  const other = legacyTeam({ projectRoot: 'E:\\Work\\Other', history: [entry({ sessionId: 'foreign', requestId: 'foreign', startedAt: 900, model: model('f', 'foreign') })] });
  const empty = legacyTeam({ projectRoot: 'e:/work/project/', history: [
    entry({ requestId: 'inherited', startedAt: 300, model: model('q', 'later'), modelSource: 'inherited' }),
    { ...entry({ requestId: 'unknown', startedAt: 400, model: model('z', 'unknown') }), modelSource: undefined },
  ] });
  const teams = [other, empty];
  const noEvidence = takeover(teams, root, [], [], [], 10);
  assert.equal(noEvidence.modelChoice, null);
  assert.equal(noEvidence.inheritableModel, null);
  assert.equal(other.modelChoice, undefined, 'another project is not inspected or rewritten');
  assert.equal(empty.modelChoice, null);
  assert.equal(noEvidence.history.some(h => h.requestId === 'inherited' && h.modelSource !== 'inherited'), false);

  const historyEvidence = legacyTeam({ history: [
    ...empty.history,
    entry({ requestId: 'old-user', startedAt: 110, model: model('p', 'older') }),
    entry({ sessionId: 'same-time-other', requestId: 'same-time-other', startedAt: 100, model: model('wrong', 'same-time'), modelSource: 'inherited' }),
  ] });
  const migrated = takeover([historyEvidence], root, [], [], [], 11);
  const oldChoice = choice({ model: 'older', startedAt: 110, requestId: 'old-user' });
  assert.deepEqual(migrated.modelChoice, oldChoice);
  assert.deepEqual(migrated.inheritableModel, oldChoice);
  // Legacy team.model keeps its original { provider, model } shape and latest-dispatch behavior.
  assert.deepEqual(migrated.model, model('z', 'unknown'));
  assert.equal(migrated.modelStartedAt, 400);
  assert.equal(JSON.stringify(migrated.model).includes('source'), false);

  const knownEvidence = legacyTeam({ known: [{
    sessionId: 'worker', requestId: 'r-known', model: model('k', 'known-choice'), modelStartedAt: 140, modelSource: 'user',
  }], model: model('p', 'legacy-only') });
  const fromKnown = takeover([knownEvidence], root, [], [], [], 12);
  assert.deepEqual(fromKnown.modelChoice, choice({ provider: 'k', model: 'known-choice', startedAt: 140, requestId: 'r-known', sessionId: 'worker' }));
  assert.deepEqual(fromKnown.inheritableModel, fromKnown.modelChoice);
  assert.deepEqual(fromKnown.model, model('p', 'legacy-only'));
});

test('ambiguous explicit evidence yields no choice until a strictly newer user choice', () => {
  const conflict = legacyTeam({ history: [
    entry({ sessionId: 'a', requestId: 'ua', startedAt: 200, model: model('p', 'a') }),
    entry({ sessionId: 'b', requestId: 'ub', startedAt: 200, model: model('p', 'b') }),
  ] });
  const teams = [conflict];
  const archived = takeover(teams, root, [], [], [], 20);
  assert.equal(archived.modelChoice, null);
  assert.equal(archived.inheritableModel, null);
  assert.equal(archived.modelChoiceConflictAt, 200);
  const stillAmbiguous = remember(teams, watch({ requestId: 'uc', startedAt: 200, expected: model('p', 'c') }), 'accepted');
  assert.equal(stillAmbiguous.modelChoice, null);
  assert.equal(stillAmbiguous.inheritableModel, null);
  const older = remember(teams, watch({ requestId: 'u-old', startedAt: 150, expected: model('p', 'old') }), 'accepted');
  assert.equal(older.modelChoice, null);
  assert.equal(older.inheritableModel, null);
  const resolved = remember(teams, watch({ requestId: 'u-new', sessionId: 'new', startedAt: 300, expected: model('p', 'new') }), 'accepted');
  assert.deepEqual(resolved.modelChoice, choice({ model: 'new', startedAt: 300, requestId: 'u-new', sessionId: 'new' }));
  assert.deepEqual(resolved.inheritableModel, resolved.modelChoice);
  assert.equal(Object.hasOwn(resolved, 'modelChoiceConflictAt'), false);
  assert.deepEqual(resolved.model, model('p', 'new'));

  // A same-time disagreement observed at runtime is also ambiguous, and inheritance cannot fill the gap.
  const runtime = [];
  remember(runtime, watch({ requestId: 'ra', startedAt: 100, expected: model('p', 'a') }), 'accepted');
  const clash = remember(runtime, watch({ requestId: 'rb', startedAt: 100, expected: model('p', 'b') }), 'accepted');
  assert.equal(clash.modelChoice, null);
  assert.equal(clash.inheritableModel, null);
  const inherited = remember(runtime, watch({ requestId: 'rc', sessionId: 'child', startedAt: 500, expected: model('q', 'inherited'), modelSource: 'inherited' }), 'accepted');
  assert.equal(inherited.modelChoice, null);
  assert.equal(inherited.inheritableModel, null);
  assert.deepEqual(inherited.model, model('q', 'inherited'));
  const userAgain = remember(runtime, watch({ requestId: 'rd', startedAt: 600, expected: model('r', 'explicit') }), 'accepted');
  assert.deepEqual(userAgain.modelChoice.model, 'explicit');
  assert.deepEqual(userAgain.inheritableModel, userAgain.modelChoice);
});
