import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { recordKey } from '../query.ts';
import { parseSyncBatch, digestBatch, uuid, integer, text, fail, RemoteUsageError, type SyncBatch, type SyncAck, type WireObservation } from '../remote/protocol.ts';

export interface StoredRegistration { version:1; serverId:string; serverTime:number; deviceId:string; activationAt:number }
export class UsageStore {
  readonly path:string;
  readonly db:DatabaseSync;
  #closed=false;
  constructor(path:string) {
    this.path=resolve(path);
    mkdirSync(dirname(this.path),{recursive:true,mode:0o700});
    try {closeSync(openSync(this.path,'ax',0o600));}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw new RemoteUsageError('storage');}
    const db=new DatabaseSync(this.path);this.db=db;
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      const v=(db.prepare('PRAGMA user_version').get() as any).user_version;
      if(v!==0&&v!==2)fail('schema-version');
      if(v===0) {
        db.exec('BEGIN IMMEDIATE');
        try {
          // Recheck under the initialization write lock for competing processes.
          const version=(db.prepare('PRAGMA user_version').get() as any).user_version;
          if(version===0) {
            if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get())fail('schema-version');
            db.exec(`
              CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
              CREATE TABLE devices(id TEXT PRIMARY KEY,name TEXT,activation_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,last_uploaded INTEGER,diagnostics TEXT NOT NULL DEFAULT '[]') STRICT;
              CREATE TABLE sources(device_id TEXT NOT NULL,ref TEXT NOT NULL,session_key TEXT NOT NULL,path_ref TEXT,parent_ref TEXT,started_at INTEGER,
                PRIMARY KEY(device_id,ref),FOREIGN KEY(device_id) REFERENCES devices(id)) STRICT;
              CREATE INDEX sources_session ON sources(session_key);
              CREATE INDEX sources_alias ON sources(device_id,path_ref,started_at);
              CREATE INDEX sources_parent ON sources(device_id) WHERE parent_ref IS NOT NULL;
              CREATE TABLE parent_bindings(device_id TEXT NOT NULL,source_ref TEXT NOT NULL,parent_source_ref TEXT NOT NULL,parent_started_at INTEGER NOT NULL,
                PRIMARY KEY(device_id,source_ref),FOREIGN KEY(device_id,source_ref) REFERENCES sources(device_id,ref)) STRICT;
              CREATE TABLE events(event_key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL) STRICT;
              CREATE TABLE observations(device_id TEXT NOT NULL,source_ref TEXT NOT NULL,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,
                PRIMARY KEY(device_id,source_ref,event_key),FOREIGN KEY(device_id) REFERENCES devices(id)) STRICT;
              CREATE INDEX observations_time ON observations(timestamp);
              CREATE INDEX observations_source ON observations(device_id,source_ref,timestamp);
              CREATE INDEX observations_event ON observations(event_key);
              CREATE TABLE batches(device_id TEXT NOT NULL,batch_id TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(device_id,batch_id),FOREIGN KEY(device_id) REFERENCES devices(id)) STRICT;
              PRAGMA user_version=2;
            `);
            db.prepare('INSERT INTO metadata VALUES (?,?)').run('serverId',randomUUID());
          } else if(version!==2)fail('schema-version');
          db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');throw e;}
      }
      db.exec('PRAGMA journal_mode=WAL');
      uuid((db.prepare('SELECT value FROM metadata WHERE key=?').get('serverId') as any)?.value);
    }catch(e){db.close();throw e instanceof RemoteUsageError?e:new RemoteUsageError('storage');}
  }
  identity():{serverId:string;version:1} {return {version:1,serverId:(this.db.prepare('SELECT value FROM metadata WHERE key=?').get('serverId') as any).value};}
  transaction<T>(fn:()=>T):T {
    this.db.exec('BEGIN IMMEDIATE');
    try {const out=fn();this.db.exec('COMMIT');return out;}catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  register(deviceId:string,name:string|undefined,now:number):StoredRegistration {
    uuid(deviceId);integer(now);if(name!==undefined)text(name,128);
    return this.transaction(()=>{
      const existing=this.db.prepare('SELECT * FROM devices WHERE id=?').get(deviceId) as any;
      if(!existing&&(this.db.prepare('SELECT count(*) n FROM devices').get() as any).n>=2048)fail('capacity');
      this.db.prepare('INSERT INTO devices(id,name,activation_at,last_seen) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,last_seen=excluded.last_seen')
        .run(deviceId,name??null,now,now);
      const row=this.db.prepare('SELECT activation_at FROM devices WHERE id=?').get(deviceId) as any;
      return {...this.identity(),serverTime:now,deviceId,activationAt:row.activation_at};
    });
  }
  ingest(deviceId:string,value:SyncBatch,now:number):SyncAck {
    uuid(deviceId);integer(now);
    const batch=parseSyncBatch(value),identity=this.identity(),digest=digestBatch(batch);
    if(batch.serverId!==identity.serverId)fail('server-identity');
    return this.transaction(()=>{
      const device=this.db.prepare('SELECT * FROM devices WHERE id=?').get(deviceId) as any;
      if(!device)fail('auth');
      const old=this.db.prepare('SELECT digest FROM batches WHERE device_id=? AND batch_id=?').get(deviceId,batch.batchId) as any;
      if(old) {if(old.digest!==digest)fail('conflict');return {...identity,batchId:batch.batchId,digest};}
      for(const s of batch.sources) {
        const prev=this.db.prepare('SELECT * FROM sources WHERE device_id=? AND ref=?').get(deviceId,s.ref) as any;
        if(prev&&(prev.session_key!==s.sessionKey||(prev.path_ref&&s.pathRef&&prev.path_ref!==s.pathRef)||
          (prev.parent_ref&&s.parentRef&&prev.parent_ref!==s.parentRef)||(prev.started_at!==null&&s.startedAt!==undefined&&prev.started_at!==s.startedAt)))fail('conflict');
        this.db.prepare('INSERT INTO sources VALUES (?,?,?,?,?,?) ON CONFLICT(device_id,ref) DO UPDATE SET path_ref=COALESCE(excluded.path_ref,sources.path_ref),parent_ref=COALESCE(excluded.parent_ref,sources.parent_ref),started_at=COALESCE(excluded.started_at,sources.started_at)')
          .run(deviceId,s.ref,s.sessionKey,s.pathRef??null,s.parentRef??null,s.startedAt??null);
      }
      // Freeze the first explicit captured generation, never guess from alias age.
      // The target header can arrive in a later durable batch; queries verify its
      // identity and timestamp before using the relationship.
      const bindParent=this.db.prepare('INSERT OR IGNORE INTO parent_bindings VALUES (?,?,?,?)');
      for(const source of batch.sources)if(source.parentGeneration){
        bindParent.run(deviceId,source.ref,source.parentGeneration.ref,source.parentGeneration.startedAt);
      }
      for(const original of batch.observations) {
        const r:WireObservation={...original};
        if(r.timestamp<device.activation_at||r.timestamp>now+300000)fail('clock-boundary');
        if(!this.db.prepare('SELECT 1 FROM sources WHERE device_id=? AND ref=?').get(deviceId,r.sourceRef))fail('source-missing');
        if(r.boundary==='direct') {
          const {sourceRef:_s,inherited:_i,childRefs:_c,runKey:_r,...fact}=r;
          const fingerprint=recordKey(fact),event=this.db.prepare('SELECT fingerprint FROM events WHERE event_key=?').get(r.eventKey) as any;
          if(event&&event.fingerprint!==fingerprint)fail('conflict');
          this.db.prepare('INSERT OR IGNORE INTO events VALUES (?,?)').run(r.eventKey,fingerprint);
        }
        const previous=this.db.prepare('SELECT data FROM observations WHERE device_id=? AND source_ref=? AND event_key=?').get(deviceId,r.sourceRef,r.eventKey) as any;
        if(previous){
          const before=JSON.parse(previous.data),{inherited:_old,...a}=before,{inherited:_new,...b}=r;
          if(recordKey(a)!==recordKey(b))fail('conflict');
          if(before.inherited)r.inherited=true;
        }
        this.db.prepare('INSERT INTO observations VALUES (?,?,?,?,?,?) ON CONFLICT(device_id,source_ref,event_key) DO UPDATE SET data=excluded.data')
          .run(deviceId,r.sourceRef,r.eventKey,r.timestamp,r.kind,JSON.stringify(r));
      }
      this.db.prepare('INSERT INTO batches VALUES (?,?,?)').run(deviceId,batch.batchId,digest);
      this.db.prepare('UPDATE devices SET last_seen=?,last_uploaded=?,diagnostics=? WHERE id=?')
        .run(now,now,JSON.stringify(batch.diagnostics),deviceId);
      return {...identity,batchId:batch.batchId,digest};
    });
  }
  close():void {if(!this.#closed){this.#closed=true;this.db.close();}}
}
export function openUsageStore(path:string):UsageStore {
  try{return new UsageStore(path);}catch(e){throw e instanceof RemoteUsageError?e:new RemoteUsageError('storage');}
}
