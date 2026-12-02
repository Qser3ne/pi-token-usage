import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recordKey } from '../src/query.ts';
import { openClientState } from '../src/remote/client-state.ts';
import { temporary } from './fixtures.ts';
import { digestBatch, type Registration } from '../src/remote/protocol.ts';
const target={url:'https://stats.example.invalid',token:'SECRET_SHARED_KEY'};
test('durable pending survives reopen and concurrent connection acknowledgements are digest-bound',async t=>{
  const root=await temporary(t);let state=openClientState(root,target);
  const reg:Registration={version:1,deviceId:state.deviceId,serverId:randomUUID(),serverTime:100,activationAt:100,credential:'device-secret'};
  state.bind(reg);state.enqueue({sources:[],observations:[],diagnostics:[]},1000);
  const first=state.peek()!;assert.ok(first);state.close();
  state=openClientState(root,target);t.after(()=>state.close());
  assert.equal(state.binding().activationAt,100);assert.equal(state.peek()?.batchId,first.batchId);
  const other=openClientState(root,target);t.after(()=>other.close());
  assert.throws(()=>other.ack({version:1,serverId:reg.serverId,batchId:first.batchId,digest:'a'.repeat(64)}));
  assert.equal(state.pendingCount(),1);
  other.ack({version:1,serverId:reg.serverId,batchId:first.batchId,digest:digestBatch(first)});
  assert.equal(state.pendingCount(),0);assert.equal(state.ack({version:1,serverId:reg.serverId,batchId:first.batchId,digest:digestBatch(first)}),false);
});
test('failed identity pin write does not commit a partially usable registration',async t=>{
  const state=openClientState(await temporary(t),target);t.after(()=>state.close());
  const reg:Registration={version:1,deviceId:state.deviceId,serverId:randomUUID(),serverTime:100,activationAt:100,credential:'device-secret'};
  const path=join(state.directory,'identity.json');await mkdir(path);
  assert.throws(()=>state.bind(reg));assert.equal(state.binding().activationAt,undefined);
  await rm(path,{recursive:true});state.bind(reg);assert.equal(state.binding().activationAt,100);
});
test('queue write failure rolls back seen progress and retries remain complete with bounded batches',async t=>{
  const root=await temporary(t),state=openClientState(root,target);t.after(()=>state.close());
  const reg:Registration={version:1,deviceId:state.deviceId,serverId:randomUUID(),serverTime:100,activationAt:100,credential:'device-secret'};state.bind(reg);
  const db=new DatabaseSync(join(state.directory,'state.sqlite'));t.after(()=>db.close());
  db.exec("CREATE TRIGGER reject_queue BEFORE INSERT ON pending BEGIN SELECT RAISE(ABORT,'simulated write denial'); END;");
  const sources=Array.from({length:2001},(_,i)=>({ref:recordKey(['source',i]),sessionKey:recordKey(['session',i])}));
  const observations=Array.from({length:1001},(_,i)=>({eventKey:recordKey(['event',i]),sourceRef:sources[i].ref,timestamp:100,
    usage:{input:1,output:0,cacheRead:0,cacheWrite:0,totalTokens:1},provider:'p',model:'m',kind:'assistant',boundary:'direct' as const}));
  const projection={sources,observations,diagnostics:[]};
  assert.throws(()=>state.enqueue(projection,1000));assert.equal(state.pendingCount(),0);
  db.exec('DROP TRIGGER reject_queue');state.enqueue(projection,1000);
  let sourceCount=0,eventCount=0;
  for(let batch=state.peek();batch;batch=state.peek()){
    assert.ok(batch.sources.length<=2000&&batch.observations.length<=1000&&Buffer.byteLength(JSON.stringify(batch))<=2*1024*1024);
    sourceCount+=batch.sources.length;eventCount+=batch.observations.length;
    state.ack({version:1,serverId:reg.serverId,batchId:batch.batchId,digest:digestBatch(batch)});
  }
  assert.equal(sourceCount,2001);assert.equal(eventCount,1001);
});
test('server replacement and token rotation cannot rebind or ack an old live connection',async t=>{
  const root=await temporary(t),state=openClientState(root,target);t.after(()=>state.close());
  const reg:Registration={version:1,deviceId:state.deviceId,serverId:randomUUID(),serverTime:100,activationAt:100,credential:'device-secret'};
  state.bind(reg);state.enqueue({sources:[],observations:[],diagnostics:[]},1000);const pending=state.peek()!;
  assert.throws(()=>state.bind({...reg,serverId:randomUUID()}));
  const rotated=openClientState(root,{...target,token:'NEW_SHARED_KEY'});t.after(()=>rotated.close());
  assert.throws(()=>state.ack({version:1,serverId:reg.serverId,batchId:pending.batchId,digest:digestBatch(pending)}));
  assert.equal(rotated.pendingCount(),1);assert.equal(rotated.binding().activationAt,100);
});
