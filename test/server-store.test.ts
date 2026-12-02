import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { openUsageStore } from '../src/server/store.ts';
import { temporary } from './fixtures.ts';
import { recordKey } from '../src/query.ts';
import type { SyncBatch } from '../src/remote/protocol.ts';
const T=1800000000000;
function batch(serverId:string,n=10):SyncBatch{return {version:1,serverId,batchId:randomUUID(),sources:[{ref:recordKey('s'),sessionKey:recordKey('session')}],
  observations:[{eventKey:recordKey('event'),sourceRef:recordKey('s'),timestamp:T,usage:{input:n,output:0,cacheRead:0,cacheWrite:0,totalTokens:n},
    provider:'p',model:'m',kind:'assistant',boundary:'direct'}],diagnostics:[]};}
test('registration and ingestion survive reopen, retries and a second connection',async t=>{
  const path=join(await temporary(t),'ledger.db'),deviceId=randomUUID();
  let s=openUsageStore(path);const id=s.identity().serverId;
  assert.equal(s.register(deviceId,'pc',T).activationAt,T);
  assert.equal(s.register(deviceId,'pc',T+100).activationAt,T);
  const b=batch(id),ack=s.ingest(deviceId,b,T+100);
  assert.deepEqual(s.ingest(deviceId,b,T+200),ack);
  s.close();s=openUsageStore(path);t.after(()=>s.close());
  assert.equal(s.identity().serverId,id);assert.equal(s.register(deviceId,'pc',T+1000).activationAt,T);
  const other=openUsageStore(path);t.after(()=>other.close());
  assert.deepEqual(other.ingest(deviceId,b,T+2000),ack);
  const db=new DatabaseSync(path);t.after(()=>db.close());
  assert.equal((db.prepare('SELECT count(*) n FROM observations').get() as any).n,1);
});
test('conflicting payloads and invalid cutoff roll back an entire batch',async t=>{
  const path=join(await temporary(t),'ledger.db'),s=openUsageStore(path);t.after(()=>s.close());
  const d=randomUUID();s.register(d,undefined,T);
  const b=batch(s.identity().serverId);s.ingest(d,b,T);
  const conflict=structuredClone(b);conflict.observations[0].usage.input=11;
  assert.throws(()=>s.ingest(d,conflict,T));
  const bad=batch(s.identity().serverId,12);
  bad.observations.unshift({...bad.observations[0],eventKey:recordKey('new')});
  assert.throws(()=>s.ingest(d,bad,T));
  const old=batch(s.identity().serverId);old.observations[0].timestamp=T-1;
  assert.throws(()=>s.ingest(d,old,T));
  const future=batch(s.identity().serverId);future.observations[0].timestamp=T+300001;
  assert.throws(()=>s.ingest(d,future,T),e=>(e as any).code==='clock-boundary');
  const db=new DatabaseSync(path);t.after(()=>db.close());
  assert.equal((db.prepare('SELECT count(*) n FROM observations').get() as any).n,1);
  assert.equal((db.prepare('SELECT count(*) n FROM batches').get() as any).n,1);
});
test('a derived observation cannot silently overwrite its own established immutable values',async t=>{
  const s=openUsageStore(join(await temporary(t),'ledger.db'));t.after(()=>s.close());const d=randomUUID();s.register(d,undefined,T);
  const b=batch(s.identity().serverId);Object.assign(b.observations[0],{boundary:'proven-summary',kind:'toolResult',toolName:'subagent',childRefs:[]});
  s.ingest(d,b,T);
  const changed=structuredClone(b);changed.batchId=randomUUID();changed.observations[0].usage.input=20;changed.observations[0].usage.totalTokens=20;
  assert.throws(()=>s.ingest(d,changed,T));
});
test('source generation metadata cannot be reassigned after it is known',async t=>{
  const s=openUsageStore(join(await temporary(t),'ledger.db'));t.after(()=>s.close());const d=randomUUID();s.register(d,undefined,T);
  const b=batch(s.identity().serverId);b.sources[0].startedAt=T;s.ingest(d,b,T);
  const changed=structuredClone(b);changed.batchId=randomUUID();changed.sources[0].startedAt=T+1;
  assert.throws(()=>s.ingest(d,changed,T));
});
test('schema mismatch and corrupt files are never replaced',async t=>{
  const path=join(await temporary(t),'bad.db');
  const serverId=randomUUID();
  for(const version of [1,99]){
    const db=new DatabaseSync(path);db.exec('CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    db.prepare("INSERT OR REPLACE INTO metadata VALUES ('serverId',?)").run(serverId);
    db.exec('PRAGMA user_version='+version);db.close();
    assert.throws(()=>openUsageStore(path),e=>(e as any).code==='schema-version');
    const unchanged=new DatabaseSync(path);
    assert.equal((unchanged.prepare('PRAGMA user_version').get() as any).user_version,version);
    assert.equal((unchanged.prepare("SELECT value FROM metadata WHERE key='serverId'").get() as any).value,serverId);unchanged.close();
  }
  const broken=path+'.broken';await writeFile(broken,'NOT_A_DB_SECRET');assert.throws(()=>openUsageStore(broken));
});
