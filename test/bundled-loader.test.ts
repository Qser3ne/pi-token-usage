import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { digestBatch } from '../src/remote/protocol.ts';
const require=createRequire(import.meta.url),repo=fileURLToPath(new URL('..',import.meta.url));
test('production-only independent extension loads in real Pi, local stays inert and remote imports SQLite lazily',async t=>{
  const bundle=process.env.PI_HOST_BUNDLE??join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'bundle','index.js');
  const host=await import(pathToFileURL(bundle).href),temp=mkdtempSync(join(tmpdir(),'token-bundled-')),previous=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR=temp;const pkg=join(temp,'package'),sessions=join(temp,'sessions');
  cpSync(join(repo,'src'),join(pkg,'src'),{recursive:true});cpSync(join(repo,'package.json'),join(pkg,'package.json'));mkdirSync(sessions);
  const serverId=randomUUID(),now=Date.now();let network=0,syncs=0;const reports:any[]=[];
  t.mock.method(globalThis,'fetch',async(url:any,init:any)=>{
    network++;const body=init.body?JSON.parse(init.body):undefined;
    if(String(url).endsWith('/identity'))return new Response(JSON.stringify({version:1,serverId,serverTime:now}));
    if(String(url).endsWith('/register'))return new Response(JSON.stringify({version:1,serverId,serverTime:now,deviceId:body.deviceId,activationAt:now,credential:'device-upload-secret'}));
    if(String(url).endsWith('/sync')){syncs++;assert.doesNotMatch(JSON.stringify(body),/PRIVATE_CHAT|today\.jsonl|shared-test-key/);
      return new Response(JSON.stringify({version:1,serverId,batchId:body.batchId,digest:digestBatch(body)}));}
    assert.ok(String(url).endsWith('/query'));
    return new Response(JSON.stringify({scope:'current-models',range:body.range,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0},
      models:[],recordCount:0,warnings:[],remote:{serverId,generatedAt:now,devices:[],diagnostics:[]}}));
  });
  let loaded:any;
  try{
    loaded=await host.discoverAndLoadExtensions([join(pkg,'src/index.ts')],temp,temp);
    assert.deepEqual(loaded.errors,[]);assert.equal(loaded.extensions.length,1);assert.equal(network,0);
    assert.deepEqual([...loaded.extensions[0].commands.keys()],['token','token-usage','token-connect']);
    loaded.runtime.appendEntry=(type:string,data:unknown)=>reports.push({type,data});
    const ctx:any={mode:'print',hasUI:false,scopedModels:[],modelRegistry:{getAvailable:()=>[{provider:'fixture',id:'m'}]},
      sessionManager:{getSessionDir:()=>sessions},ui:{notify:()=>assert.fail('print must not invoke TUI')}};
    const emit=async(name:string)=>{for(const fn of loaded.extensions[0].handlers.get(name)??[])await fn({type:name},ctx);};
    await emit('session_start');await new Promise(yes=>setTimeout(yes,30));
    assert.equal(network,0);assert.equal(existsSync(join(temp,'pi-token-usage')),false);await emit('session_shutdown');
    writeFileSync(join(temp,'pi-token-usage.json'),JSON.stringify({remote:{url:'https://statistics.example.invalid',token:'shared-test-key'}}));
    writeFileSync(join(sessions,'today.jsonl'),JSON.stringify({type:'session',id:'smoke-session',timestamp:new Date(now-1000).toISOString()})+'\n'+
      JSON.stringify({type:'message',id:'message',timestamp:new Date(now).toISOString(),message:{role:'assistant',provider:'fixture',model:'m',content:'PRIVATE_CHAT',usage:{input:10,totalTokens:10}}})+'\n');
    await emit('session_start');
    const deadline=Date.now()+5000;while(!syncs&&Date.now()<deadline)await new Promise(yes=>setTimeout(yes,10));
    assert.ok(syncs,'actual bundled loader must start the configured uploader');
    await loaded.extensions[0].commands.get('token-usage').handler('',ctx);
    assert.equal(reports.length,1);assert.ok(reports[0].data.remote);await emit('session_shutdown');
  }finally{
    if(loaded){for(const fn of loaded.extensions[0]?.handlers.get('session_shutdown')??[])await fn({type:'session_shutdown'},{});loaded.runtime.invalidate();}
    if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=previous;
    rmSync(temp,{recursive:true,force:true});
  }
});
