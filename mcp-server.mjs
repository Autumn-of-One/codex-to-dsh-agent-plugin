import { instructions } from './lib/instructions.js';
import { sessionTitle } from './lib/session-title.js';
import { request } from 'node:http';
import { maxWaitSec, waitSeconds } from './lib/timeout.js';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { trial } from './lib/trial/controller.mjs';
import { dispatchBatch, ToolInputError, validateBatchTasks, responseDiagnostic, errorDiagnostic } from './lib/batch.js';
import { randomUUID } from 'node:crypto';

const discoveryFile = process.env.DSH_AGENT_PLUGIN_FILE || join(homedir(), '.dsh', 'dsh-agent-plugin.json');
const routes = new Map([
  ['dsh_list_sessions', '/sessions/list'], ['dsh_read_session', '/sessions/read'],
  ['dsh_send_task', '/tasks/send'], ['dsh_create_test_session', '/sessions/create-test'],
  ['dsh_topics', 'trial/topics'], ['dsh_delegate', 'trial/delegate'],
  ['dsh_trial_status', 'trial/status'], ['dsh_trial_review', 'trial/review'],
]);
// One stable scheduler identity per MCP process: never regenerate it for a retry or call.
const schedulerId = process.env.CODEX_THREAD_ID || randomUUID();
const string = { type: 'string', minLength: 1 };
const readOnlyRoot = { ...string, description: 'Absolute session cwd. Restrict this idle session to project file reads until the turn ends.' };
const projectPath = { type: 'string', minLength: 1, description: 'Absolute project directory for persistent topic work.' };
const filter = { sessionId: string, requestId: string };
const modelFields = {
  provider: { ...string, description: 'Exact provider ID for the user-selected model.' },
  model: { ...string, description: 'Use the user latest choice first. Reuse the same-conversation choice, or resume.team.model when the user selected it and the directory and live team are verified for a new conversation; otherwise ask the user. Never infer from defaults or substitute.' },
  reasoningEffort: { ...string, description: 'Codex chooses per task from dsh_list_models. Low for simple work, medium for routine changes, high for complex work when supported.' },
};
const modelKeys = Object.keys(modelFields);
const modelSource = { type: 'string', enum: ['user', 'inherited'], description: 'Optional provenance of the selected model: user means explicitly chosen by the user; inherited means reused from the verified same-conversation or live team selection.' };
const quality = { type: 'object', additionalProperties: false, required: ['outcome'], description: 'Optional review quality of a final acknowledgement. assisted accepts with supplements; superseded marks duplicate or replaced work; cancelled marks cancelled work. rework or takeover preserves evidence for follow-up instead of silently accepting.', properties: {
  outcome: { type: 'string', enum: ['accepted', 'rework', 'takeover', 'assisted', 'superseded', 'cancelled'], description: 'accepted: accepted as delivered; assisted: accepted with supplements; rework: return to original agent; takeover: took over; superseded: duplicate or replaced; cancelled: cancelled.' },
  reason: { type: 'string', description: 'Why the delivered result is accepted, assisted, needs rework, was taken over, superseded, or cancelled.' },
  attempt: { type: 'integer', minimum: 1, description: 'Positive attempt number for this reviewed result.' },
} };
const BATCH_PATH = 'batch/dispatch';
const DISPATCH_PATHS = ['/tasks/send', '/agents/create', '/sessions/create-test'];
function tool(name, path, description, properties, required = []) {
  routes.set(name, path);
  if (['/tasks/send','/agents/create','/sessions/create-test'].includes(path)) description = '先 dsh_resume 读规则，核对模型、writeScope、duty 短职责、备份与验收责任；授权内能委派的必须委派，独立无冲突的任务必须并行并传 background=true，不重复已受理请求。'+description;
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const timeoutSec = { type: 'number', minimum: 1, maximum: maxWaitSec, default: maxWaitSec };
const waitAnyTimeoutSec = { ...timeoutSec, default: 120, description: 'Optional wait in seconds; default 120. Prefer 60-180 second waits and continue with the same requestIds after a timeout without resending.' };
const background={type:'boolean',description:'Return a requestId on acceptance. Use dsh_wait_event separately for each result, verify and acknowledge.'};
const trialJob = { type:'object',additionalProperties:false,required:['topic','task'],properties:{
  topic:{...string,description:'Persistent responsibility name or existing alias.'},
  task:{...string,description:'Current request and acceptance criteria.'},
  create:{type:'boolean',description:'True only for a new responsibility after checking dsh_topics.'},
  aliases:{type:'array',items:string},requirements:{type:'string',description:'Durable user-confirmed topic requirements.'},
  edit:{type:'boolean',description:'Allow file edits for this job when user-authorized.'},
  independent:{type:'boolean',description:'Opt into parallel dispatch only for fully independent work.'},
  files:{type:'array',items:string,description:'Exact relative paths. Required for parallel execution.'},
} };
const coordination = {
  writeScope:{type:'array',items:string,description:'声明写入范围，[] 只读，文件名或目录/**，省略默认 ** 独占。只读工具限制另传 readOnlyRoot。'},
  backupDir:{...string,description:'同一任务各路共用的工作区 .backup/YYYYMMDD-HHmmss 绝对路径，首次备份不得覆盖。'},
  duty:{...string,maxLength:200,description:'可选简短职责标签，如实现、测试、文档复核；用于团队档案与监管界面，未传时新建取子名。'},
};
const sendTaskProperties = { ...modelFields, sessionId: string, parentId: string, task: string, ...coordination, readOnlyRoot, timeoutSec, background, modelSource };
const sendTaskRequired = ['sessionId', 'task', ...modelKeys];
const tools = [
  tool('dsh_resume','/resume','DSH Agent 协作第一步。Codex 必须读取返回的 instructions，用于委派、接管和验收。同时返回本项目实际状态与 delegation：pending=在途 Codex 请求数；finished=保留的已结束请求数；children=其中的子请求数；parallel=派发时本项目另有在途 Codex 请求的已结束记录数，不是真实同时运行证明；records=最近已结束记录（旧→新，全局最多 100 条，按 requestId 去重，只计 dsh-agent-codex- 前缀，ack 与重启后仍保留，不含任务正文；每项含 requestId、sessionId、可选 parentId、status、parallel、writeScope）。team 返回原团队摘要（模型、成员、职责、状态、历史替代关系及最近监管），用于复用核对与向用户报告；replaces 仅记录关联。只观察经过插件的派发，不派发、不确认、不改变计数。',{root:projectPath},['root']),
  tool('dsh_health','/health','Check bridge, session list, providers and monitor counts without starting tasks.',{}),
  tool('dsh_list_models','/models/list','先 dsh_resume 读取协作规则。List available model IDs and reasoning levels. Required before the first delegation in a new conversation. The user latest choice wins; reuse the same-conversation choice, or a user-selected resume.team.model when the directory and live team are verified for a new conversation. If no verified user selection exists, you must ask the user to select one. Codex assigns effort.',{}),
  tool('dsh_get_session_config','/sessions/config','Read the current session selection and last actual request.',{sessionId:string},['sessionId']),
  tool('dsh_set_session_config','/sessions/config/set','Set the user-selected model and Codex-assigned effort for one idle session only.',{sessionId:string,...modelFields},['sessionId',...modelKeys]),
  tool('dsh_topics','trial/topics','Legacy compatibility for existing topic work only. Lists persistent topic responsibilities for a project and existing owners; not used to route new Codex tasks.',{root:projectPath},['root']),
  tool('dsh_delegate','trial/delegate','Legacy compatibility for existing topic work only; Codex must not use it to dispatch new tasks. Dispatches to persistent DSH topic agents with the user-selected magpie model. Assign effort per batch. Use a fresh requestId and check status before retrying.',{...modelFields,root:projectPath,edit:{type:'boolean',description:'Enable edits if the user authorized file changes.'},requestId:string,jobs:{type:'array',items:trialJob,minItems:1,maxItems:30}},['root','requestId','jobs',...modelKeys]),
  tool('dsh_trial_status','trial/status','Legacy topic compatibility: inspect request state, file writes, backups and actual file contents before resuming.',{root:projectPath,requestId:string},['root','requestId']),
  tool('dsh_trial_review','trial/review','Legacy topic compatibility: after checking interrupted work and current files, unblock a reviewed request. Never replays work.',{root:projectPath,requestId:string,reviewed:{type:'boolean',const:true}},['root','requestId','reviewed']),
  tool('dsh_respond', '/events/respond', 'Resolve waiting_input with answers for every question id (selected labels or custom text), or waiting_approval with allowed-once or rejected. Decide routine questions within user scope. Never expand permissions. Use desktop to defer. Continue dsh_wait_event with original requestId.', {
    sessionId: string, eventId: string,
    decision: { type: 'string', enum: ['allowed-once', 'rejected', 'desktop'] },
    answers: { type: 'array', items: { type: 'object', required: ['id', 'selected'],
      properties: { id: string, selected: { type: 'array', items: string }, custom: string }, additionalProperties: false } },
  }, ['sessionId', 'eventId']),
  tool('dsh_watch_session', '/watches/add', 'Monitor current and future DSH turns. Follow with dsh_wait_event.', { sessionId: string }, ['sessionId']),
  tool('dsh_wait_event', '/events/wait', 'Wait for a persistent DSH result. Repeat on timeout without resending. For waiting_input or waiting_approval use dsh_respond, then resume waiting. A status=supervision event is not a final result: inspect the scene by its eventId and use dsh_review_progress. Only acknowledge final results.', { ...filter, timeoutSec }),
  tool('dsh_wait_any', '/events/wait-any', 'Wait until any requestId in this non-empty array has an event. Returns the available event or a timeout without resending any original request. Continue waiting with the same requestIds on timeout; inspect and review any supervision event by eventId. Default timeoutSec is 120 seconds; prefer 60-180 second waits, and a timeout never permits resending.', { requestIds: { type: 'array', minItems: 1, maxItems: 100, items: { ...string, description: 'Accepted requestId returned by dsh_send_task, dsh_create_agent or dsh_dispatch_batch.' }, description: 'Non-empty requestIds to wait on together, at most 100.' }, timeoutSec: waitAnyTimeoutSec }, ['requestIds']),
  tool('dsh_status', '/events/status', 'Read-only current event, request and supervision status for a project root. Daily default: pass requestIds for short incremental status by ID, since=the previous cursor, includeHistory=false; do not frequently read_session. detail:true remains compatible only for explicit history or quality review. Never dispatches, acknowledges or resends work.', { root: { ...projectPath, description: 'Absolute project directory whose current status is requested.' }, requestIds: { type: 'array', minItems: 1, maxItems: 100, items: { ...string, description: 'Request ID to include in the incremental status query.' }, description: 'Optional non-empty array of 1-100 requestIds for incremental status.' }, since: { type: 'integer', minimum: 0, description: 'Optional non-negative cursor returned by the previous status response.' }, includeHistory: { type: 'boolean', description: 'Optional. Include historical records; false is recommended for routine short status.' }, detail: { type: 'boolean', description: 'Legacy compatible full snapshot switch. Use true only for explicit history or quality review, not routine polling.' } }, ['root']),
  tool('dsh_get_events', '/events/get', 'Read unacknowledged DSH results after reconnect, including status=supervision signals to review.', filter),
  tool('dsh_ack_event', '/events/ack', 'Acknowledge a reviewed final DSH result only. Never use for status=supervision; review that with dsh_review_progress. Optionally attach structured quality: outcome accepted, assisted, rework, takeover, superseded or cancelled, with reason and positive attempt number. assisted accepts with supplements; superseded marks duplicate or replaced work; cancelled marks cancellation.', { eventId: string, quality }, ['eventId']),
  tool('dsh_review_progress', '/events/review', 'Handle a status=supervision event. Check the live progress, files and any blocker by its eventId before choosing: progress confirms a verified milestone; continue approves proceeding; correct records a correction and resets observation. Optional instruction is allowed only with action=correct. Do not use dsh_ack_event instead. Review writeScope occupancy and conflict; only if necessary safely stop the original task with dsh_stop_agent, wait for terminal status and confirm release, then send the original agent a smaller-scope task with reasoningEffort one level lower. If still stagnant, reschedule. Never blindly resend, auto-stop or take over coding.', {
    eventId: { ...string, description: 'eventId of the current status=supervision signal (not yet reviewed).' },
    action: { type: 'string', enum: ['progress', 'correct', 'continue'], description: 'progress confirms a verified milestone; correct records a correction; continue approves further work.' },
    instruction: { ...string, maxLength: 2000, description: 'Optional correction instruction (at most 2000 characters). Allowed only with action=correct; omit it for progress or continue.' },
  }, ['eventId', 'action']),
  tool('dsh_unwatch_session', '/watches/remove', 'Remove a continuous watch only. Use dsh_stop_agent for a live task and wait for terminal status.', filter, ['sessionId']),
  tool('dsh_list_watches', '/watches/list', 'List pending DSH watches and read errors.', {}),
  { name: 'dsh_list_sessions', description: 'Required project routing check, with dsh_list_agents: list DSH sessions and their current running state. Reuse the project main session across conversations; create one only when missing.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsh_read_session', description: 'Read history newest page first. Pass nextBeforeSeq as beforeSeq to get older events.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, beforeSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['sessionId'], additionalProperties: false } },
  tool('dsh_list_agents','/agents/list','Required project routing check, with dsh_list_sessions: list the Codex root and its reusable direct children, with available concurrency. Reuse child agents of the project main session; Codex schedules them independently.',{parentId:string},['parentId']),
  tool('dsh_create_agent','/agents/create','First read dsh_resume and delegate DSH-authorized work within scope. Only when no suitable reusable child exists: Codex independently schedules a new continuable child of parentId by assigning its task directly. Give a concise brief, dependencies, writeScope and acceptance criteria; dispatch all independent non-overlapping work with background:true, and batch when full. Use a unique 1-32 character lowercase name starting with a letter, then letters, digits or hyphens. Avoid lead. Reuse existing agents via dsh_send_task. Pass a short duty. Only create a replacement after verifying the original team is unrecoverable: pass replaces (the old child sessionId) and a redacted summary. Rejected requests never create records.',{...modelFields,parentId:string,name:string,title:string,task:string,...coordination,replaces:{...string,description:'仅新建替代子代理时可选：旧子代理的 sessionId，必须与原团队同项目且归属可核实；仅记录关联，不唤醒旧代理、不自动创建替身。'},readOnlyRoot,timeoutSec,background,modelSource},['parentId','name','task',...modelKeys]),
  tool('dsh_stop_agent','/agents/stop','Interrupt only a matching live Codex request. Keep waiting for final status. already_completed means the request had already reached terminal status before stopping; it is not a new completion or permission to resend. Keep the original requestId and wait for or read its terminal result.',filter,['sessionId','requestId']),
  tool('dsh_send_task','/tasks/send','First read dsh_resume and delegate DSH-authorized work within scope. Default route: send to the verified project main session, keeping small tasks there; reuse a child by sessionId and parentId. The user latest model choice wins; reuse the same-conversation choice, or a user-selected resume.team.model when the directory and live team are verified for a new conversation, otherwise ask the user. Never default or substitute. Independent non-overlapping work must be dispatched with background:true, even while the main session is busy; track each requestId separately. Wait by requestId on timeout, acknowledge reviewed final events, and return failed acceptance to the original agent for repair. Optionally set modelSource to user or inherited.',sendTaskProperties,sendTaskRequired),
  tool('dsh_dispatch_batch',BATCH_PATH,'First read dsh_resume and verify models, writeScope, duties, backup and acceptance boundaries. Submit independent non-overlapping tasks together; each task uses the dsh_send_task parameters and targets a different sessionId. MCP dispatches all items concurrently with the same schedulerId and codexClient, forcing background:true. Validation fails before any send. Each item reports acceptance or a structured diagnostic: retrySafe items were explicitly not accepted and may be retried after fixing the cause; unknown outcomes keep their requestId for inspection and must never be resent. Partial acceptance returns ok:false with per-item results.',{tasks:{type:'array',minItems:1,description:'Independent dispatch tasks, each with the same parameters as dsh_send_task. Duplicate sessionIds are rejected for the whole batch.',items:{type:'object',additionalProperties:false,required:sendTaskRequired,properties:sendTaskProperties}}},['tasks']),
  tool('dsh_create_test_session','/sessions/create-test','First read dsh_resume; delegate DSH-authorized work within scope. Create a missing project main session and dispatch its first task once. If rejected with sessionId, verify and reuse that main session. Independent tasks use background:true and separate requestIds; never resend an accepted request.',{
    ...modelFields,title:string,cwd:string,task:string,...coordination,readOnlyRoot,timeoutSec,background,modelSource,
    newMainRequested:{type:'boolean',description:'Only when the user explicitly requests a separate main session in this directory. Never use for busy sessions or retries.'},
  },['cwd','task',...modelKeys]),
];

function readDiscovery() {
  const value = JSON.parse(readFileSync(discoveryFile, 'utf8'));
  if (value.host !== '127.0.0.1' || !Number.isInteger(value.port) || typeof value.token !== 'string') {
    throw new Error('invalid DSH Agent Plugin discovery file');
  }
  return value;
}

function readDiscoveryOptional() {
  try { return readDiscovery(); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function call(path, body = {}) {
  if (path === '/sessions/create-test') body = { ...body, title: sessionTitle(body.title, body.cwd) };
  const target = readDiscovery();
  if (!target.capabilities?.coordination && (['/resume','/health'].includes(path) || body.writeScope !== undefined || body.backupDir !== undefined || (body.codexClient && ['/tasks/send','/agents/create','/sessions/create-test'].includes(path)))) throw Error('请先热加载支持接管及文件占用的 DSH 插件，未派发');
  if (body.codexClient && !target.capabilities?.projectMain) throw Error('请热加载支持项目主会话校验的 DSH Agent 插件后再委派');
  if ((path.startsWith('/agents/') || body.parentId || body.background) && !target.capabilities?.directAgents) throw Error('请热加载支持独立调度的 DSH 插件');
  if ((body.title !== undefined && !target.capabilities?.titles) || (body.beforeSeq !== undefined && !target.capabilities?.historyCursor)) {
    throw new Error('Reload the updated DSH plugin for titles and history pagination');
  }
  if (body.readOnlyRoot !== undefined && target.capabilities?.scopedReads !== true) throw new Error('Scoped reads unavailable. Reload the updated DSH plugin before dispatch.');
  if (['/tasks/send','/sessions/create-test','/sessions/config/set'].includes(path) && !target.capabilities?.modelSelection) throw Error('请先重新加载支持模型选择的 DSH 插件');
  // A long wait can exceed fetch's response header deadline.
  const timeoutMs = body.timeoutSec === undefined ? 85000 : (body.timeoutSec + 300) * 1000;
  const headers = { authorization: 'Bearer ' + target.token, 'content-type': 'application/json' };
  if (path === '/resume' || path === '/events/status') headers['x-dsh-scheduler'] = encodeURIComponent(schedulerId);
  const response = await new Promise((resolve, reject) => {
    const req = request({
      host: target.host, port: target.port, path, method: 'POST',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    }, resolve);
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  response.setEncoding('utf8');
  let data = '';
  for await (const chunk of response) data += chunk;
  const result = JSON.parse(data);
  if (response.statusCode >= 400) {
    const error = new Error(typeof result?.error === 'string' ? result.error : result?.error?.message || 'HTTP ' + response.statusCode);
    error.name = 'BridgeError';
    error.code = typeof result?.code === 'string' ? result.code : 'HTTP_' + response.statusCode;
    error.statusCode = response.statusCode;
    error.body = result;
    throw error;
  }
  return result;
}

function write(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function ok(id, result) { write({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { write({ jsonrpc: '2.0', id, error: { code, message } }); }

function validateModelSourceValue(value) {
  if (value !== undefined && value !== 'user' && value !== 'inherited') throw new ToolInputError('INVALID_MODEL_SOURCE', 'modelSource 仅支持 user 或 inherited', { field: 'modelSource' });
}
function validateQualityValue(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ToolInputError('INVALID_QUALITY', 'quality 必须是对象', { field: 'quality' });
  for (const key of Object.keys(value)) {
    if (!['outcome', 'reason', 'attempt'].includes(key)) throw new ToolInputError('INVALID_QUALITY', `quality 包含不支持的字段 ${key}`, { field: 'quality.' + key });
  }
  if (!['accepted', 'rework', 'takeover', 'assisted', 'superseded', 'cancelled'].includes(value.outcome)) throw new ToolInputError('INVALID_QUALITY', 'quality.outcome 仅支持 accepted、rework、takeover、assisted、superseded 或 cancelled', { field: 'quality.outcome' });
  if (value.reason !== undefined && typeof value.reason !== 'string') throw new ToolInputError('INVALID_QUALITY', 'quality.reason 必须是字符串', { field: 'quality.reason' });
  if (value.attempt !== undefined && (!Number.isInteger(value.attempt) || value.attempt < 1)) throw new ToolInputError('INVALID_QUALITY', 'quality.attempt 必须是正整数', { field: 'quality.attempt' });
}
function validateWaitAnyArgs(args) {
  if (!Array.isArray(args.requestIds) || args.requestIds.length === 0) throw new ToolInputError('INVALID_REQUEST_IDS', 'requestIds 必须是非空数组', { field: 'requestIds' });
  if (args.requestIds.length > 100) throw new ToolInputError('INVALID_REQUEST_IDS', 'requestIds 最多 100 个', { field: 'requestIds', maxItems: 100 });
  for (let index = 0; index < args.requestIds.length; index++) {
    if (typeof args.requestIds[index] !== 'string' || !args.requestIds[index].trim()) throw new ToolInputError('INVALID_REQUEST_IDS', `requestIds[${index}] 必须是非空字符串`, { field: 'requestIds', index });
  }
}
function validateStatusArgs(args) {
  if (typeof args.root !== 'string' || !args.root.trim()) throw new ToolInputError('INVALID_ROOT', 'root 必须是非空字符串', { field: 'root' });
  if (args.detail !== undefined && typeof args.detail !== 'boolean') throw new ToolInputError('INVALID_DETAIL', 'detail 必须是布尔值', { field: 'detail' });
  if (args.requestIds !== undefined) {
    if (!Array.isArray(args.requestIds) || args.requestIds.length === 0 || args.requestIds.length > 100) throw new ToolInputError('INVALID_REQUEST_IDS', 'requestIds 必须是包含 1 到 100 项的数组', { field: 'requestIds' });
    for (let index = 0; index < args.requestIds.length; index++) {
      if (typeof args.requestIds[index] !== 'string' || !args.requestIds[index].trim()) throw new ToolInputError('INVALID_REQUEST_IDS', `requestIds[${index}] 必须是非空字符串`, { field: 'requestIds', index });
    }
  }
  if (args.since !== undefined && (!Number.isInteger(args.since) || args.since < 0)) throw new ToolInputError('INVALID_SINCE', 'since 必须是非负整数', { field: 'since' });
  if (args.includeHistory !== undefined && typeof args.includeHistory !== 'boolean') throw new ToolInputError('INVALID_INCLUDE_HISTORY', 'includeHistory 必须是布尔值', { field: 'includeHistory' });
}
function validateReviewArgs(args) {
  if (args.instruction === undefined) return;
  if (args.action !== 'correct') throw new ToolInputError('INVALID_INSTRUCTION', 'instruction 仅 action=correct 时可用', { field: 'instruction', action: args.action });
  if (typeof args.instruction !== 'string' || !args.instruction.trim()) throw new ToolInputError('INVALID_INSTRUCTION', 'instruction 必须是非空字符串', { field: 'instruction' });
  if (Array.from(args.instruction).length > 2000) throw new ToolInputError('INVALID_INSTRUCTION', 'instruction 最多 2000 个字符', { field: 'instruction', maxLength: 2000 });
}
function terminalDiagnostic(result, requireEventId = true) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return null;
  if (requireEventId && (typeof result.eventId !== 'string' || !result.eventId)) return null;
  if (result.status !== 'unverified' && result.status !== 'failed') return null;
  let code = 'TASK_FAILED';
  if (result.status === 'unverified') code = 'EVIDENCE_MISSING';
  else if (result.verified === false && result.expected && result.actual !== undefined && result.actual !== null) code = 'MODEL_MISMATCH';
  return { ...result, diagnostic: { code, retrySafe: false } };
}
function diagnosticEnvelope(diagnostic) {
  return { ...diagnostic, retryable: diagnostic.retrySafe };
}
function terminalDispatchDiagnostic(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return null;
  if (result.status !== 'failed' && result.status !== 'unverified') return null;
  const terminal = terminalDiagnostic(result, false);
  return terminal ? { ...terminal.diagnostic, unknown: false, retryable: false } : null;
}
function dispatchFailureDiagnostic(result) {
  return terminalDispatchDiagnostic(result) ?? diagnosticEnvelope(responseDiagnostic(result));
}
function dispatchErrorDiagnostic(error) {
  const body = error?.body !== null && typeof error?.body === 'object' && !Array.isArray(error.body) ? error.body : null;
  return (body ? terminalDispatchDiagnostic(body) : null) ?? diagnosticEnvelope(errorDiagnostic(error));
}
async function runDispatchBatch(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new ToolInputError('INVALID_BATCH', '参数必须是对象');
  for (const key of Object.keys(args)) {
    if (key !== 'tasks') throw new ToolInputError('INVALID_TASK', `批次包含不支持的参数 ${key}`, { key });
  }
  const tasks = validateBatchTasks(args.tasks).map(task => ({ ...task, timeoutSec: waitSeconds(task.timeoutSec) }));
  return dispatchBatch(tasks, { send: body => call('/tasks/send', body), schedulerId, codexClient });
}
function structuredFailure(error, guidance = '', diagnostic) {
  const input = error instanceof ToolInputError;
  const message = error?.message || String(error);
  const code = typeof error?.code === 'string' && error.code ? error.code : input ? 'INVALID_INPUT' : 'TOOL_ERROR';
  const detail = { code, message };
  if (input && error.details !== undefined) detail.details = error.details;
  if (typeof error?.statusCode === 'number') detail.statusCode = error.statusCode;
  const structured = { ok: false, status: input ? 'invalid' : 'error', error: detail };
  if (diagnostic !== undefined) structured.diagnostic = diagnostic;
  return { content: [{ type: 'text', text: message + guidance }], structuredContent: structured, isError: true };
}

let codexClient = false;
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); }
  catch { return fail(null, -32700, 'Parse error'); }
  const id = message.id ?? null;
  try {
    switch (message.method) {
      case 'initialize':
        codexClient = message.params?.clientInfo?.name === 'codex-mcp-client';
        return ok(id, { protocolVersion: message.params?.protocolVersion || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'dsh-agent-plugin', version: '0.4.0' },
          instructions });
      case 'notifications/initialized':
      case 'initialized':
        return;
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools });
      case 'resources/list':
        return ok(id, { resources: [{ uri: 'dsh-agent://connection', name: 'DSH Agent connection state', mimeType: 'application/json' }] });
      case 'resources/read': {
        if (message.params?.uri !== 'dsh-agent://connection') return fail(id, -32602, 'Unknown resource');
        const descriptor = readDiscoveryOptional();
        return ok(id, { contents: [{ uri: 'dsh-agent://connection', mimeType: 'application/json', text: JSON.stringify({ connected: Boolean(descriptor), host: descriptor?.host || '127.0.0.1', port: descriptor?.port || null }) }] });
      }
      case 'tools/call': {
        const args = message.params?.arguments || {};
        const path = routes.get(message.params?.name);
        if (!path) return fail(id, -32602, 'Unknown tool');
        if (['/tasks/send','/agents/create','/sessions/create-test'].includes(path)) validateModelSourceValue(args.modelSource);
        if (path === '/events/ack' && args.quality !== undefined) validateQualityValue(args.quality);
        if (path === '/events/wait-any') validateWaitAnyArgs(args);
        if (path === '/events/status') validateStatusArgs(args);
        if (path === '/events/review') validateReviewArgs(args);
        if (['/tasks/send','/sessions/create-test','/agents/create'].includes(path)) {
          args.codexClient = codexClient;
          args.schedulerId = schedulerId;
        }
        if (['/tasks/send', '/sessions/create-test', '/agents/create','/events/wait'].includes(path)) args.timeoutSec = waitSeconds(args.timeoutSec);
        if (path === '/events/wait-any') args.timeoutSec = args.timeoutSec === undefined ? 120 : waitSeconds(args.timeoutSec);
        if (path === 'trial/delegate') {
          if (codexClient) throw Error('Codex 新任务必须使用项目主会话。先用 dsh_list_sessions、dsh_list_agents 核实并复用，仅在缺失时用 dsh_create_test_session 携首任务创建。');
          const { models } = await call('/models/list');
          if (!models.some(m => m.provider === args.provider && m.model === args.model && m.reasoningEfforts.includes(args.reasoningEffort))) throw Error('请先由用户选择可用模型，Codex 分配支持的思考等级。');
        }
        let result;
        if (path === BATCH_PATH) result = await runDispatchBatch(args);
        else result = path.startsWith('trial/')
          ? await trial(message.params.name,args,{root:args.root,edit:args.edit===true,codexClient})
          : await call(path, args);
        // Prefer newer bridge instructions; a local copy is only an offline fallback.
        if (['/resume','/models/list','/sessions/list'].includes(path) && !(typeof result?.instructions === 'string' && result.instructions.trim())) result.instructions = instructions;
        if (DISPATCH_PATHS.includes(path) && result !== null && typeof result === 'object' && !Array.isArray(result)) {
          const diagnostic = dispatchFailureDiagnostic(result);
          if (diagnostic.accepted !== true) result = { ...result, diagnostic };
        }
        let isError = result?.ok === false;
        if (['/events/wait','/events/wait-any'].includes(path)) {
          const terminal = terminalDiagnostic(result);
          if (terminal) { result = terminal; isError = false; }
        }
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError });
      }
      default:
        return fail(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    const guidance = message.params?.name === 'dsh_resume' ? '\n'+instructions : '';
    const path = routes.get(message.params?.name);
    const diagnostic = DISPATCH_PATHS.includes(path) ? dispatchErrorDiagnostic(error) : undefined;
    return ok(id, structuredFailure(error, guidance, diagnostic));
  }
});
