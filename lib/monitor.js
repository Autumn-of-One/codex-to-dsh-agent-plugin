import { checkConflict, sumUsage } from './coordination.js';
import { interactions, matchesInput } from './interactions.js';
import { waitSeconds } from './timeout.js';
import { readFileSync, statSync } from 'node:fs';
import { project, target } from './trial/state.mjs';
import { actual, matches, matchesStream } from './models.js';
import { supervise, review } from './supervision.js';
import { remember, takeover as takeoverTeam } from './team.js';
import { writeDiscoveryAtomic } from './discovery.js';

function visible(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '';
}

export function outcomes(events, watch) {
  const { sessionId, requestId, baselineSeq } = watch;
  const results = [];
  let matched = !requestId;
  let messages = [], usage = [];
  let used, mismatch;
  for (const event of events) {
    const { type, seq, data } = event;
    if (seq <= baselineSeq) continue;
    if (type === 'turn/start') {
      used = mismatch = undefined;
      matched = !requestId;
      messages = [];
      usage = [];
    }
    if (requestId && matchesInput(event, watch)) {
      matched = true;
      messages = [];
      usage = [];
    }
    if (!matched) continue;
    if (type === 'request/header') used = actual(data?.header?.config);
    if (watch.expected && type === 'request/header' && !matches(used, watch.expected)) mismatch = true;
    if (type === 'assistant/message') {
      if (data?.usage) usage.push(data.usage);
      const text = visible(data?.message?.content);
      if (text) messages.push({ seq, text, time: event.time ?? null });
    }
    if (type !== 'turn/end') continue;
    const kind = data?.reason?.kind;
    const verified = watch.expected && !mismatch && matches(used, watch.expected);
    const ok = kind === 'completed' && messages.length > 0 && (!watch.expected || verified);
    results.push({ sessionId, requestId, baselineSeq, lastSeq: seq, eventId: sessionId + '/' + seq,
      ...(usage.length && {usage:sumUsage(usage)}),
      ...(watch.projectRoot && {projectRoot:watch.projectRoot,writeScope:watch.writeScope,backupDir:watch.backupDir}),
      ...(watch.parentId && { parentId:watch.parentId, runId:watch.runId, notification:watch.notification }),
      ok, status: ok ? 'completed' : (kind === 'completed' && messages.length && watch.expected && !used && !mismatch ? 'unverified' : 'failed'), reason: kind, messages,
      ...(watch.expected && { expected: watch.expected, actual: used ?? null, verified }),
      error: ok ? undefined : data?.reason?.error?.message || (kind === 'completed' && watch.expected && !verified ? 'Model or reasoning effort not verified' : kind === 'completed' ? 'No visible reply' : kind || 'Unknown turn outcome') });
    if (requestId) break;
    messages = [];
  }
  return results;
}

// Desktop PTC exposes read through run_code. Parse only a JSON argument and
// rebuild a fixed SDK call. Never forward the model's program to the runtime.
function wrappedReadPath(code) {
  const match = typeof code === 'string' && /^\s*inspect\(\s*await\s+tools\.read\((.*)\)\s*\)\s*;?\s*$/s.exec(code);
  if (!match) throw new Error('Use inspect(await tools.read({"file_path":"file.txt"})) only');
  const args = JSON.parse(match[1]);
  if (!args || Object.keys(args).length !== 1 || typeof args.file_path !== 'string') {
    throw new Error('Expected only file_path');
  }
  return args.file_path;
}

export function monitor(ctx, file, read) {
  let state = { watches: [], events: [] };
  try { state = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const codexRequest = watch => typeof watch?.requestId === 'string' && watch.requestId.startsWith('dsh-agent-codex-');
  const sameRoot = (a, b) => typeof a === 'string' && typeof b === 'string' &&
    (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const recent = new Map();
  for (const record of Array.isArray(state.delegation) ? state.delegation : []) {
    if (codexRequest(record) && typeof record.projectRoot === 'string') {
      recent.delete(record.requestId);
      recent.set(record.requestId, record);
    }
  }
  let finished = [...recent.values()].slice(-100);
  const direct = new Map(state.direct || []);
  let teams = Array.isArray(state.teams) ? state.teams : [];
  const settling = new Set();
  const listeners = new Set();
  const errors = new Map();
  const busy = new Set();
  const dirty = new Set();
  let closed = false;
  function save(watches, events = state.events, records = finished) {
    if (closed) throw new Error('Monitor closed');
    writeDiscoveryAtomic(file, { watches, events, direct:[...direct], delegation:records, teams });
    state = { watches, events };
    finished = records;
    for (const notify of listeners) notify();
  }
  function hasSupervisionContext(w) {
    return typeof w?.projectRoot === 'string' && w.projectRoot.trim() !== '' &&
      typeof w.startedAt === 'number' && Number.isFinite(w.startedAt) && w.startedAt >= 0;
  }
  function recordError(id, error) {
    errors.set(typeof id === 'string' && id ? id : 'supervision', error?.message || String(error));
  }
  function rememberTeam(w, status) {
    if (!codexRequest(w) || !hasSupervisionContext(w)) return;
    try { remember(teams, w, status); }
    catch (error) { recordError(w.sessionId, error); }
  }
  function markOverlap(w) {
    if (!codexRequest(w)) return;
    w.delegationParallel = state.watches.some(item => item !== w && codexRequest(item) &&
      item.requestId !== w.requestId && sameRoot(item.projectRoot, w.projectRoot));
  }
  function endedRecord(w, result) {
    return { projectRoot:w.projectRoot, requestId:w.requestId, sessionId:w.sessionId,
      ...(w.parentId && {parentId:w.parentId}), status:result.status,
      parallel:w.delegationParallel === true, writeScope:Array.isArray(w.writeScope) ? [...w.writeScope] : [] };
  }
  async function refresh(id) {
    if (closed || !state.watches.some(w => w.sessionId === id)) return;
    if (busy.has(id)) { dirty.add(id); return; }
    busy.add(id);
    const snapshot = state.watches.filter(w => w.sessionId === id);
    try {
      const events = await read(id);
      if (closed) return;
      errors.delete(id);
      let watches = state.watches;
      let records = finished;
      const pending = new Map(state.events.map(e => [e.eventId, e]));
      for (const w of snapshot) {
        if (!watches.includes(w) || settling.has(w)) continue;
        const found = outcomes(events, w);
        if (!found.length) continue;
        watches = watches.filter(item => item !== w);
        if (!w.requestId) watches.push({ ...w, baselineSeq: found.at(-1).lastSeq });
        for (const e of found) {
          const previous = pending.get(e.eventId);
          const requestIds = [...new Set([...(previous?.requestIds || []), ...(e.requestId ? [e.requestId] : [])])];
          pending.set(e.eventId, { ...(previous?.requestId ? previous : e), requestIds });
          if (codexRequest(w)) {
            const record = endedRecord(w, e);
            records = [...records.filter(r => r.requestId !== record.requestId), record].slice(-100);
            rememberTeam(w, e.status);
          }
        }
      }
      if (watches !== state.watches || records !== finished) save(watches, [...pending.values()], records);
    } catch (error) { errors.set(id, error.message); }
    finally {
      busy.delete(id);
      if (dirty.delete(id)) void refresh(id);
    }
  }
  const recover = () => {
    for (const id of new Set(state.watches.map(w => w.sessionId))) void refresh(id);
  };
  const off = ctx.on?.('session/event', (session, event) => {
    if (closed) return;
    try {
      if (event?.type === 'turn/end') {
        setImmediate(() => void refresh(session.id));
        return;
      }
      const now = Date.now();
      const pending = inputs.events();
      let signaled = false;
      for (const w of state.watches) {
        if (!codexRequest(w) || !w.requestId || !hasSupervisionContext(w) || w.sessionId !== session.id || !(event.seq > w.baselineSeq)) continue;
        try {
          const previous = w.supervision?.signal ?? 0;
          supervise(w, event, now, waitingFor(w, pending));
          if ((w.supervision?.signal ?? 0) > previous) signaled = true;
        } catch (error) { recordError(w.sessionId, error); }
      }
      if (signaled) save(state.watches);
    } catch (error) { recordError(session?.id, error); }
  }, { global: true });
  // A scoped request stays protected across disconnects and wait timeouts.
  const delegationTools = new Set(['send_message','subagent','fork_agent','wait_agent','stop_agent',
    'interrupt_agent','subagent_fork','session_send_message','workflow','ralph','schedule_create','schedule_edit',
    'team_task_create','team_task_update']);
  let offTools, offStream;
  function restrictTools(exec, next) {
    const session = exec.agent?.session;
    const watch = state.watches.find(w => w.requestId && w.sessionId === session?.id);
    if (watch && ['pwsh', 'powershell', 'powershell.exe', 'pwsh.exe'].includes(exec.name?.toLowerCase())) {
      throw Error('DSH 任务禁止使用 PowerShell。请使用授权范围内的原生工具，无法完成时报告 Codex。');
    }
    if (watch && (watch.parentId || codexRequest(watch)) && delegationTools.has(exec.name?.toLowerCase())) {
      throw Error('独立任务由 Codex 调度，仅通过最终答复返回结果');
    }
    if (!watch?.readOnlyRoot) return next();
    const args = exec.arguments;
    const wrapped = exec.name === 'run_code';
    if ((!wrapped && exec.name !== 'read') || args?.sandbox_permissions || project(session.header?.cwd) !== watch.readOnlyRoot) {
      throw new Error('Scoped task permits only project file reads');
    }
    const { path } = target(watch.readOnlyRoot, wrapped ? wrappedReadPath(args.code) : args.file_path);
    if (!statSync(path).isFile()) {
      throw new Error('Expected an ordinary project file');
    }
    // Pass the validated absolute path to the host, independent of its process cwd.
    exec.arguments = wrapped
      ? { code: 'inspect(await tools.read(' + JSON.stringify({ file_path: path }) + '))', description: 'Read project file' }
      : { ...args, file_path: path };
    return next();
  }
  recover();
  // Host services can become available after plugin initialization.
  const retryStartup = setTimeout(() => {
    for (const id of errors.keys()) void refresh(id);
  },5000);
  retryStartup.unref?.();
  const inputs = interactions(ctx, read, () => state.watches, () => {
    for (const notify of listeners) notify();
  });
  function waitingFor(w, pending) {
    return pending.some(e => e.sessionId === w.sessionId && Array.isArray(e.requestIds) && e.requestIds.includes(w.requestId));
  }
  function supervisionEvent(w) {
    const s = w.supervision;
    if (!codexRequest(w) || !w.requestId || !s || !Number.isInteger(s.signal) || s._pausedAt != null || s.signal <= (s.reviewedSignal ?? 0)) return null;
    return { ok: true, eventId: `${w.sessionId}/supervision/${w.requestId}/${s.signal}`, requestId: w.requestId,
      requestIds: [w.requestId], sessionId: w.sessionId, status: 'supervision', supervision: s };
  }
  const supervisionTimer = setInterval(() => {
    if (closed) return;
    try {
      const pending = inputs.events();
      const now = Date.now();
      let active = false;
      for (const w of state.watches) {
        if (!codexRequest(w) || !w.requestId || !hasSupervisionContext(w)) continue;
        active = true;
        try { supervise(w, null, now, waitingFor(w, pending)); }
        catch (error) { recordError(w.sessionId, error); }
      }
      if (active) save(state.watches);
    } catch (error) { recordError('supervision', error); }
  }, 30000);
  supervisionTimer.unref?.();
  function get({ sessionId, requestId }) {
    const observed = [...inputs.events(), ...state.events];
    for (const w of state.watches) {
      const event = supervisionEvent(w);
      if (event) observed.push(event);
    }
    return observed.filter(e => (!sessionId || e.sessionId === sessionId) && (!requestId || e.requestIds.includes(requestId)));
  }
  function matchingErrors({ sessionId, requestId }) {
    return Object.fromEntries([...errors].filter(([id]) =>
      (!sessionId || sessionId === id) && (!requestId || state.watches.some(w =>
        w.sessionId === id && w.requestId === requestId))));
  }
  function wait(args, signal) {
    return new Promise(resolve => {
      function finish(value) {
        clearTimeout(timeout);
        listeners.delete(check);
        signal?.removeEventListener('abort', cancel);
        resolve(value);
      }
      function cancel() { finish({ ok: false, status: 'disconnected' }); }
      function check() {
        const event = get(args)[0];
        if (closed || signal?.aborted) return cancel();
        if (event) finish({ ...event, requestId: args.requestId || event.requestId });
      }
      const timeout = setTimeout(() => finish({ ok: true, status: 'timeout', sessionId: args.sessionId,
        requestId: args.requestId, errors: matchingErrors(args) }), waitSeconds(args.timeoutSec) * 1000);
      listeners.add(check);
      signal?.addEventListener('abort', cancel, { once: true });
      check();
    });
  }
  return {
    enableInteractions() {
      offStream = ctx.on?.('llm/stream', (req, next) => {
        const w = state.watches.find(w => w.expected && w.sessionId === req.sessionId);
        if (w && !matchesStream(req, w.expected)) throw Error('模型或思考等级不匹配，停止调用');
        return next();
      }, { global: true, prepend: true });
      offTools = ctx.on?.('tools/execute', restrictTools, { global: true, prepend: true });
      inputs.enable();
    },
    get canScope() { return typeof offTools === 'function'; },
    directParent: id => direct.get(id),
    snapshot: () => ({watches:state.watches,events:get({}),errors:Object.fromEntries(errors)}),
    delegation(cwd) {
      const root = project(cwd);
      const records = finished.filter(r => sameRoot(r.projectRoot, root));
      const ended = new Set(records.map(r => r.requestId));
      const pending = new Set(state.watches.filter(w => codexRequest(w) && !ended.has(w.requestId) &&
        sameRoot(w.projectRoot, root)).map(w => w.requestId)).size;
      return { pending, finished:records.length, children:records.filter(r => r.parentId).length,
        parallel:records.filter(r => r.parallel === true).length,
        records:records.map(r => ({ requestId:r.requestId, sessionId:r.sessionId, ...(r.parentId && {parentId:r.parentId}),
          status:r.status, parallel:r.parallel === true, writeScope:Array.isArray(r.writeScope) ? [...r.writeScope] : [] })) };
    },
    pending: id => state.watches.find(w => w.sessionId === id && w.requestId),
    beginChild(w) {
      if (state.watches.some(item=>item.sessionId===w.sessionId && item.requestId)) throw Error('子代理已有待完成请求');
      checkConflict(state.watches,w);
      markOverlap(w);
      save([...state.watches,w]);
      settling.add(w);
    },
    acceptedChild(w) {
      if (w.initialChild) direct.set(w.sessionId,w.parentId);
      if (codexRequest(w)) rememberTeam(w, 'accepted');
      save(state.watches);
    },
    acceptedMain(w) {
      if (codexRequest(w)) rememberTeam(w, 'accepted');
      save(state.watches);
    },
    settledChild(w) {
      settling.delete(w);
      if (!closed) void refresh(w.sessionId);
    },
    pendingTask: id => state.watches.some(w => w.sessionId === id && w.requestId),
    busyScope: (id, root) => state.watches.some(w => w.sessionId === id && (w.readOnlyRoot || (root && w.requestId))),
    rejected(watch) { settling.delete(watch); save(state.watches.filter(w => w !== watch)); },
    check(w) { checkConflict(state.watches,w); },
    add(w) { checkConflict(state.watches,w); markOverlap(w); save([...state.watches, w]); }, refresh, wait,
    takeover(root, mainIds, agents, watches) {
      const archive = takeoverTeam(teams, root, mainIds, agents, watches);
      save(state.watches);
      return archive;
    },
    async handle(path, args, signal) {
      const { sessionId, eventId, requestId } = args;
      if (path === '/events/respond') return inputs.respond(args);
      if (path === '/events/wait') return wait(args, signal);
      if (path === '/events/get') return { ok: true, events: get(args) };
      if (path === '/events/review') {
        if (typeof eventId !== 'string' || !eventId.trim()) throw Error('eventId required');
        if (!['progress','correct','continue'].includes(args.action)) throw Error('Unsupported supervision review action（未知审查动作：' + String(args.action) + '）');
        const current = state.watches.map(w => [w, supervisionEvent(w)]).find(([, e]) => e?.eventId === eventId);
        if (!current) throw Error('Supervision signal is no longer current（当前监管信号已处理或过期）');
        const [w, event] = current;
        const signal = event.supervision.signal;
        review(w, args.action, Date.now());
        w.supervision.reviewedSignal = signal;
        save(state.watches);
        return { ok: true, requestId: w.requestId, supervision: w.supervision };
      } else if (path === '/events/ack') {
        if (inputs.events().some(e => e.eventId === eventId)) throw new Error('Use dsh_respond instead');
        if (!eventId) throw new Error('eventId required');
        save(state.watches, state.events.filter(e => e.eventId !== eventId));
      } else if (path === '/watches/add') {
        if (!sessionId) throw new Error('sessionId required');
        const events = await read(sessionId);
        const baselineSeq = events.findLast(e => e.type === 'turn/end')?.seq ?? -1;
        if (!state.watches.some(w => w.sessionId === sessionId && !w.requestId)) {
          save([...state.watches, { sessionId, baselineSeq }]);
          void refresh(sessionId);
        }
      } else if (path === '/watches/remove') {
        if (state.watches.some(w => w.sessionId === sessionId && w.requestId === requestId && (w.readOnlyRoot || w.parentId || w.writeScope))) {
          throw new Error('Cannot remove a scoped watch before the turn ends');
        }
        if (!sessionId) throw new Error('sessionId required');
        save(state.watches.filter(w => w.sessionId !== sessionId || w.requestId !== requestId));
        inputs.releaseUnwatched();
      } else if (path !== '/watches/list') throw new Error('Unknown monitor operation');
      return { ok: true, watches: state.watches, errors: Object.fromEntries(errors) };
    },
    close() {
      closed = true;
      clearTimeout(retryStartup);
      clearInterval(supervisionTimer);
      inputs.close();
      if (typeof off === 'function') off();
      if (typeof offTools === 'function') offTools();
      if (typeof offStream === 'function') offStream();
      for (const notify of listeners) notify();
    },
  };
}
