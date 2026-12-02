import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import type {ExtensionCommandContext} from '@earendil-works/pi-coding-agent';
import {promptConnectAddress,promptConnectSecret,runConnectProbe} from '../src/connect-ui.ts';
import {RemoteUsageError} from '../src/remote/protocol.ts';
const key='FIXTURE-KEY-123',identity={version:1 as const,serverId:'00000000-0000-0000-0000-000000000001',serverTime:1};
function ui(){
  const h={component:undefined as any,options:undefined as any,doneCount:0,inputCalls:[] as any[]};
  const ctx={mode:'tui',hasUI:true,ui:{input:async(...args:any[])=>{h.inputCalls.push(args);return 'stats.example.invalid';},
    custom:(factory:any,options:any)=>new Promise(resolve=>{
      h.options=options;h.component=factory({requestRender:()=>{}},{fg:(_:string,v:string)=>v,bg:(_:string,v:string)=>v}, {},(v:any)=>{h.doneCount++;h.component?.dispose?.();resolve(v);});
    })}} as unknown as ExtensionCommandContext;
  return {h,ctx};
}
// Break caught: sending secret through native input/history or failing to abort work when modal closes.
test('secret modal displays resolved destination and auth status but never the key',async()=>{
  const {h,ctx}=ui(),pending=promptConnectSecret(ctx,'https://stats.example.invalid/custom');await tick();
  assert.equal(h.options.blocked.kind,'auth');h.component.focused=true;h.component.handleInput(key);
  const frame=h.component.render(100).join('\n');assert.match(frame,/https:\/\/stats\.example\.invalid\/custom/);assert.doesNotMatch(frame,/FIXTURE|KEY|123/);
  h.component.handleInput('\r');assert.equal(await pending,key);assert.equal(h.doneCount,1);assert.deepEqual(h.inputCalls,[]);
});
test('address prompt carries cancellation and only a public placeholder',async()=>{
  const {h,ctx}=ui(),controller=new AbortController();assert.equal(await promptConnectAddress(ctx,'https://old.invalid',controller.signal),'stats.example.invalid');
  assert.equal(h.inputCalls[0][2].signal,controller.signal);assert.equal(JSON.stringify(h.inputCalls).includes(key),false);
});
test('abort or external disposal closes a secret modal once and drops stale input',async()=>{
  for(const method of ['abort','dispose']){
    const {h,ctx}=ui(),controller=new AbortController(),pending=promptConnectSecret(ctx,'https://stats.example.invalid',controller.signal);await tick();
    h.component.handleInput(key);if(method==='abort')controller.abort();else h.component.dispose();
    assert.equal(await pending,undefined);h.component.handleInput('\r');assert.equal(h.doneCount,1);
  }
});
test('validation modal returns identity or a sanitized error and always stops loader',async()=>{
  for(const fails of [false,true]){
    const {h,ctx}=ui(),pending=runConnectProbe(ctx,async()=>{if(fails)throw Error(key);return identity;});
    if(fails)await assert.rejects(pending,e=>e instanceof RemoteUsageError&&!String(e).includes(key));
    else assert.deepEqual(await pending,identity);
    assert.equal(h.doneCount,1);
  }
});
test('kitty escape cancels a probe and cannot publish a late success',async()=>{
  const {h,ctx}=ui(),controller=new AbortController();let release!:(v:typeof identity)=>void,signal!:AbortSignal;
  const pending=runConnectProbe(ctx,s=>{signal=s;return new Promise(yes=>{release=yes;});},controller.signal);await tick();
  h.component.handleInput('\x1b[27u');assert.equal(await pending,undefined);assert.equal(signal.aborted,true);release(identity);await tick();assert.equal(h.doneCount,1);
});
test('external probe disposal cancels work, settles once and ignores a late identity',async()=>{
  const {h,ctx}=ui();let release!:(v:typeof identity)=>void,signal!:AbortSignal;
  const pending=runConnectProbe(ctx,s=>{signal=s;return new Promise(yes=>{release=yes;});});await tick();
  h.component.dispose();assert.equal(await pending,undefined);assert.equal(signal.aborted,true);
  release(identity);await tick();assert.equal(h.doneCount,1);
});
test('probe success survives the host disposing the modal after done',async()=>{
  const {h,ctx}=ui(),pending=runConnectProbe(ctx,async()=>identity);
  assert.deepEqual(await pending,identity);assert.equal(h.doneCount,1);
});
test('cancelled probe aborts work and cannot publish a delayed successful result',async()=>{
  const {h,ctx}=ui(),controller=new AbortController();let release!:(v:typeof identity)=>void,signal!:AbortSignal;
  const pending=runConnectProbe(ctx,s=>{signal=s;return new Promise(yes=>{release=yes;});},controller.signal);await tick();
  controller.abort();assert.equal(await pending,undefined);assert.equal(signal.aborted,true);release(identity);await tick();assert.equal(h.doneCount,1);
});
