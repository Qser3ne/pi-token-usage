import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { temporary } from './fixtures.ts';
import { openClientState } from '../src/remote/client-state.ts';
import { digestBatch } from '../src/remote/protocol.ts';
test('two real Node processes share identity and append reliable batches without lost state',async t=>{
  const root=await temporary(t),serverId=randomUUID(),target={url:'https://process.example.invalid',token:'fixture-only-key'};
  const stateUrl=new URL('../src/remote/client-state.ts',import.meta.url).href,queryUrl=new URL('../src/query.ts',import.meta.url).href;
  const run=(name:string)=>new Promise<void>((yes,no)=>{
    const code=`import {openClientState} from ${JSON.stringify(stateUrl)};import {recordKey} from ${JSON.stringify(queryUrl)};
      const s=openClientState(process.env.TEST_AGENT,JSON.parse(process.env.TEST_TARGET));
      s.bind({version:1,deviceId:s.deviceId,serverId:process.env.TEST_SERVER,serverTime:1000,activationAt:1000,credential:'fixture-device'});
      s.enqueue({sources:[{ref:recordKey('source'),sessionKey:recordKey('session')}],observations:Array.from({length:30},(_,i)=>({
        eventKey:recordKey(process.env.TEST_NAME+i),sourceRef:recordKey('source'),timestamp:1001,usage:{input:1,output:0,cacheRead:0,cacheWrite:0,totalTokens:1},
        provider:'p',model:'m',kind:'assistant',boundary:'direct'})),diagnostics:[]},2000);s.close();`;
    const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code],{env:{...process.env,TEST_AGENT:root,TEST_SERVER:serverId,TEST_TARGET:JSON.stringify(target),TEST_NAME:name},stdio:['ignore','ignore','pipe']});
    t.after(()=>child.kill('SIGKILL'));let stderr='';child.stderr.on('data',b=>stderr+=b);child.on('error',no);child.on('close',code=>code===0?yes():no(Error(stderr)));
  });
  await Promise.all([run('a'),run('b')]);const state=openClientState(root,target);t.after(()=>state.close());
  assert.equal(state.pendingCount(),2);let observations=0;
  for(let b=state.peek();b;b=state.peek()){observations+=b.observations.length;state.ack({version:1,serverId,batchId:b.batchId,digest:digestBatch(b)});}
  assert.equal(observations,60);assert.equal(state.binding().activationAt,1000);
});
