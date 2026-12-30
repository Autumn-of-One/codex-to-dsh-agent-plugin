import test from 'node:test';
import assert from 'node:assert/strict';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {dispatchChild} from '../lib/direct.js';
import {choice,llm} from './model-fixture.mjs';

const rootRequest = 'dsh-agent-codex-' + randomUUID();
const resume = {...choice, parentId:'main', task:'continue work', sessionId:'child', background:true, codexClient:true};
const fresh = {...choice, parentId:'main', task:'review docs', name:'reviewer', background:true, codexClient:true};

function makeRoot(children = [], {manual = false} = {}) {
  const events = [{type:'user/message', seq:1, time:1, data:{source:manual ? {kind:'user'} : {kind:'user', rpcId:rootRequest}}}];
  children.forEach((c, i) => events.push({type:'subagent/catalog', seq:2+i, time:2+i, data:{childId:c.id, childCreatedAt:2+i}}));
  events.push({type:'turn/end', seq:2+children.length, time:3+children.length, data:{reason:{kind:'completed'}}});
  return {header:{id:'main', cwd:process.cwd()}, projections:{values:{subagentCatalog:children}}, events};
}

function makeChild(id, {parent = 'main', cwd = process.cwd(), manual = false} = {}) {
  const events = manual
    ? [{type:'user/message', seq:1, time:1, data:{source:{kind:'user'}}}]
    : [];
  events.push({type:'assistant/message', seq:events.length+1, time:events.length+1, data:{message:{content:'done'}}},
    {type:'turn/end', seq:events.length+2, time:events.length+2, data:{reason:{kind:'completed'}}});
  return {header:{id, cwd, parentSession:parent}, projections:{values:{}}, events};
}

function fixture({parent = makeRoot(), records = {}, archived = [], capacity = {running:0, limit:3}, agents = new Map()} = {}) {
  const roots = Array.isArray(parent) ? parent : [parent];
  let parentReads = 0;
  const observed = [], prompts = [], activations = [], watches = [], accepted = [], rejected = [];
  const handlers = new Map();
  const services = {
    llm,
    sessionQuery:{
      observeSession: async id => {
        observed.push(id);
        if (id === 'main') return roots[Math.min(parentReads++, roots.length-1)];
        if (Object.prototype.hasOwnProperty.call(records, id)) return records[id];
        throw Error('session not found: ' + id);
      },
    },
    sessionController:{resolveAgent: async id => ({agent:{id, status:'idle'}})},
    agents,
    workspaceRegistry:{archivedSessionIds:archived},
    subagents:{
      capacityOf:() => capacity,
      resolveMaxDepth:() => 1,
      prompt: async spec => { prompts.push(spec); return {messageId:'followup'}; },
      selectModelByUser: async () => {},
      startActivation: async spec => {
        activations.push(spec);
        return {messageId:'first', result:Promise.resolve({}), dispose(){}};
      },
    },
  };
  const ctx = {
    logger:{warn(){}},
    get:name => services[name],
    on(name, fn) {
      const set = handlers.get(name) ?? new Set();
      set.add(fn); handlers.set(name, set);
      return () => { set.delete(fn); if (!set.size) handlers.delete(name); };
    },
  };
  const watcher = {
    canScope:true, pending:() => null, pendingTask:() => false, directParent:() => undefined,
    beginChild:w => watches.push(w), acceptedChild:w => accepted.push(w), settledChild:w => accepted.push(w), rejected:w => rejected.push(w),
  };
  return {ctx, watcher, prompts, activations, watches, accepted, rejected, observed, agents, get parentReads() { return parentReads; }};
}

test('a transient missing child is recovered by one fresh tree read and prompted once', async () => {
  const f = fixture({
    parent:[makeRoot(), makeRoot([{id:'child', name:'reviewer', mode:'continuable'}])],
    records:{child:makeChild('child')},
  });
  const receipt = await dispatchChild(f.ctx, f.watcher, {...resume}, null);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.sessionId, 'child');
  assert.equal(f.parentReads, 2);
  assert.deepEqual(f.observed, ['main', 'main', 'child']);
  assert.equal(f.activations.length, 0);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].childSessionId, 'child');
  assert.equal(f.prompts[0].requestId, receipt.requestId);
  assert.equal(f.prompts[0].delivery, 'queue');
  assert.equal(f.watches.length, 1);
  assert.equal(f.watches[0].duty, 'reviewer');
  assert.equal(f.watches[0].messageId, 'followup');
  assert.equal('replaces' in f.watches[0], false);
});

for (const [label, children, archived, expected] of [
  ['archived', [{id:'child', name:'old', mode:'continuable'}], ['child'], /已归档/],
  ['not continuable', [{id:'child', name:'old', mode:'temporary'}], [], /不可续接/],
  ['missing', [], [], /缺失.*不属于/],
]) test(`a permanently ${label} child is classified after one fresh read without dispatch`, async () => {
  const f = fixture({parent:makeRoot(children), archived, records:{child:makeChild('child')}});
  await assert.rejects(dispatchChild(f.ctx, f.watcher, {...resume}, null), expected);
  assert.equal(f.parentReads, 2);
  assert.deepEqual(f.observed, ['main', 'main']);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.activations.length, 0);
  assert.equal(f.watches.length, 0);
  assert.equal(f.rejected.length, 0);
});

test('fresh-read recovery still rejects manual takeover without sending', async () => {
  const f = fixture({
    parent:[makeRoot(), makeRoot([{id:'child', name:'reviewer', mode:'continuable'}])],
    records:{child:makeChild('child', {manual:true})},
  });
  await assert.rejects(dispatchChild(f.ctx, f.watcher, {...resume}, null), /手动接管/);
  assert.equal(f.parentReads, 2);
  assert.deepEqual(f.observed, ['main', 'main', 'child']);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.watches.length, 0);
});

test('fresh-read recovery still rejects busy children without sending', async () => {
  const agents = new Map([['child', {status:'running'}]]);
  const f = fixture({
    parent:[makeRoot(), makeRoot([{id:'child', name:'reviewer', mode:'continuable'}])],
    records:{child:makeChild('child')}, agents,
  });
  await assert.rejects(dispatchChild(f.ctx, f.watcher, {...resume}, null), /尚未休眠/);
  assert.equal(f.parentReads, 2);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.watches.length, 0);
});

test('fresh-read recovery still checks child ownership and parent takeover', async () => {
  const child = fixture({
    parent:[makeRoot(), makeRoot([{id:'child', name:'reviewer', mode:'continuable'}])],
    records:{child:makeChild('child', {parent:'other-main'})},
  });
  await assert.rejects(dispatchChild(child.ctx, child.watcher, {...resume}, null), /归属已改变/);
  assert.equal(child.prompts.length, 0);
  assert.equal(child.watches.length, 0);
  const root = fixture({
    parent:[makeRoot(), makeRoot([{id:'child', mode:'continuable'}], {manual:true})],
    records:{child:makeChild('child')},
  });
  await assert.rejects(dispatchChild(root.ctx, root.watcher, {...resume}, null), /未被手动接管/);
  assert.equal(root.parentReads, 2);
  assert.deepEqual(root.observed, ['main', 'main']);
  assert.equal(root.prompts.length, 0);
  assert.equal(root.watches.length, 0);
});

test('duty prefers args.duty for new or resumed children and otherwise uses the child name', async () => {
  const f = fixture({parent:makeRoot()});
  await dispatchChild(f.ctx, f.watcher, {...fresh, duty:'  audit   routes\n only '}, null, true);
  await dispatchChild(f.ctx, f.watcher, {...fresh, name:'  reviewer  '}, null, true);
  assert.equal(f.watches[0].duty, 'audit routes only');
  assert.equal(f.watches[1].duty, 'reviewer');
  assert.equal(f.activations.length, 2);
  const resumed = fixture({parent:makeRoot([{id:'child', name:'reviewer', mode:'continuable'}]), records:{child:makeChild('child')}});
  await dispatchChild(resumed.ctx, resumed.watcher, {...resume, duty:'verify fixes'}, null);
  assert.equal(resumed.watches[0].duty, 'verify fixes');
  const invalid = fixture({parent:makeRoot()});
  await assert.rejects(dispatchChild(invalid.ctx, invalid.watcher, {...fresh, duty:'x'.repeat(201)}, null, true), /简短职责/);
  await assert.rejects(dispatchChild(invalid.ctx, invalid.watcher, {...fresh, duty:'  '}, null, true), /非空字符串/);
  assert.equal(invalid.activations.length, 0);
  assert.equal(invalid.watches.length, 0);
});

test('replaces is recorded only on a new child and never creates another substitute', async () => {
  const f = fixture({parent:makeRoot([{id:'old', name:'old', mode:'continuable'}]), archived:['old']});
  const receipt = await dispatchChild(f.ctx, f.watcher, {...fresh, replaces:'old'}, null, true);
  assert.equal(receipt.status, 'accepted');
  assert.equal(f.watches.length, 1);
  const w = f.watches[0];
  assert.equal(w.replaces, 'old');
  assert.notEqual(w.sessionId, 'old');
  assert.equal(w.duty, 'reviewer');
  assert.equal(f.activations.length, 1);
  assert.equal(f.activations[0].childId, w.sessionId);
  assert.equal(f.prompts.length, 0);
});

test('replaces accepts only a verified child in the same project', async () => {
  const records = {
    old:makeChild('old'),
    cousin:makeChild('cousin', {parent:'other-main'}),
    foreign:makeChild('foreign', {cwd:dirname(process.cwd())}),
    plain:{header:{id:'plain', cwd:process.cwd()}, projections:{values:{}}, events:[]},
  };
  const f = fixture({parent:makeRoot(), records, archived:['old']});
  const receipt = await dispatchChild(f.ctx, f.watcher, {...fresh, replaces:'old'}, null, true);
  assert.equal(receipt.status, 'accepted');
  assert.equal(f.watches[0].replaces, 'old');
  assert.equal(f.activations.length, 1);
  const related = await dispatchChild(f.ctx, f.watcher, {...fresh, replaces:'cousin'}, null, true);
  assert.equal(related.status, 'accepted');
  assert.equal(f.watches[1].replaces, 'cousin');
  assert.equal(f.activations.length, 2);
  for (const id of ['foreign', 'plain', 'missing-id']) {
    await assert.rejects(dispatchChild(f.ctx, f.watcher, {...fresh, replaces:id}, null, true), /禁止冒用其他项目|同一项目|无法核实/);
  }
  await assert.rejects(dispatchChild(f.ctx, f.watcher, {...resume, replaces:'old'}, null), /仅可在新建/);
  assert.equal(f.activations.length, 2);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.watches.length, 2);
});
