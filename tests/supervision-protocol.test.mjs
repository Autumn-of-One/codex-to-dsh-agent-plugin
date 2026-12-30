import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const server = join(import.meta.dirname, '..', 'mcp-server.mjs');
const codexClient = { name: 'codex-mcp-client', version: '1.0.0' };
const initialize = (id = 1, clientInfo = codexClient) => ({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo },
});

function runSync(messages) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-supervision-schema-'));
  const discovery = join(dir, 'missing.json');
  try {
    const child = spawnSync(process.execPath, [server], {
      cwd: dir, env: { ...process.env, DSH_AGENT_PLUGIN_FILE: discovery },
      input: messages.map(message => JSON.stringify(message)).join('\n') + '\n',
      encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('tools/list exposes review_progress and optional duty/replaces on dispatch schemas', () => {
  const replies = runSync([initialize(1), { jsonrpc:'2.0', id:2, method:'tools/list', params:{} }]);
  const { tools } = replies.find(reply => reply.id === 2).result;
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const review = byName.get('dsh_review_progress');
  assert.ok(review, 'dsh_review_progress must be listed');
  assert.equal(review.inputSchema.type, 'object');
  assert.deepEqual(review.inputSchema.required, ['eventId', 'action']);
  assert.equal(review.inputSchema.properties.eventId.type, 'string');
  assert.deepEqual(review.inputSchema.properties.action.enum, ['progress', 'correct', 'continue']);
  assert.equal(review.inputSchema.additionalProperties, false);
  assert.match(review.description, /progress/); assert.match(review.description, /correct/); assert.match(review.description, /continue/);
  assert.match(byName.get('dsh_list_models').description, /resume\.team\.model/);
  assert.match(byName.get('dsh_send_task').description, /resume\.team\.model/);
  for (const name of ['dsh_send_task', 'dsh_create_agent', 'dsh_create_test_session']) {
    const schema = byName.get(name).inputSchema;
    assert.equal(schema.properties.duty.type, 'string', `${name}.duty must be an optional string`);
    assert.ok(!schema.required.includes('duty'), `${name}.duty must stay optional`);
  }
  const create = byName.get('dsh_create_agent').inputSchema;
  assert.equal(create.properties.replaces.type, 'string');
  assert.ok(!create.required.includes('replaces'), 'replaces must stay optional');
  for (const name of ['dsh_send_task', 'dsh_create_test_session']) {
    assert.equal(byName.get(name).inputSchema.properties.replaces, undefined, `${name} must not expose replaces`);
  }
  const { instructions } = replies.find(reply => reply.id === 1).result;
  assert.match(instructions, /resume\.team\.model/);
  assert.match(instructions, /dsh_review_progress/);
  assert.match(instructions, /thread/);
  assert.match(instructions, /replaces/);
});

async function mockBridge(t) {
  const requests = [];
  const sockets = new Set();
  const httpServer = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      requests.push({ path: request.url, method: request.method, authorization: request.headers.authorization, body });
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ ok:true, status:'accepted', sessionId:'mock-session', requestId:'mock-request' }));
    });
  });
  httpServer.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { httpServer.once('error', reject); httpServer.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    httpServer.close(() => resolve());
  }));
  return { requests, port: httpServer.address().port, token: 'fixture-token' };
}

async function runAsync(messages, { port, token }, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-supervision-rpc-'));
  const discovery = join(dir, 'bridge.json');
  writeFileSync(discovery, JSON.stringify({
    host: '127.0.0.1', port, token,
    capabilities: { coordination:true, projectMain:true, directAgents:true, titles:true, historyCursor:true, modelSelection:true, scopedReads:true },
  }));
  const childEnv = { ...process.env, DSH_AGENT_PLUGIN_FILE: discovery, ...env };
  if (env.CODEX_THREAD_ID === null) delete childEnv.CODEX_THREAD_ID;
  const child = spawn(process.execPath, [server], {
    cwd: dir, env: childEnv, stdio:['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0, stderr);
    return stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function call(id, name, args) {
  return { jsonrpc:'2.0', id, method:'tools/call', params:{ name, arguments:args } };
}

function okResult(replies, id) {
  const reply = replies.find(item => item.id === id);
  assert.ok(reply, `missing reply ${id}`);
  assert.ok(reply.result, JSON.stringify(reply.error));
  assert.notEqual(reply.result.isError, true, JSON.stringify(reply.result));
  return reply.result.structuredContent;
}

const choice = { provider:'fixture-provider', model:'fixture-model', reasoningEffort:'low' };

test('dsh_review_progress posts only eventId and action to /events/review', async t => {
  const bridge = await mockBridge(t);
  const replies = await runAsync([
    initialize(1),
    call(2, 'dsh_review_progress', { eventId:'event-42', action:'correct' }),
    call(3, 'dsh_review_progress', { eventId:'event-43', action:'progress' }),
  ], bridge, { CODEX_THREAD_ID:'thread-review' });
  okResult(replies, 2); okResult(replies, 3);
  assert.equal(bridge.requests.length, 2);
  for (const request of bridge.requests) {
    assert.equal(request.path, '/events/review');
    assert.equal(request.method, 'POST');
    assert.equal(request.authorization, 'Bearer fixture-token');
    assert.deepEqual(Object.keys(request.body).sort(), ['action', 'eventId']);
    assert.equal(request.body.schedulerId, undefined);
  }
  const bodies = new Map(bridge.requests.map(request => [request.body.eventId, request.body]));
  assert.deepEqual(bodies.get('event-42'), { eventId:'event-42', action:'correct' });
  assert.deepEqual(bodies.get('event-43'), { eventId:'event-43', action:'progress' });
});

test('all three dispatch routes override schedulerId with CODEX_THREAD_ID', async t => {
  const bridge = await mockBridge(t);
  const replies = await runAsync([
    initialize(1),
    call(2, 'dsh_send_task', { ...choice, sessionId:'main-1', task:'one', background:true, schedulerId:'spoof-1' }),
    call(3, 'dsh_create_agent', { ...choice, parentId:'main-1', name:'helper', task:'two', background:true, duty:'review', replaces:'old-child', schedulerId:'spoof-2' }),
    call(4, 'dsh_create_test_session', { ...choice, cwd:process.cwd(), task:'three', background:true, schedulerId:'spoof-3' }),
  ], bridge, { CODEX_THREAD_ID:'thread-abc-123' });
  okResult(replies, 2); okResult(replies, 3); okResult(replies, 4);
  assert.deepEqual(bridge.requests.map(request => request.path).sort(), ['/agents/create', '/sessions/create-test', '/tasks/send']);
  for (const request of bridge.requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.body.schedulerId, 'thread-abc-123');
    assert.ok(!String(request.body.schedulerId).startsWith('spoof-'));
    assert.equal(request.body.codexClient, true);
  }
  const send = bridge.requests.find(request => request.path === '/tasks/send').body;
  const create = bridge.requests.find(request => request.path === '/agents/create').body;
  assert.equal(send.duty, undefined, 'duty is optional for a normal send');
  assert.equal(create.duty, 'review');
  assert.equal(create.replaces, 'old-child');
  assert.equal(send.replaces, undefined);
});

test('schedulerId falls back to one stable per-process UUID when the env var is absent', async t => {
  const bridge = await mockBridge(t);
  const replies = await runAsync([
    initialize(1),
    call(2, 'dsh_send_task', { ...choice, sessionId:'main-1', task:'one', background:true, schedulerId:'spoof-a' }),
    call(3, 'dsh_create_agent', { ...choice, parentId:'main-1', name:'helper', task:'two', background:true, schedulerId:'spoof-b' }),
  ], bridge, { CODEX_THREAD_ID:null });
  okResult(replies, 2); okResult(replies, 3);
  const ids = bridge.requests.map(request => request.body.schedulerId);
  assert.equal(ids.length, 2);
  assert.match(ids[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(ids[0], ids[1], 'the fallback must not change per call');
  for (const id of ids) assert.ok(!String(id).startsWith('spoof-'));
});
