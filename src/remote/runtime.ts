import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { loadUsageSettings } from './settings.ts';
import { recordKey } from '../query.ts';
import { RemoteUsageError } from './protocol.ts';
import type { TimerDeps, createUploader } from './uploader.ts';
import type { ClientState } from './client-state.ts';
export function createRemoteUsageRuntime(options:{agentDir:string;now?:()=>number;fetchImpl?:typeof fetch;timers?:TimerDeps}):{
  start(ctx:ExtensionContext):void;refresh(ctx:ExtensionContext):void;dispose():Promise<void>;
} {
  let uploader:ReturnType<typeof createUploader>|undefined,state:ClientState|undefined,fingerprint:string|undefined;
  let current:ExtensionContext|undefined,epoch=0,again=false,disposed=false,pending:Promise<void>|undefined,notified=false;
  async function stop():Promise<void>{
    const old=uploader,oldState=state;uploader=undefined;state=undefined;fingerprint=undefined;
    try{await old?.dispose();}finally{oldState?.close();}
  }
  async function configure():Promise<void>{
    while(again&&!disposed){
      again=false;const generation=epoch,ctx=current!;
      try{
        const settings=await loadUsageSettings(options.agentDir);
        if(disposed||generation!==epoch)continue;
        if(!settings.remote){await stop();notified=false;continue;}
        const next=recordKey(settings.remote);
        if(fingerprint!==next){
          await stop();if(disposed||generation!==epoch)continue;
          // Local mode must never import node:sqlite, initialize a queue, or allocate timers.
          const [{openClientState},{createUploader},{createTransport}]=await Promise.all([
            import('./client-state.ts'),import('./uploader.ts'),import('./transport.ts')]);
          if(disposed||generation!==epoch)continue;
          state=openClientState(options.agentDir,settings.remote);
          uploader=createUploader({...options,state,transport:createTransport(settings.remote,options.fetchImpl),deviceName:settings.remote.deviceName,onInterval:()=>{if(current)refresh(current);},onError:error=>{
            // Another process may have fenced this connection during a configuration race.
            // Reread the actual config and reopen; never reset identity or discard pending.
            if(error instanceof RemoteUsageError&&error.code==='configuration-changed'){fingerprint=undefined;if(current)refresh(current);}
          }});
          fingerprint=next;
        }
        uploader!.refresh([join(options.agentDir,'sessions'),ctx.sessionManager.getSessionDir()]);notified=false;
      }catch{
        await stop();
        if(!disposed&&generation===epoch&&ctx.hasUI&&!notified){notified=true;ctx.ui.notify('全局用量上传不可用：请检查统计服务配置和本地队列权限','warning');}
      }
    }
  }
  function refresh(ctx:ExtensionContext):void {
    if(disposed)return;current=ctx;epoch++;again=true;
    if(!pending)pending=configure().finally(()=>{pending=undefined;});
  }
  async function dispose():Promise<void>{
    if(disposed)return;disposed=true;epoch++;await pending;await stop();
  }
  return {start:refresh,refresh,dispose};
}
