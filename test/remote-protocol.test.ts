import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseSyncBatch, parseRemoteQuery, parseRemoteReport, digestBatch } from '../src/remote/protocol.ts';
const id = () => randomUUID(), hash = 'a'.repeat(64);
const usage = { input: 10, output: 10, cacheRead: 90, cacheWrite: 0, totalTokens: 110 };
const query = { version: 1 as const, range: { start: 0, end: 100, amount: 1, unit: 'h' as const }, allowedModels: [{provider:'p',id:'m'}] };
const batch = () => ({ version:1 as const, serverId:id(), batchId:id(), sources:[{ref:hash,sessionKey:hash}], observations:[{
  eventKey:hash, sourceRef:hash, timestamp:100, usage:{...usage}, kind:'assistant', provider:'p',model:'m',boundary:'direct' as const}], diagnostics:[] });
test('wire validation preserves legitimate fields and canonical batch digest', () => {
  const b = batch(); assert.deepEqual(parseSyncBatch(b), b);
  assert.equal(digestBatch(b), digestBatch(JSON.parse(JSON.stringify(b))));
  assert.deepEqual(parseRemoteQuery(query), query);
  assert.deepEqual(parseRemoteQuery({...query,allowedModels:[]}).allowedModels,[]);
  assert.equal(parseRemoteQuery({...query,range:{...query.range,start:-100}}).range.start,-100);
});
test('parent generation evidence is anonymous, bounded and no newer than its child',()=>{
  const b=batch(),source={...b.sources[0],parentRef:hash,startedAt:100,parentGeneration:{ref:'b'.repeat(64),startedAt:50}};
  const withProof={...b,sources:[source]};assert.deepEqual(parseSyncBatch(withProof),withProof);
  for(const mutate of [
    (s:any)=>s.parentGeneration.ref='/private/path', (s:any)=>s.parentGeneration.startedAt=101,
    (s:any)=>s.parentGeneration.startedAt=Number.MAX_SAFE_INTEGER, (s:any)=>delete s.parentRef,
    (s:any)=>delete s.startedAt, (s:any)=>s.parentGeneration.body='SECRET',
  ]){const bad=structuredClone(withProof);mutate(bad.sources[0]);assert.throws(()=>parseSyncBatch(bad));}
});
test('wire rejects untrusted fields, unsafe numbers, controls and sizes', () => {
  for (const mutate of [
    (b:any)=>b.version=2, (b:any)=>b.observations[0].body='SECRET',
    (b:any)=>b.observations[0].timestamp=Number.MAX_SAFE_INTEGER,
    (b:any)=>b.observations[0].sourceRef='/private/path',
    (b:any)=>b.observations[0].usage.input=0.5, (b:any)=>b.observations[0].usage.input=Number.MAX_SAFE_INTEGER+1,
    (b:any)=>b.observations[0].model='bad\u001b[31m',
    (b:any)=>b.observations=Array(1001).fill(b.observations[0]),
    (b:any)=>b.sources[0].path='/private/path',
  ]) { const b=batch();mutate(b);assert.throws(()=>parseSyncBatch(b)); }
  assert.throws(()=>parseRemoteQuery({...query,allowedModels:Array(2049).fill({provider:'p',id:'m'})}));
});
test('remote response must match query scope, range, models and weighted totals', () => {
  const r = { scope:'current-models',range:query.range,usage,models:[{provider:'p',model:'m',usage,recordCount:1}],warnings:[],recordCount:1,
    remote:{serverId:id(),generatedAt:100,devices:[],diagnostics:[]} };
  assert.deepEqual(parseRemoteReport(r,query),r);
  for (const bad of [{...r,scope:undefined},{...r,range:{...query.range,end:99}},{...r,usage:{...usage,input:-1}},
    {...r,models:[{...r.models[0],model:'other'}]},{...r,usage:{...usage,totalTokens:1}},{...r,remote:{...r.remote,generatedAt:Number.MAX_SAFE_INTEGER}}]) assert.throws(()=>parseRemoteReport(bad,query));
});
