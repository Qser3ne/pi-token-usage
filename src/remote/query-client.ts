import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransport } from './transport.ts';
import { normalizeSettings, remoteStateDirectory, type RemoteSettings } from './settings.ts';
import { object, uuid, integer, RemoteUsageError, type RemoteQuery } from './protocol.ts';
import type { UsageReport } from '../types.ts';
const pins=new Map<string,string>();
/** Read-only: no registration, SQLite, upload scheduling, or report cache. */
export async function queryRemoteUsage(value:RemoteSettings,query:RemoteQuery,options:{signal?:AbortSignal;fetchImpl?:typeof fetch;agentDir?:string}={}):Promise<UsageReport> {
  const settings=normalizeSettings({remote:value}).remote!,controller=new AbortController();
  let expired=false;
  const abort=()=>controller.abort();
  if(options.signal?.aborted)throw new RemoteUsageError('cancelled');
  options.signal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>{expired=true;controller.abort();},5000);
  try{
    let persisted:string|undefined;
    if(options.agentDir){
      try{
        const raw=await readFile(join(remoteStateDirectory(options.agentDir,settings.url),'identity.json'),'utf8');
        const pin=object(JSON.parse(raw),['version','serverId','deviceId','activationAt']);
        if(pin.version!==1)throw new RemoteUsageError('client-identity');
        persisted=uuid(pin.serverId);uuid(pin.deviceId);integer(pin.activationAt);
      }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new RemoteUsageError('client-identity');}
    }
    const transport=createTransport(settings,options.fetchImpl),identity=await transport.identity(controller.signal);
    const expected=persisted??pins.get(settings.url);
    if(expected&&identity.serverId!==expected)throw new RemoteUsageError('server-identity');
    pins.set(settings.url,identity.serverId);
    const report=await transport.query(query,controller.signal);
    if(report.remote?.serverId!==identity.serverId)throw new RemoteUsageError('server-identity');
    return report;
  }catch(e){throw expired?new RemoteUsageError('timeout'):e;}
  finally{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
}
