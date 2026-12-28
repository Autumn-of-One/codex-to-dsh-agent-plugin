import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, lstatSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, dirname, parse } from 'node:path'

export const model = 'antdigital/deepseek-v4.1-flash-1214'
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export const norm = s => s.normalize('NFKC').trim().toLowerCase()
export const check = (v,msg) => { if (!v) throw Error(msg) }
export function project(path) {
  check(path && isAbsolute(path), '请指定绝对项目目录')
  const cwd = realpathSync.native(path)
  check(statSync(cwd).isDirectory() && cwd !== parse(cwd).root, '不能使用磁盘根目录')
  return cwd
}
export function target(root, name, allowRoot=false) {
  check(typeof name==='string' && name.length<=800 && !name.includes('\0'), '路径无效')
  check(!name.replace(/^[a-z]:[\/]/i,'').includes(':') && !/^\\/.test(name), '不允许特殊路径')
  const p=resolve(root,name), rel=relative(root,p)
  check((rel || allowRoot) && !isAbsolute(rel) && !rel.startsWith('..'), '路径越出项目')
  const parts=rel.split(/[\/]/)
  check(!parts.some(x=>/^(\.git|\.backup|\.trial-data|\.codex|\.dsh|\.env(?:\..*)?|\.ssh|\.npmrc|\.aws|\.gnupg|.*\.(pem|key|pfx))$/i.test(x) || /[. ]$/.test(x)), '受保护的路径')
  const existing=existsSync(p)?p:dirname(p)
  check(resolve(realpathSync.native(existing)).toLowerCase()===resolve(existing).toLowerCase(),'不能使用联接或别名路径')
  if(existsSync(p)){const info=lstatSync(p);check(info.isDirectory() || (info.isFile() && info.nlink===1),'不允许链接或特殊文件')}
  return {path:p,file:parts.join('/')}
}
export function fingerprint(path) {
  if(!existsSync(path))return null
  check(statSync(path).isFile() && statSync(path).size<=4*1024*1024,'文件超过 4 MiB 或不是普通文件')
  return hash(readFileSync(path))
}
export function open(file,cwd) {
  const db=new DatabaseSync(file)
  db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS ledger (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  const get=k=>{ const row=db.prepare('SELECT value FROM ledger WHERE key=?').get(k);return row&&JSON.parse(row.value) }
  const put=(k,v)=>db.prepare('INSERT OR REPLACE INTO ledger VALUES(?,?)').run(k,JSON.stringify(v))
  const state=get('project')??{cwd,model,topics:[]}
  check(state.cwd===cwd && state.model===model,'项目或模型不匹配，请核对数据目录')
  return {state,get,put,close:()=>db.close(),save(run){db.exec('BEGIN IMMEDIATE');try{put('project',state);if(run)put('run:'+run.requestId,run);db.exec('COMMIT')}catch(e){db.exec('ROLLBACK');throw e}}}
}
export function validate(state, jobs, edit) {
  check(Array.isArray(jobs)&&jobs.length>0&&jobs.length<=30,'每批需要 1–30 个事项')
  const seen=new Map(),add=(s,t)=>{check(typeof s==='string'&&s.trim()&&s.length<=100,'事项名或别名无效');const key=norm(s);check(!seen.has(key)||seen.get(key)===t,'事项名称或别名已占用');seen.set(key,t)}
  for(const t of state.topics)for(const s of [t.name,...t.aliases])add(s,t)
  const names=new Set()
  return jobs.map(j=>{
    check(typeof j.topic==='string'&&typeof j.task==='string'&&j.task.trim()&&j.task.length<=24000,'需要事项和任务原文')
    const old=seen.get(norm(j.topic));check(j.create===true?!old:!!old,old?'事项已存在，请复用':'未找到原事项。确认新事项才可 create=true')
    const topic=old||{name:j.topic.trim(),aliases:[]};check(!names.has(topic.name),'同批不能重复派发同一事项');names.add(topic.name);add(topic.name,topic)
    check(Array.isArray(j.aliases??[])&&(j.aliases??[]).length<=20,'别名无效');for(const s of j.aliases??[])add(s,topic)
    check(j.requirements===undefined||(typeof j.requirements==='string'&&j.requirements.length<=6000),'约定无效')
    check(!j.edit||edit,'本次启动为只读。需要从启动器显式开启编辑');check(Array.isArray(j.files??[])&&(j.files??[]).length<=100,'文件范围无效')
    const files=(j.files??[]).map(s=>target(state.cwd,s).file);check(!j.independent||files.length,'并行必须声明所有读写文件')
    return {topic:topic.name,task:j.task,create:!old,aliases:j.aliases??[],requirements:j.requirements,edit:j.edit===true,independent:j.independent===true,files,status:'queued',writes:[]}
  })
}
export function wave(jobs) {
  const batch=[],paths=new Set();for(const job of jobs){if(!job.independent||!job.files.length)break;const files=job.files.map(norm);if(files.some(f=>paths.has(f)))break;files.forEach(f=>paths.add(f));batch.push(job);if(batch.length===3)break}return batch.length?batch:jobs.slice(0,1)
}
export function review(cwd,run) {
  return run.jobs.flatMap(j=>j.writes.map(w=>{let current;try{current=fingerprint(target(cwd,w.file).path)}catch{current='unavailable'}return {...w,current,matchesReceipt:!!w.after&&current===w.after}}))
}
