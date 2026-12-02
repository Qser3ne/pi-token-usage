import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { openUsageStore } from '../src/server/store.ts';
import { createUsageServer } from '../src/server/http.ts';
import { openClientState } from '../src/remote/client-state.ts';
import { createTransport } from '../src/remote/transport.ts';
import { createUploader } from '../src/remote/uploader.ts';
import { queryGlobalUsage } from '../src/server/accounting.ts';
import { readAccountingSnapshot } from '../src/server/accounting-worker.ts';
import type { RemoteQuery } from '../src/remote/protocol.ts';

const T=1800000000000;
const query:RemoteQuery={version:1,range:{start:T,end:T+100,amount:1,unit:'h'},allowedModels:[{provider:'p',id:'m'}]};
const header=(id:string,time:number,parentSession?:string)=>JSON.stringify({type:'session',id,timestamp:new Date(time).toISOString(),parentSession})+'\n';
const entry=(id:string,time:number,n:number)=>JSON.stringify({type:'message',id,timestamp:new Date(time).toISOString(),message:{role:'assistant',provider:'p',model:'m',usage:{input:n,totalTokens:n}}})+'\n';
for(const lateParent of [false,true])for(const earlierTarget of [false,true])test(`retargeting a selected symlink to an ${earlierTarget?'earlier':'later'} target preserves its ${lateParent?'late-arriving':'initial'} parent and binds a new child correctly`,async t=>{
  if(process.platform==='win32'){t.skip('requires file-symlink privileges');return;}
  const root=await temporary(t),sessions=join(root,'sessions');await mkdir(sessions);
  const a=join(root,'a.jsonl'),b=join(root,'b.jsonl'),link=join(root,'selected.jsonl'),child=join(sessions,'child.jsonl');
  const aData=header('A',T-300)+entry('a1',T+1,10)+entry('a2',T+2,20);
  if(!lateParent)await writeFile(a,aData);
  // Both targets precede C; B's later creation time must not replace A as C's parent.
  await writeFile(b,header('B',T-(earlierTarget?400:200))+entry('b1',T+4,40));await symlink(a,link,'file');
  await writeFile(child,header('C',T,link)+entry('c1',T+3,30));
  const path=join(root,'server.db'),store=openUsageStore(path),server=createUsageServer({store,registrationToken:'test-only-key',now:()=>T});
  await new Promise<void>(yes=>server.listen(0,'127.0.0.1',yes));
  const target={url:'http://127.0.0.1:'+(server.address() as any).port,token:'test-only-key',allowInsecureHttp:true};
  const state=openClientState(root,target),uploader=createUploader({agentDir:root,state,transport:createTransport(target),now:()=>T});
  t.after(async()=>{await uploader.dispose();state.close();server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));store.close();});
  uploader.refresh([sessions,link]);await uploader.flush();
  if(lateParent){
    assert.equal((await queryGlobalUsage(store,query,{now:T+100})).usage.totalTokens,30);
    await writeFile(a,aData);await uploader.flush();
  }
  assert.equal(state.pendingCount(),0);
  assert.equal((await queryGlobalUsage(store,query,{now:T+100})).usage.totalTokens,60);
  const capacity=(error:unknown)=>(error as any).code==='component-capacity';
  assert.throws(()=>readAccountingSnapshot(path,query,T+100,{maxComponent:2}),capacity,'A has two observations plus C: the proven component contains three');
  await rm(link);await symlink(b,link,'file');await uploader.flush();
  assert.equal(state.pendingCount(),0);assert.equal(state.binding().activationAt,T);
  const report=await queryGlobalUsage(store,query,{now:T+100});assert.equal(report.usage.totalTokens,100);assert.equal(report.recordCount,4);
  assert.throws(()=>readAccountingSnapshot(path,query,T+100,{maxComponent:2}),capacity,'retargeting must not split the proven A+C component into A and B+C');
  await writeFile(join(sessions,'new-child.jsonl'),header('D',T+10,link)+entry('d1',T+11,50));await uploader.flush();
  const bounded=readAccountingSnapshot(path,query,T+100,{maxComponent:3});
  assert.equal(bounded.usage.totalTokens,150,'new D belongs to current B, never old A merely because A has a later creation time');
  assert.deepEqual(bounded.remote!.diagnostics,[],'unchanged but currently selected parent metadata must accompany a new child');
  await uploader.dispose();state.close();server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));store.close();
  const reopened=openUsageStore(path);
  try{assert.throws(()=>readAccountingSnapshot(reopened.path,query,T+100,{maxComponent:2}),capacity,'parent binding survives server restart');}
  finally{reopened.close();}
});
