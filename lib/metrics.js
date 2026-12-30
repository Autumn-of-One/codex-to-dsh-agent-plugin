import { finishSupervision } from './supervision.js';

const OUTCOMES = new Set(['accepted', 'rework', 'takeover']);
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
  finishSupervision(w, event, time);
  const s = w.supervision;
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
    model: expected || actualModel || null,
    actualModel: actualModel || null,
    startedAt,
    finishedAt: time,
    elapsedMs,
    waitMs,
    executionMs,
    status: tokens.status,
    finishReason: tokens.finishReason,
    ok: typeof event?.ok === 'boolean' ? event.ok : null,
    supervision: {
      level: s.level,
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
    reworkReasons: {},
    takeoverReasons: {},
    executionMs: ZERO_MS(),
    waitMs: ZERO_MS(),
    elapsedMs: ZERO_MS(),
  };
}
function bucketStats() {
  return { ...baseStats(), byModel: {}, byAgent: {} };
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
    bucket.reviewed += 1;
    bucket.outcomes[outcome] += 1;
    if (outcome === 'accepted' && (record.attempt === undefined || record.attempt === 1)) bucket.firstPass += 1;
    if (outcome === 'rework') bump(bucket.reworkReasons, shortText(record.reason) || '未说明');
    if (outcome === 'takeover') bump(bucket.takeoverReasons, shortText(record.reason) || '未说明');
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
  const mKey = modelKey(record.model || record.actualModel);
  if (!Object.prototype.hasOwnProperty.call(bucket.byModel, mKey)) bucket.byModel[mKey] = baseStats();
  addBase(bucket.byModel[mKey], record);
  const aKey = agentKey(record);
  if (!Object.prototype.hasOwnProperty.call(bucket.byAgent, aKey)) bucket.byAgent[aKey] = baseStats();
  addBase(bucket.byAgent[aKey], record);
}
function finalizeBase(bucket) {
  const reviewed = bucket.reviewed;
  bucket.firstPassRate = reviewed ? bucket.firstPass / reviewed : null;
  bucket.acceptanceRate = reviewed ? bucket.outcomes.accepted / reviewed : null;
  bucket.reworkRate = reviewed ? bucket.outcomes.rework / reviewed : null;
  bucket.takeoverRate = reviewed ? bucket.outcomes.takeover / reviewed : null;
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
