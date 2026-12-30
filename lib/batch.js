const MODEL_SOURCES = new Set(['user', 'inherited']);
const REQUIRED_TEXT = ['provider', 'model', 'reasoningEffort', 'sessionId', 'task'];
const SEND_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'sessionId', 'parentId', 'task', 'writeScope', 'backupDir', 'duty', 'readOnlyRoot', 'timeoutSec', 'background', 'modelSource', 'schedulerId', 'codexClient']);

export class ToolInputError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ToolInputError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateBatchTasks(tasks) {
  if (!Array.isArray(tasks)) throw new ToolInputError('INVALID_TASKS', 'tasks 必须是数组');
  if (tasks.length === 0) throw new ToolInputError('EMPTY_BATCH', 'tasks 不能为空，至少提交一项任务');
  const seen = new Map();
  const copies = [];
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    if (!record(task)) throw new ToolInputError('INVALID_TASK', `tasks[${index}] 必须是对象`, { index });
    for (const key of Object.keys(task)) {
      if (!SEND_KEYS.has(key)) throw new ToolInputError('INVALID_TASK', `tasks[${index}] 包含不支持的参数 ${key}`, { index, key });
    }
    for (const key of REQUIRED_TEXT) {
      if (typeof task[key] !== 'string' || !task[key].trim()) throw new ToolInputError('INVALID_TASK', `tasks[${index}].${key} 必须是非空字符串`, { index, key });
    }
    if (task.background !== undefined && typeof task.background !== 'boolean') throw new ToolInputError('INVALID_TASK', `tasks[${index}].background 必须是布尔值`, { index, key: 'background' });
    if (task.modelSource !== undefined && !MODEL_SOURCES.has(task.modelSource)) throw new ToolInputError('INVALID_MODEL_SOURCE', `tasks[${index}].modelSource 仅支持 user 或 inherited`, { index });
    const sessionId = task.sessionId.trim();
    const key = sessionId.toLowerCase();
    if (seen.has(key)) {
      const first = seen.get(key);
      throw new ToolInputError('DUPLICATE_SESSION', `tasks 中 sessionId 重复（${sessionId}，索引 ${first} 与 ${index}）；同一会话不能并发重复派发，整批未发送`, { sessionId, indexes: [first, index] });
    }
    seen.set(key, index);
    copies.push({ ...task });
  }
  return copies;
}

function nextText(unknown, retrySafe, knownRejected) {
  if (unknown) return '结果未知：保留 requestId 并核对现场或等待原请求终态，禁止重发。';
  if (retrySafe) return '请求未受理，可修正原因后安全重试；不要重发已受理或结果未知的请求。';
  if (knownRejected) return '请求未受理，但当前诊断不建议原样重试；先修正原因。';
  return '按诊断核对现场。';
}

export function responseDiagnostic(response) {
  if (!record(response)) return { accepted: false, retrySafe: false, unknown: true, code: 'INVALID_RESPONSE', next: nextText(true, false, false) };
  const flaggedUnknown = response.unknown === true || response.outcomeUnknown === true || response.status === 'unknown' || response.status === 'timeout';
  if (response.ok === true && !flaggedUnknown && response.accepted !== false) {
    return { accepted: true, retrySafe: false, unknown: false, code: 'ACCEPTED', next: '已受理：按 requestId 等待终态并核对回执，勿重复派发。' };
  }
  let unknown = flaggedUnknown || response.accepted === true;
  let retrySafe = false;
  let knownRejected = false;
  if (!unknown) {
    const hasRequest = response.requestId !== undefined && response.requestId !== null && response.requestId !== '';
    if (hasRequest) unknown = true;
    else if (response.retrySafe === true || response.retryable === true) retrySafe = true;
    else if (response.retrySafe === false || response.retryable === false) knownRejected = true;
    else retrySafe = true;
  }
  const code = unknown ? 'OUTCOME_UNKNOWN' : retrySafe ? 'NOT_ACCEPTED' : 'NOT_RETRYABLE';
  return { accepted: false, retrySafe, unknown, code, next: nextText(unknown, retrySafe, knownRejected) };
}

export function errorDiagnostic(error) {
  const body = record(error?.body) ? error.body : record(error?.result) ? error.result : null;
  if (body) {
    const diagnostic = responseDiagnostic(body);
    if (diagnostic.accepted) return { accepted: false, retrySafe: false, unknown: true, code: 'OUTCOME_UNKNOWN', next: nextText(true, false, false) };
    if (diagnostic.retrySafe && body.retrySafe === true) return diagnostic;
    if (error.statusCode >= 500 && !diagnostic.unknown) return { accepted: false, retrySafe: false, unknown: true, code: 'OUTCOME_UNKNOWN', next: nextText(true, false, false) };
    return diagnostic;
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EADDRNOTAVAIL'].includes(error?.code)) {
    return { accepted: false, retrySafe: true, unknown: false, code: 'CONNECTION_NOT_SENT', next: '连接未建立，请求未送达，可稍后安全重试。' };
  }
  const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT';
  return { accepted: false, retrySafe: false, unknown: true, code: timeout ? 'DISPATCH_TIMEOUT' : 'OUTCOME_UNKNOWN', next: nextText(true, false, false) };
}

function responseItem(index, task, response) {
  const diagnostic = responseDiagnostic(response);
  const source = record(response) ? response : {};
  const common = { index, sessionId: source.sessionId ?? task.sessionId, retrySafe: diagnostic.retrySafe, retryable: diagnostic.retrySafe, unknown: diagnostic.unknown, code: diagnostic.code, next: diagnostic.next };
  if (diagnostic.accepted) return { ...source, ...common, ok: true, accepted: true, status: typeof source.status === 'string' && source.status ? source.status : 'accepted' };
  const raw = source.error;
  const message = typeof raw === 'string' ? raw : record(raw) && typeof raw.message === 'string' ? raw.message : typeof source.message === 'string' ? source.message : diagnostic.code;
  const item = { ...source, ...common, ok: false, accepted: false, status: source.status ?? (diagnostic.unknown ? 'unknown' : 'rejected'), error: message };
  if (record(raw)) item.errorDetail = raw;
  return item;
}

function errorItem(index, task, error) {
  const diagnostic = errorDiagnostic(error);
  const source = record(error?.body) ? error.body : record(error?.result) ? error.result : {};
  const message = typeof error?.message === 'string' && error.message ? error.message : diagnostic.code;
  const item = { ...source, index, sessionId: source.sessionId ?? task.sessionId, retrySafe: diagnostic.retrySafe, retryable: diagnostic.retrySafe, unknown: diagnostic.unknown, code: diagnostic.code, next: diagnostic.next, ok: false, accepted: false, status: source.status ?? (diagnostic.unknown ? 'unknown' : 'rejected'), error: message };
  if (record(source.error)) item.errorDetail = source.error;
  return item;
}

export async function dispatchBatch(tasks, { send, schedulerId, codexClient = true } = {}) {
  const copies = validateBatchTasks(tasks);
  if (typeof send !== 'function') throw new ToolInputError('INVALID_SENDER', 'send 必须是函数');
  const bodies = copies.map(task => {
    const body = { ...task, background: true, codexClient: codexClient === true };
    if (schedulerId !== undefined) body.schedulerId = schedulerId;
    return body;
  });
  const results = await Promise.all(bodies.map(async (body, index) => {
    try { return responseItem(index, copies[index], await send(body, index)); }
    catch (error) { return errorItem(index, copies[index], error); }
  }));
  const accepted = results.filter(item => item.accepted === true).length;
  const unknownCount = results.filter(item => item.unknown === true).length;
  const retrySafeCount = results.filter(item => item.retrySafe === true).length;
  const all = accepted === results.length;
  return {
    ok: all,
    status: all ? 'accepted' : accepted > 0 ? 'partial' : unknownCount > 0 ? 'unknown' : 'rejected',
    background: true,
    ...(schedulerId !== undefined ? { schedulerId } : {}),
    count: results.length,
    accepted,
    failed: results.length - accepted,
    unknownCount,
    retrySafeCount,
    requestIds: results.filter(item => item.accepted === true && typeof item.requestId === 'string' && item.requestId).map(item => item.requestId),
    results,
  };
}
