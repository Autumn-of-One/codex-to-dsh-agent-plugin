import test from 'node:test';
import { choice, llm, resolveAgent } from './model-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, createTestSessionAndRun, readSession, sendTask, startAgentBridge } from '../index.js';

async function bridgeForTest(t, ctx) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-agent-plugin-test-'));
  const bridge = await startAgentBridge(ctx, { approved: true, port: 0, discoveryFile: join(directory, 'bridge.json') });
  t.after(async () => {
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  });
  return bridge;
}

test('bridge lists sessions through DSH host service with bearer authentication', async (t) => {
  const ctx = {
    get(name) {
      if (name === 'sessionController') return { list: async () => ({ items: [
        { sessionId: 's-1', cwd: 'E:/work', running: true, projections: { values: { title: 'Active' } } },
        { sessionId: 's-hidden', cwd: 'E:/work', origin: 'subagent', running: false, projections: { values: { title: 'Hidden backend session' } } },
        { sessionId: 's-subagent', cwd: 'E:/work', origin: 'subagent', running: false, projections: { values: { title: 'Subagent' } } },
        { sessionId: 's-unassigned', cwd: 'E:/work', running: false, projections: { values: { title: 'Unassigned' } } },
        { sessionId: 's-archived', cwd: 'E:/work', running: false, projections: { values: { title: 'Archived' } } },
      ] }) };
      if (name === 'workspaceRegistry') return { list: () => [{ sessionIds: ['s-1', 's-archived'] }], archivedSessionIds: ['s-archived'] };
      if (name === 'sessionQuery') return { observeSession: async (id) => ({ header: id === 's-hidden' || id === 's-subagent' ? { origin: 'subagent' } : {} }) };
      return undefined;
    },
  };
  const bridge = await bridgeForTest(t, ctx);
  const base = `http://${bridge.host}:${bridge.port}`;
  const unauthorized = await fetch(`${base}/sessions/list`, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  const response = await fetch(`${base}/sessions/list`, { method: 'POST', headers: { authorization: `Bearer ${bridge.token}` } });
  const result = await response.json();
  assert.equal(result.sessions[0].sessionId, 's-1');
  assert.equal(result.sessions[0].running, true);
  assert.deepEqual(result.sessions.map((session) => session.sessionId), ['s-1', 's-unassigned']);
  const descriptor = JSON.parse(await readFile(bridge.discoveryFile, 'utf8'));
  assert.equal(descriptor.port, bridge.port);
});

test('bridge reads events only for the requested session', async (t) => {
  const ctx = {
    sessionQuery: { readSession: async (id) => ({ events: [{ sessionId: id, type: 'turn/end' }] }) },
  };
  const result = await readSession(ctx, 's-2');
  assert.equal(result.events[0].sessionId, 's-2');
});

test('apply starts bridge and registers cleanup with DSH host', async () => {
  let cleanup;
  const directory = await mkdtemp(join(tmpdir(), 'dsh-agent-plugin-test-'));
  const discoveryFile = join(directory, 'bridge.json');
  const plugin = apply({ effect(fn) { cleanup = fn(); } }, { approved: true, port: 0, discoveryFile });
  const bridge = await plugin.ready;
  assert.equal(bridge.host, '127.0.0.1');
  await cleanup();
  await rm(directory, { recursive: true, force: true });
});

test('plugin refuses startup until host installation is approved', async () => {
  await assert.rejects(startAgentBridge({}, {}), /requires explicit approval/);
  assert.throws(() => apply({}, {}), /requires explicit approval/);
});

test('sendTask sends only to the explicitly selected session and returns new assistant output after idle', async () => {
  let listCalls = 0;
  let readCalls = 0;
  const prompts = [];
  const ctx = {
    llm,
    sessionController: {
      resolveAgent,
      async prompt(request) { prompts.push(request); },
      async list() {
        listCalls += 1;
        return { items: [{ sessionId: 's-target', running: listCalls === 1 }] };
      },
    },
    sessionQuery: {
      async readSession() {
        readCalls += 1;
        return { events: [
          { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old result' }] } } },
          ...(readCalls > 1 ? [
            { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: 'new task' }] } },
            { seq: 6, type: 'request/header', data: {header:{config:choice}} },
            { seq: 7, type: 'assistant/message', time: 'now', data: { message: { content: [{ type: 'text', text: 'new result' }] } } },
            { seq: 8, type: 'turn/end', data: { reason: { kind: 'completed' } } },
          ] : []),
        ] };
      },
    },
  };
  const result = await sendTask(ctx, { ...choice, sessionId: 's-target', task: 'do a small task', timeoutSec: 1, pollMs: 100 });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, 's-target');
  assert.equal(prompts[0].mode, 'queue');
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.messages.map((message) => message.text), ['new result']);
  assert.equal(result.baselineSeq, 4);
});

test('sendTask rejects missing explicit session and task before touching DSH services', async () => {
  const result = await sendTask({}, { task: 'do not send without session selection' });
  assert.equal(result.ok, false);
  assert.match(result.error, /sessionId is required/);
});

test('sendTask reports a failed DSH turn instead of claiming it completed', async () => {
  const ctx = {
    llm,
    sessionController: {
      resolveAgent,
      async prompt() {},
      async list() { return { items: [{ sessionId: 's-target', running: false }] }; },
    },
    sessionQuery: {
      calls: 0,
      async readSession() {
        this.calls += 1;
        return { events: this.calls === 1 ? [] : [
          { seq: 1, type: 'user/message' },
          { seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'TLS failed' } } } },
        ] };
      },
    },
  };
  const result = await sendTask(ctx, { ...choice, sessionId: 's-target', task: 'small task', timeoutSec: 1, pollMs: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /TLS failed/);
});

test('isolated session test helper requires a working directory and uses only its created session', async () => {
  let promptTarget = '';
  const ctx = {
    llm,
    sessionController: {
      resolveAgent,
      async create(options) { assert.equal(options.cwd, 'E:/isolated'); return { sessionId: 'new-session' }; },
      rename: request => request,
      async prompt(request) { promptTarget = request.sessionId; },
      async list() { return { items: [{ sessionId: 'new-session', running: false }] }; },
    },
    sessionQuery: {
      async readSession() { return { events: [] }; },
    },
  };
  const result = await createTestSessionAndRun(ctx, { ...choice, cwd: 'E:/isolated', task: 'report only the word ready', timeoutSec: 1, pollMs: 100 });
  assert.equal(promptTarget, 'new-session');
  assert.equal(result.sessionId, 'new-session');
  assert.equal(result.title, 'GPT · isolated');
});
