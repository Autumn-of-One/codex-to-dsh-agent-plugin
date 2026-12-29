import test from 'node:test';
import { choice, llm, resolveAgent } from './model-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { monitor } from '../lib/monitor.js';
import { dashboard } from '../lib/dashboard.js';
import { readSession, createTestSessionAndRun, sendTask, startAgentBridge } from '../index.js';

function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-scope-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('scoped request survives timeout and reconnect, and releases only on its own end', async t => {
  const dir = fixture(t), cwd = join(dir, 'project');
  mkdirSync(cwd);
  mkdirSync(join(cwd, '.git'));
  writeFileSync(join(cwd, '.git', 'config'), 'fixture');
  writeFileSync(join(cwd, 'file'), 'fixture');
  writeFileSync(join(dir, 'outside'), 'fixture');
  const handlers = new Map(), events = [], calls = [];
  const ctx = {
    llm,
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    sessionController: {
      resolveAgent,
      create: () => ({ sessionId: 's' }),
      rename(req) { calls.push(req.title); return req; },
      list: () => ({ items: [{ sessionId: 's', cwd, running: false }] }),
      prompt(req) { calls.push(req.requestId); },
    },
    sessionQuery: { readSession: () => ({ events }) },
  };
  const open = () => {
    const m = monitor(ctx, join(dir, 'events.json'), async () => events);
    m.enableInteractions();
    return m;
  };
  let m = open();
  t.after(() => m.close());
  const result = await createTestSessionAndRun(ctx, { ...choice, cwd, readOnlyRoot: cwd, title: ' 调研 ', task: 'read', timeoutSec: 1 }, m);
  assert.equal(result.status, 'timeout');
  assert.equal(result.title, 'GPT · 调研');
  assert.deepEqual(calls, ['GPT · 调研', result.requestId]);
  const invoke = (name, file_path, id = 's') => {
    const exec = { agent: { session: { id, header: { cwd } } }, name, arguments: { file_path } };
    return handlers.get('tools/execute')(exec, () => exec.arguments.file_path);
  };
  assert.equal(invoke('read', 'file'), join(cwd, 'file'));
  const wrapped = code => {
    const exec = { agent: { session: { id: 's', header: { cwd } } }, name: 'run_code', arguments: { code } };
    return handlers.get('tools/execute')(exec, () => exec.arguments.code);
  };
  const valid = 'inspect(await tools.read({"file_path":"file"}))';
  assert.equal(wrapped(valid + ';'), 'inspect(await tools.read(' + JSON.stringify({ file_path: join(cwd, 'file') }) + '))');
  assert.throws(() => wrapped(valid.replace('"file"', '"../outside"')));
  assert.throws(() => wrapped(valid + '; other()'));
  assert.throws(() => wrapped(valid + ';' + valid));
  assert.throws(() => wrapped(valid.replace('"file"', '"file","extra":true')));
  assert.equal(invoke('read', join(cwd, 'file')), join(cwd, 'file'));
  for (const path of ['../outside', '.git/config', '.', '.env']) assert.throws(() => invoke('read', path));
  for (const name of ['run_code', 'bash', 'write', 'edit', 'glob']) assert.throws(() => invoke(name, 'file'));
  assert.equal(invoke('bash', 'other', 'other'), 'other');
  assert.equal((await sendTask(ctx, { sessionId: 's', task: 'other' }, m)).status, 409);
  await assert.rejects(m.handle('/watches/remove', result), /scoped watch/);
  m.close();
  m = open();
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => invoke('read', '../outside'));
  events.push({ type: 'turn/start', seq: 1 }, { type: 'user/message', seq: 2, data: { source: { rpcId: result.requestId } } },
    { type: 'turn/end', seq: 3, data: { reason: { kind: 'aborted' } } });
  await m.refresh('s');
  assert.equal(invoke('bash', 'released'), 'released');
});

test('unavailable scope and invalid titles fail before dispatch, rename failure retains session ID', async () => {
  let prompts = 0;
  const ctx = { sessionController: { create: () => ({ sessionId: 's' }), rename() { throw Error('rename failed'); }, prompt() { prompts++; } } };
  ctx.llm = llm;
  const create = options => createTestSessionAndRun(ctx, { ...choice, cwd: process.cwd(), task: 'test', ...options });
  assert.equal((await create({ title: '  ' })).status, 400);
  assert.equal((await create({ readOnlyRoot: process.cwd() })).status, 400);
  const result = await create({ title: 'example' });
  assert.equal(result.sessionId, 's');
  assert.equal(result.status, 409);
  assert.equal(prompts, 0);
});

test('timeout diagnostics follow both filters and keep global diagnostics available', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const m = monitor({}, join(fixture(t), 'state'), async id => { throw Error(id); });
  t.after(() => m.close());
  for (const id of ['a', 'b']) {
    m.add({ sessionId: id, requestId: 'r'+id });
    await m.refresh(id);
  }
  for (const [filter, expected] of [[{}, { a:'a', b:'b' }], [{ sessionId:'a' }, { a:'a' }],
    [{ requestId:'rb' }, { b:'b' }], [{ sessionId:'a', requestId:'rb' }, {}], [{ requestId:'missing' }, {}]]) {
    const pending = m.wait({ ...filter, timeoutSec:1 });
    t.mock.timers.tick(1000);
    assert.deepEqual((await pending).errors, expected);
  }
});

test('exclusive cursor traverses sparse sequence numbers despite concurrent appends', async () => {
  const events = Array.from({ length: 235 }, (_, i) => ({ seq: 2*i }));
  const ctx = { sessionQuery: { readSession: () => ({ events }) } };
  const first = await readSession(ctx, 's', 999);
  assert.equal(first.events.length, 100);
  events.push({ seq: 500 });
  const second = await readSession(ctx, 's', 100, first.nextBeforeSeq);
  const last = await readSession(ctx, 's', 100, second.nextBeforeSeq);
  assert.deepEqual([...last.events, ...second.events, ...first.events], events.slice(0,-1));
  assert.equal(last.nextBeforeSeq, null);
  assert.equal((await readSession(ctx, 's', 1, 0)).events.length, 0);
  assert.equal((await readSession(ctx, 's', 1, -1)).status, 400);
});

test('MCP exposes new fields and refuses scoped dispatch to a legacy bridge', t => {
  const file = join(fixture(t), 'old.json');
  writeFileSync(file, JSON.stringify({ host: '127.0.0.1', port: 1, token: 'fixture' }));
  const input = [{ id:1, method:'tools/list' }, { id:2, method:'tools/call', params:{ name:'dsh_send_task', arguments:{ sessionId:'s', task:'test', readOnlyRoot: process.cwd() } } }]
    .map(v => JSON.stringify({ jsonrpc:'2.0', ...v })).join('\n')+'\n';
  const child = spawnSync(process.execPath, ['mcp-server.mjs'], { input, encoding:'utf8', env:{ ...process.env, DSH_AGENT_PLUGIN_FILE:file } });
  const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  const fields = name => replies.find(r => r.id === 1).result.tools.find(tool => tool.name === name).inputSchema.properties;
  assert.ok(fields('dsh_send_task').readOnlyRoot && fields('dsh_create_test_session').title && fields('dsh_read_session').beforeSeq);
  assert.match(JSON.stringify(replies.find(r => r.id === 2)), /Scoped reads unavailable/);
});

test('stdio MCP and HTTP bridge carry scope, title and cursor to an isolated host', async t => {
  const cwd = fixture(t), discoveryFile = join(cwd, 'bridge.json');
  const events = [];
  let execute;
  const ctx = {
    llm,
    workspaceRegistry: { archivedSessionIds: [] },
    on(name, fn) { if (name === 'tools/execute') execute = fn; return () => {}; },
    sessionQuery: { readSession: () => ({ events }), observeSession: () => ({ events }) },
    sessionController: {
      resolveAgent,
      create: () => ({ sessionId: 'demo' }), rename: req => req,
      list: () => ({ items: [{ sessionId: 'demo', cwd, running: false }] }),
      prompt(req) {
        assert.throws(() => execute({ agent:{ session:{ id:'demo', header:{ cwd } } }, name:'bash' }, () => {}));
        events.push({ seq:1, type:'turn/start' }, { seq:2, type:'user/message', data:{ source:{ kind:'user', rpcId:req.requestId } } },
          { seq:3, type:'request/header', data:{header:{config:choice}} },
          { seq:4, type:'assistant/message', data:{ message:{ content:'done' } } }, { seq:5, type:'turn/end', data:{ reason:{ kind:'completed' } } });
      },
    },
  };
  const bridge = await startAgentBridge(ctx, { approved:true, port:0, discoveryFile });
  try {
    async function call(name, args, clientName = 'codex-mcp-client') {
      const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'mcp-server.mjs')], {
        env:{ ...process.env, DSH_AGENT_PLUGIN_FILE:discoveryFile }, timeout:5000, windowsHide:true,
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', data => { output += data; });
      child.stdin.end(JSON.stringify({ jsonrpc:'2.0', id:0, method:'initialize', params:{clientInfo:{name:clientName}} })+'\n'+
        JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{ name, arguments:args } })+'\n');
      await once(child, 'close');
      return JSON.parse(output.trim().split('\n').at(-1)).result.structuredContent;
    }
    const result = await call('dsh_create_test_session', { ...choice, cwd, title:'GPT · 调研', task:'read', readOnlyRoot:cwd, timeoutSec:1 });
    const snapshot = dashboard({ get:k=>ctx[k] }, { handle:()=>({watches:[],events:[]}) }, cwd);
    assert.deepEqual((await snapshot()).rows.map(r=>[r.id,r.status]), [['demo','completed']]);
    assert.equal(result.verified, true);
    assert.match(result.requestId,/^dsh-agent-codex-/);
    assert.equal(result.title, 'GPT · 调研');
    assert.equal(result.status, 'completed');
    const page = await call('dsh_read_session', { sessionId:'demo', beforeSeq:4, limit:2 });
    assert.deepEqual(page.events.map(e => e.seq), [2,3]);
    assert.equal(page.nextBeforeSeq, 2);
    events.length = 0;
    const other = await call('dsh_send_task', { ...choice, sessionId:'demo', task:'read', readOnlyRoot:cwd,
      timeoutSec:1, codexClient:true }, 'different-client');
    assert.match(other.requestId,/^dsh-agent-[a-f0-9]{8}-/);
    assert.deepEqual((await snapshot()).rows, []);
  } finally { await bridge.close(); }
});
