import { createHash } from 'node:crypto';

const MINUTE = 60000;
const CACHE_LIMIT = 64;
const HISTORY_LIMIT = 100;
const RANK = { normal: 0, check: 1, warning: 2, intervene: 3, reschedule: 4 };
const TIER = [null, 'check', 'warning', 'intervene'];
const MUTATIONS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'create_file', 'write_file', 'edit_file', 'replace_in_file', 'delete_file', 'move_file', 'rename_file']);
const READERS = new Set(['read', 'read_image']);
const IDLE_KIND = ['', 'idle5', 'idle10', 'idle15'];
const ELAPSED_KIND = ['', 'elapsed15', 'elapsed30', 'elapsed60'];
const IDLE_REASON = ['', '无进展5分钟，请检查进展', '无进展10分钟，请警示并纠偏', '无进展15分钟，请介入处理'];
const ELAPSED_REASON = ['', '累计运行15分钟，请检查进度与范围', '累计运行30分钟，请警示并评估纠偏', '累计运行60分钟，请介入处理'];

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function whole(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}
function canonical(value) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return JSON.stringify(value);
  if (kind === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (kind === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}
function normalizePath(value) {
  let path = value.split(String.fromCharCode(92)).join('/');
  while (path.includes('//')) path = path.split('//').join('/');
  while (path.includes('/./')) path = path.split('/./').join('/');
  if (path.startsWith('./')) path = path.slice(2);
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path.toLowerCase();
}
function ensure(w, now) {
  if (!record(w.supervision)) w.supervision = {};
  const s = w.supervision;
  if (typeof w.startedAt !== 'number' || !Number.isFinite(w.startedAt) || w.startedAt < 0) w.startedAt = now;
  if (typeof s.lastProgressAt !== 'number' || !Number.isFinite(s.lastProgressAt)) s.lastProgressAt = w.startedAt;
  s.corrections = whole(s.corrections);
  s.signal = whole(s.signal);
  s.steps = whole(s.steps);
  if (typeof s._startClock !== 'number' || !Number.isFinite(s._startClock)) s._startClock = w.startedAt;
  if (typeof s._progressClock !== 'number' || !Number.isFinite(s._progressClock)) s._progressClock = s.lastProgressAt;
  s._pausedMs = whole(s._pausedMs);
  if (typeof s._pausedAt !== 'number' || !Number.isFinite(s._pausedAt)) s._pausedAt = null;
  s._hold = s._hold === true;
  if (typeof s._lastSeq !== 'number' || !Number.isFinite(s._lastSeq)) s._lastSeq = null;
  for (const key of ['_args', '_errors', '_reads', '_calls']) if (!record(s[key])) s[key] = {};
  if (!record(s._alerts)) s._alerts = {};
  if (typeof s._budgetTier !== 'number' || !Number.isFinite(s._budgetTier)) s._budgetTier = 0;
  for (const key of Object.keys(s._alerts)) {
    if (!key.startsWith('budget:')) continue;
    if (key.includes(':elapsed60')) s._budgetTier = Math.max(s._budgetTier, 3);
    else if (key.includes(':elapsed30')) s._budgetTier = Math.max(s._budgetTier, 2);
    else if (key.includes(':elapsed15')) s._budgetTier = Math.max(s._budgetTier, 1);
  }
  s._budgetTier = Math.min(3, whole(s._budgetTier));
  if (typeof s.reviewedSignal !== 'number' || !Number.isFinite(s.reviewedSignal)) s.reviewedSignal = s.level === 'normal' ? s.signal : 0;
  s.reviewedSignal = Math.min(whole(s.reviewedSignal), s.signal);
  if (typeof s.level !== 'string' || RANK[s.level] === undefined) s.level = 'normal';
  if (typeof s.reason !== 'string' || !s.reason) s.reason = '开始观察';
  if (!Array.isArray(s.history)) s.history = [];
  else if (s.history.length > HISTORY_LIMIT) s.history = s.history.slice(-HISTORY_LIMIT);
  if (typeof s._ended !== 'boolean') s._ended = false;
  return s;
}
function history(s, entry) {
  s.history.push(entry);
  if (s.history.length > HISTORY_LIMIT) s.history.splice(0, s.history.length - HISTORY_LIMIT);
}
function codeToken(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/i.test(value) ? value : null;
}
function finishTokens(event) {
  const direct = record(event) ? [event.status] : [];
  return {
    status: direct.concat(record(event) ? [event.reason?.kind, event.reason, event.data?.reason?.kind] : []).map(codeToken).find(Boolean) || null,
    finishReason: (record(event) ? [event.reason?.kind, event.reason, event.data?.reason?.kind] : []).map(codeToken).find(Boolean) || null,
  };
}
function bumpConsecutive(map, key) {
  for (const old of Object.keys(map)) if (old !== key) delete map[old];
  map[key] = whole(map[key]) + 1;
  return map[key];
}
function bumpBounded(map, key) {
  const count = whole(map[key]) + 1;
  delete map[key];
  while (Object.keys(map).length >= CACHE_LIMIT) delete map[Object.keys(map)[0]];
  map[key] = count;
  return count;
}
function resetObservation(s, activeNow, now, progress) {
  s._progressClock = activeNow;
  s.steps = 0;
  s._args = {};
  s._errors = {};
  s._reads = {};
  s._alerts = {};
  if (progress) s.lastProgressAt = now;
}
function observeCall(s, name, args, callId) {
  const tool = typeof name === 'string' ? name.toLowerCase() : '';
  let parsed = args;
  let fallback = '';
  if (typeof args === 'string') {
    try { parsed = JSON.parse(args); }
    catch { parsed = undefined; fallback = args.trim(); }
  }
  const body = parsed === undefined ? fallback : canonical(parsed);
  bumpConsecutive(s._args, digest('args|' + tool + '|' + body));
  if (READERS.has(tool) && record(parsed) && typeof parsed.file_path === 'string') {
    bumpBounded(s._reads, digest('read|' + normalizePath(parsed.file_path)));
  }
  if (MUTATIONS.has(tool) && callId !== undefined && callId !== null && String(callId) !== '') {
    const key = digest('call|' + String(callId));
    delete s._calls[key];
    s._calls[key] = 1;
    while (Object.keys(s._calls).length > CACHE_LIMIT) delete s._calls[Object.keys(s._calls)[0]];
  }
}
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      return record(part) && typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join('\n');
  }
  return record(content) && typeof content.text === 'string' ? content.text : '';
}
function errorMaterial(data, message) {
  const error = data.error !== undefined ? data.error : message.error;
  if (error !== undefined) return typeof error === 'string' ? error : canonical(error);
  const content = message.content !== undefined ? message.content : data.content;
  return textOf(content).trim();
}
function observeResult(s, data, message, nameHint) {
  const id = message.toolCallId !== undefined ? message.toolCallId
    : record(message.source) && message.source.callId !== undefined ? message.source.callId
    : data.callId !== undefined ? data.callId : data.subCallId;
  let changed = false;
  if (id !== undefined && id !== null) {
    const key = digest('call|' + String(id));
    if (Object.prototype.hasOwnProperty.call(s._calls, key)) {
      changed = s._calls[key] === 1;
      delete s._calls[key];
    }
  }
  const isError = message.isError === true || data.isError === true || data.error != null || message.error != null;
  if (isError) {
    bumpConsecutive(s._errors, digest('error|' + errorMaterial(data, message)));
    return false;
  }
  s._errors = {};
  const name = typeof nameHint === 'string' ? nameHint.toLowerCase()
    : typeof data.name === 'string' ? data.name.toLowerCase()
    : typeof data.toolName === 'string' ? data.toolName.toLowerCase() : '';
  if (MUTATIONS.has(name)) changed = true;
  const meta = record(data.meta) ? data.meta : record(message.meta) ? message.meta : null;
  if (meta && (meta.operation === 'create' || meta.operation === 'update' || (Array.isArray(meta.diffs) && meta.diffs.length > 0))) changed = true;
  return changed;
}
function processEvent(s, event) {
  const type = event.type;
  const data = record(event.data) ? event.data : event;
  if (type === 'step/start') {
    s.steps = whole(s.steps) + 1;
  } else if (type === 'tool/call') {
    observeCall(s, data.name, data.arguments, data.callId);
  } else if (type === 'tool/ptc-dispatch-start') {
    observeCall(s, data.name, data.arguments, data.subCallId);
  } else if (type === 'tool/result') {
    return observeResult(s, data, record(data.message) ? data.message : data, null);
  } else if (type === 'tool/ptc-dispatch') {
    return observeResult(s, data, data, typeof data.name === 'string' ? data.name : null);
  } else if (type === 'turn/end' && record(data.reason) && (data.reason.kind === 'error' || data.reason.kind === 'failed')) {
    bumpConsecutive(s._errors, digest('error|' + errorMaterial({ error: data.reason.error }, {})));
  } else if (type === 'workspace/changes') {
    return true;
  }
  return false;
}
function tier(value, first, second, third) {
  return value >= third ? 3 : value >= second ? 2 : value >= first ? 1 : 0;
}
function higher(a, b) {
  if (!b) return true;
  const difference = RANK[a.level] - RANK[b.level];
  return difference > 0 || (difference === 0 && a.priority > b.priority);
}
function evaluate(s, activeNow, normalReason) {
  const idle = Math.max(0, activeNow - s._progressClock);
  const elapsed = Math.max(0, activeNow - s._startClock);
  const candidates = [];
  const idleTier = tier(idle, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE);
  if (idleTier) candidates.push({ level: TIER[idleTier], kind: IDLE_KIND[idleTier], reason: IDLE_REASON[idleTier], priority: 50 + idleTier, stagnation: true });
  const elapsedTier = tier(elapsed, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE);
  const seenBudget = whole(s._budgetTier);
  const keptBudgetKey = elapsedTier ? 'budget:' + TIER[elapsedTier] + ':' + ELAPSED_KIND[elapsedTier] : '';
  const keepBudget = elapsedTier > 0 && elapsedTier === seenBudget && s._alerts[keptBudgetKey];
  if (elapsedTier > seenBudget || keepBudget) candidates.push({ level: TIER[elapsedTier], kind: ELAPSED_KIND[elapsedTier], reason: ELAPSED_REASON[elapsedTier], priority: 20 + elapsedTier, stagnation: false });
  if (Object.values(s._args).some(value => whole(value) >= 5)) candidates.push({ level: 'check', kind: 'repeatArgs', reason: '相同工具参数重复5次，请检查是否陷入循环', priority: 90, stagnation: true });
  if (Object.values(s._errors).some(value => whole(value) >= 3)) candidates.push({ level: 'check', kind: 'repeatError', reason: '相同错误重复3次，请检查并调整', priority: 95, stagnation: true });
  if (Object.values(s._reads).some(value => whole(value) >= 5)) candidates.push({ level: 'check', kind: 'repeatRead', reason: '重复读取同一文件5次，请检查是否缺少结论', priority: 85, stagnation: true });
  if (s.steps >= 30) candidates.push({ level: 'check', kind: 'steps30', reason: '无进展30步，请检查进展', priority: 80, stagnation: true });
  let best = null;
  let stubborn = null;
  for (const candidate of candidates) {
    if (higher(candidate, best)) best = candidate;
    if (candidate.stagnation && higher(candidate, stubborn)) stubborn = candidate;
  }
  if (elapsedTier > seenBudget) s._budgetTier = elapsedTier;
  if (s.corrections > 0 && stubborn) {
    const key = 'stagnation:reschedule';
    if (!s._alerts[key]) { s.signal = whole(s.signal) + 1; s._alerts[key] = 1; }
    s.level = 'reschedule';
    s.reason = '纠偏后再次停滞，建议重调度';
    return 'reschedule';
  }
  if (best) {
    const family = best.kind.startsWith('elapsed') ? 'budget' : 'stagnation';
    const key = family + ':' + best.level + ':' + best.kind;
    if (!s._alerts[key]) { s.signal = whole(s.signal) + 1; s._alerts[key] = 1; }
    s.level = best.level;
    s.reason = best.reason;
    return best.kind;
  }
  s._alerts = {};
  s.level = 'normal';
  s.reason = normalReason;
  s.reviewedSignal = s.signal;
  return null;
}

export function supervise(w, event = null, now = Date.now(), waiting = false) {
  const time = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const s = ensure(w, time);
  const before = { signal:s.signal, reviewedSignal:s.reviewedSignal, level:s.level, reason:s.reason };
  const type = record(event) && typeof event.type === 'string' ? event.type : null;
  if (type === 'approval/decided') s._hold = false;
  if (type === 'approval/asked') {
    s._hold = true;
    if (s._pausedAt === null) s._pausedAt = time;
  }
  if (waiting) {
    if (s._pausedAt === null) s._pausedAt = time;
  } else if (s._pausedAt !== null && !s._hold) {
    s._pausedMs = whole(s._pausedMs) + Math.max(0, time - s._pausedAt);
    s._pausedAt = null;
  }
  let current = record(event) ? event : null;
  if (current && typeof current.seq === 'number' && Number.isFinite(current.seq)) {
    if (s._lastSeq !== null && current.seq <= s._lastSeq) current = null;
    else s._lastSeq = current.seq;
  }
  if (s._pausedAt !== null) {
    s.level = 'normal';
    s.reason = '等待授权，暂停观察';
    return s;
  }
  const activeNow = time - s._pausedMs;
  const progressed = current && typeof current.type === 'string' ? processEvent(s, current) : false;
  let trigger;
  if (progressed) {
    resetObservation(s, activeNow, time, true);
    trigger = evaluate(s, activeNow, '检测到有效进展，已重置观察');
  } else {
    trigger = evaluate(s, activeNow, '进展正常');
  }
  if (s.signal > before.signal) {
    if (before.signal > before.reviewedSignal) history(s, {
      at:time, type:'resolved', signal:before.signal, resolution:'superseded', levelBefore:before.level,
      reason:before.reason, supersededBy:s.signal,
    });
    history(s, { at:time, type:'raised', signal:s.signal, level:s.level, reason:s.reason, cause:trigger || null });
  } else if (s.signal === before.signal && before.signal > before.reviewedSignal && s.reviewedSignal > before.reviewedSignal) {
    history(s, {
      at:time, type:'auto-recovery', signal:s.signal, resolution:'auto-recovery',
      cause:progressed ? 'effective-progress' : 'normal-check', levelBefore:before.level,
      level:s.level, reason:s.reason,
    });
  }
  return s;
}

export function review(w, action, now = Date.now()) {
  if (action !== 'progress' && action !== 'correct' && action !== 'continue') throw new Error('未知审查动作：' + String(action));
  const time = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const s = ensure(w, time);
  const before = { signal:s.signal, reviewedSignal:s.reviewedSignal, level:s.level };
  if (s._pausedAt !== null) {
    s._pausedMs = whole(s._pausedMs) + Math.max(0, time - s._pausedAt);
    s._pausedAt = null;
    s._hold = false;
  }
  const activeNow = time - s._pausedMs;
  resetObservation(s, activeNow, time, action !== 'continue');
  s.level = 'normal';
  if (action === 'progress') {
    s.reason = '已标记进展，继续观察';
  } else if (action === 'correct') {
    s.corrections = whole(s.corrections) + 1;
    s.reason = '已记录纠偏，重新观察';
  } else {
    s.reason = '继续观察';
  }
  s.reviewedSignal = s.signal;
  history(s, {
    at:time, type:'review', action, signal:s.signal, reviewedSignal:s.reviewedSignal,
    resolution:'review-' + action, resolved:before.signal > before.reviewedSignal,
    levelBefore:before.level, level:s.level, reason:s.reason, corrections:s.corrections,
  });
  return s;
}

export function finishSupervision(w, event = null, now = Date.now()) {
  const time = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const s = ensure(w, time);
  if (s._ended) return s;
  const tokens = finishTokens(event);
  const open = s.signal > 0 && s.reviewedSignal < s.signal;
  history(s, {
    at:time, type:'task-end', signal:s.signal, reviewedSignal:s.reviewedSignal, level:s.level, reason:s.reason,
    status:tokens.status, finishReason:tokens.finishReason, resolution:'task-end', resolvedSignal:open,
    corrections:s.corrections,
  });
  if (open) s.reviewedSignal = s.signal;
  s._ended = true;
  return s;
}
