import { scope, brief, sumUsage } from './coordination.js';
import { randomUUID } from 'node:crypto';
import { summarize } from './dashboard.js';
import { actual, sessionAgent, validateChoice } from './models.js';
import { project } from './trial/state.mjs';
import { quietContinuations } from './trial/quiet.mjs';
import { matchesInput } from './interactions.js';

const deadline = () => AbortSignal.timeout(20000);
const instruction = '这是 Codex 独立派发的任务。仅在最终答复中交付结果，不要向父会话或其他代理发送消息，不要再委派。\n';

async function observe(ctx, id, watcher) {
  const record = await ctx.get('sessionQuery').observeSession(id, { projectionMode:'all', signal:deadline() });
  try {
    const info = summarize(record, !!record.header.parentSession, watcher.directParent);
    const events = record.events.slice(record.inheritedEventCount ?? 0);
    const usage = sumUsage(events.filter(e=>e.type==='assistant/message').map(e=>e.data?.usage));
    return { ...info, usage, pressure:record.projections?.values?.contextPressure, lastActivity:record.events.at(-1)?.time, header:record.header, seq:record.events.at(-1)?.seq ?? -1 };
  } finally { record[Symbol.dispose]?.(); }
}

function metrics(info) {
  const p = info.pressure;
  return {usage:info.usage, contextPercent:info.percent, contextTokens:p?.projectedTokens ?? p?.pressureTokens ?? null,
    contextWindow:p?.contextWindow ?? null, lastActivity:info.lastActivity ?? null,
    contextAdvice:info.percent>=95?'评估压缩或新建':info.percent>=85?'整理摘要':info.percent>=70?'注意容量':null};
}

const DUTY_LIMIT = 200;
function cleanDuty(value) {
  return value.trim().replace(/\s+/g, ' ');
}
function readDuty(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw Error('duty 须为非空字符串');
  const duty = [...cleanDuty(value)];
  if (duty.length > DUTY_LIMIT) throw Error('duty 须为不超过 200 字的简短职责');
  return duty.join('');
}
function shortDuty(requested, name) {
  if (requested !== undefined) return requested;
  return [...cleanDuty(typeof name === 'string' ? name : '')].slice(0, DUTY_LIMIT).join('');
}

async function replacement(ctx, watcher, replaces, root, catalog) {
  if (catalog.some(c => c.id === replaces)) return;
  let info;
  try { info = await observe(ctx, replaces, watcher); }
  catch (error) { throw Error('无法核实 replaces 子会话是否属于当前项目: ' + error.message); }
  let same = false;
  try {
    const isChild = !!info.header?.parentSession || info.header?.origin === 'subagent';
    same = isChild && project(info.cwd) === project(root.cwd);
  } catch {}
  if (!same) throw Error('replaces 子会话必须属于当前项目的子代理，禁止冒用其他项目');
}

async function tree(ctx, watcher, parentId) {
  if (!parentId) throw Error('需要父会话 ID');
  const api = ctx.get('subagents');
  if (!api?.startActivation || !api?.prompt) throw Error('DSH 子代理服务不可用');
  const root = await observe(ctx, parentId, watcher);
  const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds);
  const pending = watcher.pending(parentId);
  const queued = pending?.requestId.startsWith('dsh-agent-codex-') &&
    (root.messageSeq == null || root.messageSeq<=pending.baselineSeq);
  if (root.header.origin==='subagent' || root.header.parentSession || archived.has(parentId) ||
      (!root.delegated && !queued)) {
    throw Error('请使用 Codex 已委派且未被手动接管的主会话');
  }
  const parent = await sessionAgent(ctx.get('sessionController'), parentId);
  const catalog = root.children;
  const children = catalog.filter(c => c.mode==='continuable' && !archived.has(c.id));
  return { api, parent, root, children, catalog, archived };
}

export async function listAgents(ctx, watcher, parentId) {
  const {api,parent,root,children} = await tree(ctx,watcher,parentId);
  const agents = [{sessionId:parent.id,role:'main',title:root.title,cwd:root.cwd,status:parent.status,...metrics(root)}];
  for (const child of children) {
    const info = await observe(ctx,child.id,watcher);
    if (info.header.parentSession !== parent.id || info.manual) continue;
    agents.push({sessionId:child.id,parentId,role:'child',name:child.name,title:child.label || info.title,
      cwd:info.cwd, ...metrics(info), model:info.model, status:ctx.get('agents').get(child.id)?.status ||
        (watcher.pendingTask(child.id)?'settling':'sleep')});
  }
  return {ok:true,agents,capacity:api.capacityOf(parent)};
}

// Settlement runs after the last turn and after DSH routes its completion notice.
// Hold the receipt until both acceptance and release of the capacity slot.
function track(ctx, watcher, parent, w) {
  let accepted = false, ended = false;
  let quiet;
  const off = [];
  const finish = () => {
    if (!ended || !accepted) return;
    watcher.settledChild(w);
  };
  const close = () => {
    for (const dispose of off.splice(0)) dispose();
    quiet?.close();
  };
  if (!w.initialChild) {
    quiet = quietContinuations(ctx,parent,(kind,detail)=>{
      if (detail.id!==w.sessionId) return;
      if (kind==='take-notice') w.notification=detail.removed?'suppressed':'unconfirmed';
      if (kind==='quiet-queued') w.messageId=detail.messageId;
    });
  }
  off.push(ctx.on('subagent/start',e=>{
    if (e.id===w.sessionId && e.parentSessionId===parent.id && !w.runId) w.runId=e.runId;
  },{global:true}));
  off.push(ctx.on('subagent/end',e=>{
    if (e.id!==w.sessionId || e.runId!==w.runId || e.parentSessionId!==parent.id) return;
    ended=true;
    close();
    finish();
  },{global:true}));
  return {
    quiet,
    accept() { accepted=true; watcher.acceptedChild(w); finish(); },
    reject() { close(); watcher.rejected(w); },
  };
}

export async function dispatchChild(ctx, watcher, args, signal, initial=false) {
  const {parentId,task,readOnlyRoot,timeoutSec} = args;
  if (!args.codexClient) throw Error('独立子代理仅接受 Codex 委派');
  if (typeof task!=='string' || !task.trim()) throw Error('task is required');
  if (initial && (typeof args.name!=='string' || !args.name.trim())) throw Error('name is required');
  if (!initial && args.replaces !== undefined) throw Error('replaces 仅可在新建子代理时指定');
  const replaces = args.replaces === undefined ? undefined : typeof args.replaces==='string' ? args.replaces.trim() : '';
  if (args.replaces !== undefined && !replaces) throw Error('replaces 必须是有效的子会话 ID');
  const requestedDuty = readDuty(args.duty);
  const config = await validateChoice(ctx.get('llm'),args);
  let {api,parent,root,children,catalog,archived} = await tree(ctx,watcher,parentId);
  if (!initial && !children.some(c=>c.id===args.sessionId)) {
    // One fresh tree read can recover a transient catalog miss. All guards below still apply.
    ({api,parent,root,children,catalog,archived} = await tree(ctx,watcher,parentId));
  }
  const sessionId = initial ? randomUUID() : args.sessionId;
  const requestId = 'dsh-agent-codex-'+randomUUID();
  const w = {sessionId,requestId,parentId,expected:actual(config),baselineSeq:-1,initialChild:initial,
    notification:initial?'caller':'unconfirmed'};
  let cwd = root.cwd, info, child;
  if (!initial) {
    child = children.find(c=>c.id===sessionId);
    if (!child) {
      if (archived.has(sessionId)) throw Error('子会话已归档，无法续接');
      if (catalog.some(c=>c.id===sessionId)) throw Error('子会话不可续接');
      throw Error('子会话缺失或不属于该 Codex 主会话');
    }
    info = await observe(ctx,sessionId,watcher);
    if (info.header.parentSession!==parent.id || info.manual) throw Error('子会话归属已改变或已被手动接管');
    cwd=info.cwd;
    w.baselineSeq=info.seq;
  } else if (replaces !== undefined) {
    await replacement(ctx,watcher,replaces,root,catalog);
  }
  if (replaces !== undefined) w.replaces = replaces;
  w.duty = shortDuty(requestedDuty, initial ? args.name.trim() : (child.name || args.name || info.title || sessionId));
  if (readOnlyRoot!==undefined) {
    if (!watcher.canScope || project(readOnlyRoot)!==project(cwd)) throw Error('子会话工作目录与只读范围不一致');
    w.readOnlyRoot=project(cwd);
  }
  if (ctx.get('agents').get(sessionId)) throw Error('子代理尚未休眠，请等待原任务结束');
  const capacity=api.capacityOf(parent);
  if (capacity.running>=capacity.limit) throw Error('子代理并发已满，请等待空位');
  Object.assign(w,scope(cwd,{...args,duty:w.duty}));
  watcher.beginChild(w);
  let tracking;
  try {
    const prompt=instruction+(w.readOnlyRoot?'只允许使用 read 读取项目内普通文件。\n':'')+brief(w,task.trim());
    if (initial) {
      tracking=track(ctx,watcher,parent,w);
      const act=await api.startActivation({provider:'spawn',parent,childId:sessionId,
        name:args.name.trim(),label:args.title?.trim()||args.name.trim(),delivery:'caller',
        agentOptions:config,prompt:[{type:'text',text:prompt}],maxDepth:api.resolveMaxDepth(),signal:deadline()});
      w.messageId=act.messageId;
      void act.result.finally(()=>act.dispose()).catch(e=>ctx.logger?.warn?.('子代理回收失败: '+e.message));
    } else {
      await api.selectModelByUser({childSessionId:sessionId,...config},deadline());
      tracking=track(ctx,watcher,parent,w);
      await tracking.quiet.send(sessionId,prompt,requestId);
    }
  } catch (error) {
    if (tracking && ['TimeoutError','AbortError'].includes(error.name)) {
      tracking.accept();
      return {ok:false,status:'unknown',sessionId,requestId,error:'派发状态未知，请核对原请求，勿重发'};
    }
    if (tracking) tracking.reject();
    else watcher.rejected(w);
    throw error;
  }
  tracking.accept();
  if (args.background) return {ok:true,status:'accepted',sessionId,parentId,requestId,runId:w.runId};
  return watcher.wait({sessionId,requestId,timeoutSec},signal);
}

function completedStop(watcher, sessionId, requestId) {
  if (typeof watcher.finishedRequest !== 'function') return undefined;
  let record;
  try { record = watcher.finishedRequest(sessionId, requestId); } catch { return undefined; }
  if (!record || (record.requestId && record.requestId !== requestId) ||
      (record.sessionId && record.sessionId !== sessionId)) return undefined;
  return { status:'already_completed', stopped:false, retrySafe:false, requestId, sessionId,
    terminalStatus: record.terminalStatus ?? record.status ?? null };
}

// A stop can race a terminal receipt that the monitor has not persisted yet. Ask once more before reporting.
async function finishedStop(watcher, sessionId, requestId) {
  const immediate = completedStop(watcher, sessionId, requestId);
  if (immediate) return immediate;
  if (typeof watcher.refresh === 'function') {
    try { await watcher.refresh(sessionId); } catch {}
  }
  return completedStop(watcher, sessionId, requestId);
}

export async function stopAgent(ctx, watcher, {sessionId, requestId}) {
  if (typeof requestId !== 'string' || !requestId.startsWith('dsh-agent-codex-'))
    throw Error('没有匹配的 Codex 在途请求');
  const w=watcher.pending(sessionId);
  if (!w || w.requestId!==requestId) {
    const completed=await finishedStop(watcher,sessionId,requestId);
    if (completed) return completed;
    throw Error('没有匹配的 Codex 在途请求');
  }
  const beforeRead=completedStop(watcher,sessionId,requestId);
  if (beforeRead) return beforeRead;
  let events;
  try {
    ({events}=await ctx.get('sessionQuery').readSession(sessionId,deadline()));
  } catch (error) {
    // Reading the session can fail because the same request has just finished.
    const completed=await finishedStop(watcher,sessionId,requestId);
    if (completed) return completed;
    throw error;
  }
  const start=events.findLastIndex(e=>e.type==='turn/start' || e.type==='turn/end');
  const current=start>=0 && events[start].type==='turn/start' && watcher.pending(sessionId)===w &&
    events.slice(start).some(e=>e.seq>w.baselineSeq && matchesInput(e,w));
  if (!current) {
    // Never fall through to a later request in the same session.
    const completed=await finishedStop(watcher,sessionId,requestId);
    if (completed) return completed;
    throw Error('无法确认当前回合仍由该请求执行，未停止');
  }
  const beforeStop=completedStop(watcher,sessionId,requestId);
  if (beforeStop) return beforeStop;
  try {
    if (w.parentId) return await ctx.get('subagents').interruptByUser(sessionId);
    return await ctx.get('sessionController').cancel({sessionId});
  } catch (error) {
    // The stop call itself may lose the race; a matching terminal record wins over its error.
    const completed=await finishedStop(watcher,sessionId,requestId);
    if (completed) return completed;
    throw error;
  }
}
