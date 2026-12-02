import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { remoteStateDirectory } from '../src/remote/settings.ts';
import { queryRemoteUsage } from '../src/remote/query-client.ts';
import { formatReport } from '../src/format.ts';
import type { RemoteQuery } from '../src/remote/protocol.ts';
const query:RemoteQuery={version:1,range:{start:0,end:100,amount:1,unit:'h'},allowedModels:[]};
test('read-only global query validates identity and reports metadata; failure is never cached',async t=>{
  const root=await temporary(t),settings={url:'https://query.example.invalid/'+randomUUID(),token:'shared-key'},serverId=randomUUID();
  let calls=0,offline=false;
  const fetchImpl=(async(url)=>{
    calls++;if(offline)throw Error('SECRET_RAW_ERROR');
    return new Response(JSON.stringify(String(url).endsWith('/identity')?{version:1,serverId,serverTime:100}:{
      scope:'current-models',range:query.range,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0},models:[],recordCount:0,warnings:[],
      remote:{serverId,generatedAt:100,devices:[{deviceId:randomUUID(),name:'pc',activationAt:10,lastUploaded:90}],diagnostics:['source-incomplete']}}));
  }) as typeof fetch;
  const r=await queryRemoteUsage(settings,query,{agentDir:root,fetchImpl});
  const text=formatReport(r);assert.match(text,/全局已上报用量/);assert.match(text,/最近上报/);assert.match(text,/覆盖/);
  offline=true;await assert.rejects(queryRemoteUsage(settings,query,{agentDir:root,fetchImpl}),e=>e instanceof Error&&!e.message.includes('SECRET'));
  offline=false;assert.equal((await queryRemoteUsage(settings,query,{agentDir:root,fetchImpl})).recordCount,0);
  assert.equal(calls,5);
});
test('five-second query deadline covers a stalled identity response body', {timeout:8000},async()=>{
  const settings={url:'https://timeout.example.invalid/'+randomUUID(),token:'shared-key'};let cancelled=false;
  const fetchImpl=(async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{'));},cancel(){cancelled=true;}}))) as typeof fetch;
  await assert.rejects(queryRemoteUsage(settings,query,{fetchImpl}),e=>(e as any).code==='timeout');assert.equal(cancelled,true);
});
test('credential-free persistent identity pin rejects a replacement server',async t=>{
  const root=await temporary(t),settings={url:'https://pin.example.invalid/'+randomUUID(),token:'shared-key'},dir=remoteStateDirectory(root,settings.url);
  await mkdir(dir,{recursive:true});await writeFile(join(dir,'identity.json'),JSON.stringify({version:1,serverId:randomUUID(),deviceId:randomUUID(),activationAt:1}));
  const fetchImpl=(async()=>new Response(JSON.stringify({version:1,serverId:randomUUID(),serverTime:100}))) as typeof fetch;
  await assert.rejects(queryRemoteUsage(settings,query,{agentDir:root,fetchImpl}),e=>(e as any).code==='server-identity');
});
