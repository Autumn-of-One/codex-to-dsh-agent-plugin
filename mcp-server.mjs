import { request } from 'node:http';
import { maxWaitSec, waitSeconds } from './lib/timeout.js';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const discoveryFile = process.env.DSH_AGENT_PLUGIN_FILE || join(homedir(), '.dsh', 'dsh-agent-plugin.json');
const routes = new Map([
  ['dsh_list_sessions', '/sessions/list'], ['dsh_read_session', '/sessions/read'],
  ['dsh_send_task', '/tasks/send'], ['dsh_create_test_session', '/sessions/create-test'],
]);
const string = { type: 'string', minLength: 1 };
const filter = { sessionId: string, requestId: string };
function tool(name, path, description, properties, required = []) {
  routes.set(name, path);
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const timeoutSec = { type: 'number', minimum: 1, maximum: maxWaitSec, default: maxWaitSec };
const tools = [
  tool('dsh_respond', '/events/respond', 'Resolve waiting_input with answers for every question id (selected labels or custom text), or waiting_approval with allowed-once or rejected. Decide routine questions within user scope. Never expand permissions. Use desktop to defer. Continue dsh_wait_event with original requestId.', {
    sessionId: string, eventId: string,
    decision: { type: 'string', enum: ['allowed-once', 'rejected', 'desktop'] },
    answers: { type: 'array', items: { type: 'object', required: ['id', 'selected'],
      properties: { id: string, selected: { type: 'array', items: string }, custom: string }, additionalProperties: false } },
  }, ['sessionId', 'eventId']),
  tool('dsh_watch_session', '/watches/add', 'Monitor current and future DSH turns. Follow with dsh_wait_event.', { sessionId: string }, ['sessionId']),
  tool('dsh_wait_event', '/events/wait', 'Wait for a persistent DSH result. Repeat on timeout without resending. For waiting_input or waiting_approval use dsh_respond, then resume waiting. Only acknowledge final results.', { ...filter, timeoutSec }),
  tool('dsh_get_events', '/events/get', 'Read unacknowledged DSH results after reconnect.', filter),
  tool('dsh_ack_event', '/events/ack', 'Acknowledge a reviewed DSH result.', { eventId: string }, ['eventId']),
  tool('dsh_unwatch_session', '/watches/remove', 'Stop continuous watch or specify requestId to stop one pending task.', filter, ['sessionId']),
  tool('dsh_list_watches', '/watches/list', 'List pending DSH watches and read errors.', {}),
  { name: 'dsh_list_sessions', description: 'List DSH sessions and their current running state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsh_read_session', description: 'Read recent event records from a selected DSH session.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['sessionId'], additionalProperties: false } },
  { name: 'dsh_send_task', description: 'Send a task to an explicitly selected DSH session and wait for the new turn to finish. On timeout continue dsh_wait_event by requestId. Use dsh_respond for waiting_input or waiting_approval. Acknowledge only final results.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, task: { type: 'string' }, timeoutSec }, required: ['sessionId', 'task'], additionalProperties: false } },
  { name: 'dsh_create_test_session', description: 'Create an isolated DSH session in the specified working directory, send a test task, and wait for completion.', inputSchema: { type: 'object', properties: { cwd: { type: 'string' }, task: { type: 'string' }, timeoutSec }, required: ['cwd', 'task'], additionalProperties: false } },
];

function readDiscovery() {
  const value = JSON.parse(readFileSync(discoveryFile, 'utf8'));
  if (value.host !== '127.0.0.1' || !Number.isInteger(value.port) || typeof value.token !== 'string') {
    throw new Error('invalid DSH Agent Plugin discovery file');
  }
  return value;
}

function readDiscoveryOptional() {
  try { return readDiscovery(); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function call(path, body = {}) {
  const target = readDiscovery();
  // A long wait can exceed fetch's response header deadline.
  const timeoutMs = body.timeoutSec === undefined ? 85000 : (body.timeoutSec + 300) * 1000;
  const response = await new Promise((resolve, reject) => {
    const req = request({
      host: target.host, port: target.port, path, method: 'POST',
      headers: { authorization: 'Bearer ' + target.token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    }, resolve);
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  response.setEncoding('utf8');
  let data = '';
  for await (const chunk of response) data += chunk;
  const result = JSON.parse(data);
  if (response.statusCode >= 400) throw new Error(result.error || 'HTTP ' + response.statusCode);
  return result;
}

function write(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function ok(id, result) { write({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { write({ jsonrpc: '2.0', id, error: { code, message } }); }

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); }
  catch { return fail(null, -32700, 'Parse error'); }
  const id = message.id ?? null;
  try {
    switch (message.method) {
      case 'initialize':
        return ok(id, { protocolVersion: message.params?.protocolVersion || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'dsh-agent-plugin', version: '0.1.0' } });
      case 'notifications/initialized':
      case 'initialized':
        return;
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools });
      case 'resources/list':
        return ok(id, { resources: [{ uri: 'dsh-agent://connection', name: 'DSH Agent connection state', mimeType: 'application/json' }] });
      case 'resources/read': {
        if (message.params?.uri !== 'dsh-agent://connection') return fail(id, -32602, 'Unknown resource');
        const descriptor = readDiscoveryOptional();
        return ok(id, { contents: [{ uri: 'dsh-agent://connection', mimeType: 'application/json', text: JSON.stringify({ connected: Boolean(descriptor), host: descriptor?.host || '127.0.0.1', port: descriptor?.port || null }) }] });
      }
      case 'tools/call': {
        const args = message.params?.arguments || {};
        const path = routes.get(message.params?.name);
        if (!path) return fail(id, -32602, 'Unknown tool');
        if (['/tasks/send', '/sessions/create-test', '/events/wait'].includes(path)) args.timeoutSec = waitSeconds(args.timeoutSec);
        const result = await call(path, args);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.ok === false });
      }
      default:
        return fail(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    return ok(id, { content: [{ type: 'text', text: error?.message || String(error) }], isError: true });
  }
});
