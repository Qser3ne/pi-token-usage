import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { openUsageStore } from '../src/server/store.ts';
import { createUsageServer } from '../src/server/http.ts';
import { MAX_BYTES } from '../src/remote/protocol.ts';
const token='test-shared-key-not-for-production',T=1800000000000;
async function fixture(t:any){
  const store=openUsageStore(join(await temporary(t),'ledger.db'));
  const server=createUsageServer({store,registrationToken:token,now:()=>T});
  await new Promise<void>(yes=>server.listen(0,'127.0.0.1',yes));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));store.close();});
  const base='http://127.0.0.1:'+(server.address() as any).port;
  return {base,store,server};
}
const headers=(auth=token)=>({'authorization':'Bearer '+auth,'content-type':'application/json'});
test('all routes authenticate, registration is idempotent and sync credential is device-bound',async t=>{
  const {base,store}=await fixture(t);
  assert.equal((await fetch(base+'/v1/identity')).status,401);
  assert.equal((await fetch(base+'/v1/missing',{headers:headers()})).status,404);
  const identity=await (await fetch(base+'/v1/identity',{headers:headers()})).json() as any;
  assert.equal(identity.serverId,store.identity().serverId);
  const deviceId=randomUUID(),body=JSON.stringify({version:1,serverId:identity.serverId,deviceId,name:'pc'});
  const registration=await (await fetch(base+'/v1/register',{method:'POST',headers:headers(),body})).json() as any;
  const retry=await (await fetch(base+'/v1/register',{method:'POST',headers:headers(),body})).json() as any;
  assert.equal(registration.activationAt,retry.activationAt);assert.equal(registration.credential,retry.credential);
  const sync=JSON.stringify({version:1,serverId:identity.serverId,batchId:randomUUID(),sources:[],observations:[],diagnostics:[]});
  assert.equal((await fetch(base+'/v1/sync',{method:'POST',headers:{...headers(),'x-pi-device-id':deviceId},body:sync})).status,401);
  assert.equal((await fetch(base+'/v1/sync',{method:'POST',headers:{...headers(registration.credential),'x-pi-device-id':randomUUID()},body:sync})).status,401);
  assert.equal((await fetch(base+'/v1/sync',{method:'POST',headers:{...headers(registration.credential),'x-pi-device-id':deviceId},body:sync})).status,200);
});
test('chunked bodies are bounded and incomplete requests time out',async t=>{
  const {base,server}=await fixture(t);
  const status=await new Promise<number>((yes,no)=>{
    const req=request(base+'/v1/register',{method:'POST',headers:{...headers(),'transfer-encoding':'chunked'}},res=>{res.resume();yes(res.statusCode!);});
    req.on('error',no);for(let i=0;i<5;i++)req.write(' '.repeat(500000));req.end();
  });
  assert.equal(status,413);
  // Keep Node's required headersTimeout <= requestTimeout relationship.
  server.headersTimeout=25;server.requestTimeout=25;
  const slow=await new Promise<number>((yes,no)=>{
    const req=request(base+'/v1/register',{method:'POST',headers:headers()},res=>{res.resume();yes(res.statusCode!);req.destroy();});
    const timer=setTimeout(()=>{req.destroy();no(Error('timeout enforcement missing'));},4000);
    req.on('error',no);req.on('close',()=>clearTimeout(timer));req.write('{');
  });
  assert.equal(slow,408);
});
test('invalid JSON, oversized payloads, content types and stale server identity fail safely',async t=>{
  const {base,store}=await fixture(t);
  for(const [body,custom,status] of [
    ['{SECRET_SQL_PATH',headers(),400],['{}',{'authorization':'Bearer '+token,'content-type':'text/plain'},415],
    [' '.repeat(MAX_BYTES+1),headers(),413],
    [JSON.stringify({version:1,serverId:randomUUID(),deviceId:randomUUID()}),headers(),409]
  ] as const){
    const response=await fetch(base+'/v1/register',{method:'POST',headers:custom,body});
    assert.equal(response.status,status);assert.doesNotMatch(await response.text(),/SECRET|SELECT|ledger\.db|test-shared/);
  }
  const response=await fetch(base+'/v1/query',{method:'POST',headers:headers(),body:JSON.stringify({version:1,
    range:{start:T,end:T,amount:0,unit:'h'},allowedModels:[]})});
  assert.equal(response.status,200);assert.equal(((await response.json()) as any).remote.serverId,store.identity().serverId);
});
