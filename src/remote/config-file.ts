import {lstat,readFile,mkdir,open,chmod,rename,unlink,realpath,type FileHandle} from 'node:fs/promises';
import {join,win32} from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {normalizeSettings,type RemoteSettings,type UsageSettings} from './settings.ts';
import {RemoteUsageError} from './protocol.ts';
export interface ConfigSnapshot {raw?:string;settings:UsageSettings}
export type AclRunner=(executable:string,args:readonly string[],options:{env:NodeJS.ProcessEnv;signal?:AbortSignal})=>Promise<{stdout:string}>;
export interface SaveOptions {signal?:AbortSignal;platform?:NodeJS.Platform;run?:AclRunner;rename?:typeof rename}

export async function readConnectConfig(agentDir:string):Promise<ConfigSnapshot>{
  try{
    const file=join(agentDir,'pi-token-usage.json'),info=await lstat(file);
    if(!info.isFile()||info.isSymbolicLink()||info.size>65536)throw Error();
    const raw=await readFile(file,'utf8');return {raw,settings:normalizeSettings(JSON.parse(raw))};
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {settings:{}};
    throw new RemoteUsageError('configuration');
  }
}

// Fixed program, path-only environment: credentials never reach a subprocess.
// Replace the entire DACL; /inheritance:r plus /grant:r would leave explicit broad grants.
const ACL_SCRIPT=`$ErrorActionPreference='Stop'
$p=$env:PI_USAGE_ACL_PATH
$dir=$env:PI_USAGE_ACL_KIND -eq 'directory'
$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$ids=@($me.Value,'S-1-5-18','S-1-5-32-544') | Select-Object -Unique
if($dir){$a=[System.Security.AccessControl.DirectorySecurity]::new();$inherit=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}
else{$a=[System.Security.AccessControl.FileSecurity]::new();$inherit=[System.Security.AccessControl.InheritanceFlags]::None}
$a.SetAccessRuleProtection($true,$false)
$a.SetOwner($me)
foreach($id in $ids){
 $sid=[System.Security.Principal.SecurityIdentifier]::new($id)
 $a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',$inherit,'None','Allow'))
}
Set-Acl -LiteralPath $p -AclObject $a
$b=Get-Acl -LiteralPath $p
if(!$b.AreAccessRulesProtected -or $b.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $me.Value){throw 'acl'}
$seen=@()
foreach($r in $b.Access){
 $id=$r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
 if($ids -notcontains $id -or $r.AccessControlType -ne 'Allow' -or $r.IsInherited -or $r.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or $r.InheritanceFlags -ne $inherit){throw 'acl'}
 $seen+=$id
}
if(@($seen | Select-Object -Unique).Count -ne $ids.Count){throw 'acl'}
'OK'`;
const execute=promisify(execFile);
const runAcl:AclRunner=(exe,args,options)=>execute(exe,args,{...options,encoding:'utf8'});
function checkAbort(signal?:AbortSignal){if(signal?.aborted)throw new RemoteUsageError('cancelled');}
async function protect(path:string,kind:'file'|'directory',options:SaveOptions){
  checkAbort(options.signal);
  try{
    const info=await lstat(path);
    if(info.isSymbolicLink()||(kind==='directory'?!info.isDirectory():!info.isFile()))throw Error();
    if((options.platform??process.platform)==='win32'){
      const systemRoot=process.env.SystemRoot??'C:\\Windows';
      const result=await (options.run??runAcl)(win32.join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(ACL_SCRIPT,'utf16le').toString('base64')],
        {signal:options.signal,env:{SystemRoot:systemRoot,WINDIR:systemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
          PI_USAGE_ACL_PATH:path,PI_USAGE_ACL_KIND:kind}});
      if(result.stdout.trim()!=='OK')throw Error();
    }else{
      if(info.uid!==process.getuid?.())throw Error();
      const mode=kind==='directory'?0o700:0o600;await chmod(path,mode);
      if(((await lstat(path)).mode&0o777)!==mode)throw Error();
    }
  }catch{checkAbort(options.signal);throw new RemoteUsageError('configuration-permissions');}
  checkAbort(options.signal);
}

/** No SQLite or identity mutation. Rename is the one irreversible commit point. */
export async function saveConnectConfig(agentDir:string,value:RemoteSettings,expected:ConfigSnapshot,options:SaveOptions={}):Promise<void>{
  checkAbort(options.signal);
  const remote=normalizeSettings({remote:value}).remote!;
  const assertSnapshot=async()=>{
    checkAbort(options.signal);
    const current=await readConnectConfig(agentDir);
    if(current.raw!==expected.raw)throw new RemoteUsageError('configuration-changed');
    return current;
  };
  await assertSnapshot();
  let lock:FileHandle|undefined,tempHandle:FileHandle|undefined,temp:string|undefined,lockPath:string|undefined,committed=false;
  try{
    await mkdir(agentDir,{recursive:true,mode:0o700});
    const base=await realpath(agentDir),state=join(base,'pi-token-usage'),parent=join(state,'remote-v1');
    for(const dir of [state,parent]){
      try{await mkdir(dir,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
      await protect(dir,'directory',options);
    }
    lockPath=join(state,'.token-connect.lock');
    try{lock=await open(lockPath,'wx',0o600);}
    catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new RemoteUsageError('configuration-busy');throw error;}
    await lock.writeFile(String(process.pid));
    const current=await assertSnapshot();
    temp=join(base,'.pi-token-usage.'+randomUUID()+'.tmp');tempHandle=await open(temp,'wx',0o600);
    await protect(temp,'file',options);
    checkAbort(options.signal);
    await tempHandle.writeFile(JSON.stringify({...current.settings,remote},null,2)+'\n');
    await tempHandle.sync();await tempHandle.close();tempHandle=undefined;
    await assertSnapshot();checkAbort(options.signal);
    await (options.rename??rename)(temp,join(base,'pi-token-usage.json'));
    committed=true;temp=undefined;
  }catch(error){
    if(error instanceof RemoteUsageError)throw error;
    checkAbort(options.signal);throw new RemoteUsageError('configuration-write');
  }finally{
    let cleanupFailed=false;
    const cleanup=async(action:()=>Promise<unknown>)=>{try{await action();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')cleanupFailed=true;}};
    if(tempHandle)await cleanup(()=>tempHandle!.close());
    if(temp)await cleanup(()=>unlink(temp!));
    if(lock){await cleanup(()=>lock!.close());await cleanup(()=>unlink(lockPath!));}
    // Never pretend a successful rename was rolled back. A leftover nonsecret lock
    // is busy on the next attempt, not silently force-removed.
    if(cleanupFailed&&!committed)throw new RemoteUsageError('configuration-cleanup');
  }
}
