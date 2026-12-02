import { join } from 'node:path';
import { scanUsage } from '../scanner.ts';
import { SnapshotCache } from '../cache.ts';
import { projectForSync } from './projection.ts';
import { RemoteUsageError, type ServerIdentity } from './protocol.ts';
import type { ClientState } from './client-state.ts';
import type { RemoteTransport } from './transport.ts';
export interface TimerDeps {
  setTimeout:(callback:()=>void,ms:number)=>ReturnType<typeof setTimeout>;
  clearTimeout:(timer:ReturnType<typeof setTimeout>)=>void;
  setInterval:(callback:()=>void,ms:number)=>ReturnType<typeof setInterval>;
  clearInterval:(timer:ReturnType<typeof setInterval>)=>void;
}
export const nativeTimers:TimerDeps={setTimeout,clearTimeout,setInterval,clearInterval};
const unref=(handle:unknown)=>(handle as {unref?:()=>void})?.unref?.();
export function createUploader(options:{agentDir:string;state:ClientState;transport:RemoteTransport;now?:()=>number;timers?:TimerDeps;deviceName?:string;onInterval?:()=>void;onError?:(error:unknown)=>void}):{
  refresh(roots:string[]):void;flush():Promise<void>;dispose():Promise<void>;
} {
  const timers=options.timers??nativeTimers,now=options.now??Date.now,memoryCache=new SnapshotCache(),controller=new AbortController();
  const {state,transport}=options;
  let roots:string[]=[],pending:ReturnType<typeof setTimeout>|undefined,active:Promise<void>|undefined,disposed=false,epoch=0,attempt=0,retryAt=0,clockSkew=false;
  function schedule(delay=250):void{
    if(disposed)return;if(pending!==undefined)timers.clearTimeout(pending);
    pending=timers.setTimeout(()=>{pending=undefined;void flush().catch(()=>{});},Math.max(delay,retryAt-now()));unref(pending);
  }
  function refresh(value:string[]):void {if(disposed)return;roots=[...new Set(value)];epoch++;schedule();}
  async function run():Promise<void>{
    let binding=state.binding(),identity:ServerIdentity|undefined;
    async function identify():Promise<void>{
      identity=await transport.identity(controller.signal);if(disposed)return;
      state.observeIdentity(identity);binding=state.binding();
    }
    async function register():Promise<void>{
      const registration=await transport.register({serverId:identity!.serverId,deviceId:state.deviceId,name:options.deviceName},controller.signal);
      if(disposed)return;state.bind(registration);binding=state.binding();
    }
    // First joining requires a real server boundary; registered devices capture offline first.
    if(binding.activationAt===undefined){await identify();if(disposed)return;await register();if(disposed)return;}
    const scan=await scanUsage({roots:[...roots],cacheDir:join(options.agentDir,'pi-token-usage','cache-v1'),memoryCache,signal:controller.signal});
    if(disposed)return;
    const projected=projectForSync(scan,{deviceId:state.deviceId,activationAt:binding.activationAt!});
    if(identity)clockSkew=Math.abs(identity.serverTime-now())>300000;
    if(clockSkew)projected.diagnostics.push('clock-skew');
    state.enqueue(projected,now()); // Durable before ANY network for an already joined device.
    if(!identity){await identify();if(disposed)return;
      const latestSkew=Math.abs(identity!.serverTime-now())>300000;
      if(latestSkew!==clockSkew){
        clockSkew=latestSkew;projected.diagnostics=projected.diagnostics.filter(d=>d!=='clock-skew');
        if(clockSkew)projected.diagnostics.push('clock-skew');state.enqueue(projected,now());
      }
    }
    if(!binding.credential){await register();if(disposed)return;}
    while(!disposed){
      const batch=state.peek();if(!batch)break;
      const ack=await transport.sync(batch,{deviceId:state.deviceId,credential:binding.credential!},controller.signal);
      if(disposed)return;
      if(ack.batchId!==batch.batchId)throw new RemoteUsageError('ack-mismatch');
      state.ack(ack);
    }
  }
  function flush():Promise<void>{
    if(disposed)return Promise.resolve();if(active)return active;
    if(pending!==undefined){timers.clearTimeout(pending);pending=undefined;}
    const current=epoch;let failed=false;
    active=run().then(()=>{attempt=0;retryAt=0;},error=>{
      failed=true;attempt++;retryAt=now()+Math.min(60000,1000*2**Math.min(attempt-1,6));options.onError?.(error);throw error;
    }).finally(()=>{
      active=undefined;if(!disposed&&(failed||current!==epoch))schedule(failed?Math.max(1000,retryAt-now()):250);
    });
    return active;
  }
  const interval=timers.setInterval(()=>{if(options.onInterval)options.onInterval();else refresh(roots);},60000);unref(interval);
  async function dispose():Promise<void>{
    if(disposed)return;disposed=true;controller.abort();if(pending!==undefined)timers.clearTimeout(pending);timers.clearInterval(interval);
    // Durable work is already committed; cancel rather than waiting for a slow network.
    if(active)await active.catch(()=>{});
  }
  return {refresh,flush,dispose};
}
