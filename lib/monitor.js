import { checkConflict } from './coordination.js';
import { interactions, matchesInput } from './interactions.js';
import { waitSeconds } from './timeout.js';
import { readFileSync, statSync } from 'node:fs';
import { project, target } from './trial/state.mjs';
import { actual, matches, matchesStream } from './models.js';
import { supervise, review } from './supervision.js';
import { remember, takeover as takeoverTeam } from './team.js';
import { writeDiscoveryAtomic } from './discovery.js';

import { finishMetric, applyQuality, summarize } from './metrics.js';

import { outcomes } from './outcomes.js';
export { outcomes };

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
  // Count overlapping waits for the same request only once.
  const waiting = new WeakMap();
  function waited(w, now) {
    const active = waiting.get(w);
    return (w.waitMs || 0) + (active ? Math.max(0, now - active.start) : 0);
  }
  const errors = new Map();
  const busy = new Set();
  const liveInputs = new WeakMap();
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
      let events = await read(id);
      if (closed) return;
      errors.delete(id);
      // Recheck a terminal snapshot once before reporting missing evidence.
      if (snapshot.some(w => w.expected && !w.streamEvidence &&
          outcomes(events, w).some(e => e.status === 'unverified'))) {
        try {
          const again = await read(id);
          if (again.length >= events.length) events = again;
        } catch (error) { recordError(id, error); }
        if (closed) return;
      }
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
          const proof = w.streamEvidence;
          if (e.status === 'unverified' && proof && matches(proof.config, w.expected) &&
              proof.inputSeq > w.baselineSeq && proof.inputSeq < e.lastSeq &&
              events.some(item => item.seq === proof.inputSeq && matchesInput(item, w)) &&
              !events.some(item => item.seq > proof.inputSeq && item.seq < e.lastSeq &&
                (item.type === 'turn/start' || item.type === 'turn/end' || item.type === 'request/header'))) {
            Object.assign(e, { ok:true, status:'completed', verified:true, actual:proof.config, evidence:'llm/stream' });
            delete e.error;
          }
          const previous = pending.get(e.eventId);
          const requestIds = [...new Set([...(previous?.requestIds || []), ...(e.requestId ? [e.requestId] : [])])];
          pending.set(e.eventId, { ...(previous?.requestId ? previous : e), requestIds });
          if (codexRequest(w)) {
            const record = endedRecord(w, e);
            const now = Date.now();
            // Client waits overlap execution. Bound execution by the host's own
            // matching input and terminal timestamps, even on delayed recovery.
            const end = events.findLast(item => item.seq === e.lastSeq)?.time;
            const input = events.find(item => item.seq > w.baselineSeq && item.seq < e.lastSeq && matchesInput(item, w))?.time;
            const finishedAt = Number.isFinite(end) && end >= w.startedAt && end <= now ? end : now;
            record.metric = finishMetric({ ...w, waitMs:waited(w, now) }, e, finishedAt);
            record.metric.executionMs = Number.isFinite(input) && input <= finishedAt
              ? finishedAt - Math.max(input, w.startedAt || 0) : record.metric.elapsedMs;
            record.metric.dispatchMs = Number.isFinite(input) && Number.isFinite(w.startedAt)
              ? Math.max(0, input - w.startedAt) : null;
            record.metric.verified = e.verified === true;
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
      if (['turn/start', 'user/message', 'turn/end'].includes(event?.type)) {
        for (const w of state.watches) {
          if (!w.expected || !w.requestId || w.sessionId !== session.id || !(event.seq > w.baselineSeq)) continue;
          if (matchesInput(event, w)) liveInputs.set(w, event.seq);
          else if (event.type !== 'user/message' || event.data?.source?.rpcId) liveInputs.delete(w);
        }
      }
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
  function get({ sessionId, requestId, requestIds }) {
    const observed = [...inputs.events(), ...state.events];
    for (const w of state.watches) {
      const event = supervisionEvent(w);
      if (event) observed.push(event);
    }
    return observed.filter(e => (!sessionId || e.sessionId === sessionId) && (!requestId || e.requestIds.includes(requestId)) &&
      (!requestIds || e.requestIds.some(id => requestIds.includes(id))));
  }
  function matchingErrors({ sessionId, requestId, requestIds }) {
    return Object.fromEntries([...errors].filter(([id]) =>
      (!sessionId || sessionId === id) && ((!requestId && !requestIds) || state.watches.some(w =>
        w.sessionId === id && (requestIds ? requestIds.includes(w.requestId) : w.requestId === requestId)))));
  }
  function wait(args, signal) {
    const tracked = state.watches.filter(w => w.requestId &&
      (!args.sessionId || w.sessionId === args.sessionId) &&
      (args.requestIds ? args.requestIds.includes(w.requestId) : args.requestId === w.requestId));
    for (const w of tracked) {
      if (!waiting.has(w)) waiting.set(w, { count:0, start:Date.now() });
      waiting.get(w).count++;
    }
    return new Promise(resolve => {
      function finish(value) {
        for (const w of tracked) {
          if (--waiting.get(w).count === 0) {
            w.waitMs = waited(w, Date.now());
            waiting.delete(w);
          }
        }
        clearTimeout(timeout);
        listeners.delete(check);
        signal?.removeEventListener('abort', cancel);
        resolve(value);
      }
      function cancel() { finish({ ok: false, status: 'disconnected' }); }
      function check() {
        const event = get(args)[0];
        if (closed || signal?.aborted) return cancel();
        if (event) finish({ ...event, requestId: args.requestId ||
          (args.requestIds && event.requestIds.find(id => args.requestIds.includes(id))) || event.requestId });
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
        // The host can omit request/header for unchanged configurations.
        // Bind the observed ordinary call to this request's live input only.
        if (w && req.purpose !== 'compaction' && liveInputs.has(w) && !w.streamEvidence) {
          w.streamEvidence = { inputSeq:liveInputs.get(w), config:actual(req) };
          try { save(state.watches); } catch (error) { recordError(w.sessionId, error); }
        }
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
      if (path === '/events/wait-any') {
        const ids = args.requestIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
            ids.some(id => typeof id !== 'string' || !id.trim())) throw Error('Expected 1–100 requestIds');
        return wait({ requestIds:[...new Set(ids)], timeoutSec:args.timeoutSec }, signal);
      }
      if (path === '/events/status') {
        const root = project(args.root);
        const active = state.watches.filter(w => w.requestId && sameRoot(w.projectRoot, root));
        const records = finished.filter(r => sameRoot(r.projectRoot, root));
        const own = new Set([...active, ...records].map(w => w.requestId));
        const events = get({}).filter(e => sameRoot(e.projectRoot, root) || e.requestIds.some(id => own.has(id)))
          .map(({eventId,requestId,status,sessionId}) => ({eventId,requestId,status,sessionId}));
        const metrics = records.map(r => r.metric).filter(Boolean);
        const summary = summarize(metrics);
        delete summary.projects;
        const delays = metrics.map(m => m.dispatchMs).filter(Number.isFinite);
        const total = delays.reduce((sum, n) => sum + n, 0);
        summary.dispatchMs = { count:delays.length, total, average:delays.length ? total / delays.length : null };
        summary.verified = metrics.filter(m => m.verified).length;
        if (args.detail !== true) {
          for (const key of ['byModel','byAgent','takeoverReasons','reworkReasons']) delete summary[key];
        }
        return { ok:true, pending:active.length, active:active.map(w => ({
          requestId:w.requestId, sessionId:w.sessionId, duty:w.duty, startedAt:w.startedAt,
          level:w.supervision?.level, steps:w.supervision?.steps, error:errors.get(w.sessionId)
        })), events, finished:records.length, metrics:summary,
          ...(args.detail === true && { records:metrics }) };
      }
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
        let records = finished;
        if (args.quality !== undefined) {
          const event = state.events.find(e => e.eventId === eventId);
          const index = records.findIndex(r => r.requestId === event?.requestId);
          if (index < 0 || !records[index].metric) throw Error('No matching result for quality feedback');
          records = records.slice();
          records[index] = structuredClone(records[index]);
          applyQuality(records[index].metric, args.quality);
        }
        save(state.watches, state.events.filter(e => e.eventId !== eventId), records);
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
