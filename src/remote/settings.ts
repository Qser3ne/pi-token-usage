import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recordKey } from '../query.ts';
import { object, text, RemoteUsageError } from './protocol.ts';
export interface RemoteSettings { url:string; token:string; deviceName?:string; allowInsecureHttp?:boolean }
export interface UsageSettings { remote?:RemoteSettings }
export function remoteStateDirectory(agentDir:string,url:string):string {return join(agentDir,'pi-token-usage','remote-v1',recordKey(url));}
export function normalizeSettings(value:unknown):UsageSettings {
  try {
    const v=object(value,['remote']);if(v.remote===undefined)return {};
    const r=object(v.remote,['url','token','deviceName','allowInsecureHttp']);
    const url=new URL(text(r.url,2048));
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.href.includes('#')||url.href.includes('?')||
      (url.protocol==='http:'&&r.allowInsecureHttp!==true)||
      (r.allowInsecureHttp!==undefined&&typeof r.allowInsecureHttp!=='boolean'))throw Error();
    return {remote:{url:url.href.replace(/\/+$/,''),token:text(r.token,4096),
      ...(r.deviceName===undefined?{}:{deviceName:text(r.deviceName,128)}),
      ...(r.allowInsecureHttp===undefined?{}:{allowInsecureHttp:r.allowInsecureHttp})}};
  } catch {throw new RemoteUsageError('configuration');}
}
export async function loadUsageSettings(agentDir:string):Promise<UsageSettings> {
  let raw:string;
  try {raw=await readFile(join(agentDir,'pi-token-usage.json'),'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw new RemoteUsageError('configuration');}
  try{return normalizeSettings(JSON.parse(raw));}catch{throw new RemoteUsageError('configuration');}
}
