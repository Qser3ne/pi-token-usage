import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTransport } from '../src/remote/transport.ts';
import { MAX_BYTES } from '../src/remote/protocol.ts';
import { randomUUID } from 'node:crypto';
const config={url:'https://stats.example.invalid',token:'SECRET_SHARED_KEY'};
test('transport never follows redirects and bounds JSON response bodies',async()=>{
  let init:RequestInit|undefined;
  const client=createTransport(config,(async(_url,i)=>{init=i;return new Response(JSON.stringify({version:1,serverId:randomUUID(),serverTime:100}));}) as typeof fetch);
  await client.identity();assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer SECRET_SHARED_KEY');
  const oversized=createTransport(config,(async()=>new Response(' '.repeat(MAX_BYTES+1))) as typeof fetch);
  await assert.rejects(oversized.identity());
  const redirect=createTransport(config,(async()=>new Response('',{status:302,headers:{location:'https://evil.invalid'}})) as typeof fetch);
  await assert.rejects(redirect.identity());
});
test('body cancellation closes a stalled reader, not merely the returned promise',async()=>{
  let cancelled=false;
  const client=createTransport(config,(async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{'));},cancel(){cancelled=true;}}))) as typeof fetch);
  const controller=new AbortController(),pending=client.identity(controller.signal);
  await new Promise(yes=>setImmediate(yes));controller.abort();await assert.rejects(pending);assert.equal(cancelled,true);
});
test('cancellation and untrusted errors expose no URL, body or credentials',async()=>{
  const controller=new AbortController();
  const client=createTransport(config,(async(_url,i)=>new Promise((_yes,no)=>i?.signal?.addEventListener('abort',()=>no(Error('SECRET_BODY_URL'))))) as typeof fetch);
  const result=client.identity(controller.signal);controller.abort();
  await assert.rejects(result,e=>e instanceof Error&&!/SECRET|example/.test(e.message));
});
