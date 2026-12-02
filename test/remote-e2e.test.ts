import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, appendFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { openUsageStore } from '../src/server/store.ts';
import { createUsageServer } from '../src/server/http.ts';
import { openClientState } from '../src/remote/client-state.ts';
import { createTransport } from '../src/remote/transport.ts';
import { createUploader } from '../src/remote/uploader.ts';
import { queryRemoteUsage } from '../src/remote/query-client.ts';
import { cacheHitRate } from '../src/query.ts';
const T=Date.parse('2026-11-30T15:59:59Z');
async function until(predicate:()=>boolean){for(let i=0;i<200&&!predicate();i++)await new Promise(yes=>setTimeout(yes,10));assert.ok(predicate());}
test('two agents, duplicates, offline durable capture, server restart and Shanghai midnight',async t=>{
  const root=await temporary(t),db=join(root,'ledger.db');let now=T;
  let store=openUsageStore(db),server=createUsageServer({store,registrationToken:'shared-test-key',now:()=>now});
  await new Promise<void>(yes=>server.listen(0,'127.0.0.1',yes));const port=(server.address() as any).port;
  let stopped=false;
  const stop=async()=>{if(stopped)return;stopped=true;server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));store.close();};
  t.after(stop);
  const target={url:'http://127.0.0.1:'+port,token:'shared-test-key',allowInsecureHttp:true},agents:any[]=[];
  const entry=(id:string,timestamp:number,input:number,output=0,cacheRead=0,provider='alpha')=>JSON.stringify({
    type:'message',id,timestamp:new Date(timestamp).toISOString(),message:{role:'assistant',provider,model:'m',
      content:'SECRET_CHAT_CONTENT',usage:{input,output,cacheRead,cacheWrite:0,totalTokens:input+output+cacheRead}}})+'\n';
  for(const name of ['a','b']){
    const dir=join(root,name),sessions=join(dir,'sessions'),file=join(sessions,'session.jsonl');await mkdir(sessions,{recursive:true});
    await writeFile(join(dir,'pi-token-usage.json'),JSON.stringify({remote:{...target,deviceName:name}}));
    const header=JSON.stringify({type:'session',id:'session-'+name,timestamp:new Date(T-1000).toISOString()})+'\n';
    await writeFile(file,header+entry('old-'+name,T-1,99));
    const state=openClientState(dir,target),uploader=createUploader({agentDir:dir,state,transport:createTransport(target),now:()=>now});
    uploader.refresh([sessions]);await uploader.flush();agents.push({dir,sessions,file,header,state,uploader});
  }
  t.after(async()=>{for(const a of agents){await a.uploader.dispose();a.state.close();}});
  const aUsage=entry('a-new',T,10,10,90),bUsage=entry('b-new',T,900,90,0,'beta');
  await appendFile(agents[0].file,aUsage);await appendFile(agents[1].file,bUsage);
  await Promise.all(agents.map(a=>a.uploader.flush()));
  const q=()=>({version:1 as const,range:{start:T-100,end:now,amount:1,unit:'h' as const},allowedModels:[{provider:'alpha',id:'m'},{provider:'beta',id:'m'}]});
  let report=await queryRemoteUsage(target,q(),{agentDir:agents[0].dir});
  assert.equal(report.usage.totalTokens,1100);assert.equal(cacheHitRate(report.usage),0.09);assert.equal(report.recordCount,2);
  assert.equal((await queryRemoteUsage(target,{...q(),allowedModels:[{provider:'alpha',id:'m'}]})).usage.totalTokens,110);
  await writeFile(join(agents[1].sessions,'copied-a.jsonl'),agents[0].header+aUsage);await agents[1].uploader.flush();
  assert.equal((await queryRemoteUsage(target,q())).usage.totalTokens,1100);
  let today:any;
  try{await access(new URL('../../pi-qser3ne-patch/src/rolling-token-usage.ts',import.meta.url));
    const {createRollingUsageController}=await import('../../pi-qser3ne-patch/src/rolling-token-usage.ts');
    const ctx:any={mode:'tui',hasUI:true,scopedModels:[],modelRegistry:{getAvailable:()=>q().allowedModels},sessionManager:{getSessionDir:()=>agents[0].sessions}};
    today=createRollingUsageController({agentDir:agents[0].dir,now:()=>now,collect:async()=>{throw Error('forbidden local fallback');}});
    today.start(ctx,()=>{});await until(()=>today.getText()==='1.1K CH 9.0%');
    agents[0].todayContext=ctx;
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  t.after(()=>today?.dispose());
  await stop();now=T+2000;
  await appendFile(agents[0].file,entry('offline-new',T+1500,5));
  await assert.rejects(agents[0].uploader.flush());
  assert.ok(agents[0].state.pendingCount()>0,'registered offline agent must capture before network');
  await rm(agents[0].file);
  await assert.rejects(queryRemoteUsage(target,q()));
  if(today){today.refresh(agents[0].todayContext,true);await until(()=>today.getText()==='unavailable');}
  store=openUsageStore(db);server=createUsageServer({store,registrationToken:'shared-test-key',now:()=>now});
  await new Promise<void>(yes=>server.listen(port,'127.0.0.1',yes));stopped=false;
  await agents[0].uploader.flush();
  report=await queryRemoteUsage(target,q(),{agentDir:agents[0].dir});
  assert.equal(report.usage.totalTokens,1105);assert.equal(report.recordCount,3);assert.equal(agents[0].state.binding().activationAt,T);
  if(today){today.refresh(agents[0].todayContext,true);await until(()=>today.getText()==='5 CH 0.0%');}
});
