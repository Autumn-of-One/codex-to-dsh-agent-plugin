import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { catalog, configure, validateChoice } from '../lib/models.js';
import { createTestSessionAndRun } from '../index.js';
import { outcomes } from '../lib/monitor.js';
import { choice, llm, resolveAgent } from './model-fixture.mjs';

test('MCP tells Codex to ask for the model and requires all three fields on every dispatch', () => {
  const input = ['initialize','tools/list'].map((method,id) => JSON.stringify({jsonrpc:'2.0', id, method})).join('\n');
  const child = spawnSync(process.execPath,[join(import.meta.dirname,'..','mcp-server.mjs')],{input,encoding:'utf8',windowsHide:true});
  const [init, list] = child.stdout.trim().split('\n').map(line => JSON.parse(line).result);
  assert.match(init.instructions,/必须询问用户/);
  for (const name of ['dsh_send_task','dsh_create_test_session','dsh_delegate','dsh_set_session_config']) {
    const {required} = list.tools.find(t => t.name === name).inputSchema;
    for (const key of Object.keys(choice)) assert.ok(required.includes(key));
  }
});

test('missing choice, unavailable route and unsupported effort never create a session', async () => {
  let calls = 0;
  const ctx = {llm,sessionController:{create(){calls++;}}};
  for (const override of [{model:undefined},{provider:''},{model:'unknown'},{reasoningEffort:undefined},{reasoningEffort:'default'}]) {
    const r = await createTestSessionAndRun(ctx,{cwd:process.cwd(),task:'noop',...choice,...override});
    assert.equal(r.status,400);
  }
  assert.equal(calls,0);
});

test('model list reports actual levels and does not invent effort for a fixed model', async () => {
  assert.deepEqual((await catalog(llm)).models[0].reasoningEfforts,['low','medium','high']);
  const fixed = {...llm,resolveModelInfo:()=>({})};
  assert.deepEqual((await catalog(fixed)).models[0].reasoningEfforts,['default']);
  assert.equal((await validateChoice(fixed,{...choice,reasoningEffort:'default'})).reasoningEffort,undefined);
  await assert.rejects(validateChoice({...llm,resolveCallConfig:()=>({...choice,model:'fallback'})},choice),/不符/);
});

test('busy session stays unchanged and idle session verifies its selection', () => {
  const {agent} = resolveAgent('a');
  agent.status='running';
  assert.throws(()=>configure(agent,choice),/正在运行/);
  assert.equal(agent.model.current(),undefined);
  agent.status='idle';
  assert.deepEqual(configure(agent,choice),choice);
  agent.model.current=()=>({...choice,reasoningEffort:'low'});
  assert.throws(()=>configure(agent,choice),/回读/);
});

test('a mismatched step cannot become verified by a later matching header', () => {
  const watch={sessionId:'s',requestId:'r',baselineSeq:0,expected:choice};
  const result = configs => outcomes([
    {seq:1,type:'user/message',data:{source:{rpcId:'r'}}},
    ...configs.map((config,i)=>({seq:2+i,type:'request/header',data:{header:{config}}})),
    {seq:10,type:'assistant/message',data:{message:{content:'ok'}}},
    {seq:11,type:'turn/end',data:{reason:{kind:'completed'}}},
  ],watch)[0];
  assert.equal(result([choice]).verified,true);
  assert.equal(result([]).ok,false);
  assert.equal(result([{...choice,reasoningEffort:'high'},choice]).ok,false);
});
