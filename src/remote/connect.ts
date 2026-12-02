import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {normalizeSettings,remoteStateDirectory,type RemoteSettings} from './settings.ts';
import {RemoteUsageError,text,object,uuid,integer,type ServerIdentity} from './protocol.ts';
import {createTransport} from './transport.ts';

/** Resolve one destination only. Never guess another path with the same credential. */
export function resolveConnectAddress(input:string):string {
  try {
    const value=text(input,2048).trim();
    if(!value||value.includes('\\'))throw Error();
    let url:string;
    if(/^https:\/\//i.test(value))url=value;
    else {
      if(/[\/?#@]/.test(value)||value.includes('://'))throw Error();
      const authority=new URL('https://'+value);
      if(!authority.hostname||authority.pathname!=='/'||authority.username||authority.password)throw Error();
      url=authority.origin+'/pi-token-usage';
    }
    const remote=normalizeSettings({remote:{url,token:'address-validation'}}).remote!;
    if(new URL(remote.url).protocol!=='https:')throw Error();
    return remote.url;
  }catch{throw new RemoteUsageError('configuration');}
}

/** Read-only setup probe: never enroll, open SQLite, publish a pin or save a key. */
export async function verifyConnectTarget(agentDir:string,value:RemoteSettings,options:{signal?:AbortSignal;fetchImpl?:typeof fetch}={}):Promise<ServerIdentity>{
  const remote=normalizeSettings({remote:value}).remote!;
  if(new URL(remote.url).protocol!=='https:')throw new RemoteUsageError('configuration');
  if(options.signal?.aborted)throw new RemoteUsageError('cancelled');
  const controller=new AbortController();let expired=false,rejectInterrupted!:(error:Error)=>void;
  const interrupted=new Promise<never>((_yes,no)=>{rejectInterrupted=no;});
  const abort=()=>{controller.abort();rejectInterrupted(new RemoteUsageError(expired?'timeout':'cancelled'));};
  options.signal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>{expired=true;abort();},5000);
  const operation=(async()=>{
    let expected:string|undefined;
    try{
      const raw=await readFile(join(remoteStateDirectory(agentDir,remote.url),'identity.json'),{encoding:'utf8',signal:controller.signal});
      const pin=object(JSON.parse(raw),['version','serverId','deviceId','activationAt']);
      if(pin.version!==1)throw Error();
      expected=uuid(pin.serverId);uuid(pin.deviceId);integer(pin.activationAt);
    }catch(error){
      if(controller.signal.aborted)throw new RemoteUsageError(expired?'timeout':'cancelled');
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new RemoteUsageError('client-identity');
    }
    const identity=await createTransport(remote,options.fetchImpl).identity(controller.signal);
    if(expected&&identity.serverId!==expected)throw new RemoteUsageError('server-identity');
    return identity;
  })();
  try{return await Promise.race([operation,interrupted]);}
  finally{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
}
