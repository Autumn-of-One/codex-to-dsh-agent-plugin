import { instructions } from './lib/instructions.js';
import { scope, brief, activity, sumUsage } from './lib/coordination.js';
import { registerDashboard, summarize } from './lib/dashboard.js';
import { sessionTitle } from './lib/session-title.js';
import { waitSeconds } from './lib/timeout.js';
import { monitor, outcomes } from './lib/monitor.js';
import { project } from './lib/trial/state.mjs';
import { dispatchChild, listAgents, stopAgent } from './lib/direct.js';
import { actual, catalog, configure, sessionAgent, validateChoice } from './lib/models.js';
import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { removeDiscoveryIfOwned, writeDiscoveryAtomic } from './lib/discovery.js';

export const name = '@local/dsh-agent-plugin';
export const inject = [];

function getService(ctx, serviceName) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(serviceName);
    return ctx?.[serviceName];
  } catch {
    return undefined;
  }
}

function equalToken(expected, supplied) {
  if (typeof expected !== 'string' || typeof supplied !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

// Membership follows the same current-turn evidence as the route monitor, never a title.
async function projectMain(ctx, watcher, { cwd, sessionId, collect }) {
  const registry = getService(ctx, 'workspaceRegistry');
  if (!Array.isArray(registry?.archivedSessionIds)) throw Error('无法核实项目主会话的归档状态');
  const archived = new Set(registry.archivedSessionIds);
  const { items } = await getService(ctx, 'sessionController').list({}, AbortSignal.timeout(5000));
  for (const item of items) {
    const id = item.sessionId || item.id;
    if (!id || (sessionId && id !== sessionId) || archived.has(id) || item.archived || item.parentSessionId ||
        item.origin === 'subagent' || item.origin === 'side' || item.mode === 'external') continue;
    if (cwd && item.cwd) {
      try { if (realpathSync.native(item.cwd) !== cwd) continue; }
      catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    }
    const record = await getService(ctx, 'sessionQuery').observeSession(id, { projectionMode:'all', signal:AbortSignal.timeout(5000) });
    try {
      if (record.header?.parentSession || record.header?.origin === 'subagent') continue;
      const info = summarize(record, false, watcher.directParent);
      const pending = watcher.pending(id);
      const queued = pending?.requestId.startsWith('dsh-agent-codex-') &&
        (info.messageSeq == null || info.messageSeq <= pending.baselineSeq);
      if ((info.delegated || queued) && (!cwd || project(info.cwd || item.cwd) === cwd)) {
        if (!collect) return id;
        collect.push(id);
      }
    } finally { record[Symbol.dispose]?.(); }
  }
}

async function listSessions(ctx) {
  const controller = getService(ctx, 'sessionController');
  if (typeof controller?.list !== 'function') {
    return { ok: false, status: 503, error: 'sessionController.list is unavailable' };
  }
  const result = await controller.list({}, AbortSignal.timeout(5000));
  const items = Array.isArray(result?.items) ? result.items : [];
  const workspaceRegistry = getService(ctx, 'workspaceRegistry');
  if (!workspaceRegistry || !Array.isArray(workspaceRegistry.archivedSessionIds) || typeof workspaceRegistry.list !== 'function') {
    return { ok: false, status: 503, error: 'workspaceRegistry archive and workspace membership data are unavailable' };
  }
  const archivedSessionIds = new Set(Array.isArray(workspaceRegistry?.archivedSessionIds) ? workspaceRegistry.archivedSessionIds : []);
  const workspaceSessionIds = new Set(workspaceRegistry.list().flatMap((workspace) => Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []));
  const sessionQuery = getService(ctx, 'sessionQuery');
  if (typeof sessionQuery?.observeSession !== 'function') {
    return { ok: false, status: 503, error: 'sessionQuery.observeSession is unavailable for sidebar session classification' };
  }
  const visibleItems = await Promise.all(items.map(async (item) => {
    if (workspaceSessionIds.has(item?.sessionId)) return item;
    try {
      const observation = await sessionQuery.observeSession(item.sessionId);
      return observation?.header?.origin === 'subagent' || observation?.header?.parentSession
        ? null
        : item;
    } catch {
      return null;
    }
  }));
  return {
    ok: true,
    sessions: visibleItems.filter((item) => {
      return item && (workspaceSessionIds.has(item?.sessionId) || item?.sessionId) && item?.archived !== true && !archivedSessionIds.has(item?.sessionId);
    }).map((item) => ({
      sessionId: String(item?.sessionId || ''),
      title: String(item?.projections?.values?.title || ''),
        cwd: String(item?.cwd || ''),
      running: item?.running === true,
        updatedAt: item?.updatedAt ?? null,
    })).filter((item) => item.sessionId),
    observedAt: new Date().toISOString(),
  };
}

export async function readSession(ctx, sessionId, limit = 20, beforeSeq) {
  if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0)) {
    return { ok: false, status: 400, error: 'Invalid beforeSeq' };
  }
  const query = getService(ctx, 'sessionQuery');
  if (typeof query?.readSession !== 'function') {
    return { ok: false, status: 503, error: 'sessionQuery.readSession is unavailable' };
  }
  const data = await query.readSession(sessionId, AbortSignal.timeout(5000));
  const all = Array.isArray(data?.events) ? data.events : [];
  const end = beforeSeq === undefined ? all.length : all.findLastIndex(e => e.seq < beforeSeq) + 1;
  const start = Math.max(0, end - Math.max(1, Math.min(100, Math.trunc(limit) || 20)));
  const events = all.slice(start, end);
  return { ok: true, sessionId, events, hasMore: start > 0, nextBeforeSeq: start ? events[0].seq : null };
}

function eventSequence(events) {
  return (Array.isArray(events) ? events : []).reduce((max, event) => {
    const seq = Number(event?.seq);
    return Number.isFinite(seq) ? Math.max(max, seq) : max;
  }, 0);
}

export async function sendTask(ctx, { sessionId, task, timeoutSec, pollMs = 500, readOnlyRoot, ...options } = {}, watcher, signal) {
  const target = String(sessionId || '').trim();
  let text = String(task || '').trim();
  if (!target) return { ok: false, status: 400, error: 'sessionId is required' };
  if (!text) return { ok: false, status: 400, error: 'task is required' };
  const controller = getService(ctx, 'sessionController');
  if (typeof controller?.prompt !== 'function') {
    return { ok: false, status: 503, error: 'sessionController.prompt is unavailable' };
  }
  const query = getService(ctx, 'sessionQuery');
  if (typeof query?.readSession !== 'function') {
    return { ok: false, status: 503, error: 'sessionQuery.readSession is unavailable' };
  }

  let root;
  if (readOnlyRoot !== undefined) {
    try {
      if (!watcher?.canScope) throw new Error('Scoped tools unavailable');
      root = project(readOnlyRoot);
      const item = (await controller.list({}, AbortSignal.timeout(5000))).items.find(s => s.sessionId === target);
      if (!item || item.running || project(item.cwd) !== root) throw new Error('Expected idle session in readOnlyRoot');
    } catch (error) { return { ok: false, status: 400, error: error.message }; }
  }
  let before;
  try { before = await query.readSession(target, AbortSignal.timeout(5000)); }
  catch (error) { return { ok: false, status: 404, error: `Unable to read target session: ${error?.message || error}` }; }
  const baselineSeq = eventSequence(before?.events);
  const requestId = `dsh-agent-${options.codexClient === true ? 'codex-' : ''}${randomUUID()}`;
  if (watcher?.busyScope(target, root)) return { ok: false, status: 409, error: 'Scoped task requires exclusive session' };
  let expected, reservation;
  try {
    if (watcher) {
      const cwd = root || (await controller.list({}, AbortSignal.timeout(5000))).items.find(s => (s.sessionId || s.id) === target)?.cwd;
      reservation = scope(cwd, {...options,readOnlyRoot});
      text = brief(reservation,text);
    }
    const config = await validateChoice(getService(ctx, 'llm'), options);
    const agent = await sessionAgent(controller, target);
    if (watcher?.pendingTask(target)) throw Error('已有任务正在执行，请等待原请求完成');
    if (reservation) watcher.check(reservation);
    expected = configure(agent, config);
  } catch (error) { return { ok: false, status: 400, error: error.message, sessionId: target }; }
  const watch = { sessionId: target, requestId, baselineSeq, expected, ...reservation, ...(root && { readOnlyRoot: root }) };
  watcher?.add(watch);
  try {
    await controller.prompt({
      sessionId: target,
      requestId,
      mode: 'queue',
      content: [{ type: 'text', text: root ? '仅允许读取项目内普通文件。若使用 run_code，每次必须严格按此格式，仅替换路径，保留 JSON 双引号：inspect(await tools.read({"file_path":"file.txt"}))。禁止其他代码。\n' + text : text }],
    }, AbortSignal.timeout(20_000));
  } catch (error) {
    if (error.name !== 'TimeoutError' && error.name !== 'AbortError') watcher?.rejected(watch);
    return { ok: false, status: 409, error: error?.message || String(error), sessionId: target, requestId };
  }
  watcher?.acceptedMain?.(watch);

  if (watcher) {
    void watcher.refresh(target);
    if (options.background) return {ok:true,status:'accepted',sessionId:target,requestId};
    return watcher.wait({ ...watch, timeoutSec }, signal);
  }
  const deadline = Date.now() + waitSeconds(timeoutSec) * 1000;
  do {
    const data = await query.readSession(target, AbortSignal.timeout(5000));
    const [result] = outcomes(data.events, { ...watch, legacy: true });
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, Math.max(100, Math.min(5000, pollMs))));
  } while (Date.now() < deadline);
  return { ok: true, status: 'timeout', ...watch, messages: [] };
}

export async function createTestSessionAndRun(ctx, { cwd, task, timeoutSec, title, readOnlyRoot, ...options } = {}, watcher, signal) {
  const controller = getService(ctx, 'sessionController');
  if (typeof controller?.create !== 'function') {
    return { ok: false, status: 503, error: 'sessionController.create is unavailable' };
  }
  const targetCwd = String(cwd || '').trim();
  if (!targetCwd) return { ok: false, status: 400, error: 'cwd is required for isolated session creation' };
  if (title !== undefined && (typeof title !== 'string' || !title.trim())) {
    return { ok: false, status: 400, error: 'Non-empty title required' };
  }
  if (readOnlyRoot !== undefined) {
    try {
      if (!watcher?.canScope || project(readOnlyRoot) !== project(targetCwd)) throw new Error('Scoped tools unavailable or cwd mismatch');
    } catch (error) { return { ok: false, status: 400, error: error.message }; }
  }
  try { await validateChoice(getService(ctx, 'llm'), options); }
  catch (error) { return { ok: false, status: 400, error: error.message }; }
  if (typeof controller.rename !== 'function') return { ok: false, status: 503, error: 'sessionController.rename is unavailable' };
  let created;
  try {
    created = await controller.create({ cwd: targetCwd }, AbortSignal.timeout(20_000));
  } catch (error) {
    return { ok: false, status: 409, error: error?.message || String(error) };
  }
  const sessionId = String(created?.sessionId || '').trim();
  if (!sessionId) return { ok: false, status: 502, error: 'sessionController.create returned no sessionId' };
  let accepted;
  try {
    accepted = await controller.rename({ sessionId, title: sessionTitle(title, targetCwd) }, AbortSignal.timeout(5000));
  } catch (error) { return { ok: false, status: 409, sessionId, error: error.message }; }
  const result = await sendTask(ctx, { ...options, sessionId, task, timeoutSec, readOnlyRoot }, watcher, signal);
  return { sessionId, ...result, ...(accepted && { title: accepted.title }) };
}

function parseRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error('request body too large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('invalid JSON body')); }
    });
    request.on('error', reject);
  });
}

export async function startAgentBridge(ctx, config = {}) {
  if (config.approved !== true) {
    throw new Error('DSH Agent Plugin host installation requires explicit approval');
  }
  const token = randomBytes(32).toString('hex');
  const host = '127.0.0.1';
  const requestedPort = Number.isInteger(Number(config.port)) ? Number(config.port) : 47839;
  const discoveryFile = config.discoveryFile || join(homedir(), '.dsh', 'dsh-agent-plugin.json');
  const watcher = monitor(ctx, discoveryFile + '.events.json', async id => {
    const query = getService(ctx, 'sessionQuery');
    const data = await query.readSession(id, AbortSignal.timeout(5000));
    if (!Array.isArray(data?.events)) throw new Error('Session events unavailable');
    return data.events;
  });
  watcher.enableInteractions();
  registerDashboard(ctx, watcher, discoveryFile + '.history.json');
  // All stdio clients share this bridge. Reserve the canonical directory before the first await.
  const creating = new Set();
  async function createMain(body, signal) {
    if (typeof body.task !== 'string' || !body.task.trim()) return { ok:false, status:400, error:'项目主会话需要首份任务' };
    const cwd = project(body.cwd);
    if (creating.has(cwd)) return { ok:false, status:'rejected', error:'项目主会话正在创建，请稍后核对 dsh_list_sessions，勿重复派发' };
    creating.add(cwd);
    try {
      const sessionId = await projectMain(ctx, watcher, { cwd });
      if (sessionId && body.newMainRequested !== true) return { ok:false, status:'rejected', sessionId,
        error:'已有项目主会话，未派发。用 dsh_list_agents 核实后复用，忙时等待或使用空闲子代理' };
      try { watcher.check(scope(cwd,body)); }
      catch (error) { return {ok:false,status:'rejected',error:error.message}; }
      return await createTestSessionAndRun(ctx, { ...body, cwd }, watcher, signal);
    } finally { creating.delete(cwd); }
  }
  const server = createServer(async (request, response) => {
    const client = new AbortController();
    response.once('close', () => client.abort());
    const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, '') || '';
    if (!equalToken(token, supplied)) return sendJson(response, 401, { ok: false, error: 'unauthorized' });
    if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'POST required' });
    let body;
    try { body = await parseRequestBody(request); }
    catch (error) { return sendJson(response, 400, { ok: false, error: error.message }); }
    try {
      const schedulerId = request.headers['x-dsh-scheduler'] ? decodeURIComponent(request.headers['x-dsh-scheduler']) : undefined;
      if (request.url === '/events/status') body.schedulerId = schedulerId;
      if (request.url.startsWith('/events/') || request.url.startsWith('/watches/')) {
        return sendJson(response, 200, await watcher.handle(request.url, body, client.signal));
      }
      if (request.url === '/models/list') return sendJson(response, 200, {...await catalog(getService(ctx, 'llm')),instructions});
      if (request.url === '/sessions/config' || request.url === '/sessions/config/set') {
        if (request.url === '/sessions/config') {
          return sendJson(response, 200, await readSessionConfigOrChildHistory(ctx, body.sessionId));
        }
        const config = await validateChoice(getService(ctx, 'llm'), body);
        const agent = await sessionAgent(getService(ctx, 'sessionController'), body.sessionId);
        if (watcher.pendingTask(body.sessionId)) throw Error('已有任务正在执行');
        const selected = configure(agent, config);
        return sendJson(response, 200, { ok: true, sessionId: agent.id, selected,
          lastRequest: actual(agent.session.requestHeader()?.config) });
      }
      if (request.url === '/resume') {
        const cwd = project(body.root), ids = [];
        await projectMain(ctx,watcher,{cwd,collect:ids});
        const agents = [], issues = [];
        for (const id of ids) {
          try { agents.push(...(await listAgents(ctx,watcher,id)).agents); }
          catch (error) { issues.push({sessionId:id,error:error.message}); }
        }
        const members = new Set([...ids,...agents.map(a=>a.sessionId)]);
        const belongs = item => item.projectRoot ? item.projectRoot === cwd : members.has(item.sessionId);
        const pending = () => watcher.snapshot().watches.filter(w=>w.requestId && belongs(w));
        await Promise.all(pending().map(w=>watcher.refresh(w.sessionId)));
        const watches = pending();
        const requests = new Set(watches.map(w=>w.requestId));
        const snapshot = watcher.snapshot();
        const events = snapshot.events.filter(e=>belongs(e) || e.requestIds?.some(r=>requests.has(r)))
          .map(e=>{const {sessionId,requestId,eventId,status,verified,requestIds,backupDir,supervision}=e;
            return {sessionId,requestId,eventId,status,verified,requestIds,backupDir,
            ...(schedulerId && {historical:watcher.historicalEvent(e,schedulerId)}),
            ...(supervision !== undefined && {supervision})};});
        for (const w of watches) {
          const error = snapshot.errors[w.sessionId];
          if (error) issues.push({sessionId:w.sessionId,error});
        }
        const delegation = watcher.delegation(cwd);
        const team = watcher.takeover(cwd, ids, agents, watches);
        return sendJson(response,200,{ok:true,instructions,root:cwd,partial:issues.length>0,issues,mainIds:ids,agents,
          watches:watches.map(w=>activity(w,agents,events)),events,usage:sumUsage(agents.map(a=>a.usage)),delegation,team});
      }
      if (request.url === '/health') {
        await Promise.all(Object.keys(watcher.snapshot().errors).map(id=>watcher.refresh(id)));
        const {watches,events,errors} = watcher.snapshot();
        const checks = {bridge:true,monitor:!Object.keys(errors).length,scopedReads:watcher.canScope};
        try { checks.sessions = Array.isArray((await getService(ctx,'sessionController').list({},AbortSignal.timeout(5000))).items); } catch { checks.sessions=false; }
        try { checks.models = (await catalog(getService(ctx,'llm'))).models.length>0; } catch { checks.models=false; }
        return sendJson(response,200,{ok:Object.values(checks).every(Boolean),checks,version:'0.4.0',
          pending:watches.filter(w=>w.requestId).length,waiting:events.filter(e=>e.status.startsWith('waiting_')).length,
          unacknowledged:events.filter(e=>e.lastSeq!=null).length,readErrors:Object.keys(errors).length});
      }
      if (request.url === '/sessions/list') {
        const result = await listSessions(ctx);
        result.instructions = instructions;
        return sendJson(response, result.status || 200, result);
      }
      if (request.url === '/sessions/read') {
        if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
          return sendJson(response, 400, { ok: false, error: 'sessionId is required' });
        }
        const limit = Math.max(1, Math.min(100, Number(body.limit) || 20));
        const result = await readSession(ctx, body.sessionId.trim(), limit, body.beforeSeq);
        return sendJson(response, result.status || 200, result);
      }
      if (request.url === '/agents/list') {
        return sendJson(response,200,await listAgents(ctx,watcher,body.parentId));
      }
      if (request.url === '/agents/stop') {
        return sendJson(response,200,{ok:true,...await stopAgent(ctx,watcher,body)});
      }
      if (request.url === '/tasks/send' && !body.parentId) body.parentId=watcher.directParent(body.sessionId);
      if (request.url === '/agents/create' || (request.url === '/tasks/send' && body.parentId)) {
        try {
          const result=await dispatchChild(ctx,watcher,body,client.signal,request.url === '/agents/create');
          return sendJson(response,200,result);
        } catch (e) { return sendJson(response,200,{ok:false,status:'rejected',error:e.message}); }
      }
      if (request.url === '/tasks/send') {
        if (body.codexClient && (!body.sessionId || !await projectMain(ctx, watcher, { sessionId:body.sessionId }))) {
          return sendJson(response, 200, { ok:false, status:'rejected', error:'只能复用未归档、未被手动接管的 Codex 项目主会话。子代理请提供 parentId' });
        }
        const result = await sendTask(ctx, body, watcher, client.signal);
        return sendJson(response, result.status === 400 || result.status === 404 ? result.status : 200, result);
      }
      if (request.url === '/sessions/create-test') {
        const result = body.codexClient ? await createMain(body, client.signal) : await createTestSessionAndRun(ctx, body, watcher, client.signal);
        return sendJson(response, result.status === 400 ? 400 : 200, result);
      }
      return sendJson(response, 404, { ok: false, error: 'not found' });
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: error?.message || String(error) });
    }
  });

  const port = await new Promise((resolve, reject) => {
    const tryPort = (candidate) => {
      server.once('error', (error) => {
        if (error.code === 'EADDRINUSE' && config.portFallback !== false && candidate < requestedPort + 20) {
          tryPort(candidate + 1);
        } else reject(error);
      });
      server.listen(candidate, host, () => {
        server.removeAllListeners('error');
        resolve(server.address().port);
      });
    };
    tryPort(requestedPort);
  });

  const services = {
    host,
    port,
    token,
    discoveryFile,
    async close() {
      watcher.close();
      removeDiscoveryIfOwned(services.discoveryFile, process.pid, token);
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
  writeDiscoveryAtomic(services.discoveryFile, { version: 2, capabilities: {
    scopedReads: watcher.canScope, titles: true, historyCursor: true, modelSelection: true, directAgents:true, projectMain:true, coordination:true,
  }, host, port, token, pid: process.pid, startedAt: new Date().toISOString() });
  return services;
}

export function apply(ctx, config = {}) {
  if (config.approved !== true) {
    throw new Error('DSH Agent Plugin host installation requires explicit approval');
  }
  let active;
  const ready = startAgentBridge(ctx, config).then((bridge) => { active = bridge; return bridge; });
  ctx.effect?.(() => () => { if (active) void active.close().catch((error) => ctx.logger?.warn?.(`[dsh-agent-plugin] shutdown failed: ${error.message}`)); }, 'dsh-agent-plugin:lifecycle');
  return { ready };
}

export async function readSessionConfigOrChildHistory(ctx, sessionId) {
  let agent;
  try { agent = await sessionAgent(getService(ctx, 'sessionController'), sessionId); }
  catch (error) {
    let record;
    try {
      const query = ctx.get('sessionQuery');
      if (typeof query?.observeSession !== 'function') throw error;
      try {
        record = await query.observeSession(sessionId, { projectionMode:'all', signal:AbortSignal.timeout(5000) });
      } catch { throw error; }
      const parentId = record?.header?.parentSession;
      if (!parentId) throw error;
      const events = (Array.isArray(record.events) ? record.events : []).slice(record.inheritedEventCount ?? 0);
      const last = events.findLast(event => event?.type === 'request/header');
      return { ok:true, sessionId, parentId, selected:null,
        lastRequest:actual(last?.data?.header?.config) ?? null, source:'child-history' };
    } finally { record?.[Symbol.dispose]?.(); }
  }
  return { ok:true, sessionId:agent.id, selected:actual(agent.model.current()),
    lastRequest:actual(agent.session.requestHeader()?.config) };
}
