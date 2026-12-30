import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const server = join(import.meta.dirname, '..', 'mcp-server.mjs');
const codexClient = { name: 'codex-mcp-client', version: '1.0.0' };

function initialize(id) {
  return {
    jsonrpc: '2.0', id, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: codexClient },
  };
}

function runServer(messages) {
  const isolatedDir = mkdtempSync(join(tmpdir(), 'dsh-delegation-test-'));
  const missingDiscovery = join(isolatedDir, 'does-not-exist', 'dsh-agent-plugin.json');
  assert.equal(existsSync(missingDiscovery), false, 'the discovery file must start absent');
  try {
    const child = spawnSync(process.execPath, [server], {
      cwd: isolatedDir,
      env: { ...process.env, DSH_AGENT_PLUGIN_FILE: missingDiscovery },
      input: messages.map(message => JSON.stringify(message)).join('\n') + '\n',
      encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, `mcp-server.mjs exited with ${child.status}: ${child.stderr}`);
    assert.equal(existsSync(missingDiscovery), false, 'the server must not create a discovery file');

    const responses = new Map();
    for (const line of child.stdout.split(/\r?\n/).filter(line => line.trim())) {
      let message;
      assert.doesNotThrow(() => { message = JSON.parse(line); }, `stdout is not JSON-RPC: ${line}`);
      assert.equal(message.jsonrpc, '2.0');
      assert.ok(message.id !== undefined, 'expected a response with an id');
      assert.ok(!responses.has(message.id), `duplicate response id: ${message.id}`);
      responses.set(message.id, message);
    }
    const expectedIds = messages.filter(message => message.id !== undefined).map(message => message.id);
    assert.deepEqual([...responses.keys()].sort(), expectedIds.sort(), `unexpected stdout: ${child.stderr}`);
    return responses;
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
}

function resultFor(responses, id) {
  const reply = responses.get(id);
  assert.ok(reply, `missing response for ${id}`);
  assert.equal(reply.error, undefined, `JSON-RPC error for ${id}: ${JSON.stringify(reply.error)}`);
  assert.ok(Object.hasOwn(reply, 'result'), `missing result for ${id}`);
  return reply.result;
}

test('Codex initialize guidance says DSH-first, primary session, redaction and ask-the-user', () => {
  const responses = runServer([initialize('init')]);
  const { instructions } = resultFor(responses, 'init');
  assert.equal(typeof instructions, 'string');
  assert.match(instructions, /禁止 DSH .*使用 PowerShell/);
  assert.ok(instructions.trim().length > 0, 'initialize must provide instructions');

  assert.match(instructions, /(?:优先|首选)[^。；\n]{0,24}DSH|DSH[^。；\n]{0,24}(?:优先|首选)|(?:prefer|prioritize)[^.\n]{0,40}\bDSH\b|\bDSH\b[^.\n]{0,40}(?:preferred|first|priority)/i,
    'instructions must tell Codex to prefer DSH');
  assert.match(instructions, /主会话|主\s*session|(?:main|primary)\s+(?:DSH\s+)?session/i,
    'instructions must identify the primary session as the route');
  assert.match(instructions, /脱敏|(?:redact|sanitiz|mask)\w*|(?:不得|不要|勿|避免|禁止|do not|never|avoid)[^。；\n]{0,30}(?:密钥|凭据|令牌|隐私|敏感|secret|credential|token|private)/i,
    'instructions must require redaction or withholding sensitive data');
  assert.match(instructions, /(?:必须|务必|应当|应该|需要)[^。；\n]{0,24}(?:询问用户|向用户(?:询问|确认|核实)|和用户确认|与用户确认|请用户(?:确认|选择)|问用户)|(?:must|always|should)\s+(?:first\s+)?ask\s+(?:the\s+)?user|ask\s+(?:the\s+)?user\s+before/i,
    'instructions must tell Codex to ask the user');
});

test('tools/list exposes dispatch parameters while keeping the legacy topics query', () => {
  const responses = runServer([
    initialize('init'),
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', id: 'tools', method: 'tools/list', params: {} },
  ]);
  const { tools } = resultFor(responses, 'tools');
  assert.ok(Array.isArray(tools));
  const byName = new Map();
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.ok(!byName.has(tool.name), `duplicate tool name: ${tool.name}`);
    byName.set(tool.name, tool);
  }

  const dispatchTools = {
    dsh_delegate: {
      required: ['provider', 'model', 'reasoningEffort', 'root', 'requestId', 'jobs'],
      types: { provider: 'string', model: 'string', reasoningEffort: 'string', root: 'string', requestId: 'string', jobs: 'array' },
    },
    dsh_send_task: {
      required: ['provider', 'model', 'reasoningEffort', 'sessionId', 'task'],
      types: { provider: 'string', model: 'string', reasoningEffort: 'string', sessionId: 'string', task: 'string' },
    },
    dsh_create_test_session: {
      required: ['provider', 'model', 'reasoningEffort', 'cwd', 'task'],
      types: { provider: 'string', model: 'string', reasoningEffort: 'string', cwd: 'string', task: 'string' },
    },
    dsh_create_agent: {
      required: ['provider', 'model', 'reasoningEffort', 'parentId', 'name', 'task'],
      types: { provider: 'string', model: 'string', reasoningEffort: 'string', parentId: 'string', name: 'string', task: 'string' },
    },
  };

  for (const [name, expected] of Object.entries(dispatchTools)) {
    const schema = byName.get(name)?.inputSchema;
    assert.equal(schema?.type, 'object', `${name} must have an object input schema`);
    assert.ok(Array.isArray(schema.required), `${name} must list required parameters`);
    for (const key of expected.required) assert.ok(schema.required.includes(key), `${name} must require ${key}`);
    for (const [key, type] of Object.entries(expected.types)) {
      assert.equal(schema.properties?.[key]?.type, type, `${name}.${key} must be ${type}`);
    }
    assert.equal(schema.additionalProperties, false, `${name} must reject unknown parameters`);
  }

  const job = byName.get('dsh_delegate').inputSchema.properties.jobs.items;
  assert.equal(job?.type, 'object');
  assert.ok(Array.isArray(job.required));
  for (const key of ['topic', 'task']) {
    assert.ok(job.required.includes(key), `dsh_delegate job must require ${key}`);
    assert.equal(job.properties?.[key]?.type, 'string', `dsh_delegate job.${key} must be string`);
  }

  const topics = byName.get('dsh_topics');
  assert.ok(topics, 'legacy dsh_topics query must remain visible');
  assert.equal(topics.inputSchema?.type, 'object');
  assert.ok(topics.inputSchema.required.includes('root'), 'dsh_topics must still take its project root');
});

test('Codex tools/call dsh_delegate returns isError and explicitly points to the primary session', () => {
  const responses = runServer([
    initialize('init'),
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    {
      jsonrpc: '2.0', id: 'delegate', method: 'tools/call',
      params: { name: 'dsh_delegate', arguments: {
        provider: 'user-selected-provider', model: 'user-selected-model', reasoningEffort: 'medium',
        root: join(tmpdir(), 'dsh-delegation-unused-project'),
        requestId: 'codex-must-not-delegate',
        jobs: [{ topic: 'existing-topic', task: 'This must be rejected before any work is dispatched.' }],
      } },
    },
  ]);
  const reply = responses.get('delegate');
  assert.ok(reply, 'missing dsh_delegate response');
  assert.equal(reply.error, undefined, 'the rejection must be an MCP tool error result, not a JSON-RPC protocol error');
  const result = reply.result;
  assert.equal(result?.isError, true, 'Codex calling dsh_delegate must return isError: true');
  assert.ok(Array.isArray(result.content), 'the error result must include content');
  const text = result.content.filter(item => item?.type === 'text').map(item => item.text).join('\n');
  assert.match(text, /主会话|(?:primary|main)\s+(?:DSH\s+)?session/i,
    'the rejection must explicitly tell Codex to use the primary session');
});

test('fresh Codex connection gets duties even with first-line truncation or offline DSH',()=>{
  const results=runServer([initialize(1),{id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'dsh_resume',arguments:{root:tmpdir()}}}]);
  const {instructions}=resultFor(results,1);
  for(const word of ['dsh_resume','备份','验收','writeScope','dsh_list_models']) assert.ok(instructions.split('\n')[0].includes(word));
  for(const word of ['HANDOFF.md','dsh_respond','dsh_ack_event','backupDir','勿重发']) assert.ok(instructions.includes(word));
  const {tools}=resultFor(results,2);
  for(const name of ['dsh_send_task','dsh_create_agent','dsh_create_test_session']) {
    const tool=tools.find(t=>t.name===name);
    assert.match(tool.description,/dsh_resume/);
    assert.equal(tool.inputSchema.properties.writeScope.type,'array');
  }
  const guidance=instructions.replace(/\n/g,' ');
  assert.match(guidance,/必须委派/);
  assert.match(guidance,/独立[^。]*同时[^。]*派发/);
  assert.match(guidance,/按请求 ID 核对/);
  assert.ok(guidance.includes('delegation'));
  for(const name of ['dsh_send_task','dsh_create_agent','dsh_create_test_session']) assert.match(tools.find(t=>t.name===name).description,/background/);
  assert.equal(resultFor(results,3).isError,true);
  assert.ok(resultFor(results,3).content[0].text.includes(instructions));
});
