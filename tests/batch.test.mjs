import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchBatch, validateBatchTasks } from '../lib/batch.js';

const mcpServer = join(import.meta.dirname, '..', 'mcp-server.mjs');
const choice = { provider: 'test-provider', model: 'test-model', reasoningEffort: 'medium' };
const taskFor = (sessionId, extra = {}) => ({ ...choice, sessionId, task: 'task for ' + sessionId, background: false, ...extra });
const initialize = id => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1.0.0' } } });
const callTool = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

function parseReplies(child) {
  const replies = new Map();
  for (const line of child.stdout.split(/\r?\n/).filter(line => line.trim())) {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
    assert.ok(!replies.has(message.id));
    replies.set(message.id, message);
  }
  return replies;
}

test('MCP schemas expose batch, wait-any, status, modelSource and quality options', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-batch-schema-'));
  try {
    const input = [initialize(1), { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }];
    const child = spawnSync(process.execPath, [mcpServer], {
      cwd: dir, input: input.map(message => JSON.stringify(message)).join('\n') + '\n', encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { ...process.env, DSH_AGENT_PLUGIN_FILE: join(dir, 'missing.json') },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const replies = parseReplies(child);
    assert.equal(replies.get(1).result.serverInfo.version, '0.4.0');
    const tools = new Map(replies.get(2).result.tools.map(entry => [entry.name, entry]));
    assert.equal(tools.size, 27);
    for (const name of ['dsh_dispatch_batch', 'dsh_wait_any', 'dsh_status', 'dsh_send_task', 'dsh_ack_event']) assert.ok(tools.has(name), name);
    const send = tools.get('dsh_send_task');
    assert.deepEqual(send.inputSchema.properties.modelSource.enum, ['user', 'inherited']);
    assert.ok(!send.inputSchema.required.includes('modelSource'));
    const batch = tools.get('dsh_dispatch_batch');
    assert.deepEqual(batch.inputSchema.required, ['tasks']);
    assert.equal(batch.inputSchema.properties.tasks.type, 'array');
    assert.equal(batch.inputSchema.properties.tasks.minItems, 1);
    const item = batch.inputSchema.properties.tasks.items;
    assert.equal(item.type, 'object');
    assert.equal(item.additionalProperties, false);
    assert.deepEqual(item.properties.modelSource.enum, ['user', 'inherited']);
    assert.ok(item.properties.schedulerId === undefined);
    assert.ok(item.required.includes('sessionId') && item.required.includes('task'));
    const ack = tools.get('dsh_ack_event');
    const quality = ack.inputSchema.properties.quality;
    assert.ok(!ack.inputSchema.required.includes('quality'));
    assert.equal(quality.type, 'object');
    assert.equal(quality.additionalProperties, false);
    assert.deepEqual(quality.required, ['outcome']);
    assert.deepEqual(quality.properties.outcome.enum, ['accepted', 'rework', 'takeover', 'assisted', 'superseded', 'cancelled']);
    assert.equal(quality.properties.reason.type, 'string');
    assert.equal(quality.properties.attempt.type, 'integer');
    assert.equal(quality.properties.attempt.minimum, 1);
    const waitAny = tools.get('dsh_wait_any');
    assert.deepEqual(waitAny.inputSchema.required, ['requestIds']);
    assert.equal(waitAny.inputSchema.properties.requestIds.type, 'array');
    assert.equal(waitAny.inputSchema.properties.requestIds.minItems, 1);
    assert.ok(waitAny.inputSchema.properties.timeoutSec);
    const status = tools.get('dsh_status');
    assert.deepEqual(status.inputSchema.required, ['root']);
    assert.equal(status.inputSchema.properties.root.type, 'string');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('batch validation rejects duplicate sessions and malformed items before dispatch', async () => {
  let sends = 0;
  const send = async () => { sends++; return { ok: true, status: 'accepted' }; };
  await assert.rejects(() => dispatchBatch([taskFor('dup'), taskFor('other'), taskFor(' DUP ')], { send }), error => {
    assert.equal(error.code, 'DUPLICATE_SESSION');
    assert.deepEqual(error.details.indexes, [0, 2]);
    assert.match(error.message, /重复/);
    return true;
  });
  for (const [tasks, code] of [[[], 'EMPTY_BATCH'], [null, 'INVALID_TASKS'], [[taskFor('x', { modelSource: 'default' })], 'INVALID_MODEL_SOURCE']]) {
    await assert.rejects(() => dispatchBatch(tasks, { send }), error => { assert.equal(error.code, code); return true; });
  }
  assert.throws(() => validateBatchTasks([{ ...choice, sessionId: 's' }]), error => error.code === 'INVALID_TASK');
  assert.equal(sends, 0);
});

test('dispatchBatch fans out concurrently with one scheduler and forced background', async () => {
  let active = 0, maxActive = 0;
  const seen = [];
  const tasks = [
    taskFor('a', { schedulerId: 'spoof-a', codexClient: false, modelSource: 'user', background: false }),
    taskFor('b', { schedulerId: 'spoof-b', codexClient: false, modelSource: 'inherited', background: true }),
    taskFor('c', { background: false }),
  ];
  const result = await dispatchBatch(tasks, { schedulerId: 'batch-scheduler', codexClient: true, send: async body => {
    active++;
    maxActive = Math.max(maxActive, active);
    seen.push(body);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    return { ok: true, status: 'accepted', sessionId: body.sessionId, requestId: 'req-' + body.sessionId };
  } });
  assert.equal(maxActive, 3, 'all tasks must be sent concurrently');
  assert.equal(seen.length, 3);
  for (const body of seen) {
    assert.equal(body.schedulerId, 'batch-scheduler');
    assert.equal(body.codexClient, true);
    assert.equal(body.background, true);
  }
  assert.equal(seen.find(body => body.sessionId === 'a').modelSource, 'user');
  assert.equal(seen.find(body => body.sessionId === 'b').modelSource, 'inherited');
  assert.equal(Object.hasOwn(seen.find(body => body.sessionId === 'c'), 'modelSource'), false);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.equal(result.background, true);
  assert.equal(result.schedulerId, 'batch-scheduler');
  assert.equal(result.accepted, 3);
  assert.deepEqual(result.requestIds, ['req-a', 'req-b', 'req-c']);
  assert.deepEqual(result.results.map(item => item.index), [0, 1, 2]);
  assert.ok(result.results.every(item => item.ok && item.accepted && item.retrySafe === false && item.unknown === false));
});

test('dispatchBatch diagnoses safe retry versus unknown and never automatically resends', async () => {
  const sends = new Map();
  const count = key => sends.set(key, (sends.get(key) || 0) + 1);
  const result = await dispatchBatch([taskFor('retry'), taskFor('unknown'), taskFor('accepted')], { schedulerId: 'batch-scheduler', send: async body => {
    count(body.sessionId);
    if (body.sessionId === 'retry') return { ok: false, status: 'rejected', error: 'not accepted' };
    if (body.sessionId === 'unknown') throw Object.assign(new Error('connection timed out'), { name: 'TimeoutError', code: 'ETIMEDOUT' });
    return { ok: true, status: 'accepted', sessionId: 'accepted', requestId: 'req-ok' };
  } });
  assert.deepEqual([...sends.entries()].sort(), [['accepted', 1], ['retry', 1], ['unknown', 1]]);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'partial');
  assert.equal(result.accepted, 1);
  assert.equal(result.failed, 2);
  assert.equal(result.unknownCount, 1);
  assert.equal(result.retrySafeCount, 1);
  assert.deepEqual(result.requestIds, ['req-ok']);
  const [retry, unknown, accepted] = result.results;
  assert.equal(retry.ok, false);
  assert.equal(retry.retrySafe, true);
  assert.equal(retry.retryable, true);
  assert.equal(retry.unknown, false);
  assert.equal(retry.code, 'NOT_ACCEPTED');
  assert.match(retry.next, /安全重试/);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.retrySafe, false);
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.code, 'DISPATCH_TIMEOUT');
  assert.match(unknown.next, /禁止重发/);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.requestId, 'req-ok');
  const pending = await dispatchBatch([taskFor('pending')], { send: async () => ({ ok: true, status: 'timeout', requestId: 'req-pending', sessionId: 'pending' }) });
  assert.equal(pending.ok, false);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.results[0].unknown, true);
  assert.equal(pending.results[0].retrySafe, false);
  assert.equal(pending.results[0].requestId, 'req-pending');
});

async function mockBridge(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const entry = { path: request.url, body };
    requests.push(entry);
    try {
      const result = await respond(entry);
      response.setHeader('content-type', 'application/json');
      response.statusCode = entry.statusCode || 200;
      response.end(JSON.stringify(result));
    } catch (error) {
      response.statusCode = 500;
      response.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const dir = mkdtempSync(join(tmpdir(), 'dsh-batch-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugin.json');
  writeFileSync(file, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'batch-test-token',
    capabilities: { coordination: true, projectMain: true, directAgents: true, scopedReads: true, modelSelection: true, titles: true, historyCursor: true } }));
  return { requests, file, cwd: dir };
}

function runMCP(messages, bridge, scheduler = 'batch-scheduler') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpServer], {
      cwd: bridge.cwd, env: { ...process.env, DSH_AGENT_PLUGIN_FILE: bridge.file, CODEX_THREAD_ID: scheduler }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', errors = '';
    const timer = setTimeout(() => child.kill(), 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('mcp-server exited ' + code + ': ' + errors));
      try { resolve(parseReplies({ stdout: out })); }
      catch (error) { reject(error); }
    });
    child.stdin.end(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
  });
}

function toolResult(replies, id) {
  const reply = replies.get(id);
  assert.ok(reply, 'missing reply ' + id);
  assert.equal(reply.error, undefined);
  return reply.result;
}

test('MCP maps single/batch send, wait-any, status and quality ack to bridge requests', async t => {
  const bridge = await mockBridge(t, async ({ path, body }) => {
    if (path === '/tasks/send') return { ok: true, status: 'accepted', sessionId: body.sessionId, requestId: 'req-' + body.sessionId };
    if (path === '/events/wait-any') return { ok: true, status: 'accepted', requestIds: body.requestIds, requestId: body.requestIds[0], event: { eventId: 'e1', status: 'accepted' } };
    if (path === '/events/status') return { ok: true, root: body.root, watches: [], events: [] };
    if (path === '/events/ack') return { ok: true, acknowledged: true };
    throw new Error('unexpected path ' + path);
  });
  const root = 'E:\\batch-test-root';
  const messages = [
    initialize(1),
    callTool(2, 'dsh_send_task', { ...choice, sessionId: 'single', task: 'single task', background: true, modelSource: 'user' }),
    callTool(3, 'dsh_dispatch_batch', { tasks: [
      { ...choice, sessionId: 'a', task: 'task a', background: false, schedulerId: 'spoof', modelSource: 'inherited' },
      { ...choice, sessionId: 'b', task: 'task b', background: false, codexClient: false, modelSource: 'user' },
    ] }),
    callTool(4, 'dsh_wait_any', { requestIds: ['req-a', 'req-b'], timeoutSec: 5 }),
    callTool(5, 'dsh_status', { root }),
    callTool(6, 'dsh_ack_event', { eventId: 'e1', quality: { outcome: 'rework', reason: 'missing tests', attempt: 2 } }),
  ];
  const replies = await runMCP(messages, bridge);
  for (const id of [2, 3, 4, 5, 6]) assert.equal(toolResult(replies, id).isError, false);
  const accepted = bridge.requests.filter(request => request.path === '/tasks/send');
  assert.equal(accepted.length, 3);
  for (const request of accepted) {
    assert.equal(request.body.schedulerId, 'batch-scheduler');
    assert.equal(request.body.codexClient, true);
    assert.equal(request.body.background, true);
  }
  const single = accepted.find(request => request.body.sessionId === 'single');
  assert.equal(single.body.modelSource, 'user');
  const batchA = accepted.find(request => request.body.sessionId === 'a');
  const batchB = accepted.find(request => request.body.sessionId === 'b');
  assert.equal(batchA.body.modelSource, 'inherited');
  assert.equal(batchB.body.modelSource, 'user');
  assert.equal(batchA.body.schedulerId, batchB.body.schedulerId);
  const batchResult = toolResult(replies, 3).structuredContent;
  assert.equal(batchResult.ok, true);
  assert.equal(batchResult.status, 'accepted');
  assert.equal(batchResult.count, 2);
  assert.equal(batchResult.background, true);
  assert.deepEqual(batchResult.requestIds, ['req-a', 'req-b']);
  assert.ok(batchResult.results.every(item => item.ok && item.accepted && item.background === undefined));
  const waitAny = bridge.requests.filter(request => request.path === '/events/wait-any');
  assert.equal(waitAny.length, 1);
  assert.deepEqual(waitAny[0].body, { requestIds: ['req-a', 'req-b'], timeoutSec: 5 });
  const status = bridge.requests.filter(request => request.path === '/events/status');
  assert.equal(status.length, 1);
  assert.deepEqual(status[0].body, { root });
  const ack = bridge.requests.filter(request => request.path === '/events/ack');
  assert.equal(ack.length, 1);
  assert.deepEqual(ack[0].body, { eventId: 'e1', quality: { outcome: 'rework', reason: 'missing tests', attempt: 2 } });
});

test('MCP rejects malformed new inputs with structured errors before calling the bridge', async t => {
  const bridge = await mockBridge(t, async () => { throw new Error('bridge must not be called'); });
  const replies = await runMCP([
    initialize(1),
    callTool(2, 'dsh_dispatch_batch', { tasks: [taskFor('same'), taskFor('same')] }),
    callTool(3, 'dsh_wait_any', { requestIds: [] }),
    callTool(4, 'dsh_send_task', { ...choice, sessionId: 's', task: 't', modelSource: 'guess' }),
    callTool(5, 'dsh_ack_event', { eventId: 'e', quality: { outcome: 'rework', attempt: 1.5 } }),
    callTool(6, 'dsh_status', { root: '' }),
    callTool(7, 'dsh_dispatch_batch', { tasks: [{ ...choice, sessionId: 's', task: 't', modelSource: 'guess' }] }),
  ], bridge);
  for (const [id, code] of [[2, 'DUPLICATE_SESSION'], [3, 'INVALID_REQUEST_IDS'], [4, 'INVALID_MODEL_SOURCE'], [5, 'INVALID_QUALITY'], [6, 'INVALID_ROOT'], [7, 'INVALID_MODEL_SOURCE']]) {
    const result = toolResult(replies, id);
    assert.equal(result.isError, true, 'id ' + id);
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.status, 'invalid');
    assert.equal(result.structuredContent.error.code, code);
    assert.equal(typeof result.structuredContent.error.message, 'string');
  }
  assert.equal(bridge.requests.length, 0);
});
