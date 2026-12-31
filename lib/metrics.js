import { finishSupervision } from './supervision.js';

const VERDICTS = new Set(['accepted', 'rework', 'takeover']);
const EXTRA_OUTCOMES = ['assisted', 'superseded', 'cancelled'];
const OUTCOMES = new Set([...VERDICTS, ...EXTRA_OUTCOMES]);
const TASK_TYPES = new Set(['write', 'review', 'unknown']);
const REASON_LIMIT = 200;
const ZERO_MS = () => ({ total:0, count:0, average:null });

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function whole(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
function shortText(value, limit = REASON_LIMIT) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  return [...text].slice(0, limit).join('');
}
function timestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}
function taskTypeOf(value) {
  const scope = object(value) ? value.writeScope : undefined;
  return !Array.isArray(scope) ? 'unknown' : scope.length === 0 ? 'review' : 'write';
}
function recordTaskType(value) {
  if (object(value) && TASK_TYPES.has(value.taskType)) return value.taskType;
  return taskTypeOf(value);
}
function changedFilesOf(value) {
  if (typeof value === 'number') return whole(value);
  if (!Array.isArray(value)) return 0;
  const seen = new Set();
  for (const file of value) {
    if (typeof file !== 'string') continue;
    const path = file.trim();
    if (path) seen.add(path);
  }
  return seen.size;
}
function modelOf(value) {
  if (!object(value)) return null;
  const provider = shortText(value.provider);
  const model = shortText(value.model);
  if (!provider || !model) return null;
  return { provider, model, reasoningEffort: shortText(value.reasoningEffort) || 'default' };
}
function modelKey(value) {
  const model = object(value) ? value : null;
  if (!model?.provider || !model?.model) return 'unknown';
  return model.provider + '/' + model.model + '@' + (model.reasoningEffort || 'default');
}
function token(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/i.test(value) ? value : null;
}
function eventTokens(event) {
  if (!object(event)) return { status:null, finishReason:null };
  const values = [event.reason?.kind, event.reason, event.data?.reason?.kind];
  return {
    status: [event.status, ...values].map(token).find(Boolean) || null,
    finishReason: values.map(token).find(Boolean) || null,
  };
}

// Build one plain, summary-only record for a finished request. Never copy task text,
// prompts, messages, tool arguments or raw error bodies into the metric.
export function finishMetric(w, event = null, now = Date.now()) {
  if (!object(w)) throw TypeError('watch must be an object');
  const time = typeof now === 'number' && Number.isFinite(now) ? Math.floor(now) : Date.now();
  const phaseBeforeFinish = shortText(w.supervision?.phase ?? w.phase) || null;
  finishSupervision(w, event, time);
  const s = w.supervision;
  const taskType = taskTypeOf(w);
  const firstWriteAt = timestamp(w.firstWriteAt ?? s.firstWriteAt ?? event?.firstWriteAt);
  const changedFiles = changedFilesOf(w.changedFiles ?? s.changedFiles ?? event?.changedFiles);
  const phase = phaseBeforeFinish;
  const startedAt = typeof w.startedAt === 'number' && Number.isFinite(w.startedAt) ? Math.floor(w.startedAt) : null;
  const elapsedMs = startedAt === null ? 0 : Math.max(0, time - startedAt);
  const waitMs = whole(w.waitMs);
  const executionMs = Math.max(0, elapsedMs - waitMs);
  const expected = modelOf(event?.expected) || modelOf(w.expected) || modelOf(w.model);
  const actualModel = modelOf(event?.actual);
  const tokens = eventTokens(event);
  const parentId = typeof w.parentId === 'string' && w.parentId ? w.parentId : undefined;
  const sessionId = typeof w.sessionId === 'string' ? w.sessionId : null;
  const duty = shortText(w.duty);
  const name = shortText(w.name);
  const role = parentId ? 'child' : 'main';
  const agent = { sessionId, role, name, duty };
  if (parentId) agent.parentId = parentId;
  const record = {
    requestId: typeof w.requestId === 'string' ? w.requestId : null,
    projectRoot: typeof w.projectRoot === 'string' ? w.projectRoot : null,
    sessionId,
    role,
    duty,
    agent,
    taskType,
    model: expected || actualModel || null,
    actualModel: actualModel || null,
    startedAt,
    finishedAt: time,
    elapsedMs,
    waitMs,
    executionMs,
    firstWriteAt,
    changedFiles,
    status: tokens.status,
    finishReason: tokens.finishReason,
    ok: typeof event?.ok === 'boolean' ? event.ok : null,
    supervision: {
      level: s.level,
      phase,
      signal: s.signal,
      reviewedSignal: s.reviewedSignal,
      corrections: s.corrections,
      lastProgressAt: s.lastProgressAt,
      history: s.history.map(entry => ({ ...entry })),
    },
  };
  if (parentId) record.parentId = parentId;
  return record;
}

// Validate first, then update the record in place; an invalid quality changes nothing.
export function applyQuality(record, quality) {
  if (!object(record)) throw TypeError('record must be an object');
  if (!object(quality)) throw Error('quality must be an object');
  for (const key of Object.keys(quality)) {
    if (!['outcome', 'reason', 'attempt'].includes(key)) throw Error('未知验收字段: ' + key);
  }
  if (!OUTCOMES.has(quality.outcome)) throw Error('无效验收结果: ' + String(quality.outcome));
  let reason;
  if (quality.reason !== undefined) {
    if (typeof quality.reason !== 'string' || !quality.reason.trim()) throw Error('quality.reason 须为非空字符串');
    reason = quality.reason.trim();
    if (/[\x00-\x1f\x7f]/.test(reason) || [...reason].length > REASON_LIMIT) throw Error('quality.reason 须为不含控制字符的简短文本');
  }
  let attempt;
  if (quality.attempt !== undefined) {
    if (!Number.isInteger(quality.attempt) || quality.attempt < 1) throw Error('quality.attempt 须为正整数');
    attempt = quality.attempt;
  }
  record.outcome = quality.outcome;
  if (reason === undefined) delete record.reason; else record.reason = reason;
  if (attempt === undefined) delete record.attempt; else record.attempt = attempt;
  return record;
}

function baseStats() {
  return {
    total: 0,
    reviewed: 0,
    unreviewed: 0,
    outcomes: { accepted: 0, rework: 0, takeover: 0 },
    firstPass: 0,
    firstPassRate: null,
    acceptanceRate: null,
    reworkRate: null,
    takeoverRate: null,
    assistedRate: null,
    supersededRate: null,
    cancelledRate: null,
    reworkReasons: {},
    takeoverReasons: {},
    assistedReasons: {},
    supersededReasons: {},
    cancelledReasons: {},
    executionMs: ZERO_MS(),
    waitMs: ZERO_MS(),
    elapsedMs: ZERO_MS(),
  };
}
function bucketStats() {
  return { ...baseStats(), byModel: {}, byAgent: {}, byTaskType: {}, byTaskEffort: {} };
}
function bump(map, key) {
  const old = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : 0;
  map[key] = old + 1;
}
function addMilliseconds(bucket, key, value) {
  const ms = whole(value);
  bucket[key].total += ms;
  bucket[key].count += 1;
}
function addBase(bucket, record) {
  bucket.total += 1;
  const outcome = OUTCOMES.has(record.outcome) ? record.outcome : null;
  if (!outcome) {
    bucket.unreviewed += 1;
  } else {
    if (EXTRA_OUTCOMES.includes(outcome)) {
      for (const key of EXTRA_OUTCOMES) {
        if (!Object.prototype.hasOwnProperty.call(bucket.outcomes, key)) bucket.outcomes[key] = 0;
      }
    }
    bucket.reviewed += 1;
    bucket.outcomes[outcome] += 1;
    if (outcome === 'accepted' && (record.attempt === undefined || record.attempt === 1)) bucket.firstPass += 1;
    if (outcome === 'rework') bump(bucket.reworkReasons, shortText(record.reason) || '未说明');
    if (outcome === 'takeover') bump(bucket.takeoverReasons, shortText(record.reason) || '未说明');
    if (outcome === 'assisted') bump(bucket.assistedReasons, shortText(record.reason) || '未说明');
    if (outcome === 'superseded') bump(bucket.supersededReasons, shortText(record.reason) || '未说明');
    if (outcome === 'cancelled') bump(bucket.cancelledReasons, shortText(record.reason) || '未说明');
  }
  const waitMs = whole(record.waitMs);
  const elapsedMs = whole(record.elapsedMs);
  const executionMs = typeof record.executionMs === 'number' && Number.isFinite(record.executionMs)
    ? Math.max(0, Math.floor(record.executionMs)) : Math.max(0, elapsedMs - waitMs);
  addMilliseconds(bucket, 'executionMs', executionMs);
  addMilliseconds(bucket, 'waitMs', waitMs);
  addMilliseconds(bucket, 'elapsedMs', elapsedMs);
}
function agentKey(record) {
  const agent = object(record.agent) ? record.agent : null;
  return shortText(agent?.sessionId) || shortText(record.sessionId) || 'unknown';
}
function addRecord(bucket, record) {
  addBase(bucket, record);
  const actualModel = modelOf(record.actualModel);
  const mKey = modelKey(actualModel || record.model);
  if (!Object.prototype.hasOwnProperty.call(bucket.byModel, mKey)) bucket.byModel[mKey] = baseStats();
  addBase(bucket.byModel[mKey], record);
  const aKey = agentKey(record);
  if (!Object.prototype.hasOwnProperty.call(bucket.byAgent, aKey)) bucket.byAgent[aKey] = baseStats();
  addBase(bucket.byAgent[aKey], record);
  const tKey = recordTaskType(record);
  const eKey = (actualModel || modelOf(record.model))?.reasoningEffort || 'unknown';
  if (!Object.prototype.hasOwnProperty.call(bucket.byTaskType, tKey)) {
    bucket.byTaskType[tKey] = { ...baseStats(), byEffort: {} };
  }
  const typeBucket = bucket.byTaskType[tKey];
  addBase(typeBucket, record);
  if (!Object.prototype.hasOwnProperty.call(typeBucket.byEffort, eKey)) typeBucket.byEffort[eKey] = baseStats();
  addBase(typeBucket.byEffort[eKey], record);
  if (!Object.prototype.hasOwnProperty.call(bucket.byTaskEffort, eKey)) bucket.byTaskEffort[eKey] = baseStats();
  addBase(bucket.byTaskEffort[eKey], record);
}
function finalizeBase(bucket) {
  const reviewed = bucket.reviewed;
  const verdicts = bucket.outcomes.accepted + bucket.outcomes.rework + bucket.outcomes.takeover;
  bucket.firstPassRate = verdicts ? bucket.firstPass / verdicts : null;
  bucket.acceptanceRate = verdicts ? bucket.outcomes.accepted / verdicts : null;
  bucket.reworkRate = verdicts ? bucket.outcomes.rework / verdicts : null;
  bucket.takeoverRate = verdicts ? bucket.outcomes.takeover / verdicts : null;
  bucket.assistedRate = reviewed ? (bucket.outcomes.assisted ?? 0) / reviewed : null;
  bucket.supersededRate = reviewed ? (bucket.outcomes.superseded ?? 0) / reviewed : null;
  bucket.cancelledRate = reviewed ? (bucket.outcomes.cancelled ?? 0) / reviewed : null;
  for (const key of ['executionMs', 'waitMs', 'elapsedMs']) {
    const duration = bucket[key];
    duration.average = duration.count ? duration.total / duration.count : null;
  }
  return bucket;
}
function finalizeBucket(bucket) {
  finalizeBase(bucket);
  for (const child of Object.values(bucket.byModel)) finalizeBase(child);
  for (const child of Object.values(bucket.byAgent)) finalizeBase(child);
  for (const child of Object.values(bucket.byTaskType)) {
    finalizeBase(child);
    for (const effort of Object.values(child.byEffort)) finalizeBase(effort);
  }
  for (const child of Object.values(bucket.byTaskEffort)) finalizeBase(child);
  return bucket;
}

// Summarize persisted/plain metric records by project and global, keeping all
// project roots independent. Reviewed rates use reviewed records as denominator.
export function summarize(records) {
  if (!Array.isArray(records)) throw TypeError('records must be an array');
  const all = bucketStats();
  const projects = {};
  for (const record of records) {
    if (!object(record)) continue;
    addRecord(all, record);
    const root = typeof record.projectRoot === 'string' && record.projectRoot ? record.projectRoot : '未知项目';
    if (!Object.prototype.hasOwnProperty.call(projects, root)) {
      projects[root] = bucketStats();
      projects[root].projectRoot = root;
    }
    addRecord(projects[root], record);
  }
  finalizeBucket(all);
  for (const bucket of Object.values(projects)) finalizeBucket(bucket);
  all.projects = projects;
  return all;
}
