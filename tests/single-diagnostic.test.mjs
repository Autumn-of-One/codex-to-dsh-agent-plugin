import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const serverPath = join(import.meta.dirname, '..', 'mcp-server.mjs');
const choice = { provider: 'p', model: 'm', reasoningEffort: 'medium' };
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1.0.0' } } };
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('MCP single-send diagnostics and unverified wait preserve evidence', async t => {
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    let reply;
    if (req.url === '/tasks/send') {
      reply = body.task === 'capacity'
        ? { ok: false, status: 'rejected', error: 'capacity' }
        : { ok: false, status: 'unknown', requestId: 'x' };
    } else if (req.url === '/events/wait') {
      reply = { eventId: 's/7', status: 'unverified', verified: false };
    } else throw new Error('unexpected bridge path ' + req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const dir = mkdtempSync(join(tmpdir(), 'dsh-single-diagnostic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const discovery = join(dir, 'plugin.json');
  writeFileSync(discovery, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'diagnostic-test-token',
    capabilities: { coordination: true, projectMain: true, directAgents: true, scopedReads: true, modelSelection: true, titles: true, historyCursor: true } }));

  const messages = [init,
    call(2, 'dsh_send_task', { ...choice, sessionId: 's', task: 'capacity' }),
    call(3, 'dsh_send_task', { ...choice, sessionId: 's', task: 'unknown' }),
    call(4, 'dsh_wait_event', { requestId: 'x', timeoutSec: 1 }),
  ];
  const child = spawn(process.execPath, [serverPath], { cwd: dir, env: { ...process.env, DSH_AGENT_PLUGIN_FILE: discovery }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  const timer = setTimeout(() => child.kill(), 10000);
  child.stdin.end(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
  const replies = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('mcp-server exited ' + code + ': ' + err));
      try {
        const parsed = new Map();
        for (const line of out.split(/\r?\n/).filter(line => line.trim())) {
          const message = JSON.parse(line);
          assert.equal(message.jsonrpc, '2.0');
          parsed.set(message.id, message);
        }
        resolve(parsed);
      } catch (error) { reject(error); }
    });
  });
  const result = id => { const reply = replies.get(id); assert.ok(reply, 'missing reply ' + id); assert.equal(reply.error, undefined); return reply.result; };
  assert.equal(result(2).structuredContent.diagnostic.retrySafe, true);
  assert.equal(result(3).structuredContent.diagnostic.retrySafe, false);
  const wait = result(4);
  assert.equal(wait.isError, false);
  assert.equal(wait.structuredContent.diagnostic.code, 'EVIDENCE_MISSING');
});
