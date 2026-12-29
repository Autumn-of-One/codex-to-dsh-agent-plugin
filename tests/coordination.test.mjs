import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { scope,checkConflict,activity } from '../lib/coordination.js';
import { outcomes } from '../lib/monitor.js';
import { choice } from './model-fixture.mjs';

const cwd=process.cwd();
test('default exclusive, normalized paths, nested projects, disjoint files and read-only',()=>{
  const make=writeScope=>({requestId:'r',...scope(cwd,{writeScope})});
  const file=make(['lib\\monitor.js']);
  assert.throws(()=>checkConflict([make()],file),/冲突/);
  assert.throws(()=>checkConflict([file],make([join(cwd,'lib','MONITOR.js')])),/冲突/);
  assert.throws(()=>checkConflict([file],scope(join(cwd,'lib'),{})),/冲突/);
  checkConflict([file],make(['lib/direct.js']));
  checkConflict([make([])],make());
  for(const invalid of ['../bad','lib/*','lib','lib/../../outside']) assert.throws(()=>make([invalid]));
  assert.throws(()=>scope(cwd,{readOnlyRoot:cwd,writeScope:['**']}));
});
test('missing header never inherits previous turn evidence',()=>{
  const events=[['request/header',{header:{config:choice}}],['turn/end'],['turn/start'],['user/message',{source:{rpcId:'r'}}],
    ['assistant/message',{message:{content:'ok'}}],['turn/end',{reason:{kind:'completed'}}]].map(([type,data],seq)=>({type,data,seq}));
  const [e]=outcomes(events,{sessionId:'s',requestId:'r',baselineSeq:1,expected:choice});
  assert.equal(e.verified,false);
  assert.equal(e.actual,null);
  assert.equal(e.status,'unverified');
});
test('waiting approval takes precedence over stale event time',()=>{
  const w={sessionId:'s',requestId:'r',startedAt:1};
  const agents=[{sessionId:'s',status:'running',lastActivity:2}];
  assert.equal(activity(w,agents,[],610000).alert,'疑似停滞');
  assert.equal(activity(w,agents,[{status:'waiting_approval',requestIds:['r']}],610000).alert,null);
});

test('restart retains reservations, retries unavailable host and releases only on terminal event',async t=>{
  const {monitor}=await import('../lib/monitor.js');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  t.mock.timers.enable({apis:['setTimeout']});
  const dir=mkdtempSync(join(tmpdir(),'dsh-reservation-'));
  const file=join(dir,'events.json');
  const w={sessionId:'s',requestId:'r',baselineSeq:0,...scope(dir,{writeScope:['src/**']})};
  let m=monitor({},file,async()=>[]);
  t.after(()=>{m.close();rmSync(dir,{recursive:true})});
  m.add(w);
  m.close();
  let ready=false;
  m=monitor({},file,async()=>{
    if(!ready) throw Error('service unavailable');
    return [{type:'user/message',seq:1,data:{source:{rpcId:'r'}}},{type:'turn/end',seq:2,data:{reason:{kind:'aborted'}}}];
  });
  await Promise.resolve();
  assert.ok(m.snapshot().errors.s);
  assert.throws(()=>m.beginChild({...w,sessionId:'child',requestId:'c'}),/冲突/);
  await assert.rejects(m.handle('/watches/remove',w),/Cannot remove/);
  ready=true;
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(m.snapshot().events[0].status,'failed');
  assert.equal(m.snapshot().watches.length,0);
  assert.equal(m.snapshot().errors.s,undefined);
  m.beginChild({...w,sessionId:'child',requestId:'c'});
  assert.throws(()=>m.add(w),/冲突/);
});
