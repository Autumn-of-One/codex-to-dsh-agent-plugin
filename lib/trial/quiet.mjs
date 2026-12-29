// One explicit, cold child continuation per target. Public DSH events and Agent APIs only.
import {randomUUID} from 'node:crypto'
export function quietContinuations(ctx,parent,report){
 const pending=new Map()
 const off=[]
 function listen(k,fn){off.push(ctx.on(k,fn,{global:true}))}
 listen('subagent/start',e=>{
  const item=pending.get(e.id)
  if(!item||e.parentSessionId!==parent.id) return
  if(item.run) item.mixed=true
  item.run=e.runId
 })
 listen('agent/inbox/inserted',({agent,message})=>{
  const src=message.source
  const child=pending.get(agent.id)
  if(child&&child.run){
   if(src?.kind==='user'&&src.rpcId===child.requestId) child.accepted=true
   else if(['user','agent-message'].includes(src?.kind)) child.mixed=true
  }
  if(agent!==parent||src?.kind!=='subagent-settled') return
  const id=src.senderSessionId,item=pending.get(id)
  if(!item?.run||!item.accepted||item.mixed||item.handled){
   report('pass-notice',{id,tracked:!!item,accepted:item?.accepted,mixed:item?.mixed})
   return
  }
  const inbox=agent.inbox
  const pendingCount=inbox.nextTurn.length+inbox.nextStep.length
  if(agent.status==='idle'&&pendingCount!==1){
   report('pass-backlog',{id,pendingCount})
   return
  }
  const take=()=>{
   const removed=inbox.remove(message.id)
   item.handled=removed
   report('take-notice',{id,run:item.run,requestId:item.requestId,noticeId:message.id,reason:src.stopReason,removed,phase:agent.status})
  }
  // DSH emits insertion synchronously before evaluating the wake flag.
  // A maintenance microtask defers that wake until the inbox is checked again.
  try{
   if(agent.status==='idle'){
    void agent.runMaintenance(async()=>take()).catch(e=>report('guard-error',{id,reason:e.message}))
   }else take()
  }catch(e){report('guard-error',{id,reason:e.message})}
 })
 listen('subagent/end',e=>{
  const item=pending.get(e.id)
  if(item?.run===e.runId) pending.delete(e.id)
 })
 return {
  async send(id,text,requestId='probe-'+randomUUID()){
   if(pending.has(id)||ctx.get('agents').get(id))throw Error('Expected a settled child')
   const item={requestId}
   pending.set(id,item)
   try{
    const result=await ctx.get('subagents').prompt({childSessionId:id,requestId,content:[{type:'text',text}],delivery:'queue'},AbortSignal.timeout(12000))
    report('quiet-queued',{id,requestId,messageId:result.messageId})
    return requestId
   }catch(e){if(pending.get(id)===item)pending.delete(id);throw e}
  },
  get pending(){return pending.size},
  close(){for(const dispose of off)dispose();pending.clear()}
 }
}
