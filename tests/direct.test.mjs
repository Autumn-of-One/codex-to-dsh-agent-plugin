import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {outcomes} from '../lib/monitor.js';
import {summarize} from '../lib/dashboard.js';
import {dispatchChild, stopAgent} from '../lib/direct.js';
import {quietContinuations} from '../lib/trial/quiet.mjs';
import {choice,llm} from './model-fixture.mjs';

const requestId='dsh-agent-codex-'+randomUUID();
const watch={sessionId:'child',parentId:'main',requestId,initialChild:true,messageId:'m',baselineSeq:-1,expected:choice};
test('new child correlates by exact accepted DSH message and sender, later turns by request id',()=>{
  const source={kind:'agent-message',senderSessionId:'main'};
  const events=[
    {type:'turn/start'}, {type:'user/message',data:{source,id:'m'}},
    {type:'request/header',data:{header:{config:choice}}},
    {type:'assistant/message',data:{message:{content:'one'}}},
    {type:'turn/end',data:{reason:{kind:'completed'}}},
  ].map((e,seq)=>({...e,seq}));
  assert.equal(outcomes(events,watch)[0].messages[0].text,'one');
  assert.deepEqual(outcomes(events,{...watch,parentId:'other'}),[]);
  assert.deepEqual(outcomes(events,{...watch,messageId:'other'}),[]);
  events[1].data.source={kind:'user',rpcId:requestId};
  assert.deepEqual(outcomes(events,watch),[]);
  assert.equal(outcomes(events,{...watch,initialChild:false})[0].verified,true);
});

test('idle root includes only registered direct children and manual takeover breaks ownership',()=>{
  const record={header:{id:'main'},projections:{values:{subagentCatalog:[{id:'child'}]}},
    events:[{type:'user/message',time:1,data:{source:{kind:'user',rpcId:requestId}}},
      {type:'turn/end',time:2,data:{reason:{kind:'completed'}}},
      {type:'subagent/catalog',time:3,data:{childId:'child',childCreatedAt:3}}]};
  const count=id=>summarize(record,false,()=>id).children.length;
  assert.equal(count('other'),0);
  assert.equal(count('main'),1);
  record.events.push({type:'user/message',time:4,data:{source:{kind:'user'}}},
    {type:'user/message',time:5,data:{source:{kind:'user',rpcId:requestId}}});
  assert.equal(count('main'),0);
});

for(const status of ['idle','running']) test('only a matched notice is suppressed with root '+status,async()=>{
  const removed=[],handlers={},reports=[];
  const p={id:'main',status,runMaintenance:fn=>fn(),inbox:{nextTurn:[{}],nextStep:[],remove:id=>{removed.push(id);return true}}};
  const ctx={on(k,fn){handlers[k]=fn;return ()=>delete handlers[k]},
    get:k=>k==='agents'?new Map():{prompt:async()=>({messageId:'m'})}};
  const guard=quietContinuations(ctx,p,k=>reports.push(k));
  await guard.send('child','task',requestId);
  handlers['subagent/start']({id:'child',runId:'r',parentSessionId:p.id});
  const insert=(agent,id,source)=>handlers['agent/inbox/inserted']({agent,message:{id,source}});
  insert({id:'child'},'m',{kind:'user',rpcId:requestId});
  insert(p,'user',{kind:'user'});
  insert(p,'other',{kind:'subagent-settled',senderSessionId:'another'});
  insert(p,'ours',{kind:'subagent-settled',senderSessionId:'child'});
  handlers['subagent/end']({id:'child',runId:'r'});
  assert.deepEqual(removed,['ours']);
  assert.equal(guard.pending,0);
  guard.close();
  assert.deepEqual(Object.keys(handlers),[]);
});

test('stop refuses stale or different requests',async()=>{
  const watcher={pending:()=>watch};
  await assert.rejects(stopAgent({},watcher,{sessionId:'child',requestId:'expired'}),/没有匹配/);
  const ctx={get:()=>({readSession:async()=>({events:[{type:'turn/end'}]})})};
  await assert.rejects(stopAgent(ctx,watcher,watch),/未停止/);
});

test('background launch records the first receipt and releases it only after the child ends',async()=>{
  const events=new Map();
  const parent={id:'main',status:'running'};
  const root={header:{id:'main',cwd:process.cwd()},events:[{type:'user/message',seq:1,time:1,data:{source:{kind:'user',rpcId:requestId}}}]};
  let pending,accepted,settled;
  const watcher={
    pending:()=>null,beginChild:w=>{pending=w},acceptedChild:w=>{accepted=w},settledChild:w=>{settled=w},
  };
  const services={
    llm,sessionQuery:{observeSession:async()=>root},sessionController:{resolveAgent:async()=>({agent:parent})},
    agents:new Map(),subagents:{
      prompt(){throw Error('unexpected continuation')},
      capacityOf:()=>({running:2,limit:3}),resolveMaxDepth:()=>1,
      startActivation:async spec=>{
        assert.match(spec.prompt[0].text,/仅可修改/);
        assert.match(spec.prompt[0].text,/禁止 DSH .*使用 PowerShell/);
        assert.deepEqual(pending.writeScope,['**']);
        assert.equal(spec.parent,parent);
        assert.equal(spec.delivery,'caller');
        assert.equal(spec.childId,pending.sessionId);
        events.get('subagent/start')({id:spec.childId,parentSessionId:parent.id,runId:'the-run'});
        return {messageId:'first',result:Promise.resolve({}),dispose:()=>{}};
      },
    },
  };
  const ctx={get:k=>services[k],on:(k,f)=>{events.set(k,f);return ()=>events.delete(k)}};
  const args={...choice,parentId:'main',name:'demo',task:'one',background:true,codexClient:true};
  const receipt=await dispatchChild(ctx,watcher,args,null,true);
  assert.equal(receipt.status,'accepted');
  assert.equal(accepted.messageId,'first');
  const end={id:receipt.sessionId,parentSessionId:'main',runId:receipt.runId};
  events.get('subagent/end')({...end,runId:'unrelated'});
  assert.equal(settled,undefined);
  events.get('subagent/end')(end);
  assert.equal(settled.requestId,receipt.requestId);
  assert.equal(events.size,0);
  await assert.rejects(dispatchChild(ctx,watcher,{...args,sessionId:'foreign'},null),/不属于/);
  services.subagents.capacityOf=()=>({running:3,limit:3});
  await assert.rejects(dispatchChild(ctx,watcher,args,null,true),/并发已满/);
});
