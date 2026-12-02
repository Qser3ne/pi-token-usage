import { normalizeSettings, type RemoteSettings } from './settings.ts';
import { MAX_BYTES, RemoteUsageError, parseIdentity, parseRegistration, parseAck, parseRemoteQuery, parseRemoteReport,
  uuid, text, parseSyncBatch, type ServerIdentity, type Registration, type SyncBatch, type SyncAck, type RemoteQuery } from './protocol.ts';
import type { UsageReport } from '../types.ts';
export interface RegistrationRequest {serverId:string;deviceId:string;name?:string}
export interface RemoteTransport {
  identity(signal?:AbortSignal):Promise<ServerIdentity>;
  register(request:RegistrationRequest,signal?:AbortSignal):Promise<Registration>;
  sync(batch:SyncBatch,device:{deviceId:string;credential:string},signal?:AbortSignal):Promise<SyncAck>;
  query(query:RemoteQuery,signal?:AbortSignal):Promise<UsageReport>;
}
export function createTransport(value:RemoteSettings,fetchImpl:typeof fetch=fetch):RemoteTransport {
  const settings=normalizeSettings({remote:value}).remote!;
  async function request<T>(route:string,body:unknown,credential:string,limit:number,parse:(v:unknown)=>T,signal?:AbortSignal,deviceId?:string):Promise<T> {
    if(signal?.aborted)throw new RemoteUsageError('cancelled');
    const controller=new AbortController();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    const cancel=()=>{controller.abort();void reader?.cancel().catch(()=>{});};
    let timer:ReturnType<typeof setTimeout>|undefined,abort:()=>void=()=>{};
    const interrupted=new Promise<never>((_yes,no)=>{
      abort=()=>{cancel();no(new RemoteUsageError('cancelled'));};
      signal?.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>{cancel();no(new RemoteUsageError('timeout'));},limit);
    });
    const operation=(async()=>{
      try {
        const serialized=body===undefined?undefined:JSON.stringify(body);
        if(serialized!==undefined&&Buffer.byteLength(serialized)>MAX_BYTES)throw new RemoteUsageError('payload-capacity');
        const response=await fetchImpl(settings.url+route,{method:body===undefined?'GET':'POST',redirect:'error',signal:controller.signal,
          headers:{authorization:'Bearer '+credential,...(serialized===undefined?{}:{'content-type':'application/json'}),
            ...(deviceId===undefined?{}:{'x-pi-device-id':deviceId})},body:serialized});
        if(response.redirected||!response.ok){
          void response.body?.cancel().catch(()=>{});
          throw new RemoteUsageError(response.status===401?'auth':response.status===409?'conflict':response.status===503?'unavailable':'http');
        }
        if(Number(response.headers.get('content-length')??0)>MAX_BYTES){void response.body?.cancel().catch(()=>{});throw new RemoteUsageError('response-capacity');}
        reader=response.body?.getReader();if(!reader)throw new RemoteUsageError('invalid-data');
        if(controller.signal.aborted){void reader.cancel().catch(()=>{});throw new RemoteUsageError('cancelled');}
        let size=0;const chunks:Uint8Array[]=[];
        try {while(true){
          const chunk=await reader.read();if(chunk.done)break;
          size+=chunk.value.length;if(size>MAX_BYTES)throw new RemoteUsageError('response-capacity');
          chunks.push(chunk.value);
        }}finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
        return parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      }catch(error){throw error instanceof RemoteUsageError?error:new RemoteUsageError(controller.signal.aborted?'cancelled':'network');}
    })();
    try{return await Promise.race([operation,interrupted]);}
    finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
  }
  return {
    identity:signal=>request('/v1/identity',undefined,settings.token,15000,parseIdentity,signal),
    register:(input,signal)=>{
      const body={version:1,serverId:uuid(input.serverId),deviceId:uuid(input.deviceId),...(input.name===undefined?{}:{name:text(input.name,128)})};
      return request('/v1/register',body,settings.token,15000,v=>{
        const r=parseRegistration(v);if(r.deviceId!==body.deviceId||r.serverId!==body.serverId)throw new RemoteUsageError('server-identity');return r;
      },signal);
    },
    sync:(input,device,signal)=>request('/v1/sync',parseSyncBatch(input),text(device.credential),15000,parseAck,signal,uuid(device.deviceId)),
    query:(input,signal)=>{
      const q=parseRemoteQuery(input);return request('/v1/query',q,settings.token,5000,v=>parseRemoteReport(v,q),signal);
    },
  };
}
