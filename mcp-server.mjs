import { sessionTitle } from './lib/session-title.js';
import { request } from 'node:http';
import { maxWaitSec, waitSeconds } from './lib/timeout.js';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { trial } from './lib/trial/controller.mjs';

const discoveryFile = process.env.DSH_AGENT_PLUGIN_FILE || join(homedir(), '.dsh', 'dsh-agent-plugin.json');
const routes = new Map([
  ['dsh_list_sessions', '/sessions/list'], ['dsh_read_session', '/sessions/read'],
  ['dsh_send_task', '/tasks/send'], ['dsh_create_test_session', '/sessions/create-test'],
  ['dsh_topics', 'trial/topics'], ['dsh_delegate', 'trial/delegate'],
  ['dsh_trial_status', 'trial/status'], ['dsh_trial_review', 'trial/review'],
]);
const string = { type: 'string', minLength: 1 };
const readOnlyRoot = { ...string, description: 'Absolute session cwd. Restrict this idle session to project file reads until the turn ends.' };
const projectPath = { type: 'string', minLength: 1, description: 'Absolute project directory for persistent topic work.' };
const filter = { sessionId: string, requestId: string };
const modelFields = {
  provider: { ...string, description: 'Exact provider ID for the user-selected model.' },
  model: { ...string, description: 'Ask the user once per conversation before dispatch unless they have already specified a model. Never infer from defaults or substitute.' },
  reasoningEffort: { ...string, description: 'Codex chooses per task from dsh_list_models. Low for simple work, medium for routine changes, high for complex work when supported.' },
};
const modelKeys = Object.keys(modelFields);
function tool(name, path, description, properties, required = []) {
  routes.set(name, path);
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
const tools = [
  tool('dsh_list_models','/models/list','List available model IDs and reasoning levels. Ask the user to select the model before first delegation. Codex assigns effort.',{}),
  tool('dsh_get_session_config','/sessions/config','Read the current session selection and last actual request.',{sessionId:string},['sessionId']),
  tool('dsh_set_session_config','/sessions/config/set','Set the user-selected model and Codex-assigned effort for one idle session only.',{sessionId:string,...modelFields},['sessionId',...modelKeys]),
  tool('dsh_topics','trial/topics','List persistent topic responsibilities for a project. Check before routing and reuse existing owners.',{root:projectPath},['root']),
  tool('dsh_delegate','trial/delegate','Dispatch to persistent DSH topic agents with the user-selected magpie model. Assign effort per batch. Use a fresh requestId and check status before retrying.',{...modelFields,root:projectPath,edit:{type:'boolean',description:'Enable edits if the user authorized file changes.'},requestId:string,jobs:{type:'array',items:trialJob,minItems:1,maxItems:30}},['root','requestId','jobs',...modelKeys]),
  tool('dsh_trial_status','trial/status','Inspect request state, file writes, backups and actual file contents before resuming.',{root:projectPath,requestId:string},['root','requestId']),
  tool('dsh_trial_review','trial/review','After checking interrupted work and current files, unblock a reviewed request. Never replays work.',{root:projectPath,requestId:string,reviewed:{type:'boolean',const:true}},['root','requestId','reviewed']),
  tool('dsh_respond', '/events/respond', 'Resolve waiting_input with answers for every question id (selected labels or custom text), or waiting_approval with allowed-once or rejected. Decide routine questions within user scope. Never expand permissions. Use desktop to defer. Continue dsh_wait_event with original requestId.', {
    sessionId: string, eventId: string,
    decision: { type: 'string', enum: ['allowed-once', 'rejected', 'desktop'] },
    answers: { type: 'array', items: { type: 'object', required: ['id', 'selected'],
      properties: { id: string, selected: { type: 'array', items: string }, custom: string }, additionalProperties: false } },
  }, ['sessionId', 'eventId']),
  tool('dsh_watch_session', '/watches/add', 'Monitor current and future DSH turns. Follow with dsh_wait_event.', { sessionId: string }, ['sessionId']),
  tool('dsh_wait_event', '/events/wait', 'Wait for a persistent DSH result. Repeat on timeout without resending. For waiting_input or waiting_approval use dsh_respond, then resume waiting. Only acknowledge final results.', { ...filter, timeoutSec }),
  tool('dsh_get_events', '/events/get', 'Read unacknowledged DSH results after reconnect.', filter),
  tool('dsh_ack_event', '/events/ack', 'Acknowledge a reviewed DSH result.', { eventId: string }, ['eventId']),
  tool('dsh_unwatch_session', '/watches/remove', 'Stop continuous watch or specify requestId to stop one pending task.', filter, ['sessionId']),
  tool('dsh_list_watches', '/watches/list', 'List pending DSH watches and read errors.', {}),
  { name: 'dsh_list_sessions', description: 'List DSH sessions and their current running state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsh_read_session', description: 'Read history newest page first. Pass nextBeforeSeq as beforeSeq to get older events.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, beforeSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['sessionId'], additionalProperties: false } },
  tool('dsh_list_agents','/agents/list','List the Codex root and its reusable direct children, with available concurrency.',{parentId:string},['parentId']),
  tool('dsh_create_agent','/agents/create','Codex assigns a task directly to a new continuable child of parentId. Use a unique ASCII name and optional display title. Reuse existing agents via dsh_send_task.',{...modelFields,parentId:string,name:string,title:string,task:string,readOnlyRoot,timeoutSec,background},['parentId','name','task',...modelKeys]),
  tool('dsh_stop_agent','/agents/stop','Interrupt only a matching live Codex request. Keep waiting for final status.',filter,['sessionId','requestId']),
  tool('dsh_send_task','/tasks/send','Send to an idle main session or wake a sleeping agent by sessionId and parentId. Ask for model if unspecified. Wait by requestId on timeout. Acknowledge reviewed final events.',{...modelFields,sessionId:string,parentId:string,task:string,readOnlyRoot,timeoutSec,background},['sessionId','task',...modelKeys]),
  tool('dsh_create_test_session','/sessions/create-test','Create and dispatch with the user-selected model and Codex-assigned effort. Ask user for the model if unspecified.',{...modelFields,title:string,cwd:string,task:string,readOnlyRoot,timeoutSec,background},['cwd','task',...modelKeys]),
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
          instructions: '每个新对话首次委派 DSH 前先列出可用模型，若用户未指定模型，必须询问用户。不得继承默认模型或自行替换。同一对话沿用用户选择。Codex 根据每次任务的复杂度自行分配支持的思考等级，并检查实际执行参数。' });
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
        if (['/tasks/send','/sessions/create-test','/agents/create'].includes(path)) args.codexClient = codexClient;
        if (['/tasks/send', '/sessions/create-test', '/agents/create','/events/wait'].includes(path)) args.timeoutSec = waitSeconds(args.timeoutSec);
        if (path === 'trial/delegate') {
          const { models } = await call('/models/list');
          if (!models.some(m => m.provider === args.provider && m.model === args.model && m.reasoningEfforts.includes(args.reasoningEffort))) throw Error('请先由用户选择可用模型，Codex 分配支持的思考等级。');
        }
        const result = path.startsWith('trial/')
          ? await trial(message.params.name,args,{root:args.root,edit:args.edit===true,codexClient})
          : await call(path, args);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.ok === false });
      }
      default:
        return fail(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    return ok(id, { content: [{ type: 'text', text: error?.message || String(error) }], isError: true });
  }
});
