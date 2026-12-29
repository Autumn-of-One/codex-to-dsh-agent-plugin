import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dashboard, occupancy, summarize, topics } from '../lib/dashboard.js';
import { open } from '../lib/trial/state.mjs';
import { randomUUID } from 'node:crypto';

const requestId = 'dsh-agent-codex-' + randomUUID();
const message = (rpcId, seq = 1) => ({ type:'user/message', seq, time:1001, data:{source:{kind:'user',rpcId}} });

test('only Codex turns and queued Codex requests appear, even in mixed sessions', async () => {
  const legacy = 'dsh-agent-' + randomUUID();
  const sessions = {
    legacy:[message(legacy)], fake:[message('dsh-agent-codex-demo')],
    manual:[message(requestId),message('desktop',2)], watched:[message('desktop')],
    stale:[message('desktop',2)], queued:[], unknown:[message(requestId),{type:'user/message',seq:2}],
    newTurn:[message(requestId),{type:'turn/start',seq:2}],
    active:[message('desktop',0),message(requestId)], inherited:[message(requestId)],
  };
  const services = {
    sessionController:{list:()=>({items:Object.keys(sessions).map(sessionId=>({sessionId}))})},
    sessionQuery:{observeSession:id=>({events:sessions[id],inheritedEventCount:id==='inherited'?1:0,
      projections:{values:{title:'GPT · demo'}}})},
  };
  const watches = [{sessionId:'watched'}, {sessionId:'legacy',requestId:legacy},
    {sessionId:'stale',requestId,baselineSeq:1}, {sessionId:'queued',requestId,baselineSeq:0}];
  const snapshot = dashboard({get:k=>services[k]},{handle:()=>({watches,events:[]})},join(tmpdir(),'missing-dsh-monitor-fixture'));
  assert.deepEqual((await snapshot()).rows.map(r=>r.id),['queued','active']);
  sessions.active.push(message('manual',2));
  assert.deepEqual((await snapshot()).rows.map(r=>r.id),['queued']);
});

test('rebuilds two projects after a non-Codex turn without restoring dispatch permission', async () => {
  const items = [{sessionId:'plugin',cwd:'plugin',running:true},{sessionId:'site',cwd:'site'}];
  const end = {type:'turn/end',seq:4,time:1030,data:{reason:{kind:'completed'}}};
  const plugin = {
    projections:{values:{subagentCatalog:[{id:'prior',mode:'continuable'},{id:'later'}]}},
    events:[{type:'turn/start',seq:1,time:1000}, message(requestId,2),
      {type:'subagent/catalog',seq:3,data:{childId:'prior',childCreatedAt:1010}}, end,
      {type:'turn/start',seq:5,time:1050}, message('dsh-agent-'+randomUUID(),6),
      {type:'subagent/catalog',seq:7,data:{childId:'later',childCreatedAt:1060}}],
  };
  const services = {
    sessionController:{list:()=>({items})},
    sessionQuery:{observeSession:id=>id==='plugin'?plugin:{events:id==='site'?[message(requestId),end]:[end]}},
  };
  const snapshot = () => dashboard({get:k=>services[k]}, {handle:()=>({watches:[],events:[]})},
    join(tmpdir(),'missing-dsh-monitor-fixture'))();
  assert.equal(summarize(plugin).delegated,false);
  assert.deepEqual((await snapshot()).rows.map(r=>[r.id,r.historical,r.status]),[
    ['plugin',true,'completed'],['prior',false,'sleep'],['site',false,'completed']]);
  items[0].running=false;
  plugin.events.push({...end,seq:8,time:1100,data:{reason:{kind:'failed'}}});
  assert.equal((await snapshot()).rows[0].end,1030);
  plugin.events[5]=message('desktop',6);
  assert.equal((await snapshot()).rows[0].historical,true);
  assert.equal(summarize(plugin).delegated,false);
  items[0].archived=true;
  assert.deepEqual((await snapshot()).rows.map(r=>r.id),['site']);
});

test('legacy registration is limited to the completed session/request pair', async () => {
  const dir = mkdtempSync(join(tmpdir(),'dsh-history-'));
  const file = join(dir,'history.json');
  const legacy = 'dsh-agent-' + randomUUID();
  writeFileSync(file,JSON.stringify({known:legacy, running:legacy, other:'dsh-agent-'+randomUUID()}));
  const events = [message(legacy),{type:'subagent/catalog',seq:2,data:{childId:'child',childCreatedAt:1010}},
    {type:'turn/end',seq:3,data:{reason:{kind:'completed'}}}];
  const services = {
    sessionController:{list:()=>({items:['known','copy','other','running'].map(sessionId=>({sessionId,running:sessionId==='running'}))})},
    sessionQuery:{observeSession:id=>({events:id==='child'?[]:events,
      projections:{values:{title:'GPT · demo',subagentCatalog:[{id:'child'}]}}})},
  };
  const snapshot = dashboard({get:k=>services[k]},{handle:()=>({watches:[],events:[]})},dir,file);
  assert.deepEqual((await snapshot()).rows.map(r=>[r.id,r.status]),[['known','completed']]);
  events.push({type:'turn/start',seq:4},message('manual',5),{type:'turn/end',seq:6,data:{reason:{kind:'completed'}}});
  assert.deepEqual((await snapshot()).rows,[]);
});

test('project grouping keeps actual directories and respects nested worktrees and non-Git paths', async () => {
  const dir = mkdtempSync(join(tmpdir(),'dsh-groups-'));
  const root = join(dir,'repo'), child = join(root,'test-workspace','example');
  const nested = join(root,'nested'), other = join(dir,'other');
  mkdirSync(join(root,'.git'),{recursive:true});
  mkdirSync(child,{recursive:true});
  mkdirSync(join(nested,'src'),{recursive:true});
  writeFileSync(join(nested,'.git'),'gitdir: ../.git/worktrees/nested\n');
  mkdirSync(other);
  const paths = {main:root, test:child, queued:join(nested,'src'), standalone:other};
  const services = {
    sessionController:{list:()=>({items:Object.entries(paths).map(([sessionId,cwd])=>({sessionId,cwd}))})},
    sessionQuery:{observeSession:id=>({
      projections:{values:id==='main'?{subagentCatalog:[{id:'agent'}]}:id==='agent'?{workingDirectory:child}:{}},
      events:id==='main'?[message(requestId),{type:'subagent/catalog',seq:2,data:{childId:'agent',childCreatedAt:1010}}]:
        ['agent','queued'].includes(id)?[]:[message(requestId)],
    })},
  };
  const watcher = {handle:()=>({watches:[{sessionId:'queued',requestId,baselineSeq:0}],events:[]})};
  const snapshot = dashboard({get:k=>services[k]},watcher,dir);
  const {rows} = await snapshot();
  assert.deepEqual(rows.map(r=>[r.id,r.cwd,r.projectRoot]),[
    ['main',root,root],['agent',child,root],['test',child,root],
    ['queued',paths.queued,nested],['standalone',other,other],
  ]);
  mkdirSync(join(child,'.git'));
  assert.equal((await snapshot()).rows.find(r=>r.id==='agent').projectRoot,child);
});

test('route identity survives a new Codex turn and a wake, but not manual takeover', async () => {
  const items = ['one','two'].map(sessionId=>({sessionId,cwd:'A'}));
  let running = false, manual = false;
  const services = {
    sessionController:{list:()=>({items})},
    agents:{get:id=>running && id==='one-child'?{status:'running'}:null},
    sessionQuery:{observeSession:id=>{
      if(id.endsWith('-child'))return {events:[{type:'turn/start',time:1011,seq:1},
        {type:'turn/end',time:1020,seq:2,data:{reason:{kind:'completed'}}},
        ...(running && id==='one-child'?[{type:'turn/start',time:1050,seq:3}]:[])]};
      const childId=id+'-child';
      return {projections:{values:{title:'same',subagentCatalog:[{id:childId,mode:'continuable'}]}},
        events:[message(requestId),{type:'subagent/catalog',seq:2,data:{childId,childCreatedAt:1010}},
          {type:'turn/end',seq:3,time:1030,data:{reason:{kind:'completed'}}},
          ...(manual?[message('desktop',4)]:[]),
          {type:'turn/start',seq:5,time:1040},{...message(requestId,6),time:1041}]};
    }},
  };
  const snapshot=dashboard({get:k=>services[k]},{handle:()=>({watches:[],events:[]})},join(tmpdir(),'missing-dsh-monitor-fixture'));
  const children=async()=> (await snapshot()).rows.filter(r=>r.parentId).map(r=>[r.id,r.parentId,r.status]);
  assert.deepEqual(await children(),[['one-child','one','sleep'],['two-child','two','sleep']]);
  running=true;
  assert.deepEqual(await children(),[['one-child','one','running'],['two-child','two','sleep']]);
  manual=true;
  assert.deepEqual(await children(),[]);
});

test('only an explicit user stop is resumable in the pool, and a queued wake keeps its identity', async () => {
  const child={id:'child',mode:'continuable'};
  const end={type:'turn/end',seq:3,time:1030,data:{reason:{kind:'aborted',reason:{kind:'user'}}}};
  const events=[{type:'turn/start',seq:1,time:1010},message(requestId,2),end];
  const watches=[];
  const services={
    sessionController:{list:()=>({items:[{sessionId:'parent'}]})},
    agents:{get:()=>watches.length?{status:'running'}:null},
    sessionQuery:{observeSession:id=>id==='child'?{events}:{
      projections:{values:{subagentCatalog:[child]}},
      events:[message(requestId),{type:'subagent/catalog',seq:2,data:{childId:'child',childCreatedAt:1010}}],
    }},
  };
  const snapshot=dashboard({get:k=>services[k]},{handle:()=>({watches,events:[]})},join(tmpdir(),'missing-dsh-monitor-fixture'));
  const row=async()=> (await snapshot()).rows.find(r=>r.id==='child');
  const stopped=await row();
  assert.equal(stopped.status,'stopped');
  assert.equal(stopped.resumable,true);
  end.data.reason={kind:'aborted',reason:{kind:'timeout'}};
  assert.equal((await row()).status,'failed');
  end.data.reason={kind:'aborted'};
  assert.equal((await row()).status,'failed');
  end.data.reason={kind:'aborted',reason:{kind:'user'}};
  const next='dsh-agent-codex-'+randomUUID();
  watches.push({sessionId:'child',parentId:'parent',requestId:next,initialChild:false,baselineSeq:3});
  assert.equal((await row()).status,'waiting');
  events.push({type:'turn/start',seq:4,time:1040},message(next,5));
  const awake=await row();
  assert.equal(awake.status,'running');
  assert.equal(awake.wake,true);
  watches[0].initialChild=true;
  assert.equal((await row()).wake,false);
  watches.length=0;
  events.push({type:'turn/end',seq:6,time:1060,data:{reason:{kind:'completed'}}});
  assert.equal((await row()).status,'sleep');
});

test('context follows DSH projection, unknown stays unknown', () => {
  assert.equal(occupancy({ projectedTokens: 60, pressureTokens: 12, contextWindow: 100 }), 60);
  assert.equal(occupancy({ pressureTokens: 150, contextWindow: 100 }), 100);
  assert.equal(occupancy({ pressureTokens: 0, contextWindow: 100 }), 0);
  assert.equal(occupancy({ contextWindow: 100 }), null);
  assert.equal(occupancy({ pressureTokens: 44, contextWindow: 0 }), null);
});

test('20 native children, one row each, no prompt output or accidental manual conversations', async () => {
  const children = Array.from({length:20}, (_,i) => ({ id:'c'+i, label:'child '+i, mode:'continuable' }));
  let disposed = 0;
  const services = {
    sessionController: { list: () => ({ items: [{sessionId:'parent',cwd:'A'}, {sessionId:'manual'}, { sessionId:'c0',origin:'subagent'}] }) },
    agents: { get: id => ['c0','c1'].includes(id) ? { status:'running' } : null },
    sessionQuery: { observeSession: id => ({
      [Symbol.dispose]() { disposed++; },
      projections: { values: { title:'GPT · demo', subagentCatalog:id==='parent' ? [...children, children[0],{id:'old'},{id:'takenOver'}] : [] } },
      events: [ { type:'turn/start', seq:0, time:1000 },
        ...(id==='parent' ? [message(requestId),
          ...[...children,{id:'takenOver'}].map((c,i)=>({ type:'subagent/catalog',seq:i+2,data:{childId:c.id,childCreatedAt:1010} })),
          {type:'subagent/catalog',seq:23,data:{childId:'old',childCreatedAt:500}}]
          : id.startsWith('c') ? [] : [message('manual')]),
        { type:'user/message', data:{source:{kind:'runtime-context'}} },
        { type:'request/header', seq:24, data:{header:{config:{model:'test',reasoningEffort:'high',secret:'private-data'}}} },
        { type:'turn/end', seq:25, time:2000, data:{reason:{kind:id==='c2'?'failed':'completed'}} } ],
    }) },
  };
  const watcher = { handle: path => { assert.ok(['/watches/list','/events/get'].includes(path)); return {watches:[],events:[{sessionId:'c0',status:'waiting_input'}]}; } };
  const result = await dashboard({get:k=>services[k]},watcher,join(tmpdir(),'missing-dsh-monitor-fixture'))();
  assert.equal(disposed,23);
  assert.equal(result.rows.length,21);
  assert.deepEqual(result.rows.slice(0,5).map(r=>r.status), ['completed','waiting','running','failed','sleep']);
  assert.equal(result.rows[1].cwd,'A');
  assert.equal(result.rows[1].model.reasoningEffort,'high');
  assert.ok(!JSON.stringify(result).includes('private-data'));
});

test('a resumed topic replaces its sleeping row and a queued topic is visible', () => {
  const dir = mkdtempSync(join(tmpdir(),'dsh-monitor-'));
  const home = join(dir,'ws0123456789abcdef','home');
  mkdirSync(home,{recursive:true});
  const db = open(join(home,'trial.sqlite'),'project');
  db.state.topics.push({name:'a',last:'old'},{name:'unmarked',last:'old'});
  db.state.last='new';
  db.save({requestId:'old',status:'completed',jobs:[{topic:'a',status:'completed'},{topic:'unmarked',status:'completed'}]});
  db.save({requestId:'new',codexClient:true,pid:process.pid,status:'running',jobs:[{topic:'a',status:'running'},{topic:'b',status:'queued'}]});
  db.close();
  const result = { rows:[] };
  topics(dir,result);
  assert.deepEqual(result.rows.map(r=>r.status),['running','waiting']);
});
