import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { readFileSync,writeFileSync,existsSync,mkdirSync,cpSync,realpathSync } from 'node:fs'
import { dirname,join,resolve,relative,isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { parseEnv } from 'node:util'
import { pathToFileURL } from 'node:url'
import { check,hash,open,project,review,validate } from './state.mjs'
import { selection } from '../models.js'
const here=import.meta.dirname
const data=resolve(process.env.DSH_AGENT_TRIAL_DATA||join(homedir(),'.dsh','dsh-agent-trial'))
const src=join(here,'profile')
const home=join(homedir(),'.dsh')
const dsh=process.env.DSH_INSTALL_DIR||'E:/Program Files/DSH'
const inside=(base,p)=>!relative(base,p).startsWith('..')&&!isAbsolute(relative(base,p))
function setup(dir){
  const profile=join(dir,'profiles/dispatch')
  const marker=join(profile,'trial-ready')
  if(existsSync(marker))return
  mkdirSync(join(profile,'node_modules/@local'),{recursive:true})
  cpSync(join(src,'probe'),join(profile,'node_modules/@local/probe'),{recursive:true})
  for(const name of ['package.json','cordis.patch.yml'])cpSync(join(src,name),join(profile,name))
  writeFileSync(join(profile,'cordis.yml'),'[]\n')
  writeFileSync(marker,'1')
}
function launch(cwd,workspace,dir,ledger,run){
  const conf=readFileSync(join(home,'profiles/headless/cordis.patch.yml'),'utf8').split(/^- insert:/m)[0]
  const field=k=>conf.match(new RegExp('^ +'+k+': +(.+)$','m'))?.[1]?.trim().replace(/^['"]|['"]$/g,'')
  const key=parseEnv(readFileSync(join(home,'.env'),'utf8'))[field('apiKeyEnv')]
  const endpoint=field('baseURL')
  check(key&&endpoint?.startsWith('https://'),'无法读取本机 DSH headless 模型配置')
  const base=resolve(dsh,'resources/app.asar/dsh/node_modules/@deepseek-ai')
  const exe=resolve(dsh,'DeepSeek Harness.exe')
  check(existsSync(exe),'请设置 DSH_INSTALL_DIR 指向 DSH 安装目录')
  const env={...process.env,DSH_HOME:dir,ELECTRON_RUN_AS_NODE:'1',DSH_FL_BASH:'0',
    DSH_FLASH_PRESETS_PREFER_FL_BASH:'0',DSH_TELEMETRY_DISABLED:'1',
    DSH_PERMISSION_MODE:run.jobs.some(j=>j.edit)?'workspace-write':'read-only',
    NODE_EXTRA_CA_CERTS:join(home,'certs/magpie-gw.pem'),TRIAL_ENDPOINT:endpoint,TRIAL_PROVIDER_KEY:key,
    TRIAL_LEDGER:ledger,TRIAL_WORKSPACE:workspace,TRIAL_RUN:run.requestId,
    TRIAL_MODEL:run.choice.model,TRIAL_EFFORT:run.choice.reasoningEffort,
    TRIAL_MODULE:pathToFileURL(join(here,'worker.mjs')).href}
  return new Promise((accept,reject)=>{
    const child=spawn(exe,['--expose-internals',join(base,'dsh-desktop-host/lib/cli.js').replaceAll('\\','/'),'--profile','dispatch','poc'],{
      cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe']})
    let log=''
    for(const stream of [child.stdout,child.stderr])stream.setEncoding('utf8').on('data',s=>{log=(log+s).slice(-8192)})
    child.once('error',reject)
    child.once('close',code=>{
      if(process.env.TRIAL_DIAG==='1')console.error(log.replaceAll(key,'[hidden]').replaceAll(endpoint,'[endpoint]').split('\n').filter(s=>!s.includes('    at ')).join('\n').slice(-1300))
      const error=log.match(/TRIAL_FAILURE ([^\r\n]+)/)?.[1]
      if(code===0)accept()
      else reject(Error((error||'DSH 独立宿主退出，代码 '+code).replaceAll(key,'[hidden]').replaceAll(endpoint,'[endpoint]').slice(0,300)))
    })
  })
}
function alive(pid){
  if(!pid)return false
  try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
}
function snapshot(state,run){
  return {...run,review:run.status==='completed'?undefined:review(state.cwd,run)}
}
export async function trial(name,args,{root,edit=false,codexClient=false}){
  const cwd=project(root)
  check(!inside(cwd,data)&&!inside(data,cwd)&&!inside(resolve(here,'../..'),cwd),'请选择独立业务项目，不能选择试用程序或数据目录及上级')
  const workspace=inside('E:/dsh workspace',cwd)?realpathSync.native('E:/dsh workspace'):cwd
  const dir=join(data,'ws'+hash(cwd.toLowerCase()).slice(0,16),'home')
  mkdirSync(dir,{recursive:true})
  const ledger=join(dir,'trial.sqlite')
  const db=open(ledger,cwd),state=db.state
  let lock
  try {
    const id=args.requestId
    const get=id=>db.get('run:'+id)
    if(name==='dsh_topics'){
      const pending=state.pending&&get(state.pending)
      return {ok:true,version:'0.2.0',cwd,edit,model:state.model,choice:state.choice,parent:state.parent,topics:state.topics,
        pending:pending&&{requestId:pending.requestId,status:alive(pending.pid)?pending.status:'review'},last:state.last}
    }
    check(typeof id==='string'&&/^[a-zA-Z0-9_-]{5,96}$/.test(id),'需要 5–96 位唯一请求编号')
    const prior=get(id)
    if(name==='dsh_trial_status'){
      check(prior,'找不到该请求')
      return {ok:true,...snapshot(state,prior),needsReview:state.pending===id&&!alive(prior.pid)}
    }
    lock=new DatabaseSync(join(data,'dispatch.sqlite'))
    try{lock.exec('BEGIN IMMEDIATE')}catch{throw Error('插件正在处理另一批任务，请稍后查询原请求')}
    if(name==='dsh_trial_review'){
      check(prior&&state.pending===id&&!alive(prior.pid)&&args.reviewed===true,'请先核实中断状态、写入结果和待办项')
      prior.status='reviewed'
      delete state.pending
      db.save(prior)
      return {ok:true,status:prior.status,requestId:id}
    }
    check(name==='dsh_delegate','未知工具')
    const choice=selection(args)
    check(choice.provider==='magpie' && ['low','medium','high'].includes(choice.reasoningEffort),'事项 Agent 只支持 magpie 的 low、medium、high，不会自动切换模型')
    const payload=hash(JSON.stringify({choice,jobs:args.jobs??[]}))
    if(prior){
      check(prior.payload===payload,'该请求编号已用于不同内容')
      return {ok:true,...snapshot(state,prior),replayed:true}
    }
    check(!state.pending,'已有未结束或待核实的请求 '+state.pending+'，请先查看 dsh_trial_status')
    const jobs=validate(state,args.jobs,edit)
    setup(dir)
    const stamp=new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,19).replaceAll('-','').replaceAll(':','').replace('T','-')
    const run={requestId:id,payload,jobs,choice,codexClient,status:'starting',stamp,pid:process.pid}
    state.pending=id
    state.last=id
    db.save(run)
    let error
    try{await launch(cwd,workspace,dir,ledger,run)}catch(e){error=e.message}
    const result=get(id)
    if(result.status!=='completed'){
      result.status='review'
      result.pid=null
      result.error=error||'执行未完成，须核查后再续办'
      db.put('run:'+id,result)
    }
    return {ok:result.status==='completed',...snapshot(state,result)}
  }finally{lock?.close();db.close()}
}
