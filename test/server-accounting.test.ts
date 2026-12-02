import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { openUsageStore } from '../src/server/store.ts';
import { queryGlobalUsage } from '../src/server/accounting.ts';
import { readAccountingSnapshot } from '../src/server/accounting-worker.ts';
import { recordKey, cacheHitRate } from '../src/query.ts';
import type { WireObservation, RemoteQuery } from '../src/remote/protocol.ts';
const T=1800000000000;
const query:RemoteQuery={version:1,range:{start:T,end:T+100,amount:1,unit:'h'},allowedModels:[{provider:'p',id:'m'}]};
function record(id:string,source:string,input:number,output=0,read=0,time=T):WireObservation {
  return {eventKey:recordKey(id),sourceRef:recordKey(source),timestamp:time,usage:{input,output,cacheRead:read,cacheWrite:0,totalTokens:input+output+read},provider:'p',model:'m',kind:'assistant',boundary:'direct'};
}
async function setup(t:any){const s=openUsageStore(join(await temporary(t),'ledger.db'));t.after(()=>s.close());return s;}
function upload(s:ReturnType<typeof openUsageStore>,d:string,rs:WireObservation[],session='session'){
  s.register(d,undefined,T-100);
  return s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources:[...new Set(rs.map(r=>r.sourceRef))].map(ref=>({ref,sessionKey:recordKey(session+ref),startedAt:T-100})),observations:rs,diagnostics:[]},T+1000);
}
test('weighted global totals and copied events, not summed per-device reports',async t=>{
  const s=await setup(t),a=randomUUID(),b=randomUUID();
  upload(s,a,[record('a','a',10,10,90)]);upload(s,b,[record('b','b',900,90)]);
  let r=await queryGlobalUsage(s,query,{now:T+1000});assert.equal(r.usage.totalTokens,1100);assert.equal(r.recordCount,2);assert.equal(cacheHitRate(r.usage),0.09);
  upload(s,b,[record('a','copy',10,10,90)]);
  r=await queryGlobalUsage(s,query,{now:T+1000});assert.equal(r.usage.totalTokens,1100);
  assert.equal((await queryGlobalUsage(s,{...query,allowedModels:[]},{now:T+1000})).recordCount,0);
});
test('late child details and evidence before the window reconcile before model/time filtering',async t=>{
  const s=await setup(t),d=randomUUID();
  const summary={...record('sum','parent',50),timestamp:T+1,kind:'toolResult',toolName:'subagent',provider:undefined,model:undefined,
    boundary:'proven-summary' as const,childRefs:[recordKey('child')],runKey:recordKey('run')};
  upload(s,d,[summary]);
  assert.equal((await queryGlobalUsage(s,query,{now:T+1000})).recordCount,0);
  upload(s,d,[record('old','child',30,0,0,T-1),record('new','child',20,0,0,T+1)]);
  let r=await queryGlobalUsage(s,query,{now:T+1000});assert.equal(r.usage.totalTokens,20);
  const later={...summary,eventKey:recordKey('later'),timestamp:T+1000,usage:{...summary.usage,input:100,totalTokens:100}};
  upload(s,d,[later]);
  r=await queryGlobalUsage(s,query,{now:T+1000});assert.equal(r.usage.totalTokens,20);
});
test('different activation scopes do not add 50 and 20; alias generations retain old evidence',async t=>{
  const s=await setup(t),a=randomUUID(),b=randomUUID();
  const sum={...record('sum','parent',50),timestamp:T+2,kind:'toolResult',toolName:'subagent',provider:undefined,model:undefined,
    boundary:'proven-summary' as const,childRefs:[recordKey('child')],runKey:recordKey('run')};
  upload(s,a,[sum,record('old','child',30),record('new','child',20)]);
  upload(s,b,[{...sum,eventKey:recordKey('scoped'),usage:{...sum.usage,input:20,totalTokens:20}}]);
  const r=await queryGlobalUsage(s,query,{now:T+1000});assert.equal(r.usage.totalTokens,50);assert.equal(r.recordCount,2);
});
test('component cap ignores unrelated old sessions and fails explicitly rather than partial success',async t=>{
  const s=await setup(t),d=randomUUID();upload(s,d,[record('a','a',10),record('b','b',20,0,0,T-10)]);
  assert.equal(readAccountingSnapshot(s.path,query,T+1000,{maxComponent:1}).usage.totalTokens,10);
  upload(s,d,[record('c','a',30)]);
  assert.throws(()=>readAccountingSnapshot(s.path,query,T+1000,{maxComponent:1}));
});
test('inherited assistant, warmups and compaction do not hide missing child detail',async t=>{
  const s=await setup(t),d=randomUUID(),parent=record('shared','parent',10);
  const inherited={...parent,sourceRef:recordKey('child'),inherited:true};
  const warm={...record('warm','child',20),kind:'usage'},compaction={...record('compact','child',20),kind:'compaction'};
  const summary={...record('summary','parent',50),kind:'toolResult',toolName:'subagent',boundary:'proven-summary' as const,
    provider:undefined,model:undefined,childRefs:[recordKey('child')],runKey:recordKey('run')};
  upload(s,d,[parent,inherited,warm,compaction,summary]);
  const r=await queryGlobalUsage(s,query,{now:T+1000});
  assert.equal(r.usage.totalTokens,50);assert.equal(r.recordCount,3);assert.ok(r.warnings.some(w=>w.includes('差额')));
});
test('temporal aliases resolve the generation that existed at summary time',async t=>{
  const s=await setup(t),d=randomUUID();s.register(d,undefined,T-100);
  const alias=recordKey('path'),old=record('old-gen','old',10,0,0,T+1),fresh=record('new-gen','new',20,0,0,T+11);
  const summary={...record('summary','parent',10),timestamp:T+5,kind:'toolResult',toolName:'subagent',boundary:'proven-summary' as const,
    provider:undefined,model:undefined,childRefs:[alias],runKey:recordKey('run')};
  s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources:[
    {ref:old.sourceRef,sessionKey:recordKey('old-session'),pathRef:alias,startedAt:T-100},
    {ref:fresh.sourceRef,sessionKey:recordKey('new-session'),pathRef:alias,startedAt:T+10},
    {ref:summary.sourceRef,sessionKey:recordKey('parent-session'),startedAt:T-100}],observations:[old,fresh,summary],diagnostics:[]},T+1000);
  const r=await queryGlobalUsage(s,query,{now:T+1000});assert.equal(r.usage.totalTokens,30);assert.equal(r.warnings.length,0);
});
for(const undated of ['parent','child'] as const)test(`undated ${undated} does not turn an unproven parent alias into a permanent relation`,async t=>{
  const s=await setup(t),d=randomUUID(),alias=recordKey('parent-path');s.register(d,undefined,T-100);
  const a=record('a1','parent',10,0,0,T+1),b=record('a2','parent',20,0,0,T+2),c=record('c','child',30,0,0,T+3);
  s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources:[
    {ref:a.sourceRef,sessionKey:recordKey('parent-session'),pathRef:alias,...(undated==='parent'?{}:{startedAt:T-100})},
    {ref:c.sourceRef,sessionKey:recordKey('child-session'),parentRef:alias,...(undated==='child'?{}:{startedAt:T})},
  ],observations:[a,b,c],diagnostics:[]},T+1000);
  const result=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:2});
  assert.equal(result.usage.totalTokens,60);
  assert.ok(result.remote!.diagnostics.includes('source-incomplete'));
});
test('a delayed current parent-header batch resolves an unbound child without guessing from stale aliases',async t=>{
  const s=await setup(t),d=randomUUID(),alias=recordKey('selected-path');s.register(d,undefined,T-100);
  const a=record('a1','a',10,0,0,T+1),a2=record('a2','a',20,0,0,T+2),b=record('b','b',40,0,0,T+4),c=record('c','c',30,0,0,T+3);
  const send=(sources:any[],observations:WireObservation[])=>s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources,observations,diagnostics:[]},T+1000);
  send([{ref:a.sourceRef,sessionKey:recordKey('A'),pathRef:alias,startedAt:T-200}],[a,a2]);
  send([{ref:c.sourceRef,sessionKey:recordKey('C'),parentRef:alias,startedAt:T,parentGeneration:{ref:b.sourceRef,startedAt:T-300}}], [c]);
  let result=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:2});
  assert.equal(result.usage.totalTokens,60);assert.ok(result.remote!.diagnostics.includes('source-incomplete'));
  send([{ref:b.sourceRef,sessionKey:recordKey('B'),pathRef:alias,startedAt:T-300}],[b]);
  result=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:2});
  assert.equal(result.usage.totalTokens,100);assert.deepEqual(result.remote!.diagnostics,[]);
});
test('ambiguous equally-dated parent generations stay unresolved with diagnostics',async t=>{
  const s=await setup(t),d=randomUUID(),alias=recordKey('ambiguous-path');s.register(d,undefined,T-100);
  const a=record('a','a',10),b=record('b','b',20),c=record('c','c',30);
  s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources:[
    {ref:a.sourceRef,sessionKey:recordKey('A'),pathRef:alias,startedAt:T-100},
    {ref:b.sourceRef,sessionKey:recordKey('B'),pathRef:alias,startedAt:T-100},
    {ref:c.sourceRef,sessionKey:recordKey('C'),parentRef:alias,startedAt:T},
  ],observations:[a,b,c],diagnostics:[]},T+1000);
  const result=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:2});
  assert.equal(result.usage.totalTokens,60);assert.ok(result.remote!.diagnostics.includes('source-incomplete'));
});
test('the first captured generation stays pinned while its header is delayed and another target arrives',async t=>{
  const s=await setup(t),d=randomUUID(),alias=recordKey('selected-parent');s.register(d,undefined,T-100);
  const a=record('a1','a',10),a2=record('a2','a',20),b=record('b','b',40),c=record('c','c',30);
  const send=(sources:any[],observations:WireObservation[])=>s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources,observations,diagnostics:[]},T+1000);
  send([{ref:b.sourceRef,sessionKey:recordKey('B'),startedAt:T-200}],[b]);
  const child={ref:c.sourceRef,sessionKey:recordKey('C'),parentRef:alias,startedAt:T,parentGeneration:{ref:a.sourceRef,startedAt:T-300}};
  send([child],[c]);
  send([{...child,parentGeneration:{ref:b.sourceRef,startedAt:T-200}}],[]);
  const waiting=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:1});
  assert.equal(waiting.usage.totalTokens,70);assert.ok(waiting.remote!.diagnostics.includes('source-incomplete'));
  send([{ref:a.sourceRef,sessionKey:recordKey('A'),startedAt:T-300}],[a,a2]);
  const proven=readAccountingSnapshot(s.path,query,T+1000);assert.equal(proven.usage.totalTokens,100);assert.deepEqual(proven.remote!.diagnostics,[]);
  assert.throws(()=>readAccountingSnapshot(s.path,query,T+1000,{maxComponent:2}),e=>(e as any).code==='component-capacity');
});
test('captured parent date must match its actual generation header before creating an edge',async t=>{
  const s=await setup(t),d=randomUUID(),a=record('a','a',10),c=record('c','c',30);s.register(d,undefined,T-100);
  s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources:[
    {ref:a.sourceRef,sessionKey:recordKey('A'),startedAt:T-200},
    {ref:c.sourceRef,sessionKey:recordKey('C'),parentRef:recordKey('alias'),startedAt:T,parentGeneration:{ref:a.sourceRef,startedAt:T-300}},
  ],observations:[a,c],diagnostics:[]},T+1000);
  const result=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:1});
  assert.equal(result.usage.totalTokens,40);assert.ok(result.remote!.diagnostics.includes('source-incomplete'));
});
for(const together of [false,true])test(`parent headers ${together?'in the same batch':'arriving later'} are not a captured generation binding by themselves`,async t=>{
  const s=await setup(t),d=randomUUID(),a=record('a','a',10),c=record('c','c',30);s.register(d,undefined,T-100);
  const alias=recordKey('alias'),parent={ref:a.sourceRef,sessionKey:recordKey('A'),pathRef:alias,startedAt:T-200},
    child={ref:c.sourceRef,sessionKey:recordKey('C'),parentRef:alias,startedAt:T};
  const send=(sources:any[],observations:WireObservation[])=>s.ingest(d,{version:1,serverId:s.identity().serverId,batchId:randomUUID(),sources,observations,diagnostics:[]},T+1000);
  if(together)send([parent,child],[a,c]);else{send([child],[c]);send([parent],[a]);}
  const unknown=readAccountingSnapshot(s.path,query,T+1000,{maxComponent:1});
  assert.equal(unknown.usage.totalTokens,40);assert.ok(unknown.remote!.diagnostics.includes('source-incomplete'));
  send([{...child,parentGeneration:{ref:a.sourceRef,startedAt:T-200}}],[]);
  const known=readAccountingSnapshot(s.path,query,T+1000);assert.equal(known.usage.totalTokens,40);assert.deepEqual(known.remote!.diagnostics,[]);
  assert.throws(()=>readAccountingSnapshot(s.path,query,T+1000,{maxComponent:1}),e=>(e as any).code==='component-capacity');
});
test('unsafe total overflows reject rather than returning a partial report',async t=>{
  const s=await setup(t);upload(s,randomUUID(),[record('huge','a',Number.MAX_SAFE_INTEGER),record('one','b',1)]);
  await assert.rejects(queryGlobalUsage(s,query,{now:T+1000}));
});
test('four active and sixteen queued are bounded; cancellation releases slots',async t=>{
  const s=await setup(t),controller=new AbortController();
  const pending=Array.from({length:20},()=>queryGlobalUsage(s,query,{now:T+1000,signal:controller.signal}).catch(e=>e));
  await assert.rejects(queryGlobalUsage(s,query,{now:T+1000}),e=>(e as any).code==='busy');
  controller.abort();await Promise.all(pending);
  assert.equal((await queryGlobalUsage(s,query,{now:T+1000})).recordCount,0);
});
