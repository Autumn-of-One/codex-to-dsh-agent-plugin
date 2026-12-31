import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maxWaitSec } from '../lib/timeout.js';

const mcpServer = join(import.meta.dirname, '..', 'mcp-server.mjs');
const initialize = id => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1.0.0' } } });
const callTool = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

function parseReplies(stdout) {
  const replies = new Map();
  for (const line of stdout.split(/\r?\n/).filter(line => line.trim())) {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
    assert.ok(!replies.has(message.id));
    replies.set(message.id, message);
  }
  return replies;
}

function toolResult(replies, id) {
  const reply = replies.get(id);
  assert.ok(reply, 'missing reply ' + id);
  assert.equal(reply.error, undefined);
  return reply.result;
}

test('MCP 0.4.0 schemas expose status increments, wait-any default, review instruction and quality outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-protocol-v4-schema-'));
  try {
    const messages = [initialize(1), { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }];
    const child = spawnSync(process.execPath, [mcpServer], {
      cwd: dir, input: messages.map(message => JSON.stringify(message)).join('\n') + '\n', encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { ...process.env, DSH_AGENT_PLUGIN_FILE: join(dir, 'missing.json') },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const replies = parseReplies(child.stdout);
    assert.equal(replies.get(1).result.serverInfo.version, '0.4.0');
    const tools = new Map(replies.get(2).result.tools.map(entry => [entry.name, entry]));
    assert.equal(tools.size, 27);
    const status = tools.get('dsh_status').inputSchema;
    assert.deepEqual(status.required, ['root']);
    assert.equal(status.properties.detail.type, 'boolean');
    assert.equal(status.properties.requestIds.type, 'array');
    assert.equal(status.properties.requestIds.minItems, 1);
    assert.equal(status.properties.requestIds.maxItems, 100);
    assert.equal(status.properties.requestIds.items.type, 'string');
    assert.equal(status.properties.requestIds.items.minLength, 1);
    assert.equal(status.properties.since.type, 'integer');
    assert.equal(status.properties.since.minimum, 0);
    assert.equal(status.properties.includeHistory.type, 'boolean');
    const waitAny = tools.get('dsh_wait_any').inputSchema;
    assert.equal(waitAny.properties.timeoutSec.default, 120);
    assert.equal(tools.get('dsh_wait_event').inputSchema.properties.timeoutSec.default, maxWaitSec);
    const review = tools.get('dsh_review_progress').inputSchema;
    assert.equal(review.properties.instruction.type, 'string');
    assert.equal(review.properties.instruction.minLength, 1);
    assert.equal(review.properties.instruction.maxLength, 2000);
    assert.ok(!review.required.includes('instruction'));
    assert.deepEqual(tools.get('dsh_ack_event').inputSchema.properties.quality.properties.outcome.enum, ['accepted', 'rework', 'takeover', 'assisted', 'superseded', 'cancelled']);
    assert.match(tools.get('dsh_stop_agent').description, /already_completed/);
    assert.match(tools.get('dsh_ack_event').description, /assisted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function mockBridge(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const entry = { path: request.url, body, headers: request.headers };
    requests.push(entry);
    try {
      const result = await respond(entry);
      response.setHeader('content-type', 'application/json');
      response.statusCode = 200;
      response.end(JSON.stringify(result));
    } catch (error) {
      response.statusCode = 500;
      response.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const dir = mkdtempSync(join(tmpdir(), 'dsh-protocol-v4-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugin.json');
  writeFileSync(file, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'protocol-v4-test-token',
    capabilities: { coordination: true, projectMain: true, directAgents: true, scopedReads: true, modelSelection: true, titles: true, historyCursor: true } }));
  return { requests, file, cwd: dir };
}

function runMCP(messages, bridge, scheduler = 'protocol-v4-scheduler') {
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
      try { resolve(parseReplies(out)); } catch (error) { reject(error); }
    });
    child.stdin.end(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
  });
}

test('MCP 0.4.0 forwards incremental status, wait-any default/short waits, review instruction and new quality outcomes', async t => {
  const bridge = await mockBridge(t, async ({ path, body }) => {
    if (path === '/events/status') return { ok: true, root: body.root, cursor: body.since ?? 0, events: [] };
    if (path === '/events/wait-any') return { ok: true, status: 'timeout' };
    if (path === '/events/wait') return { ok: true, status: 'timeout' };
    if (path === '/events/review') return { ok: true, reviewed: true };
    if (path === '/events/ack') return { ok: true, acknowledged: true };
    throw new Error('unexpected path ' + path);
  });
  const root = 'E:\\protocol-v4-root';
  const replies = await runMCP([
    initialize(1),
    callTool(2, 'dsh_status', { root, requestIds: ['req-a', 'req-b'], since: 7, includeHistory: false }),
    callTool(3, 'dsh_status', { root, detail: true }),
    callTool(4, 'dsh_wait_any', { requestIds: ['req-a', 'req-b'] }),
    callTool(5, 'dsh_wait_any', { requestIds: ['req-a'], timeoutSec: 7 }),
    callTool(6, 'dsh_wait_event', { requestId: 'req-a' }),
    callTool(7, 'dsh_review_progress', { eventId: 'sup-1', action: 'correct', instruction: 'Use the smaller scope.' }),
    callTool(8, 'dsh_review_progress', { eventId: 'sup-2', action: 'progress' }),
    callTool(9, 'dsh_ack_event', { eventId: 'e1', quality: { outcome: 'assisted', reason: 'accepted with extra checks', attempt: 1 } }),
    callTool(10, 'dsh_review_progress', { eventId: 'sup-3', action: 'correct', instruction: 'x'.repeat(2000) }),
  ], bridge);
  for (let id = 2; id <= 10; id++) assert.equal(toolResult(replies, id).isError, false, 'id ' + id);
  const status = bridge.requests.filter(request => request.path === '/events/status');
  assert.equal(status.length, 2);
  assert.deepEqual(status[0].body, { root, requestIds: ['req-a', 'req-b'], since: 7, includeHistory: false });
  assert.deepEqual(status[1].body, { root, detail: true });
  const waitAny = bridge.requests.filter(request => request.path === '/events/wait-any');
  assert.equal(waitAny.length, 2);
  assert.deepEqual(waitAny[0].body, { requestIds: ['req-a', 'req-b'], timeoutSec: 120 });
  assert.deepEqual(waitAny[1].body, { requestIds: ['req-a'], timeoutSec: 7 });
  const waitEvent = bridge.requests.filter(request => request.path === '/events/wait');
  assert.deepEqual(waitEvent[0].body, { requestId: 'req-a', timeoutSec: maxWaitSec });
  const review = bridge.requests.filter(request => request.path === '/events/review');
  assert.equal(review.length, 3);
  assert.deepEqual(review[0].body, { eventId: 'sup-1', action: 'correct', instruction: 'Use the smaller scope.' });
  assert.deepEqual(review[1].body, { eventId: 'sup-2', action: 'progress' });
  assert.equal(review[2].body.eventId, 'sup-3');
  assert.equal(review[2].body.action, 'correct');
  assert.equal(review[2].body.instruction.length, 2000);
  const ack = bridge.requests.filter(request => request.path === '/events/ack');
  assert.deepEqual(ack[0].body, { eventId: 'e1', quality: { outcome: 'assisted', reason: 'accepted with extra checks', attempt: 1 } });
});

test('MCP 0.4.0 rejects malformed status, review instruction and quality inputs before calling the bridge', async t => {
  const bridge = await mockBridge(t, async () => { throw new Error('bridge must not be called'); });
  const root = 'E:\\protocol-v4-root';
  const many = Array.from({ length: 101 }, (_, index) => 'req-' + index);
  const replies = await runMCP([
    initialize(1),
    callTool(2, 'dsh_status', { root, requestIds: [] }),
    callTool(3, 'dsh_status', { root, requestIds: many }),
    callTool(4, 'dsh_status', { root, requestIds: ['req-a', ' '] }),
    callTool(5, 'dsh_status', { root, since: -1 }),
    callTool(6, 'dsh_status', { root, since: 1.5 }),
    callTool(7, 'dsh_status', { root, includeHistory: 'yes' }),
    callTool(8, 'dsh_status', { root, detail: 'yes' }),
    callTool(9, 'dsh_review_progress', { eventId: 'sup-1', action: 'progress', instruction: 'change it' }),
    callTool(10, 'dsh_review_progress', { eventId: 'sup-1', action: 'correct', instruction: '   ' }),
    callTool(11, 'dsh_ack_event', { eventId: 'e1', quality: { outcome: 'ignored' } }),
    callTool(12, 'dsh_review_progress', { eventId: 'sup-1', action: 'correct', instruction: 'x'.repeat(2001) }),
  ], bridge);
  const expected = [[2, 'INVALID_REQUEST_IDS'], [3, 'INVALID_REQUEST_IDS'], [4, 'INVALID_REQUEST_IDS'], [5, 'INVALID_SINCE'], [6, 'INVALID_SINCE'], [7, 'INVALID_INCLUDE_HISTORY'], [8, 'INVALID_DETAIL'], [9, 'INVALID_INSTRUCTION'], [10, 'INVALID_INSTRUCTION'], [11, 'INVALID_QUALITY'], [12, 'INVALID_INSTRUCTION']];
  for (const [id, code] of expected) {
    const result = toolResult(replies, id);
    assert.equal(result.isError, true, 'id ' + id);
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.status, 'invalid');
    assert.equal(result.structuredContent.error.code, code);
  }
  assert.equal(bridge.requests.length, 0);
});

test('MCP sends encoded scheduler header only to resume and status HTTP requests', async t => {
  const bridge = await mockBridge(t, async ({ path }) => {
    if (path === '/resume') return { ok: true, instructions: 'server instructions' };
    if (path === '/events/status') return { ok: true };
    if (path === '/events/wait-any') return { ok: true, status: 'timeout' };
    throw new Error('unexpected path ' + path);
  });
  const scheduler = 'scheduler/id with space';
  const root = 'E:\\protocol-v4-root';
  const replies = await runMCP([
    initialize(1),
    callTool(2, 'dsh_resume', { root }),
    callTool(3, 'dsh_status', { root }),
    callTool(4, 'dsh_wait_any', { requestIds: ['req-a'] }),
  ], bridge, scheduler);
  for (let id = 2; id <= 4; id++) assert.equal(toolResult(replies, id).isError, false, 'id ' + id);
  const resume = bridge.requests.find(request => request.path === '/resume');
  const status = bridge.requests.find(request => request.path === '/events/status');
  const waitAny = bridge.requests.find(request => request.path === '/events/wait-any');
  assert.ok(resume && status && waitAny);
  assert.equal(resume.headers['x-dsh-scheduler'], encodeURIComponent(scheduler));
  assert.equal(status.headers['x-dsh-scheduler'], encodeURIComponent(scheduler));
  assert.equal(waitAny.headers['x-dsh-scheduler'], undefined);
  for (const entry of [resume, status, waitAny]) assert.equal(Object.hasOwn(entry.body, 'schedulerId'), false);
});
