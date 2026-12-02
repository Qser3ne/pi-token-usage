import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile,writeFile,mkdir,readdir,stat,symlink,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readConnectConfig,saveConnectConfig} from '../src/remote/config-file.ts';
import {RemoteUsageError} from '../src/remote/protocol.ts';
import {temporary} from './fixtures.ts';
const remote={url:'https://stats.example.invalid',token:'FIXTURE-NEW-SECRET'},old='{ "remote": {"url":"https://old.invalid","token":"old-fixture"}}\n';
const isCode=(code:string)=>(e:unknown)=>e instanceof RemoteUsageError&&e.code===code&&!String(e).includes(remote.token);
async function noTemporary(root:string){
  assert.equal((await readdir(root)).some(x=>x.endsWith('.tmp')),false);
  assert.equal((await readdir(join(root,'pi-token-usage'))).some(x=>x.includes('connect.lock')),false);
}
// Break caught: writing the config directly or changing a different profile/identity file.
test('atomic save replaces remote only and leaves device state and global settings byte-identical',async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json'),state=join(root,'pi-token-usage','remote-v1','old');
  await writeFile(file,old);await writeFile(join(root,'settings.json'),'GLOBAL-UNCHANGED');await mkdir(state,{recursive:true});
  await writeFile(join(state,'state.sqlite'),'ACKNOWLEDGED-AND-PENDING');await writeFile(join(state,'identity.json'),'ID-ACTIVATION');
  const snapshot=await readConnectConfig(root);assert.equal(snapshot.raw,old);
  await saveConnectConfig(root,remote,snapshot);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{remote});
  assert.equal(await readFile(join(root,'settings.json'),'utf8'),'GLOBAL-UNCHANGED');
  assert.equal(await readFile(join(state,'state.sqlite'),'utf8'),'ACKNOWLEDGED-AND-PENDING');
  assert.equal(await readFile(join(state,'identity.json'),'utf8'),'ID-ACTIVATION');await noTemporary(root);
});
test('POSIX commit protects secret and state parents',{skip:process.platform==='win32'},async t=>{
  const root=await temporary(t),snapshot=await readConnectConfig(root);
  await saveConnectConfig(root,remote,snapshot);
  for(const [path,mode] of [[join(root,'pi-token-usage.json'),0o600],[join(root,'pi-token-usage'),0o700],[join(root,'pi-token-usage','remote-v1'),0o700]] as const)
    assert.equal((await stat(path)).mode&0o777,mode);
});
test('malformed and linked existing configuration is never silently replaced',{skip:process.platform==='win32'},async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json');await writeFile(file,'BROKEN');
  await assert.rejects(readConnectConfig(root),isCode('configuration'));
  const other=join(root,'other');await writeFile(other,old);await rename(file,file+'.bad');await symlink(other,file);
  await assert.rejects(readConnectConfig(root),isCode('configuration'));
  assert.equal(await readFile(other,'utf8'),old);
});
test('stale configuration snapshot does not overwrite an external edit',async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json');await writeFile(file,old);
  const snapshot=await readConnectConfig(root);await writeFile(file,'{}');
  await assert.rejects(saveConnectConfig(root,remote,snapshot),isCode('configuration-changed'));
  assert.equal(await readFile(file,'utf8'),'{}');
});
test('commit rechecks source after permission work and preserves newer bytes',async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json');await writeFile(file,old);const snapshot=await readConnectConfig(root);
  const run=async()=>{await writeFile(file,'{}');return {stdout:'OK'};};
  await assert.rejects(saveConnectConfig(root,remote,snapshot,{platform:'win32',run}),isCode('configuration-changed'));
  assert.equal(await readFile(file,'utf8'),'{}');await noTemporary(root);
});
test('an existing setup lock is busy and never force-deleted',async t=>{
  const root=await temporary(t),snapshot=await readConnectConfig(root),dir=join(root,'pi-token-usage');await mkdir(dir);
  await writeFile(join(dir,'.token-connect.lock'),'OTHER-OWNER');
  await assert.rejects(saveConnectConfig(root,remote,snapshot),isCode('configuration-busy'));
  assert.equal(await readFile(join(dir,'.token-connect.lock'),'utf8'),'OTHER-OWNER');
  await assert.rejects(readFile(join(root,'pi-token-usage.json')),{code:'ENOENT'});
});
test('rename failure leaves exact old bytes and removes the private temp and lock',async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json');await writeFile(file,old);
  await assert.rejects(saveConnectConfig(root,remote,await readConnectConfig(root),{rename:async()=>{throw Error(remote.token);}}),isCode('configuration-write'));
  assert.equal(await readFile(file,'utf8'),old);await noTemporary(root);
});
test('permission failure never commits or writes secret bytes',async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json');await writeFile(file,old);
  await assert.rejects(saveConnectConfig(root,remote,await readConnectConfig(root),{platform:'win32',run:async()=>{throw Error(remote.token);}}),isCode('configuration-permissions'));
  assert.equal(await readFile(file,'utf8'),old);
});
test('Windows protection is requested before the first secret write',async t=>{
  const root=await temporary(t);let files=0;
  await saveConnectConfig(root,remote,await readConnectConfig(root),{platform:'win32',run:async(_exe,args,options)=>{
    assert.equal(JSON.stringify([args,options.env]).includes(remote.token),false);
    if(options.env.PI_USAGE_ACL_KIND==='file'){
      files++;assert.equal(await readFile(options.env.PI_USAGE_ACL_PATH!,'utf8'),'');
    }
    return {stdout:'OK'};
  }});
  assert.ok(files>0);assert.equal(JSON.parse(await readFile(join(root,'pi-token-usage.json'),'utf8')).remote.token,remote.token);
});
test('abort during permissions cleans up without replacing old configuration',async t=>{
  const root=await temporary(t),file=join(root,'pi-token-usage.json'),controller=new AbortController();await writeFile(file,old);
  await assert.rejects(saveConnectConfig(root,remote,await readConnectConfig(root),{platform:'win32',signal:controller.signal,run:async()=>{
    controller.abort();return {stdout:'OK'};
  }}),isCode('cancelled'));assert.equal(await readFile(file,'utf8'),old);
});
test('late abort after atomic rename is committed, not reported as cancellation',async t=>{
  const root=await temporary(t),controller=new AbortController();
  await saveConnectConfig(root,remote,await readConnectConfig(root),{signal:controller.signal,rename:async(from,to)=>{
    await rename(from,to);controller.abort();
  }});
  assert.equal(JSON.parse(await readFile(join(root,'pi-token-usage.json'),'utf8')).remote.token,remote.token);await noTemporary(root);
});
// Native OS assertion, not a script-content test; must also run on Windows staging.
test('native Windows ACL replaces explicit broad grants and protects saved key',{skip:process.platform!=='win32'},async t=>{
  const root=await temporary(t),dir=join(root,'pi-token-usage','remote-v1');await mkdir(dir,{recursive:true});
  const exec=promisify(execFile),ps=async(script:string)=>exec('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:{...process.env,FIXTURE_ACL_DIR:dir,FIXTURE_ACL_FILE:join(root,'pi-token-usage.json')},encoding:'utf8'});
  await ps("$p=$env:FIXTURE_ACL_DIR; $a=Get-Acl -LiteralPath $p; $r=[System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $a.AddAccessRule($r); Set-Acl -LiteralPath $p -AclObject $a");
  await saveConnectConfig(root,remote,await readConnectConfig(root));
  const result=await ps("$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $out=@(); foreach($p in @($env:FIXTURE_ACL_DIR,$env:FIXTURE_ACL_FILE)){ $a=Get-Acl -LiteralPath $p; $s=@($a.Access|ForEach-Object{$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value}); $out+=@{protected=$a.AreAccessRulesProtected;ids=$s;me=$me} }; ConvertTo-Json -InputObject $out -Compress");
  for(const acl of JSON.parse(result.stdout)){
    assert.equal(acl.protected,true);assert.deepEqual(new Set(acl.ids),new Set([acl.me,'S-1-5-18','S-1-5-32-544']));
  }
});
