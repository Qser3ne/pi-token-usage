import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { openUsageStore } from '../src/server/store.ts';
import { createUsageServer } from '../src/server/http.ts';
import { openClientState } from '../src/remote/client-state.ts';
import { createTransport } from '../src/remote/transport.ts';
import { createUploader } from '../src/remote/uploader.ts';
import { queryGlobalUsage } from '../src/server/accounting.ts';

const T=1800000000000;
for(const initiallyPresent of [true,false])for(const selectedAlias of [false,true]) {
  test(`parent ${initiallyPresent?'present→absent→restored':'absent→present→absent'} with ${selectedAlias?'selected file alias':'ordinary directory'} never wedges durable uploads`,async t=>{
    if(selectedAlias&&process.platform==='win32'){t.skip('requires file-symlink privileges');return;}
    const root=await temporary(t),sessions=join(root,'sessions');await mkdir(sessions);
    const parent=join(selectedAlias?root:sessions,'parent.jsonl');
    const parentRef=selectedAlias?join(root,'parent-link.jsonl'):parent,child=join(sessions,'child.jsonl');
    if(selectedAlias)await symlink(parent,parentRef,'file');
    const parentHeader=JSON.stringify({type:'session',id:'parent-session',timestamp:new Date(T-1000).toISOString()})+'\n';
    if(initiallyPresent)await writeFile(parent,parentHeader);
    await writeFile(child,JSON.stringify({type:'session',id:'child-session',parentSession:parentRef,timestamp:new Date(T).toISOString()})+'\n');
    const store=openUsageStore(join(root,'server.db')),server=createUsageServer({store,registrationToken:'test-only-key',now:()=>T});
    await new Promise<void>(yes=>server.listen(0,'127.0.0.1',yes));
    const target={url:'http://127.0.0.1:'+(server.address() as any).port,token:'test-only-key',allowInsecureHttp:true};
    const state=openClientState(root,target),deviceId=state.deviceId;
    const uploader=createUploader({agentDir:root,state,transport:createTransport(target),now:()=>T});
    t.after(async()=>{await uploader.dispose();state.close();server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));store.close();});
    uploader.refresh(selectedAlias?[sessions,parentRef]:[sessions]);
    const coverage:Array<{present:boolean;diagnostics:string[]}>=[];
    for(let stage=0;stage<3;stage++) {
      const present=stage%2===0?initiallyPresent:!initiallyPresent;
      if(present)await writeFile(parent,parentHeader);else await rm(parent,{force:true});
      await appendFile(child,JSON.stringify({type:'message',id:'own-'+stage,timestamp:new Date(T+stage+1).toISOString(),message:{role:'assistant',provider:'p',model:'m',usage:{input:10,totalTokens:10}}})+'\n');
      await uploader.flush();
      assert.equal(state.pendingCount(),0,'all queued source and observation batches must be acknowledged');
      assert.equal(state.deviceId,deviceId);assert.equal(state.binding().activationAt,T);
      const report=await queryGlobalUsage(store,{version:1,range:{start:T,end:T+100,amount:1,unit:'h'},allowedModels:[{provider:'p',id:'m'}]},{now:T+100});
      assert.equal(report.usage.totalTokens,(stage+1)*10);assert.equal(report.recordCount,stage+1);
      if(present)assert.deepEqual(report.remote!.diagnostics,[],'known aliases preserve parent identity without false missing-source diagnostics');
      coverage.push({present,diagnostics:report.remote!.diagnostics});
    }
    for(const entry of coverage)if(!entry.present)assert.ok(entry.diagnostics.includes('source-incomplete'),'missing local parent evidence is diagnosed');
  });
}
