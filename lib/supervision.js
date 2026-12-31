import { createHash } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';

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
const PHASES = new Set(['reading', 'editing', 'testing', 'finished']);
const WRITE_IDLE_KIND = ['', 'writeIdle5', 'writeIdle10', 'writeIdle15'];
const WRITE_IDLE_REASON = ['', '写入任务5分钟无落盘，请检查进展', '写入任务10分钟无落盘，请警示并纠偏', '写入任务15分钟无落盘，请介入处理'];
const PATH_KEYS = ['file_path', 'filePath', 'path', 'file', 'filename', 'target_file', 'targetFile', 'new_path', 'newPath', 'destination', 'dest'];
const TESTERS = new Set(['test', 'tests', 'run_test', 'run_tests', 'run-tests', 'unittest', 'pytest', 'py.test', 'vitest', 'jest', 'mocha', 'playwright', 'cypress']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'sh', 'exec', 'exec_command', 'command', 'run', 'run_code', 'fl_bash', 'terminal', 'powershell', 'pwsh', 'cmd', 'node', 'python']);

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
function stamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
function taskTypeOf(w) {
  if (!Array.isArray(w?.writeScope)) return 'unknown';
  return w.writeScope.length === 0 ? 'review' : 'write';
}
function isTestingName(name) {
  const tool = typeof name === 'string' ? name.toLowerCase() : '';
  return TESTERS.has(tool) || /(?:^|[_-])(?:run[_-]?)?tests?(?:[_-]|$)/.test(tool);
}
function testText(parsed, fallback = '') {
  let text = typeof fallback === 'string' ? fallback : '';
  if (typeof parsed === 'string') text += ' ' + parsed;
  else if (record(parsed)) {
    for (const key of ['command', 'cmd', 'script', 'code', 'input', 'args']) {
      const value = parsed[key];
      if (typeof value === 'string') text += ' ' + value;
      else if (Array.isArray(value)) text += ' ' + value.filter(item => typeof item === 'string').join(' ');
    }
  }
  return text;
}
function isTestingCall(tool, parsed, fallback = '') {
  if (isTestingName(tool)) return true;
  if (!SHELL_TOOLS.has(tool)) return false;
  const text = testText(parsed, fallback);
  return /\b(?:vitest|jest|pytest|py\.test|mocha|playwright|cypress|unittest|ava)\b|\b(?:npm|pnpm|yarn|bun|deno|cargo|go|dotnet|mvn|gradle)\b[^\n]*(?:\btest\b|\bspec\b)|\bnode\s+(?:--test|-t|--experimental-test)\b|\b(?:python|python3|py)\s+-m\s+(?:pytest|unittest)\b|\b(?:run_?tests?|test)\b/i.test(text);
}
function enterPhase(s, phase) {
  if (!s._ended) s.phase = phase;
}
function readSignature(path) {
  // Repeated windows of the same file are not new evidence, even with a different tool.
  return digest('readprogress|' + normalizePath(path));
}
function readPathOf(value) {
  if (!record(value)) return null;
  for (const key of ['file_path', 'filePath', 'path', 'filename', 'file']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key];
  }
  return null;
}
function gatherPaths(value, out, depth = 0) {
  if (value === null || value === undefined || depth > 3) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) out.add(item.trim());
      else gatherPaths(item, out, depth + 1);
    }
    return;
  }
  if (!record(value)) return;
  for (const key of PATH_KEYS) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) out.add(candidate.trim());
  }
  for (const key of ['diffs', 'files', 'paths', 'file_paths', 'filePaths', 'entries', 'results', 'operations']) {
    if (value[key] !== undefined) gatherPaths(value[key], out, depth + 1);
  }
}
function gatherPatchPaths(parsed, out) {
  if (!record(parsed)) return;
  for (const key of ['patch', 'input', 'text', 'diff']) {
    const value = parsed[key];
    if (typeof value !== 'string') continue;
    const pattern = /\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)|\*\*\* Move to: ([^\r\n]+)/g;
    let match;
    while ((match = pattern.exec(value))) {
      const candidate = (match[1] ?? match[2]).trim();
      if (candidate) out.add(candidate);
    }
  }
}
function pathDigest(projectRoot, path) {
  const raw = path.trim();
  const absolute = typeof projectRoot === 'string' && projectRoot.trim() ? resolvePath(projectRoot, raw) : raw;
  return digest('changed|' + normalizePath(absolute));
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
  for (const key of ['_args', '_errors', '_reads', '_calls', '_readCalls', '_readSeen', '_callPaths', '_changedPaths', '_testCalls']) if (!record(s[key])) s[key] = {};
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
  s.taskType = taskTypeOf(w);
  s.changedFiles = whole(s.changedFiles);
  s.firstWriteAt = stamp(s.firstWriteAt);
  s.lastWriteAt = stamp(s.lastWriteAt);
  if (typeof s._writeClock !== 'number' || !Number.isFinite(s._writeClock)) {
    const last = s.lastWriteAt ?? s.firstWriteAt;
    s._writeClock = last === null ? s._startClock : Math.max(s._startClock, last - s._pausedMs);
  }
  if (!PHASES.has(s.phase)) s.phase = s._ended ? 'finished' : s.changedFiles > 0 ? 'editing' : 'reading';
  if (s._ended) s.phase = 'finished';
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
function resetObservation(s, activeNow, now, progress, keepReads = false) {
  s._progressClock = activeNow;
  s.steps = 0;
  if (!keepReads) s._args = {};
  s._errors = {};
  if (!keepReads) {
    s._reads = {};
    s._readSeen = {};
  }
  s._alerts = {};
  if (progress) s.lastProgressAt = now;
}
function observeCall(s, name, args, callId, projectRoot) {
  const tool = typeof name === 'string' ? name.toLowerCase() : '';
  let parsed = args;
  let fallback = '';
  if (typeof args === 'string') {
    try { parsed = JSON.parse(args); }
    catch { parsed = undefined; fallback = args.trim(); }
  }
  const body = parsed === undefined ? fallback : canonical(parsed);
  bumpConsecutive(s._args, digest('args|' + tool + '|' + body));
  const hasCallId = callId !== undefined && callId !== null && String(callId) !== '';
  const key = hasCallId ? digest('call|' + String(callId)) : null;
  const readPath = READERS.has(tool) ? readPathOf(parsed) : null;
  if (readPath) {
    bumpBounded(s._reads, digest('read|' + normalizePath(readPath)));
    if (key) {
      delete s._readCalls[key];
      s._readCalls[key] = readSignature(readPath);
      while (Object.keys(s._readCalls).length > CACHE_LIMIT) delete s._readCalls[Object.keys(s._readCalls)[0]];
    }
  }
  if (MUTATIONS.has(tool)) {
    enterPhase(s, 'editing');
    if (key) {
      delete s._calls[key];
      s._calls[key] = 1;
      const rawPaths = new Set();
      if (record(parsed)) { gatherPaths(parsed, rawPaths); gatherPatchPaths(parsed, rawPaths); }
      if (rawPaths.size) s._callPaths[key] = [...rawPaths].map(path => pathDigest(projectRoot, path));
      else delete s._callPaths[key];
      while (Object.keys(s._calls).length > CACHE_LIMIT) delete s._calls[Object.keys(s._calls)[0]];
      for (const old of Object.keys(s._callPaths)) if (!Object.prototype.hasOwnProperty.call(s._calls, old)) delete s._callPaths[old];
    }
  }
  if (key && isTestingCall(tool, parsed, fallback)) {
    delete s._testCalls[key];
    s._testCalls[key] = 1;
    while (Object.keys(s._testCalls).length > CACHE_LIMIT) delete s._testCalls[Object.keys(s._testCalls)[0]];
    enterPhase(s, 'testing');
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
function observeResult(s, data, message, nameHint, time, activeNow, projectRoot) {
  const none = { progress:false, read:false, write:false };
  const id = message.toolCallId !== undefined ? message.toolCallId
    : record(message.source) && message.source.callId !== undefined ? message.source.callId
    : data.callId !== undefined ? data.callId : data.subCallId;
  const hasId = id !== undefined && id !== null && String(id) !== '';
  const key = hasId ? digest('call|' + String(id)) : null;
  let changed = false;
  let pendingPaths = [];
  let pendingRead;
  let pendingTest = false;
  if (key) {
    if (Object.prototype.hasOwnProperty.call(s._calls, key)) {
      changed = s._calls[key] === 1;
      delete s._calls[key];
    }
    if (Object.prototype.hasOwnProperty.call(s._callPaths, key)) {
      if (Array.isArray(s._callPaths[key])) pendingPaths = s._callPaths[key].filter(item => typeof item === 'string');
      delete s._callPaths[key];
    }
    if (Object.prototype.hasOwnProperty.call(s._readCalls, key)) {
      pendingRead = s._readCalls[key];
      delete s._readCalls[key];
    }
    if (Object.prototype.hasOwnProperty.call(s._testCalls, key)) {
      pendingTest = true;
      delete s._testCalls[key];
    }
  }
  const isError = message.isError === true || data.isError === true || data.error != null || message.error != null;
  if (isError) {
    bumpConsecutive(s._errors, digest('error|' + errorMaterial(data, message)));
    return none;
  }
  s._errors = {};
  const name = typeof nameHint === 'string' ? nameHint.toLowerCase()
    : typeof data.name === 'string' ? data.name.toLowerCase()
    : typeof data.toolName === 'string' ? data.toolName.toLowerCase() : '';
  if (pendingTest || isTestingName(name)) enterPhase(s, 'testing');
  if (MUTATIONS.has(name)) changed = true;
  const meta = record(data.meta) ? data.meta : record(message.meta) ? message.meta : null;
  if (meta && (meta.operation === 'create' || meta.operation === 'update' || (Array.isArray(meta.diffs) && meta.diffs.length > 0))) changed = true;
  let readSig = pendingRead;
  if (readSig === undefined && READERS.has(name)) {
    const path = readPathOf(data) || readPathOf(message);
    if (path) readSig = readSignature(path);
  }
  if (readSig !== undefined && !Object.prototype.hasOwnProperty.call(s._readSeen, readSig)) {
    s._readSeen[readSig] = 1;
    return { progress:false, read:true, write:false };
  }
  if (!changed) return none;
  const rawPaths = new Set();
  if (meta) gatherPaths(meta, rawPaths);
  gatherPaths(data, rawPaths);
  gatherPaths(message, rawPaths);
  const paths = new Set(pendingPaths);
  for (const rawPath of rawPaths) paths.add(pathDigest(projectRoot, rawPath));
  for (const pathHash of paths) {
    if (!Object.prototype.hasOwnProperty.call(s._changedPaths, pathHash)) {
      s._changedPaths[pathHash] = 1;
      s.changedFiles = whole(s.changedFiles) + 1;
    }
  }
  if (s.firstWriteAt === null) s.firstWriteAt = time;
  s.lastWriteAt = time;
  s._writeClock = activeNow;
  enterPhase(s, 'editing');
  return { progress:true, read:false, write:true };
}
function processEvent(s, event, time, activeNow, projectRoot) {
  const none = { progress:false, read:false, write:false };
  const type = event.type;
  const data = record(event.data) ? event.data : event;
  if (type === 'step/start') {
    s.steps = whole(s.steps) + 1;
  } else if (type === 'tool/call') {
    observeCall(s, data.name, data.arguments, data.callId, projectRoot);
  } else if (type === 'tool/ptc-dispatch-start') {
    observeCall(s, data.name, data.arguments, data.subCallId, projectRoot);
  } else if (type === 'tool/result') {
    return observeResult(s, data, record(data.message) ? data.message : data, null, time, activeNow, projectRoot);
  } else if (type === 'tool/ptc-dispatch') {
    return observeResult(s, data, data, typeof data.name === 'string' ? data.name : null, time, activeNow, projectRoot);
  } else if (type === 'turn/end' && record(data.reason) && (data.reason.kind === 'error' || data.reason.kind === 'failed')) {
    bumpConsecutive(s._errors, digest('error|' + errorMaterial({ error: data.reason.error }, {})));
  } else if (type === 'workspace/changes') {
    if (s.firstWriteAt === null) s.firstWriteAt = time;
    s.lastWriteAt = time;
    s._writeClock = activeNow;
    if (s.taskType === 'write') enterPhase(s, 'editing');
    return { progress:true, read:false, write:false };
  }
  return none;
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
  if (s.taskType === 'write') {
    const writeIdleTier = tier(Math.max(0, activeNow - s._writeClock), 5 * MINUTE, 10 * MINUTE, 15 * MINUTE);
    if (writeIdleTier) candidates.push({ level: TIER[writeIdleTier], kind: WRITE_IDLE_KIND[writeIdleTier], reason: WRITE_IDLE_REASON[writeIdleTier], priority: 70 + writeIdleTier, stagnation: true });
  }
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
  const activity = current && typeof current.type === 'string' ? processEvent(s, current, time, activeNow, w.projectRoot) : { progress:false, read:false, write:false };
  const progressed = activity?.progress === true;
  const effectiveRead = activity?.read === true && s.taskType === 'review';
  let trigger;
  if (progressed) {
    resetObservation(s, activeNow, time, true);
    trigger = evaluate(s, activeNow, '检测到有效进展，已重置观察');
  } else if (effectiveRead) {
    resetObservation(s, activeNow, time, true, true);
    trigger = evaluate(s, activeNow, '检测到有效阅读进展，已重置观察');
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
      cause:progressed || effectiveRead ? 'effective-progress' : 'normal-check', levelBefore:before.level,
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
  s._writeClock = activeNow;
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
  s.phase = 'finished';
  s._ended = true;
  return s;
}
