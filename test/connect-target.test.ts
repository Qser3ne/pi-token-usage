import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir,writeFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {resolveConnectAddress,verifyConnectTarget} from '../src/remote/connect.ts';
import {remoteStateDirectory} from '../src/remote/settings.ts';
import {RemoteUsageError} from '../src/remote/protocol.ts';
import {temporary} from './fixtures.ts';
const target={url:'https://stats.example.invalid/custom',token:'FIXTURE-PRIVATE-KEY'},serverId=randomUUID();
const failure=(code:string)=>(e:unknown)=>e instanceof RemoteUsageError&&e.code===code&&!String(e).includes(target.token);
// Break caught: treating an explicit URL as a bare authority or accepting unsafe authority syntax.
test('bare authorities expand once while explicit HTTPS keeps its base path',()=>{
  for(const [input,want] of [
    ['192.0.2.10','https://192.0.2.10/pi-token-usage'],
    ['stats.example.invalid:443','https://stats.example.invalid/pi-token-usage'],
    ['[2001:db8::1]:8443','https://[2001:db8::1]:8443/pi-token-usage'],
    [' https://stats.example.invalid/custom/ ','https://stats.example.invalid/custom'],
    ['https://stats.example.invalid','https://stats.example.invalid']
  ])assert.equal(resolveConnectAddress(input),want);
});
test('invalid or unsafe targets never become credential destinations',()=>{
  for(const value of ['', 'http://stats.example.invalid', 'ftp://x', 'user:secret@stats.example.invalid',
    'https://user:secret@stats.example.invalid','stats.example.invalid/path','2001:db8::1',
    'https://stats.example.invalid?','https://stats.example.invalid#','stats.example.invalid:65536',
    'stats.example.invalid\\other','https://stats.example.invalid/\nkey','stats.example.invalid?x=1'])
    assert.throws(()=>resolveConnectAddress(value),failure('configuration'),value);
});
// Break caught: registering early, sending credentials to guesses, or ignoring identity pin.
test('probe authenticates exactly the resolved identity route without creating state',async t=>{
  const root=await temporary(t),calls:string[]=[];
  const identity=await verifyConnectTarget(root,target,{fetchImpl:async(url,init)=>{
    calls.push(String(url));assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');
    assert.equal((init?.headers as any).authorization,'Bearer FIXTURE-PRIVATE-KEY');
    return new Response(JSON.stringify({version:1,serverId,serverTime:1}));
  }});
  assert.equal(identity.serverId,serverId);assert.deepEqual(calls,['https://stats.example.invalid/custom/v1/identity']);
  assert.deepEqual(await readdir(root),[]);
});
test('existing credential-free pin is enforced without changing its bytes',async t=>{
  const root=await temporary(t),dir=remoteStateDirectory(root,target.url),raw=JSON.stringify({version:1,serverId,deviceId:randomUUID(),activationAt:123});
  await mkdir(dir,{recursive:true});await writeFile(join(dir,'identity.json'),raw);
  const reply=(id:string)=>async()=>new Response(JSON.stringify({version:1,serverId:id,serverTime:1}));
  await verifyConnectTarget(root,target,{fetchImpl:reply(serverId)});
  await assert.rejects(verifyConnectTarget(root,target,{fetchImpl:reply(randomUUID())}),failure('server-identity'));
  await writeFile(join(dir,'identity.json'),'{BROKEN');
  await assert.rejects(verifyConnectTarget(root,target,{fetchImpl:()=>assert.fail('bad pin must block network')}),failure('client-identity'));
});
test('wrong auth redirects and raw fetch errors stay safe and never save config',async t=>{
  const root=await temporary(t);
  for(const [fetchImpl,code] of [
    [async()=>new Response(target.token,{status:401}),'auth'],
    [async()=>new Response('',{status:302,headers:{location:'https://other.invalid'}}),'http'],
    [async()=>{throw Error(target.token);},'network']
  ] as const)await assert.rejects(verifyConnectTarget(root,target,{fetchImpl}),failure(code));
  assert.deepEqual(await readdir(root),[]);
});
test('abort during a stalled response cancels its reader and leaves disk untouched',async t=>{
  const root=await temporary(t),controller=new AbortController();let cancelled=false;
  const pending=verifyConnectTarget(root,target,{signal:controller.signal,fetchImpl:async()=>new Response(new ReadableStream({
    start(){setImmediate(()=>controller.abort());},cancel(){cancelled=true;}
  }))});
  await assert.rejects(pending,failure('cancelled'));assert.equal(cancelled,true);assert.deepEqual(await readdir(root),[]);
});
test('five-second total deadline includes a stalled response body',async t=>{
  const root=await temporary(t);let started!:()=>void;const bodyStarted=new Promise<void>(yes=>{started=yes;});
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=verifyConnectTarget(root,target,{fetchImpl:async()=>new Response(new ReadableStream({start(){started();}}))});
  await bodyStarted;t.mock.timers.tick(5001);await assert.rejects(pending,failure('timeout'));
  assert.deepEqual(await readdir(root),[]);
});
