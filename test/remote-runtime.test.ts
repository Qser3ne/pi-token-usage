import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createRemoteUsageRuntime } from '../src/remote/runtime.ts';
import { temporary } from './fixtures.ts';
import type { TimerDeps } from '../src/remote/uploader.ts';
class Timers {
  timeouts=new Map<any,()=>void>();intervals=new Map<any,()=>void>();unrefs=0;
  deps:TimerDeps={
    setTimeout:(callback)=>{const id={unref:()=>this.unrefs++} as any;this.timeouts.set(id,callback);return id;},
    clearTimeout:id=>{this.timeouts.delete(id);},
    setInterval:(callback)=>{const id={unref:()=>this.unrefs++} as any;this.intervals.set(id,callback);return id;},
    clearInterval:id=>{this.intervals.delete(id);},
  };
  fire(){const values=[...this.timeouts.values()];this.timeouts.clear();for(const callback of values)callback();}
}
async function until(predicate:()=>boolean){for(let i=0;i<200&&!predicate();i++)await new Promise(yes=>setTimeout(yes,5));assert.ok(predicate());}
const context=(root:string)=>({hasUI:false,mode:'print',sessionManager:{getSessionDir:()=>join(root,'custom')}} as unknown as ExtensionContext);
test('no config and malformed config neither initialize remote SQLite nor start network/timers',async t=>{
  const root=await temporary(t),timers=new Timers();let calls=0;
  const runtime=createRemoteUsageRuntime({agentDir:root,timers:timers.deps,fetchImpl:(async()=>{calls++;throw Error();}) as typeof fetch});
  runtime.start(context(root));await new Promise(yes=>setTimeout(yes,30));await runtime.dispose();
  assert.deepEqual(await readdir(root),[]);assert.equal(calls,0);assert.equal(timers.intervals.size,0);
  await writeFile(join(root,'pi-token-usage.json'),'{bad-config');
  const broken=createRemoteUsageRuntime({agentDir:root,timers:timers.deps});broken.start(context(root));
  await new Promise(yes=>setTimeout(yes,30));await broken.dispose();
  assert.deepEqual(await readdir(root),['pi-token-usage.json']);
});
test('one uploader coalesces lifecycle events, works in print and disposes unref timers',async t=>{
  const root=await temporary(t),timers=new Timers(),serverId=randomUUID(),now=1800000000000;
  await writeFile(join(root,'pi-token-usage.json'),JSON.stringify({remote:{url:'https://stats.example.invalid',token:'shared-secret'}}));
  let calls=0,synced=0;
  const fetchImpl=(async(url,init)=>{
    calls++;const body=init?.body?JSON.parse(String(init.body)):undefined;
    if(String(url).endsWith('/identity'))return new Response(JSON.stringify({version:1,serverId,serverTime:now}));
    if(String(url).endsWith('/register'))return new Response(JSON.stringify({version:1,serverId,serverTime:now,deviceId:body.deviceId,activationAt:now,credential:'device-bound'}));
    synced++;const {digestBatch}=await import('../src/remote/protocol.ts');
    return new Response(JSON.stringify({version:1,serverId,batchId:body.batchId,digest:digestBatch(body)}));
  }) as typeof fetch;
  const runtime=createRemoteUsageRuntime({agentDir:root,timers:timers.deps,fetchImpl,now:()=>now}),ctx=context(root);
  runtime.start(ctx);runtime.start(ctx);runtime.refresh(ctx);await until(()=>timers.intervals.size===1&&timers.timeouts.size===1);
  assert.equal(calls,0);timers.fire();await until(()=>synced===1);
  assert.equal(timers.intervals.size,1);assert.ok(timers.unrefs>=2);
  const oldInterval=[...timers.intervals.keys()][0];
  const {openClientState}=await import('../src/remote/client-state.ts');
  const foreign=openClientState(root,{url:'https://stats.example.invalid',token:'stale-process-token'});foreign.close();
  for(const callback of timers.intervals.values())callback();
  await until(()=>timers.timeouts.size===1);timers.fire();
  await until(()=>timers.intervals.size===1&&![...timers.intervals.keys()].includes(oldInterval));
  const previousCalls=calls;timers.fire();await until(()=>calls>previousCalls);
  await writeFile(join(root,'pi-token-usage.json'),JSON.stringify({remote:{url:'https://replacement.example.invalid',token:'new-key'}}));
  for(const callback of timers.intervals.values())callback();
  await until(()=>timers.timeouts.size===1);
  assert.equal((await readdir(join(root,'pi-token-usage','remote-v1'))).length,2);
  await runtime.dispose();assert.equal(timers.intervals.size,0);assert.equal(timers.timeouts.size,0);
});
