import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { queryGlobalUsage } from './accounting.ts';
import type { UsageStore } from './store.ts';
import { MAX_BYTES, object, uuid, text, integer, RemoteUsageError, parseSyncBatch, parseRemoteQuery, fail } from '../remote/protocol.ts';
class HttpError extends Error { status:number; code:string;constructor(status:number,code:string){super(code);this.status=status;this.code=code;} }
export function deviceCredential(token:string,serverId:string,deviceId:string):string {
  return createHmac('sha256',token).update(JSON.stringify(['pi-token-usage-v1',serverId,deviceId])).digest('base64url');
}
function equal(a:string,b:string):boolean { return timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest()); }
function readJson(req:IncomingMessage):Promise<unknown> {
  if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??''))return Promise.reject(new HttpError(415,'content-type'));
  if(Number(req.headers['content-length']??0)>MAX_BYTES){req.resume();return Promise.reject(new HttpError(413,'payload-too-large'));}
  return new Promise((resolve,reject)=>{
    let size=0,done=false;const chunks:Buffer[]=[];
    const timer=setTimeout(()=>finish(new HttpError(408,'timeout')),15000);timer.unref();
    const finish=(error?:Error,value?:unknown)=>{
      if(done)return;done=true;clearTimeout(timer);
      if(error){req.resume();reject(error);}else resolve(value);
    };
    req.on('data',(chunk:Buffer)=>{
      if(done)return;size+=chunk.length;
      if(size>MAX_BYTES){chunks.length=0;finish(new HttpError(413,'payload-too-large'));}else chunks.push(chunk);
    });
    req.once('aborted',()=>finish(new HttpError(400,'aborted')));
    req.once('error',()=>finish(new HttpError(400,'request')));
    req.once('end',()=>{if(done)return;try{finish(undefined,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{finish(new HttpError(400,'invalid-data'));}});
  });
}
function send(res:ServerResponse,status:number,value:unknown):void {
  if(res.destroyed||res.writableEnded)return;
  const body=JSON.stringify(value);
  if(Buffer.byteLength(body)>MAX_BYTES){send(res,503,{version:1,error:'response-capacity'});return;}
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(body);
}
export function createUsageServer(options:{store:UsageStore;registrationToken:string;now?:()=>number}):Server {
  text(options.registrationToken,4096);
  const {store,registrationToken}=options,now=options.now??Date.now;
  return createServer({requestTimeout:15000,headersTimeout:5000,connectionsCheckingInterval:1000},async(req,res)=>{
    const controller=new AbortController();
    res.once('close',()=>{if(!res.writableEnded)controller.abort();});
    try {
      const auth=req.headers.authorization??'',bearer=auth.startsWith('Bearer ')?auth.slice(7):'';
      const path=req.url;
      let deviceId:string|undefined;
      if(path==='/v1/sync') {
        try{deviceId=uuid(req.headers['x-pi-device-id']);}catch{throw new HttpError(401,'auth');}
        if(!equal(bearer,deviceCredential(registrationToken,store.identity().serverId,deviceId)))throw new HttpError(401,'auth');
      }else if(!equal(bearer,registrationToken))throw new HttpError(401,'auth');
      if(path==='/v1/identity'&&req.method==='GET') {send(res,200,{...store.identity(),serverTime:integer(now())});return;}
      if(!['/v1/register','/v1/sync','/v1/query','/v1/identity'].includes(path??''))throw new HttpError(404,'not-found');
      if(req.method!=='POST'||path==='/v1/identity')throw new HttpError(405,'method');
      const body=await readJson(req);
      if(path==='/v1/register'){
        const v=object(body,['version','serverId','deviceId','name']);if(v.version!==1)fail();
        if(uuid(v.serverId)!==store.identity().serverId)fail('server-identity');
        const id=uuid(v.deviceId),name=v.name===undefined?undefined:text(v.name,128);
        const registration=store.register(id,name,integer(now()));
        send(res,200,{...registration,credential:deviceCredential(registrationToken,registration.serverId,id)});
      }else if(path==='/v1/sync')send(res,200,store.ingest(deviceId!,parseSyncBatch(body),integer(now())));
      else send(res,200,await queryGlobalUsage(store,parseRemoteQuery(body),{now:integer(now()),signal:controller.signal}));
    }catch(error){
      const safeCodes=new Set(['auth','invalid-data','conflict','server-identity','clock-boundary','source-missing','busy','timeout','cancelled','component-capacity','capacity']);
      let status=500,code='unavailable';
      if(error instanceof HttpError){status=error.status;code=error.code;}
      else if(error instanceof RemoteUsageError&&safeCodes.has(error.code)){
        code=error.code;status=({auth:401,'invalid-data':400,conflict:409,'server-identity':409,'clock-boundary':422,'source-missing':409} as Record<string,number>)[code]??503;
      }
      send(res,status,{version:1,error:code});
    }
  });
}
