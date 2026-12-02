import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openUsageStore } from '../src/server/store.ts';
import { temporary } from './fixtures.ts';
import { startUsageServer } from '../src/server/main.ts';
test('explicit CLI exits cleanly on SIGTERM and leaves a reopenable ledger',{timeout:6000},async t=>{
  const path=join(await temporary(t),'ledger.db');
  const child=spawn(process.execPath,['--experimental-strip-types',fileURLToPath(new URL('../src/server/main.ts',import.meta.url)),'--port','0','--db',path],
    {env:{...process.env,PI_TOKEN_USAGE_SERVER_TOKEN:'fixture-protected-test-token'},stdio:['ignore','pipe','pipe']});
  t.after(()=>child.kill('SIGKILL'));
  await new Promise<void>((yes,no)=>{let out='';child.stdout.on('data',chunk=>{out+=chunk;if(out.includes('server started'))yes();});child.on('error',no);child.on('exit',code=>{if(!out.includes('server started'))no(Error('early CLI exit '+code));});});
  const ended=new Promise<number|null>(yes=>child.once('exit',code=>yes(code)));assert.ok(child.kill('SIGTERM'));assert.equal(await ended,0);
  const store=openUsageStore(path);assert.ok(store.identity().serverId);store.close();
});
test('CLI requires explicit database and protected token; import does not listen',async t=>{
  await assert.rejects(startUsageServer([],{}));
  await assert.rejects(startUsageServer(['--db',join(await temporary(t),'unused.db')],{}));
  const running=await startUsageServer(['--host','127.0.0.1','--port','0','--db',join(await temporary(t),'ledger.db')],{PI_TOKEN_USAGE_SERVER_TOKEN:'test-protected-environment-token'});
  await running.close();await running.close();
});
