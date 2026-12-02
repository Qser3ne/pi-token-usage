import { Worker } from 'node:worker_threads';
import { parseRemoteQuery, RemoteUsageError, type RemoteQuery } from '../remote/protocol.ts';
import type { UsageStore } from './store.ts';
import type { UsageReport } from '../types.ts';
type Job={ start:()=>void; stop:(code:string)=>void; promise:Promise<UsageReport> };
type Pool={running:Set<Job>;queue:Job[]};
const pools=new Map<string,Pool>();
export function queryGlobalUsage(store:UsageStore,value:RemoteQuery,options:{now:number;signal?:AbortSignal}):Promise<UsageReport> {
  let query:RemoteQuery;try{query=parseRemoteQuery(value);}catch(e){return Promise.reject(e);}
  if(options.signal?.aborted)return Promise.reject(new RemoteUsageError('cancelled'));
  let pool=pools.get(store.path);if(!pool){pool={running:new Set(),queue:[]};pools.set(store.path,pool);}
  if(pool.running.size>=4&&pool.queue.length>=16)return Promise.reject(new RemoteUsageError('busy'));
  const current=pool;let worker:Worker|undefined,done=false,result:any,stopping:string|undefined;
  let resolve!:(r:UsageReport)=>void,reject!:(e:Error)=>void;
  const promise=new Promise<UsageReport>((yes,no)=>{resolve=yes;reject=no;});
  const finish=()=>{
    if(done)return;done=true;clearTimeout(timer);options.signal?.removeEventListener('abort',abort);
    current.running.delete(job);const index=current.queue.indexOf(job);if(index>=0)current.queue.splice(index,1);
    if(stopping)reject(new RemoteUsageError(stopping));
    else if(result?.report)resolve(result.report);else reject(new RemoteUsageError(result?.error??'query-failed'));
    pump();
  };
  const pump=()=>{
    while(current.running.size<4&&current.queue.length)current.queue.shift()!.start();
    if(!current.running.size&&!current.queue.length)pools.delete(store.path);
  };
  const job:Job={promise,start:()=>{
    if(done)return;current.running.add(job);
    try {
      worker=new Worker(new URL('./accounting-worker.ts',import.meta.url),{workerData:{path:store.path,query,now:options.now},execArgv:['--experimental-strip-types']});
      worker.once('message',message=>{result=message;});
      worker.once('error',()=>{stopping='query-failed';});
      worker.once('exit',code=>{if(code!==0&&!stopping)stopping='query-failed';finish();});
    }catch{stopping='query-failed';finish();}
  },stop:(code)=>{
    if(done)return;stopping=code;
    if(worker)void worker.terminate();else finish();
  }};
  const abort=()=>job.stop('cancelled');
  const timer=setTimeout(()=>job.stop('timeout'),5000);
  options.signal?.addEventListener('abort',abort,{once:true});
  current.queue.push(job);pump();return promise;
}
export async function closeGlobalQueries(path:string):Promise<void> {
  const pool=pools.get(path);if(!pool)return;
  const jobs=[...pool.running,...pool.queue];
  // Stop queued work first so exits cannot launch it during shutdown.
  for(const j of [...pool.queue])j.stop('shutdown');
  for(const j of [...pool.running])j.stop('shutdown');
  await Promise.allSettled(jobs.map(j=>j.promise));
}
