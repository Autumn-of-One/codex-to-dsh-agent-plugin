import { instructions } from './lib/instructions.js';
import { sessionTitle } from './lib/session-title.js';
import { request } from 'node:http';
import { maxWaitSec, waitSeconds } from './lib/timeout.js';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { trial } from './lib/trial/controller.mjs';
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
function tool(name, path, description, properties, required = []) {
  routes.set(name, path);
  if (['/tasks/send','/agents/create','/sessions/create-test'].includes(path)) description = '先 dsh_resume 读规则，核对模型、writeScope、duty 短职责、备份与验收责任；授权内能委派的必须委派，独立无冲突的任务必须并行并传 background=true，不重复已受理请求。'+description;
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const timeoutSec = { type: 'number', minimum: 1, maximum: maxWaitSec, default: maxWaitSec };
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
  tool('dsh_get_events', '/events/get', 'Read unacknowledged DSH results after reconnect, including status=supervision signals to review.', filter),
  tool('dsh_ack_event', '/events/ack', 'Acknowledge a reviewed final DSH result only. Never use for status=supervision; review that with dsh_review_progress.', { eventId: string }, ['eventId']),
  tool('dsh_review_progress', '/events/review', 'Handle a status=supervision event. Check the live progress, files and any blocker by its eventId before choosing: progress confirms a verified milestone; continue approves proceeding; correct records a correction and resets observation. Do not use dsh_ack_event instead. Review writeScope occupancy and conflict; only if necessary safely stop the original task with dsh_stop_agent, wait for terminal status and confirm release, then send the original agent a smaller-scope task with reasoningEffort one level lower. If still stagnant, reschedule. Never blindly resend, auto-stop or take over coding.', {
    eventId: { ...string, description: 'eventId of the current status=supervision signal (not yet reviewed).' },
    action: { type: 'string', enum: ['progress', 'correct', 'continue'], description: 'progress confirms a verified milestone; correct records a correction; continue approves further work.' },
  }, ['eventId', 'action']),
  tool('dsh_unwatch_session', '/watches/remove', 'Remove a continuous watch only. Use dsh_stop_agent for a live task and wait for terminal status.', filter, ['sessionId']),
  tool('dsh_list_watches', '/watches/list', 'List pending DSH watches and read errors.', {}),
  { name: 'dsh_list_sessions', description: 'Required project routing check, with dsh_list_agents: list DSH sessions and their current running state. Reuse the project main session across conversations; create one only when missing.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsh_read_session', description: 'Read history newest page first. Pass nextBeforeSeq as beforeSeq to get older events.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, beforeSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['sessionId'], additionalProperties: false } },
  tool('dsh_list_agents','/agents/list','Required project routing check, with dsh_list_sessions: list the Codex root and its reusable direct children, with available concurrency. Reuse child agents of the project main session; Codex schedules them independently.',{parentId:string},['parentId']),
  tool('dsh_create_agent','/agents/create','First read dsh_resume and delegate DSH-authorized work within scope. Only when no suitable reusable child exists: Codex independently schedules a new continuable child of parentId by assigning its task directly. Give a concise brief, dependencies, writeScope and acceptance criteria; dispatch all independent non-overlapping work with background:true, and batch when full. Use a unique 1-32 character lowercase name starting with a letter, then letters, digits or hyphens. Avoid lead. Reuse existing agents via dsh_send_task. Pass a short duty. Only create a replacement after verifying the original team is unrecoverable: pass replaces (the old child sessionId) and a redacted summary. Rejected requests never create records.',{...modelFields,parentId:string,name:string,title:string,task:string,...coordination,replaces:{...string,description:'仅新建替代子代理时可选：旧子代理的 sessionId，必须与原团队同项目且归属可核实；仅记录关联，不唤醒旧代理、不自动创建替身。'},readOnlyRoot,timeoutSec,background},['parentId','name','task',...modelKeys]),
  tool('dsh_stop_agent','/agents/stop','Interrupt only a matching live Codex request. Keep waiting for final status.',filter,['sessionId','requestId']),
  tool('dsh_send_task','/tasks/send','First read dsh_resume and delegate DSH-authorized work within scope. Default route: send to the verified project main session, keeping small tasks there; reuse a child by sessionId and parentId. The user latest model choice wins; reuse the same-conversation choice, or a user-selected resume.team.model when the directory and live team are verified for a new conversation, otherwise ask the user. Never default or substitute. Independent non-overlapping work must be dispatched with background:true, even while the main session is busy; track each requestId separately. Wait by requestId on timeout, acknowledge reviewed final events, and return failed acceptance to the original agent for repair.',{...modelFields,sessionId:string,parentId:string,task:string,...coordination,readOnlyRoot,timeoutSec,background},['sessionId','task',...modelKeys]),
  tool('dsh_create_test_session','/sessions/create-test','First read dsh_resume; delegate DSH-authorized work within scope. Create a missing project main session and dispatch its first task once. If rejected with sessionId, verify and reuse that main session. Independent tasks use background:true and separate requestIds; never resend an accepted request.',{
    ...modelFields,title:string,cwd:string,task:string,...coordination,readOnlyRoot,timeoutSec,background,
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
  const response = await new Promise((resolve, reject) => {
    const req = request({
      host: target.host, port: target.port, path, method: 'POST',
      headers: { authorization: 'Bearer ' + target.token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    }, resolve);
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  response.setEncoding('utf8');
  let data = '';
  for await (const chunk of response) data += chunk;
  const result = JSON.parse(data);
  if (response.statusCode >= 400) throw new Error(result.error || 'HTTP ' + response.statusCode);
  return result;
}

function write(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function ok(id, result) { write({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { write({ jsonrpc: '2.0', id, error: { code, message } }); }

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
        return ok(id, { protocolVersion: message.params?.protocolVersion || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'dsh-agent-plugin', version: '0.2.0' },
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
        if (['/tasks/send','/sessions/create-test','/agents/create'].includes(path)) {
          args.codexClient = codexClient;
          args.schedulerId = schedulerId;
        }
        if (['/tasks/send', '/sessions/create-test', '/agents/create','/events/wait'].includes(path)) args.timeoutSec = waitSeconds(args.timeoutSec);
        if (path === 'trial/delegate') {
          if (codexClient) throw Error('Codex 新任务必须使用项目主会话。先用 dsh_list_sessions、dsh_list_agents 核实并复用，仅在缺失时用 dsh_create_test_session 携首任务创建。');
          const { models } = await call('/models/list');
          if (!models.some(m => m.provider === args.provider && m.model === args.model && m.reasoningEfforts.includes(args.reasoningEffort))) throw Error('请先由用户选择可用模型，Codex 分配支持的思考等级。');
        }
        const result = path.startsWith('trial/')
          ? await trial(message.params.name,args,{root:args.root,edit:args.edit===true,codexClient})
          : await call(path, args);
        // Prefer newer bridge instructions; a local copy is only an offline fallback.
        if (['/resume','/models/list','/sessions/list'].includes(path) && !(typeof result?.instructions === 'string' && result.instructions.trim())) result.instructions = instructions;
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.ok === false });
      }
      default:
        return fail(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    const guidance = message.params?.name === 'dsh_resume' ? '\n'+instructions : '';
    return ok(id, { content: [{ type: 'text', text: (error?.message || String(error))+guidance }], isError: true });
  }
});
