import { DatabaseSync } from 'node:sqlite';
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { actual } from './models.js';

export function occupancy(pressure) {
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens;
  const size = pressure?.contextWindow;
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size <= 0) return null;
  return Math.min(100, Math.round(used / size * 100));
}

function codexRequest(id) {
  return typeof id === 'string' && /^dsh-agent-codex-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

export function summarize(observation, isChild, directParent) {
  const values = observation.projections?.values ?? {};
  const events = observation.events.slice(observation.inheritedEventCount ?? 0);
  const start = events.findLast(e => e.type === 'turn/start');
  const end = events.findLast(e => e.type === 'turn/end' && (!start || e.seq > start.seq));
  const message = events.findLast(e => e.type === 'user/message' && (!e.data?.source?.kind || e.data.source.kind === 'user'));
  const current = message && (!start || message.seq > start.seq);
  const delegated = current && codexRequest(message.data?.source?.rpcId);
  // A fresh turn can expose turn/start before its requesting user/message arrives.
  // Keep the delegated/manual verdicts above unchanged. Only trusted direct-parent
  // links may retain their catalog-attributed children during that brief gap.
  const awaitingRequest = !isChild && !!start && !end && (!message || message.seq < start.seq);
  // A continuable agent stays in its own parent's pool across Codex turns.
  // A manual turn breaks this chain. A catalog update alone never proves ownership.
  const created = new Set();
  if (values.subagentCatalog?.length && (delegated || isChild || (awaitingRequest && typeof directParent === 'function'))) {
    let since, firstDelegation;
    for (const e of events) {
      if (e.type === 'turn/start') since = isChild ? e.time : undefined;
      if (e.type === 'turn/end') since = undefined;
      if (e.type === 'user/message' && (!e.data?.source?.kind || e.data.source.kind === 'user')) {
        if (codexRequest(e.data?.source?.rpcId)) {
          since = e.time;
          firstDelegation ??= since;
        } else { since = firstDelegation = undefined; created.clear(); }
      }
      if (e.type !== 'subagent/catalog') continue;
      // A direct launch can occur while the root has no open turn.
      const direct = firstDelegation != null && observation.header?.id &&
        directParent?.(e.data.childId) === observation.header.id && e.data.childCreatedAt >= firstDelegation;
      if (direct || (!awaitingRequest && since != null && e.data.childCreatedAt >= since)) {
        created.add(e.data.childId);
      }
    }
  }
  const header = events.findLast(e => e.type === 'request/header' && (!start || e.seq > start.seq));
  const config = actual(header?.data?.header?.config);
  return {
    delegated, messageSeq: message?.seq, manual: !!message && !delegated,
    completedRequest: current && end?.data?.reason?.kind === 'completed' ? message.data?.source?.rpcId : null,
    children: (values.subagentCatalog ?? []).filter(child => created.has(child.sessionId || child.id)),
    cwd: values.workingDirectory || observation.header?.cwd,
    model: config || actual(values.modelSelection), requested: !!config,
    percent: occupancy(values.contextPressure), start: start?.time, end: end?.time,
    reason: end?.data?.reason?.kind, title: values.title,
    stopped: end?.data?.reason?.kind === 'aborted' && end.data.reason.reason?.kind === 'user',
  };
}

// Reconstruct display history from the durable session log, never for dispatch authorization.
function monitorSummary(observation, isChild, directParent) {
  const current = summarize(observation, isChild, directParent);
  if (isChild || current.delegated) return current;
  const events = observation.events.slice(observation.inheritedEventCount ?? 0);
  const last = events.findLastIndex(e => e.type === 'user/message' &&
    (!e.data?.source?.kind || e.data.source.kind === 'user') && codexRequest(e.data?.source?.rpcId));
  if (last < 0) return current;
  const next = events.findIndex((e, i) => i > last && (e.type === 'turn/start' ||
    (e.type === 'user/message' && (!e.data?.source?.kind || e.data.source.kind === 'user'))));
  if (next < 0) return current;
  const prior = summarize({ header: observation.header, projections: observation.projections,
    events: events.slice(0, next) }, false, directParent);
  if (!prior.delegated || !prior.reason) return current;
  return { ...current, history: prior };
}

// The topic scheduler lives in a separate process. Never initialize or migrate its ledger here.
export function topics(dir, result) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^ws[a-f0-9]{16}$/.test(entry.name)) continue;
    const file = join(dir, entry.name, 'home', 'trial.sqlite');
    if (!existsSync(file)) continue;
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const query = db.prepare('SELECT value FROM ledger WHERE key=?');
      const get = key => JSON.parse(query.get(key)?.value ?? 'null');
      const state = get('project');
      if (!state) continue;
      const runs = new Map();
      const runOf = id => {
        if (!runs.has(id)) runs.set(id, get('run:' + id));
        return runs.get(id);
      };
      const latest = new Map(state.topics.map(t => [t.name, runOf(t.last)]));
      const last = runOf(state.last);
      for (const job of last?.jobs ?? []) latest.set(job.topic, last);
      for (const [title, run] of latest) {
        const job = run?.jobs.find(j => j.topic === title);
        if (!job || run.codexClient !== true) continue;
        let status = job.status;
        if (status === 'completed') status = 'sleep';
        else if (run.status.startsWith('review')) status = 'failed';
        else {
          try { if (!run.pid) throw Error(); process.kill(run.pid, 0); }
          catch { status = 'failed'; }
          if (status === 'queued') status = 'waiting';
        }
        result.rows.push({ id: entry.name + '/' + title, title, cwd: state.cwd, group: '事项 Agent', topic: true,
          status, model: actual(job.actual || run.choice), requested: !!job.actual, percent: null,
          reason: job.status === 'completed' ? 'completed' : undefined });
      }
    } catch { result.partial = true; } finally { db?.close(); }
  }
}

// Share lookups within one snapshot, including misses, without caching a stale repository layout.
async function assignProjects(rows) {
  const roots = new Map();
  async function findRoot(dir) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (roots.has(key)) return roots.get(key);
    let root = null;
    try {
      const marker = await stat(join(dir, '.git'));
      // Linked worktrees and submodules use a file instead of a directory.
      if (marker.isDirectory() || marker.isFile()) root = dir;
    } catch (error) {
      const parent = dirname(dir);
      if (error.code === 'ENOENT' && parent !== dir) root = await findRoot(parent);
    }
    roots.set(key, root);
    return root;
  }
  for (const row of rows) {
    const cwd = row.cwd || '目录未知';
    row.projectRoot = isAbsolute(cwd) ? await findRoot(resolve(cwd)) || cwd : cwd;
  }
}

export function dashboard(ctx, watcher, dir = process.env.DSH_AGENT_TRIAL_DATA || join(homedir(), '.dsh', 'dsh-agent-trial'), historyFile) {
  const history = new Map();
  let historyError = false;
  if (historyFile && existsSync(historyFile)) {
    try {
      const entries = JSON.parse(readFileSync(historyFile, 'utf8'));
      for (const [id, request] of Object.entries(entries)) {
        if (typeof request === 'string' && /^dsh-agent-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request)) history.set(id, request);
      }
    } catch { historyError = true; }
  }
  const cache = new Map();
  ctx.on?.('session/event', (session,event)=>{
    if (['turn/start','turn/end','subagent/catalog'].includes(event.type)) cache.delete(session.id);
  }, {global:true});
  const requests = new Map();
  ctx.on?.('llm/stream', (req, next) => {
    if (req.sessionId) requests.set(req.sessionId, { time: Date.now(), model: actual(req) });
    return next();
  }, { global: true });
  return async () => {
    const result = { rows: [], partial: historyError };
    const { items } = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000));
    const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds);
    const { watches } = await watcher.handle('/watches/list', {});
    const { events } = await watcher.handle('/events/get', {});
    const query = ctx.get('sessionQuery');
    const agents = ctx.get('agents');
    const seen = new Set();
    async function visit(item, parent) {
      const id = item.sessionId || item.id;
      if (!id || seen.has(id) || archived.has(id) || item.archived || item.mode === 'external') return;
      seen.add(id);
      const watch = watches.find(w => w.sessionId === id && codexRequest(w.requestId));
      let waiting = events.find(e => e.sessionId === id && e.status?.startsWith('waiting_'));
      let running = item.running || agents?.get(id)?.status === 'running';
      let info = cache.get(id);
      if (!info || running || watch || item.updatedAt == null || info.updatedAt !== item.updatedAt || info.expires < Date.now()) {
        try {
          const observation = await query.observeSession(id, { projectionMode: 'all', signal: AbortSignal.timeout(5000) });
          try { info = monitorSummary(observation, !!parent, watcher.directParent); } finally { observation[Symbol.dispose]?.(); }
          if (running || watch) cache.delete(id);
          else cache.set(id, { ...info, updatedAt: item.updatedAt, expires: Date.now() + 60000 });
        } catch { result.partial = true; return; }
      }
      const title = item.label || item.projections?.values?.title || info.title || item.name || '未命名会话';
      const pending = watch && !watch.initialChild && (info.messageSeq == null || info.messageSeq <= watch.baselineSeq);
      const supervision = watch?.supervision;
      // A verified legacy turn never grants the whole session or its children Codex status.
      const registered = !parent && !running && !waiting && history.has(id) && history.get(id) === info.completedRequest;
      const historical = !pending && !registered && !!info.history;
      if (historical) {
        info = info.history;
        waiting = undefined;
        running = false;
      }
      if (!info.delegated && !(parent && !info.manual) && !pending && !registered) return;
      const cwd = info.cwd || item.cwd || parent?.cwd || '目录未知';
      if (pending) {
        result.rows.push({ id, title, cwd, group:parent?.title, parentId:parent?.id, status: 'waiting',
          model: watch.expected, requested: false, percent: null,
          ...(supervision !== undefined && { supervision }) });
        return;
      }
      const status = waiting ? 'waiting' : running ? 'running' : info.stopped ? 'stopped'
        : info.reason && info.reason !== 'completed' ? 'failed'
        : item.mode === 'continuable' ? 'sleep' : info.reason ? 'completed' : watch ? 'waiting' : 'sleep';
      const request = requests.get(id);
      const liveModel = request && request.time >= info.start && (!info.end || request.time <= info.end) ? request.model : null;
      const rowActive = status === 'running' || status === 'waiting';
      const row = { id, title, cwd, historical, group: parent?.title, parentId: parent?.id,
        direct: !!parent && (watcher.directParent?.(id) === parent.id || !!info.delegated),
        resumable: item.mode === 'continuable',
        wake: !!parent && watch?.parentId === parent.id && watch.initialChild === false,
        model: liveModel || (info.requested ? info.model : watch?.expected || info.model), requested: !!liveModel || info.requested,
        percent: info.percent, start: info.start, end: info.end, reason: info.reason, status, waiting: waiting?.status,
        ...(rowActive && supervision !== undefined && { supervision }) };
      result.rows.push(row);
      if (!registered) for (const child of info.children) await visit(child, row);
    }
    for (const item of items) if (!item.parentSessionId && item.origin !== 'subagent' && item.origin !== 'side') await visit(item);
    for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
    for (const key of requests.keys()) if (!seen.has(key)) requests.delete(key);
    try { topics(dir, result); } catch { result.partial = true; }
    await assignProjects(result.rows);
    return result;
  };
}

export function registerDashboard(ctx, watcher, historyFile) {
  ctx.inject?.(['connection'], host => {
    const snapshot = dashboard(ctx, watcher, undefined, historyFile);
    let pending;
    host.effect(() => host.connection.fetch.register({
      path: '/api/dsh-agent-monitor', methods: ['GET'], requestBody: 'buffered',
      async fetch() {
        const headers = { 'Cache-Control': 'no-store' };
        try {
          pending ??= snapshot().finally(() => { pending = null; });
          return Response.json(await pending, { headers });
        } catch { return Response.json({ error: '暂时无法读取会话' }, { status: 503, headers }); }
      },
    }), 'dsh-agent-plugin:monitor');
  });
}
