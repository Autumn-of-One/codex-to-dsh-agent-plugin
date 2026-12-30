import { noPowerShell } from './instructions.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { project } from './trial/state.mjs';

export function scope(cwd, { writeScope, readOnlyRoot, backupDir }) {
  const root = project(cwd);
  const files = writeScope === undefined ? (readOnlyRoot === undefined ? ['**'] : []) : writeScope;
  if (!Array.isArray(files) || (readOnlyRoot !== undefined && files.length)) throw Error('writeScope 与只读要求冲突或格式错误');
  const normalized = files.map(name => {
    if (name === '**') return name;
    if (typeof name !== 'string' || /[\x00-\x1f]/.test(name)) throw Error('无效 writeScope');
    const path = name.replaceAll('\\','/');
    const dir = path.endsWith('/**');
    const base = dir ? path.slice(0,-3) : path;
    if (!base || /[*?]/.test(base) || base.replace(/^[A-Za-z]:\//,'').includes(':') ||
        base.split('/').some(p => p === '..' || /[. ]$/.test(p))) throw Error('仅允许文件、目录/** 或 **');
    const rel = relative(root, resolve(root,base));
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep)) throw Error('writeScope 越出项目');
    let current = root;
    for (const part of rel.split(sep)) {
      current = resolve(current,part);
      const stat = lstatSync(current,{throwIfNoEntry:false});
      if (!stat) break;
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) || realpathSync.native(current).toLowerCase() !== current.toLowerCase()) throw Error('请使用实际路径，不能使用链接');
      if (current === resolve(root,rel) && stat.isDirectory() !== dir) throw Error('目录须使用 /**，文件须指定文件名');
    }
    return rel.split(sep).join('/') + (dir ? '/**' : '');
  });
  if (backupDir !== undefined && (typeof backupDir !== 'string' || !isAbsolute(backupDir) || /[\x00-\x1f]/.test(backupDir) || !/[\\/]\.backup[\\/]\d{8}-\d{6}$/.test(backupDir))) throw Error('backupDir 须为工作区 .backup/YYYYMMDD-HHmmss 绝对目录');
  return { projectRoot:root, writeScope:[...new Set(normalized)], backupDir, startedAt:Date.now() };
}

function paths(w) {
  return w.writeScope.map(p => resolve(w.projectRoot,p.replace(/(^|\/)\*\*$/,'')).toLowerCase());
}
export function checkConflict(watches, next) {
  if (!next.writeScope?.length) return;
  const targets = paths(next);
  for (const w of watches) {
    if (!w.requestId || w.readOnlyRoot) continue;
    if (!w.projectRoot || !w.writeScope) throw Error('旧任务范围未知，请先核对 '+w.requestId);
    for (const a of paths(w)) for (const b of targets) {
      if (a === b || a.startsWith(b+sep) || b.startsWith(a+sep)) throw Error('写入冲突，等待原任务或调整范围 '+w.sessionId+' '+w.requestId+' '+w.writeScope.join(', '));
    }
  }
}
export function brief(w, task) {
  const boundary = w.writeScope.length ? '仅可修改 '+JSON.stringify(w.writeScope)+'。修改前按工作区规则备份并校验，已有首次备份禁止覆盖，失败即停止。'+(w.backupDir?'共用备份目录 '+w.backupDir:'') : '只读，不得写入或删除文件。';
  return ['项目 '+w.projectRoot, boundary, noPowerShell, '遵守用户授权：DSH 主会话和子 Agent 均只执行本份任务，不转派、不向别的代理发消息、不等待其他代理，遇阻向 Codex 回报；越界先报告。最终简报完成程度、修改文件、备份、验证命令与结果、遗留问题。',task].join('\n');
}

export function activity(w, agents, events, now = Date.now()) {
  const agent = agents.find(a=>a.sessionId===w.sessionId);
  const waiting = events.find(e=>e.requestIds?.includes(w.requestId) && e.status.startsWith('waiting_'));
  const status = waiting?.status || (agent?.status === 'running' ? 'running' : 'unknown');
  const last = Math.max(w.startedAt || 0, Number(agent?.lastActivity) || 0);
  const idleSec = last ? Math.max(0,Math.floor((now-last)/1000)) : null;
  const alert = waiting ? null : status==='unknown' ? '核对现场，勿重发' : idleSec>=600 ? '疑似停滞' : idleSec>=300 ? '检查进展' : null;
  return {...w,status,idleSec,alert};
}

export function sumUsage(rows) {
  const result = {};
  for (const key of ['inputTokens','outputTokens','totalTokens','cacheReadTokens']) {
    const values = rows.map(row=>row?.[key]).filter(Number.isFinite);
    result[key] = values.length ? values.reduce((a,b)=>a+b,0) : null;
  }
  return result;
}
