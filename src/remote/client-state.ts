import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { recordKey } from '../query.ts';
import { normalizeSettings, remoteStateDirectory, type RemoteSettings } from './settings.ts';
import { parseRegistration, parseIdentity, parseSyncBatch, parseAck, digestBatch, MAX_BYTES, RemoteUsageError, fail,
  type Registration, type ServerIdentity, type SyncBatch, type SyncAck, type WireSource, type WireObservation, type DiagnosticCode } from './protocol.ts';
export interface ClientBinding {deviceId:string;serverId?:string;activationAt?:number;credential?:string;serverTime?:number}
export interface Projection {sources:WireSource[];observations:WireObservation[];diagnostics:DiagnosticCode[]}
export class ClientState {
  readonly directory:string;readonly deviceId:string;
  #db:DatabaseSync;#revision:string;#closed=false;
  constructor(agentDir:string,value:RemoteSettings) {
    const target=normalizeSettings({remote:value}).remote!;
    this.directory=remoteStateDirectory(agentDir,target.url);this.#revision=recordKey([target.url,target.token]);
    mkdirSync(this.directory,{recursive:true,mode:0o700});
    const path=join(this.directory,'state.sqlite');
    try{closeSync(openSync(path,'ax',0o600));}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')fail('client-storage');}
    const db=new DatabaseSync(path);this.#db=db;
    try{
      db.exec('PRAGMA busy_timeout=5000;');
      db.exec('BEGIN IMMEDIATE');
      try{
        const version=(db.prepare('PRAGMA user_version').get() as any).user_version;
        if(version!==0&&version!==1)fail('schema-version');
        if(version===0){
          if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get())fail('schema-version');
          db.exec(`CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
            CREATE TABLE pending(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,body TEXT NOT NULL) STRICT;
            CREATE TABLE seen_sources(ref TEXT PRIMARY KEY,digest TEXT NOT NULL) STRICT;
            CREATE TABLE seen_observations(identity TEXT PRIMARY KEY,digest TEXT NOT NULL) STRICT;
            PRAGMA user_version=1;`);
          this.#set('binding',JSON.stringify({deviceId:randomUUID()}));
        }
        if(this.#get('revision')!==this.#revision){
          const binding=JSON.parse(this.#get('binding')!);delete binding.credential;
          this.#set('binding',JSON.stringify(binding));this.#set('revision',this.#revision);
        }
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
      db.exec('PRAGMA journal_mode=WAL;');
      this.deviceId=JSON.parse(this.#get('binding')!).deviceId;
    }catch(e){db.close();throw e;}
  }
  #get(key:string):string|undefined {return (this.#db.prepare('SELECT value FROM state WHERE key=?').get(key) as any)?.value;}
  #set(key:string,value:string):void {this.#db.prepare('INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value);}
  #check():void {if(this.#closed||this.#get('revision')!==this.#revision)fail('configuration-changed');}
  #transaction<T>(fn:()=>T):T {
    this.#db.exec('BEGIN IMMEDIATE');
    try{this.#check();const r=fn();this.#db.exec('COMMIT');return r;}catch(e){this.#db.exec('ROLLBACK');throw e;}
  }
  binding():ClientBinding {this.#check();return JSON.parse(this.#get('binding')!);}
  observeIdentity(value:ServerIdentity):void {
    const identity=parseIdentity(value);
    this.#transaction(()=>{
      const b=this.binding();if(b.serverId&&b.serverId!==identity.serverId)fail('server-identity');
      this.#set('binding',JSON.stringify({...b,serverId:identity.serverId,serverTime:identity.serverTime}));
    });
  }
  bind(value:Registration):void {
    const r=parseRegistration(value);
    this.#transaction(()=>{
      const b=this.binding();if(r.deviceId!==b.deviceId||(b.serverId&&b.serverId!==r.serverId)||
        (b.activationAt!==undefined&&b.activationAt!==r.activationAt))fail('server-identity');
      this.#set('binding',JSON.stringify({deviceId:r.deviceId,serverId:r.serverId,activationAt:r.activationAt,credential:r.credential,serverTime:r.serverTime}));
      // Commit credentials only if the read-only identity pin can also be published.
      const temp=join(this.directory,'.identity-'+randomUUID()+'.tmp');
      try{
        const fd=openSync(temp,'wx',0o600);
        try{writeFileSync(fd,JSON.stringify({version:1,serverId:r.serverId,deviceId:r.deviceId,activationAt:r.activationAt}));fsyncSync(fd);}
        finally{closeSync(fd);}
        renameSync(temp,join(this.directory,'identity.json'));
      }finally{try{unlinkSync(temp);}catch{}}
    });
  }
  enqueue(projection:Projection,now:number):void {
    this.#transaction(()=>{
      const binding=this.binding();if(!binding.serverId||binding.activationAt===undefined)fail('not-registered');
      const sources:WireSource[]=[],observations:WireObservation[]=[];
      for(const s of projection.sources){
        const digest=recordKey(s),old=this.#db.prepare('SELECT digest FROM seen_sources WHERE ref=?').get(s.ref) as any;
        if(old?.digest!==digest){sources.push(s);this.#db.prepare('INSERT INTO seen_sources VALUES (?,?) ON CONFLICT(ref) DO UPDATE SET digest=excluded.digest').run(s.ref,digest);}
      }
      for(const r of projection.observations){
        const key=recordKey([r.sourceRef,r.eventKey]),digest=recordKey(r),old=this.#db.prepare('SELECT digest FROM seen_observations WHERE identity=?').get(key) as any;
        if(old?.digest!==digest){observations.push(r);this.#db.prepare('INSERT INTO seen_observations VALUES (?,?) ON CONFLICT(identity) DO UPDATE SET digest=excluded.digest').run(key,digest);}
      }
      const diagnosticDigest=recordKey(projection.diagnostics);
      if(!sources.length&&!observations.length&&this.#get('diagnostics')===diagnosticDigest&&now-Number(this.#get('heartbeat')??0)<60000)return;
      const create=():SyncBatch=>({version:1,serverId:binding.serverId!,batchId:randomUUID(),sources:[],observations:[],diagnostics:projection.diagnostics});
      let batch=create(),bytes=Buffer.byteLength(JSON.stringify(batch));
      const save=()=>{const parsed=parseSyncBatch(batch),body=JSON.stringify(parsed);if(Buffer.byteLength(body)>MAX_BYTES)fail('payload-capacity');
        this.#db.prepare('INSERT INTO pending(id,digest,body) VALUES (?,?,?)').run(parsed.batchId,digestBatch(parsed),body);};
      for(const [kind,values,limit] of [['sources',sources,2000],['observations',observations,1000]] as const){
        for(const item of values){
          const size=Buffer.byteLength(JSON.stringify(item))+1;
          if(batch[kind].length>=limit||bytes+size>MAX_BYTES-1024){save();batch=create();bytes=Buffer.byteLength(JSON.stringify(batch));}
          (batch[kind] as Array<WireSource|WireObservation>).push(item);bytes+=size;
        }
      }
      save();this.#set('diagnostics',diagnosticDigest);this.#set('heartbeat',String(now));
    });
  }
  peek():SyncBatch|undefined {this.#check();const row=this.#db.prepare('SELECT body FROM pending ORDER BY seq LIMIT 1').get() as any;return row?parseSyncBatch(JSON.parse(row.body)):undefined;}
  pendingCount():number {this.#check();return (this.#db.prepare('SELECT count(*) n FROM pending').get() as any).n;}
  ack(value:SyncAck):boolean {
    const ack=parseAck(value);
    return this.#transaction(()=>{
      if(ack.serverId!==this.binding().serverId)fail('server-identity');
      const row=this.#db.prepare('SELECT digest FROM pending WHERE id=?').get(ack.batchId) as any;
      if(!row)return false;if(row.digest!==ack.digest)fail('conflict');
      this.#db.prepare('DELETE FROM pending WHERE id=?').run(ack.batchId);return true;
    });
  }
  close():void {if(!this.#closed){this.#closed=true;this.#db.close();}}
}
export function openClientState(agentDir:string,target:RemoteSettings):ClientState {
  try{return new ClientState(agentDir,target);}catch(e){throw e instanceof RemoteUsageError?e:new RemoteUsageError('client-storage');}
}
