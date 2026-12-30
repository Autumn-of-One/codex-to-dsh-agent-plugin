import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAgentBridge } from '../index.js';
import { choice, llm, resolveAgent } from './model-fixture.mjs';

const CODEX_REQUEST_ID = /^dsh-agent-codex-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) assert.fail(message);
    await pause(10);
  }
}

const createRequest = (cwd, extra = {}) => ({ ...choice, cwd, task: 'fixture task', codexClient: true, background: true, ...extra });
const sendRequest = (sessionId, extra = {}) => ({ ...choice, sessionId, task: 'fixture task', codexClient: true, background: true, ...extra });

// In-memory DSH host: no real sessions, workspace metadata, or model calls.
async function openFixture(t, { holdCreate = false, holdTurns = false, deferTurnEvents = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-main-'));
  const cwd = join(root, 'project');
  const otherCwd = join(root, 'other-project');
  await mkdir(cwd);
  await mkdir(otherCwd);
  const sessions = [];
  const calls = { create: [], rename: [], prompt: [], observe: [] };
  let autoId = 0;
  let releaseCreate;
  const createGate = holdCreate && new Promise(resolve => { releaseCreate = resolve; });

  function sessionOf(id) {
    return sessions.find(session => session.id === id);
  }
  function addSession({ id = `auto-${++autoId}`, cwd: sessionCwd = cwd, title = 'Untitled' } = {}) {
    const session = { id, cwd: sessionCwd, title, running: false, events: [], seq: 0 };
    session.header = { id, cwd: sessionCwd };
    sessions.push(session);
    return session;
  }
  // Mirrors the event shapes consumed by lib/dashboard.js summarize().
  function appendTurn(session, { rpcId, complete = true, text = 'fixture turn' } = {}) {
    const push = (type, data) => {
      const event = { seq: ++session.seq, type };
      if (data !== undefined) event.data = data;
      session.events.push(event);
    };
    session.running = true;
    push('turn/start');
    push('user/message', { source: { kind: 'user', ...(rpcId ? { rpcId } : {}) }, content: [{ type: 'text', text }] });
    if (!complete) return;
    push('request/header', { header: { config: { ...choice } } });
    push('assistant/message', { message: { content: [{ type: 'text', text: 'fixture reply' }] } });
    push('turn/end', { reason: { kind: 'completed' } });
    session.running = false;
  }

  const sessionController = {
    async list() {
      return { items: sessions.map(session => ({
        sessionId: session.id,
        cwd: session.cwd,
        running: session.running,
        updatedAt: '2026-01-01T00:00:00.000Z',
        projections: { values: { title: session.title } },
      })) };
    },
    async create(options) {
      calls.create.push(structuredClone(options));
      if (createGate) await createGate;
      return { sessionId: addSession({ cwd: options.cwd, title: '' }).id };
    },
    async rename(request) {
      calls.rename.push(structuredClone(request));
      const session = sessionOf(request.sessionId);
      if (!session) throw new Error('unknown session ' + request.sessionId);
      session.title = request.title;
      return { sessionId: session.id, title: session.title };
    },
    async prompt(request) {
      const session = sessionOf(request.sessionId);
      if (!session) throw new Error('unknown session ' + request.sessionId);
      calls.prompt.push(structuredClone(request));
      if (deferTurnEvents) {
        session.running = true; // accepted, but the event log has not caught up yet
        return;
      }
      appendTurn(session, { rpcId: request.requestId, complete: !holdTurns });
    },
    resolveAgent(id) {
      const resolved = resolveAgent(id);
      if (sessionOf(id)?.running) resolved.agent.status = 'running';
      return resolved;
    },
  };
  const workspaceRegistry = {
    archivedSessionIds: [],
    list: () => [{ id: 'fixture-workspace', sessionIds: sessions.map(session => session.id) }],
  };
  const observe = id => {
    const session = sessionOf(id);
    if (!session) throw new Error('unknown session ' + id);
    calls.observe.push(id);
    return {
      header: structuredClone(session.header),
      events: structuredClone(session.events),
      projections: { values: { workingDirectory: session.cwd, title: session.title } },
    };
  };
  const ctx = {
    llm,
    sessionController,
    workspaceRegistry,
    get(name) { return ctx[name]; },
    on() { return () => {}; },
    sessionQuery: {
      async observeSession(id) { return observe(id); },
      async readSession(id) {
        const session = sessionOf(id);
        if (!session) throw new Error('unknown session ' + id);
        return { events: structuredClone(session.events) };
      },
    },
  };
  let bridge;
  try {
    bridge = await startAgentBridge(ctx, { approved: true, port: 0, discoveryFile: join(root, 'bridge.json') });
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  t.after(async () => {
    releaseCreate?.();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, cwd, otherCwd, bridge, ctx, sessions, calls, addSession, appendTurn, session: sessionOf,
    archive(id) { workspaceRegistry.archivedSessionIds.push(id); },
    releaseCreate() { releaseCreate?.(); },
    async post(path, body) {
      const response = await fetch(`http://${bridge.host}:${bridge.port}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

async function settle(fixture, sessionId) {
  await waitFor(async () => {
    const { body } = await fixture.post('/watches/list', {});
    assert.equal(body.ok, true);
    return !body.watches.some(watch => watch.sessionId === sessionId && watch.requestId);
  }, `watch for ${sessionId} did not settle`);
}

test('second create for the same cwd returns the verified Codex main session without sending again', async t => {
  const fixture = await openFixture(t);
  const first = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'first' }));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.status, 'accepted');
  assert.match(first.body.requestId, CODEX_REQUEST_ID);
  assert.equal(first.body.sessionId, fixture.sessions[0].id);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.rename.length, 1);
  assert.equal(fixture.calls.prompt.length, 1);
  assert.equal(fixture.calls.prompt[0].sessionId, first.body.sessionId);
  assert.equal(fixture.calls.prompt[0].requestId, first.body.requestId);
  assert.equal(fixture.calls.prompt[0].mode, 'queue');
  assert.match(fixture.calls.prompt[0].content[0].text, /禁止 DSH .*使用 PowerShell/);
  const sessionId = first.body.sessionId;
  const originalTitle = fixture.sessions[0].title;
  await settle(fixture, sessionId);

  const second = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'second', task: 'must not be sent' }));
  assert.equal(second.body.ok, false);
  assert.equal(second.body.sessionId, sessionId);
  assert.equal(fixture.sessions.length, 1);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.rename.length, 1);
  assert.equal(fixture.sessions[0].title, originalTitle);
  assert.equal(fixture.calls.prompt.length, 1);
  assert.equal(fixture.calls.prompt[0].requestId, first.body.requestId);

  const elsewhere = await fixture.post('/sessions/create-test', createRequest(fixture.otherCwd, { title: 'other project' }));
  assert.equal(elsewhere.body.ok, true);
  assert.match(elsewhere.body.requestId, CODEX_REQUEST_ID);
  assert.notEqual(elsewhere.body.sessionId, sessionId);
  assert.equal(fixture.calls.create.length, 2);
  assert.equal(fixture.calls.prompt.length, 2);
  assert.equal(fixture.calls.prompt[1].sessionId, elsewhere.body.sessionId);
  await settle(fixture, elsewhere.body.sessionId);
});

test('a busy verified Codex main session still returns its ID and is never prompted again', async t => {
  const fixture = await openFixture(t, { holdTurns: true });
  const first = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'busy' }));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.status, 'accepted');
  const sessionId = first.body.sessionId;
  assert.equal(fixture.sessions[0].running, true);
  assert.equal(fixture.calls.prompt.length, 1);
  const { body: pending } = await fixture.post('/watches/list', {});
  assert.ok(pending.watches.some(watch => watch.sessionId === sessionId && watch.requestId === first.body.requestId));

  const second = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'retry', task: 'must not be queued' }));
  assert.equal(second.body.ok, false);
  assert.equal(second.body.sessionId, sessionId);
  assert.equal(fixture.sessions.length, 1);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.rename.length, 1);
  assert.equal(fixture.calls.prompt.length, 1);
  assert.equal(fixture.sessions[0].running, true);
  assert.equal(fixture.sessions[0].events.filter(event => event.type === 'user/message').length, 1);
  assert.equal(fixture.sessions[0].events.filter(event => event.type === 'turn/end').length, 0);
});

test('a verified main session awaiting its event is not duplicated before the user/message arrives', async t => {
  const fixture = await openFixture(t, { deferTurnEvents: true });
  const first = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'in flight' }));
  assert.equal(first.body.ok, true);
  assert.match(first.body.requestId, CODEX_REQUEST_ID);
  const sessionId = first.body.sessionId;
  const running = fixture.session(sessionId);
  assert.equal(running.running, true);
  assert.equal(running.events.some(event => event.type === 'user/message'), false);
  assert.equal(fixture.calls.prompt.length, 1);

  const second = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'in flight' }));
  assert.equal(second.body.ok, false);
  assert.equal(second.body.sessionId, sessionId);
  assert.equal(fixture.sessions.length, 1);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.prompt.length, 1);
});

test('concurrent creates for one cwd create one session and send one prompt', async t => {
  const fixture = await openFixture(t, { holdCreate: true });
  const body = createRequest(fixture.cwd, { title: 'concurrent' });
  const first = fixture.post('/sessions/create-test', body);
  await waitFor(() => fixture.calls.create.length === 1, 'first create never started');
  const fallback = setTimeout(fixture.releaseCreate, 3000);
  const two = await fixture.post('/sessions/create-test', body);
  clearTimeout(fallback);
  fixture.releaseCreate();
  const one = await first;
  const results = [one.body, two.body];
  const winners = results.filter(result => result.ok === true);
  const losers = results.filter(result => result.ok === false);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const winner = winners[0];
  const loser = losers[0];
  assert.match(winner.requestId, CODEX_REQUEST_ID);
  assert.equal(fixture.sessions.length, 1);
  assert.equal(winner.sessionId, fixture.sessions[0].id);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.rename.length, 1);
  assert.equal(fixture.calls.prompt.length, 1);
  assert.equal(fixture.calls.prompt[0].sessionId, winner.sessionId);
  if (loser.sessionId !== undefined) assert.equal(loser.sessionId, winner.sessionId);
  await settle(fixture, winner.sessionId);

  const third = await fixture.post('/sessions/create-test', body);
  assert.equal(third.body.ok, false);
  assert.equal(third.body.sessionId, winner.sessionId);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.prompt.length, 1);
});

test('a separate main requires explicit user intent and a nonempty first task', async t => {
  const f = await openFixture(t);
  const create = extra => f.post('/sessions/create-test', createRequest(f.cwd, extra));
  assert.equal((await create({task:' '})).body.ok, false);
  assert.equal(f.calls.create.length, 0);
  const first = (await create()).body;
  await settle(f, first.sessionId);
  const duplicate = (await create({cwd:f.cwd + '/.',newMainRequested:'true'})).body;
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.sessionId, first.sessionId);
  const separate = (await create({newMainRequested:true})).body;
  assert.equal(separate.ok, true);
  assert.notEqual(separate.sessionId, first.sessionId);
  assert.equal(f.calls.prompt.length, 2);
  await settle(f, separate.sessionId);
});

test('an archived verified Codex session does not block a new session', async t => {
  const fixture = await openFixture(t);
  const first = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'to archive' }));
  assert.equal(first.body.ok, true);
  const oldId = first.body.sessionId;
  await settle(fixture, oldId);
  fixture.archive(oldId);
  assert.deepEqual(fixture.ctx.workspaceRegistry.archivedSessionIds, [oldId]);

  const second = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'after archive' }));
  assert.equal(second.body.ok, true);
  assert.match(second.body.requestId, CODEX_REQUEST_ID);
  assert.notEqual(second.body.sessionId, oldId);
  assert.equal(fixture.calls.create.length, 2);
  assert.equal(fixture.calls.prompt.length, 2);
  assert.deepEqual(fixture.calls.prompt.map(request => request.sessionId), [oldId, second.body.sessionId]);
  await settle(fixture, second.body.sessionId);
});

test('a manually taken-over Codex session neither blocks creation nor accepts Codex tasks', async t => {
  const fixture = await openFixture(t);
  const first = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'was Codex' }));
  assert.equal(first.body.ok, true);
  const session = fixture.session(first.body.sessionId);
  await settle(fixture, session.id);
  fixture.appendTurn(session, { text: 'typed manually' });
  const before = structuredClone(session.events);

  const refused = await fixture.post('/tasks/send', sendRequest(session.id, { task: 'Codex must not take over' }));
  assert.equal(refused.body.ok, false);
  assert.equal(fixture.calls.prompt.length, 1);
  assert.deepEqual(session.events, before);

  const created = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'fresh after takeover' }));
  assert.equal(created.body.ok, true);
  assert.match(created.body.requestId, CODEX_REQUEST_ID);
  assert.notEqual(created.body.sessionId, session.id);
  assert.equal(fixture.calls.create.length, 2);
  assert.equal(fixture.calls.prompt.length, 2);
  assert.equal(fixture.calls.prompt[1].sessionId, created.body.sessionId);
  assert.deepEqual(session.events, before);
  await settle(fixture, created.body.sessionId);
});

test('Codex /tasks/send refuses an ordinary manual session but continues a verified main session', async t => {
  const fixture = await openFixture(t);
  const manual = fixture.addSession({ id: 'manual-session', title: 'GPT · manually named' });
  fixture.appendTurn(manual, { rpcId: `dsh-agent-${randomUUID()}`, text: 'written by hand' });
  const manualEvents = structuredClone(manual.events);

  const refused = await fixture.post('/tasks/send', sendRequest(manual.id, { task: 'take over manual' }));
  assert.equal(refused.body.ok, false);
  assert.equal(fixture.calls.prompt.length, 0);
  assert.equal(fixture.calls.create.length, 0);
  assert.deepEqual(manual.events, manualEvents);
  assert.equal(manual.running, false);

  const created = await fixture.post('/sessions/create-test', createRequest(fixture.cwd, { title: 'verified main' }));
  assert.equal(created.body.ok, true);
  assert.match(created.body.requestId, CODEX_REQUEST_ID);
  assert.notEqual(created.body.sessionId, manual.id);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.prompt.length, 1);
  const sessionId = created.body.sessionId;
  await settle(fixture, sessionId);

  const continued = await fixture.post('/tasks/send', sendRequest(sessionId, { task: 'continue as Codex' }));
  assert.equal(continued.body.ok, true);
  assert.equal(continued.body.status, 'accepted');
  assert.match(continued.body.requestId, CODEX_REQUEST_ID);
  assert.notEqual(continued.body.requestId, created.body.requestId);
  assert.equal(fixture.calls.prompt.length, 2);
  assert.deepEqual(fixture.calls.prompt.map(request => request.sessionId), [sessionId, sessionId]);
  assert.equal(fixture.calls.prompt[1].requestId, continued.body.requestId);
  assert.equal(fixture.calls.prompt[1].mode, 'queue');
  assert.equal(fixture.calls.create.length, 1);
  assert.deepEqual(manual.events, manualEvents);
  await settle(fixture, sessionId);
});

test('concurrent writes serialize, resume is project scoped, terminal events release before ack',async t=>{
  const f=await openFixture(t,{holdTurns:true});
  f.ctx.subagents={startActivation(){},prompt(){},capacityOf:()=>({limit:3,running:0})};
  const ids=['a','b','c'];
  for(const id of ids) f.appendTurn(f.addSession({id}),{rpcId:'dsh-agent-codex-'+randomUUID()});
  const backupDir=join(f.root,'.backup','20261229-201713');
  const send=(id,writeScope)=>f.post('/tasks/send',sendRequest(id,{writeScope,backupDir}));
  const results=await Promise.all([send('a',['lib/**']),send('b',['LIB/file.js'])]);
  assert.equal(f.calls.prompt.length,1);
  assert.match(f.calls.prompt[0].content[0].text,/20261229-201713/);
  const winner=results.find(r=>r.body.ok).body;
  assert.match(results.find(r=>!r.body.ok).body.error,/写入冲突/);
  const loser=winner.sessionId==='a'?'b':'a';
  assert.equal((await send('c',[])).body.ok,true);
  const resume=async root=>(await f.post('/resume',{root})).body;
  assert.equal((await resume(f.otherCwd)).watches.length,0);
  const before=await resume(f.cwd);
  assert.equal(before.partial,false);
  assert.equal(before.watches.length,2);
  assert.equal(before.watches[0].backupDir,backupDir);
  assert.equal(before.delegation.pending,2);
  assert.equal((await f.post('/health',{})).body.pending,2);
  const s=f.session(winner.sessionId);
  s.events.push({seq:++s.seq,type:'request/header',data:{header:{config:choice}}},
    {seq:++s.seq,type:'assistant/message',data:{message:{content:'done'},usage:{totalTokens:20}}},
    {seq:++s.seq,type:'turn/end',data:{reason:{kind:'completed'}}});
  s.running=false;
  const after=await resume(f.cwd);
  assert.equal(after.watches.length,1);
  assert.equal(after.usage.totalTokens,20);
  assert.equal(after.events[0].requestId,winner.requestId);
  assert.equal(after.delegation.pending,1);
  assert.equal(after.delegation.finished,1);
  assert.equal(after.delegation.records[0].requestId,winner.requestId);
  assert.equal((await resume(f.cwd)).events.length,1);
  assert.equal((await send(loser,['lib/file.js'])).body.ok,true);
  assert.equal(f.calls.prompt.length,3);
});
