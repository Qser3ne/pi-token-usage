import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectForSync } from '../src/remote/projection.ts';
import { recordKey } from '../src/query.ts';
import type { UsageRecord, UsageScan } from '../src/types.ts';
const T=1800000000000, device={deviceId:'12345678-1234-4234-8234-123456789abc',activationAt:T};
const usage=(n:number)=>({input:n,output:0,cacheRead:0,cacheWrite:0,totalTokens:n});
const source='/PRIVATE/path.jsonl',child='/PRIVATE/child.jsonl';
const rec=(id:string,timestamp:number,n:number):UsageRecord=>({key:recordKey(id),source,kind:'assistant',timestamp,usage:usage(n),provider:'p',model:'m'});
function scan(records:UsageRecord[],start=T-1000):UsageScan{return {records,warnings:[],available:new Set([source,child]),
  sources:[{path:source,sessionKey:recordKey('parent'),startedAt:T-1000},{path:child,sessionKey:recordKey('child'),startedAt:start}]};}
test('privacy projection uploads only post-registration observations and keeps all models',()=>{
  const s=scan([rec('old',T-1,99),rec('new',T,10),{...rec('other',T+1,20),provider:'other'}]);
  s.warnings=['SECRET raw /PRIVATE path']; const a=projectForSync(s,device),b=projectForSync(s,device);
  assert.deepEqual(a,b);assert.equal(a.observations.length,2);
  assert.equal(a.observations[0].usage.totalTokens,10);assert.equal(a.observations[1].provider,'other');
  assert.doesNotMatch(JSON.stringify(a),/SECRET|PRIVATE|path\.jsonl/);
  assert.notEqual(a.sources[0].ref,projectForSync(s,{...device,deviceId:'22345678-1234-4234-8234-123456789abc'}).sources[0].ref);
});
test('Windows/POSIX copies retain event and session identity without raw paths',()=>{
  const a=scan([rec('copied',T+1,10)]),b=scan([rec('copied',T+1,10)]);
  b.sources[0].path='C:/Users/PRIVATE/session.jsonl';b.records[0].source=b.sources[0].path;
  const one=projectForSync(a,device),two=projectForSync(b,{...device,deviceId:'22345678-1234-4234-8234-123456789abc'});
  assert.equal(one.sources[0].sessionKey,two.sources[0].sessionKey);assert.equal(one.observations[0].eventKey,two.observations[0].eventKey);
  assert.doesNotMatch(JSON.stringify(two),/C:|PRIVATE|session\.jsonl/);
});
test('proven cumulative old 30 plus new 20 projects only 20; unknown boundary is excluded',()=>{
  const old={...rec('old-child',T-1,30),source:child},fresh={...rec('new-child',T+1,20),source:child};
  const summary:UsageRecord={...rec('summary',T+2,50),kind:'toolResult',toolName:'subagent',childRefs:[child],summaryKey:child,provider:undefined,model:undefined};
  const result=projectForSync(scan([old,fresh,summary]),device);
  const projected=result.observations.find(r=>r.boundary==='proven-summary')!;
  assert.equal(projected.usage.totalTokens,20);assert.equal(projected.provider,undefined);
  assert.equal(projectForSync(scan([old,fresh,summary]),device).observations.at(-1)?.eventKey,projected.eventKey);
  const missing=projectForSync(scan([summary]),device);
  assert.equal(missing.observations.length,0);assert.ok(missing.diagnostics.includes('boundary-uncertain'));
});
test('reused file path gets a new source generation but keeps an anonymous temporal alias',()=>{
  const first=scan([rec('one',T+10,1)]);
  const a=projectForSync(first,device);
  first.sources[0].sessionKey=recordKey('replacement');first.sources[0].startedAt=T+5;
  const b=projectForSync(first,device);
  assert.notEqual(a.sources[0].ref,b.sources[0].ref);
  const oldSummary={...rec('old-summary',T+2,3),kind:'toolResult',toolName:'subagent',childRefs:[source]};
  assert.equal(projectForSync({...first,records:[oldSummary]},device).observations.length,0,'a future replacement child cannot prove an older summary');
  assert.equal(a.sources[0].pathRef,b.sources[0].pathRef);
});
test('new child can use its post-activation summary; missing target remains anonymous',()=>{
  const summary:UsageRecord={...rec('summary',T+2,50),kind:'toolResult',toolName:'subagent',childRefs:[child],summaryKey:child};
  const result=projectForSync(scan([summary],T+1),device);
  assert.equal(result.observations[0].usage.totalTokens,50);
  assert.equal(result.observations[0].boundary,'proven-summary');
  assert.equal(result.observations[0].provider,undefined);
  const noChild=scan([rec('new',T+1,3)]);noChild.sources[0].parentSource='/SECRET/missing-parent';
  assert.doesNotMatch(JSON.stringify(projectForSync(noChild,device)),/SECRET|PRIVATE/);
});
