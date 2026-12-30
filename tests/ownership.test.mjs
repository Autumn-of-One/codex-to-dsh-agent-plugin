import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scope, checkConflict } from '../lib/coordination.js';
import { startAgentBridge, sendTask } from '../index.js';
import { choice, llm, resolveAgent } from './model-fixture.mjs';

test('scope leaves the original structure when optional duty and schedulerId are absent', () => {
  const cwd = process.cwd();
  const plain = scope(cwd, {});
  assert.deepEqual(Object.keys(plain).sort(), ['backupDir', 'projectRoot', 'startedAt', 'writeScope']);
  assert.equal(plain.backupDir, undefined);
  const labeled = scope(cwd, { duty: '  tests  ', schedulerId: ' thread-1 ' });
  assert.deepEqual(Object.keys(labeled).sort(), ['backupDir', 'duty', 'projectRoot', 'schedulerId', 'startedAt', 'writeScope']);
  assert.equal(labeled.duty, 'tests');
  assert.equal(labeled.schedulerId, 'thread-1');
  assert.equal(labeled.projectRoot, cwd);
  assert.deepEqual(labeled.writeScope, ['**']);
  assert.equal(Object.hasOwn(scope(cwd, { duty: '  ' }), 'duty'), false);
  assert.equal(Object.hasOwn(scope(cwd, { schedulerId: null }), 'schedulerId'), false);
  assert.throws(() => scope(cwd, { duty: 'bad\nlabel' }));
  assert.equal(scope(cwd, { duty: '字'.repeat(200) }).duty, '字'.repeat(200));
  assert.equal(scope(cwd, { duty: '  ' + '字'.repeat(200) + '  ' }).duty, '字'.repeat(200));
  assert.throws(() => scope(cwd, { duty: '字'.repeat(201) }), /duty.*200/);
  assert.throws(() => scope(cwd, { schedulerId: 42 }));
  // A read-only scope may still carry the scheduler and short label.
  const readOnly = scope(cwd, { readOnlyRoot: cwd, duty: 'audit', schedulerId: 'thread-2' });
  assert.deepEqual(readOnly.writeScope, []);
  assert.equal(readOnly.duty, 'audit');
  assert.equal(readOnly.schedulerId, 'thread-2');
});

test('another scheduler is rejected for a busy project, even with disjoint writes', () => {
  const cwd = process.cwd();
  const active = { sessionId: 'main-a', requestId: 'req-a', ...scope(cwd, { writeScope: ['src/**'], schedulerId: 'thread-a' }) };
  const otherWrite = { sessionId: 'child-b', requestId: 'req-b', ...scope(cwd, { writeScope: ['docs/file.md'], schedulerId: 'thread-b' }) };
  assert.throws(() => checkConflict([active], otherWrite), /其他调度者/);
  // Same owner can still use disjoint files for parallel work.
  checkConflict([active], { ...otherWrite, schedulerId: 'thread-a' });
  // A plain file collision keeps its original error.
  const plainA = { ...active, writeScope: ['docs/**'], schedulerId: undefined };
  const plainB = { ...otherWrite, schedulerId: undefined };
  assert.throws(() => checkConflict([plainA], plainB), /写入冲突/);
  assert.throws(() => checkConflict([plainA], { ...otherWrite, schedulerId: 'thread-b' }), /写入冲突/);
  assert.throws(() => checkConflict([{ ...active, writeScope: ['docs/**'] }], otherWrite), /其他调度者/);
});

test('ownership requires both distinct schedulers; read-only dispatch follows ownership while queries, waits, terminals and other projects stay allowed', () => {
  const cwd = process.cwd();
  const active = { sessionId: 'main-a', requestId: 'req-a', ...scope(cwd, { writeScope: ['src/**'], schedulerId: 'thread-a' }) };
  const next = { sessionId: 'child-b', requestId: 'req-b', ...scope(cwd, { writeScope: ['docs/file.md'], schedulerId: 'thread-b' }) };
  // No scheduler on either side keeps the old behavior.
  checkConflict([active], { ...next, schedulerId: undefined });
  checkConflict([{ ...active, schedulerId: undefined }], next);
  // Same project path with different textual spelling still counts as the same project.
  const otherSpelling = { ...next, projectRoot: cwd.replaceAll('\\', '/') + '/.' };
  assert.throws(() => checkConflict([active], otherSpelling), /其他调度者/);
  const otherProject = { ...next, projectRoot: join(cwd, '..', 'another-repo') };
  checkConflict([active], otherProject);
  // Waiting for an existing request and unowned monitors are not new tasks.
  checkConflict([active], { ...next, writeScope: undefined });
  checkConflict([{ sessionId: 'watching', baselineSeq: 0 }], next);
  // A terminal record without requestId is not in flight.
  checkConflict([{ ...active, requestId: undefined }], next);
  // A new read-only dispatch still belongs to its scheduler; distinct owners are rejected without writes.
  const otherRead = { sessionId: 'child-r', requestId: 'req-r', ...scope(cwd, { readOnlyRoot: cwd, schedulerId: 'thread-b' }) };
  assert.throws(() => checkConflict([active], otherRead), /其他调度者/);
  assert.throws(() => checkConflict([active], { writeScope: [], readOnlyRoot: cwd, projectRoot: cwd, schedulerId: 'thread-b' }), /其他调度者/);
  checkConflict([active], { ...otherRead, schedulerId: 'thread-a' });
  // Another scheduler's read-only task in the project also holds ownership against new writes or reads.
  const readOnlyOwned = { sessionId: 'main-r', requestId: 'req-r', ...scope(cwd, { readOnlyRoot: cwd, schedulerId: 'thread-a' }) };
  assert.throws(() => checkConflict([readOnlyOwned], next), /其他调度者/);
  assert.throws(() => checkConflict([readOnlyOwned], otherRead), /其他调度者/);
  checkConflict([readOnlyOwned], { ...otherRead, schedulerId: 'thread-a' });
});

async function openBridge(t, { holdTurns = false, seedEvents } = {}) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'dsh-ownership-')));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const sessions = [];
  const calls = { prompt: [] };
  let autoId = 0;
  function addSession({ id = 'auto-' + (++autoId), cwd: sessionCwd = cwd } = {}) {
    const session = { id, cwd: sessionCwd, title: 'Untitled', running: false, events: [], seq: 0, header: { id, cwd: sessionCwd } };
    sessions.push(session);
    return session;
  }
  function appendTurn(session, { rpcId, complete = true } = {}) {
    const push = (type, data) => {
      const event = { seq: ++session.seq, type };
      if (data !== undefined) event.data = structuredClone(data);
      session.events.push(event);
    };
    session.running = true;
    push('turn/start');
    push('user/message', { source: { kind: 'user', rpcId } });
    if (!complete) return;
    push('request/header', { header: { config: choice } });
    push('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } });
    push('turn/end', { reason: { kind: 'completed' } });
    session.running = false;
  }
  const sessionController = {
    async list() {
      return { items: sessions.map(s => ({ sessionId: s.id, cwd: s.cwd, running: s.running, updatedAt: '2026-01-01T00:00:00.000Z',
        projections: { values: { title: s.title } } })) };
    },
    async create({ cwd: created }) { return { sessionId: addSession({ cwd: created }).id }; },
    async rename({ sessionId, title }) { const s = sessions.find(item => item.id === sessionId); s.title = title; return { sessionId, title }; },
    async prompt(request) {
      const s = sessions.find(item => item.id === request.sessionId);
      calls.prompt.push(structuredClone(request));
      if (holdTurns) { s.running = true; return; }
      appendTurn(s, { rpcId: request.requestId });
    },
    resolveAgent(id) { return resolveAgent(id); },
  };
  const ctx = {
    llm, sessionController,
    subagents: { startActivation() {}, prompt() {}, capacityOf: () => ({ limit: 3, running: 0 }) },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'w', sessionIds: sessions.map(s => s.id) }] },
    get(name) { return ctx[name]; },
    on() { return () => {}; },
    sessionQuery: {
      async observeSession(id) {
        const s = sessions.find(item => item.id === id);
        return { header: structuredClone(s.header), events: structuredClone(s.events), projections: { values: { workingDirectory: s.cwd, title: s.title } } };
      },
      async readSession(id) { return { events: structuredClone(sessions.find(item => item.id === id).events) }; },
    },
  };
  const discoveryFile = join(root, 'bridge.json');
  if (seedEvents) await writeFile(discoveryFile + '.events.json', JSON.stringify({ watches: [], events: seedEvents(cwd) }));
  const bridge = await startAgentBridge(ctx, { approved: true, port: 0, discoveryFile });
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  return {
    root, cwd, bridge, ctx, sessions, calls, addSession, appendTurn,
    async post(path, body) {
      const response = await fetch('http://' + bridge.host + ':' + bridge.port + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + bridge.token, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return response.json();
    },
  };
}

test('sendTask calls acceptedMain only after prompt succeeds, not on rejection', async t => {
  const f = await openBridge(t);
  let enteredPrompt = false;
  let hookSawPrompt;
  const hookCalls = [];
  const watcher = {
    canScope: false,
    busyScope: () => false, pendingTask: () => false, check() {}, add() {}, rejected() {},
    async refresh() { return []; },
    acceptedMain(w) { hookSawPrompt = enteredPrompt; hookCalls.push(w); },
  };
  f.sessions.push({ id: 'main-fail', cwd: f.cwd, events: [], seq: 0 });
  const failing = {
    llm: f.ctx.llm,
    sessionController: { ...f.ctx.sessionController, async prompt() { throw new Error('prompt rejected'); } },
    sessionQuery: f.ctx.sessionQuery,
  };
  const failed = await sendTask(failing, { sessionId: 'main-fail', task: 'do not record', ...choice, background: true }, watcher);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /prompt rejected/);
  assert.equal(failed.status, 409);
  assert.equal(hookCalls.length, 0);
  assert.equal(hookSawPrompt, undefined);

  const okSession = f.addSession({ id: 'main-ok' });
  const workingCtx = {
    llm: f.ctx.llm, sessionQuery: f.ctx.sessionQuery,
    sessionController: {
      list: async () => ({ items: [{ sessionId: okSession.id, cwd: okSession.cwd }] }),
      resolveAgent: (id) => resolveAgent(id),
      async prompt(request) {
        assert.equal(hookCalls.length, 0, 'hook must wait for prompt success');
        enteredPrompt = true;
        f.appendTurn(okSession, { rpcId: request.requestId });
      },
    },
  };
  const sent = await sendTask(workingCtx, { sessionId: 'main-ok', task: 'x', ...choice, background: true, duty: 'lead', schedulerId: 'thread-1' }, watcher);
  assert.equal(sent.ok, true);
  assert.equal(sent.status, 'accepted');
  assert.equal(hookCalls.length, 1);
  assert.equal(hookSawPrompt, true);
  assert.equal(hookCalls[0].sessionId, 'main-ok');
  assert.equal(hookCalls[0].requestId, sent.requestId);
  assert.equal(hookCalls[0].duty, 'lead');
  assert.equal(hookCalls[0].schedulerId, 'thread-1');
  assert.equal(hookCalls[0].status, undefined);
});

test('sendTask works without watcher, and new main creation/resume keeps team, duty and scheduler', async t => {
  const f = await openBridge(t, { holdTurns: true });
  const session = f.addSession({ id: 'manual' });
  f.appendTurn(session, { rpcId: 'earlier' });
  // A scoped send without a watcher still awaits completion normally.
  const directSend = await sendTask({
    llm: f.ctx.llm, sessionQuery: f.ctx.sessionQuery,
    sessionController: {
      async prompt(request) { f.appendTurn(session, { rpcId: request.requestId }); },
      resolveAgent: id => resolveAgent(id),
    },
  }, { sessionId: 'manual', task: 'hello', ...choice, timeoutSec: 1 }, undefined);
  assert.equal(directSend.ok, true);
  assert.equal(directSend.status, 'completed');
  assert.equal(directSend.messages[0].text, 'ok');

  // Full bridge: new-main creation forwards options into sendTask/scope.
  const created = await f.post('/sessions/create-test', { ...choice, cwd: f.cwd, task: 'main first', codexClient: true, background: true, duty: 'lead', schedulerId: 'thread-A' });
  assert.equal(created.ok, true);
  assert.equal(created.status, 'accepted');
  assert.equal(f.calls.prompt.length, 1);
  const resume = await f.post('/resume', { root: f.cwd });
  assert.equal(resume.ok, true);
  assert.equal(resume.team.takenOverAt > 0, true);
  assert.equal(resume.team.projectRoot, f.cwd);
  assert.ok(resume.team.history.some(h => h.sessionId === created.sessionId && h.requestId === created.requestId));
  assert.ok(resume.team.members.some(m => m.sessionId === created.sessionId && m.live === true && m.role === 'main' && m.duty === 'lead'));
  assert.equal(resume.watches.length, 1);
  assert.equal(resume.delegation.pending, 1);
  const watched = resume.watches[0];
  assert.equal(watched.duty, 'lead');
  assert.equal(watched.schedulerId, 'thread-A');
  // /resume is read-only and keeps ownership metadata; it never prompts.
  const again = await f.post('/resume', { root: f.cwd });
  assert.equal(again.watches[0].schedulerId, 'thread-A');
  assert.equal(f.calls.prompt.length, 1);
});

test('/resume event mapping preserves supervision payloads', async t => {
  const supervision = { level: 'check', signal: 1, reason: '检查进展', reviewedSignal: 0 };
  const f = await openBridge(t, { seedEvents: cwd => [{
    eventId: 'seed-main/supervision/seed-request/1', requestId: 'seed-request', requestIds: ['seed-request'],
    sessionId: 'seed-main', projectRoot: cwd, status: 'supervision', supervision,
  }, { eventId: 'seed-main/7', requestId: 'other', sessionId: 'seed-main', projectRoot: cwd, status: 'completed', verified: true }] });
  const resume = await f.post('/resume', { root: f.cwd });
  assert.equal(resume.ok, true);
  const mapped = resume.events.find(e => e.eventId === 'seed-main/supervision/seed-request/1');
  assert.ok(mapped);
  assert.equal(mapped.status, 'supervision');
  assert.deepEqual(mapped.supervision, supervision);
  const ordinary = resume.events.find(e => e.eventId === 'seed-main/7');
  assert.ok(ordinary);
  assert.equal(Object.hasOwn(ordinary, 'supervision'), false);
});
