import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { aggregate, modelKey, recordKey } from '../query.ts';
import { reconcileSubagents } from '../subagents.ts';
import { integer, parseRemoteQuery, RemoteUsageError, type RemoteQuery, type WireObservation, type DiagnosticCode } from '../remote/protocol.ts';
import type { UsageRecord, UsageReport, TokenUsage, ModelUsage } from '../types.ts';
const zero=():TokenUsage=>({input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0});
export function readAccountingSnapshot(path:string,value:RemoteQuery,now:number,limits={maxComponent:100000}):UsageReport {
  const query=parseRemoteQuery(value),db=new DatabaseSync(path,{readOnly:true});
  const diagnostics=new Set<DiagnosticCode>(),warnings=new Set<string>(),models=new Map<string,ModelUsage>();
  const usage=zero();let recordCount=0;
  try {
    db.exec('PRAGMA busy_timeout=1000; BEGIN;');
    const serverId=(db.prepare("SELECT value FROM metadata WHERE key='serverId'").get() as any).value as string;
    const sources=db.prepare('SELECT s.*,p.session_key parent_session_key FROM sources s LEFT JOIN parent_bindings b ON b.device_id=s.device_id AND b.source_ref=s.ref LEFT JOIN sources p ON p.device_id=b.device_id AND p.ref=b.parent_source_ref AND p.started_at=b.parent_started_at AND p.started_at<=s.started_at').all() as any[];
    const lookup=db.prepare('SELECT session_key FROM sources WHERE device_id=? AND (ref=? OR (path_ref=? AND (started_at IS NULL OR started_at<=?))) ORDER BY (ref=?) DESC, started_at DESC LIMIT 1');
    function normalize(device:string,ref:string,time:number):string {
      const row=lookup.get(device,ref,ref,time,ref) as any;
      return row?.session_key??'u:'+device+':'+ref;
    }
    db.exec(`CREATE TEMP TABLE edges(a TEXT NOT NULL,b TEXT NOT NULL,PRIMARY KEY(a,b)) WITHOUT ROWID;
      CREATE TEMP TABLE visited(node TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE component(node TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE seen(event_key TEXT PRIMARY KEY) WITHOUT ROWID;`);
    const edge=db.prepare('INSERT OR IGNORE INTO edges VALUES (?,?)');
    const parents=new Map<string,Set<string>>();
    for(const s of sources)if(s.parent_ref) {
      const parent=s.parent_session_key??'u:'+s.device_id+':'+s.parent_ref;
      if(!s.parent_session_key)diagnostics.add('source-incomplete');
      edge.run(s.session_key,parent);
      if(!parents.has(s.session_key))parents.set(s.session_key,new Set());
      parents.get(s.session_key)!.add(parent);
    }
    // Disk-backed graph indices, not an in-memory lifetime array of observations.
    db.prepare("INSERT OR IGNORE INTO edges SELECT s.session_key,'e:'||o.event_key FROM observations o JOIN sources s ON s.device_id=o.device_id AND s.ref=o.source_ref WHERE o.timestamp<=?").run(query.range.end);
    for(const row of db.prepare("SELECT o.device_id,o.data,s.session_key FROM observations o JOIN sources s ON s.device_id=o.device_id AND s.ref=o.source_ref WHERE o.timestamp<=? AND json_extract(o.data,'$.boundary')='proven-summary'").iterate(query.range.end) as Iterable<any>) {
      const r=JSON.parse(row.data) as WireObservation;
      for(const ref of r.childRefs??[])edge.run(row.session_key,normalize(row.device_id,ref,r.timestamp));
      if(r.runKey)edge.run(row.session_key,'r:'+r.runKey);
    }
    db.exec('INSERT OR IGNORE INTO edges SELECT b,a FROM edges; CREATE INDEX edge_b ON edges(b);');
    const seeds=db.prepare('SELECT DISTINCT s.session_key FROM observations o JOIN sources s ON s.device_id=o.device_id AND s.ref=o.source_ref WHERE o.timestamp BETWEEN ? AND ?').all(query.range.start,query.range.end) as any[];
    const allowed=new Set(query.allowedModels.map(m=>modelKey(m.provider,m.id)));
    const mark=db.prepare('INSERT OR IGNORE INTO seen VALUES (?)');
    for(const seed of seeds) {
      if(db.prepare('SELECT 1 FROM visited WHERE node=?').get(seed.session_key))continue;
      db.exec('DELETE FROM component;');
      db.prepare('WITH RECURSIVE connected(node) AS (SELECT ? UNION SELECT e.b FROM edges e JOIN connected c ON e.a=c.node) INSERT INTO component SELECT node FROM connected').run(seed.session_key);
      db.exec('INSERT OR IGNORE INTO visited SELECT node FROM component');
      const rows=db.prepare('SELECT o.device_id,o.data,s.session_key FROM observations o JOIN sources s ON s.device_id=o.device_id AND s.ref=o.source_ref JOIN component c ON c.node=s.session_key WHERE o.timestamp<=? LIMIT ?')
        .all(query.range.end,limits.maxComponent+1) as any[];
      if(rows.length>limits.maxComponent)throw new RemoteUsageError('component-capacity');
      const records:UsageRecord[]=rows.map(row=>{
        const r=JSON.parse(row.data) as WireObservation;
        const refs=(r.childRefs??[]).map(ref=>normalize(row.device_id,ref,r.timestamp));
        if(refs.some(ref=>ref.startsWith('u:')))diagnostics.add('source-incomplete');
        return {key:r.eventKey,source:row.session_key,timestamp:r.timestamp,usage:r.usage,kind:r.kind,provider:r.provider,model:r.model,
          toolName:r.toolName,childRefs:refs,summaryKey:refs.length?recordKey([...new Set(refs)].sort()):r.runKey,inherited:r.inherited};
      });
      const keys=new Map<string,Set<string>>();
      for(const r of records){if(!keys.has(r.source))keys.set(r.source,new Set());keys.get(r.source)!.add(r.key);}
      for(const r of records) {
        const pending=[...(parents.get(r.source)??[])],seen=new Set<string>();
        while(pending.length) {
          const p=pending.pop()!;if(seen.has(p))continue;seen.add(p);
          if(keys.get(p)?.has(r.key)){r.inherited=true;break;}pending.push(...(parents.get(p)??[]));
        }
      }
      const reconciled=reconcileSubagents(records,new Set(sources.map(s=>s.session_key)));
      for(const w of reconciled.warnings)warnings.add(w);
      if(reconciled.warnings.length)diagnostics.add('source-incomplete');
      const deduplicated=reconciled.records.filter(r=>Number(mark.run(r.key).changes)>0);
      const selected=deduplicated.filter(r=>r.provider!==undefined&&r.model!==undefined&&allowed.has(modelKey(r.provider,r.model))&&
        r.timestamp>=query.range.start&&r.timestamp<=query.range.end);
      const partial=aggregate(selected,query.range);
      recordCount=integer(recordCount+partial.recordCount);
      for(const f of Object.keys(usage) as (keyof TokenUsage)[])usage[f]=integer(usage[f]+partial.usage[f]);
      for(const m of partial.models) {
        const key=modelKey(m.provider,m.model);let target=models.get(key);
        if(!target){target={provider:m.provider,model:m.model,usage:zero(),recordCount:0};models.set(key,target);}
        target.recordCount=integer(target.recordCount+m.recordCount);
        for(const f of Object.keys(usage) as (keyof TokenUsage)[])target.usage[f]=integer(target.usage[f]+m.usage[f]);
      }
    }
    integer(usage.input+usage.cacheRead+usage.cacheWrite);
    const devices=(db.prepare('SELECT * FROM devices ORDER BY id').all() as any[]).map(d=>{
      for(const code of JSON.parse(d.diagnostics))diagnostics.add(code);
      return {deviceId:d.id,activationAt:d.activation_at,...(d.name?{name:d.name}:{}),
        lastSeen:d.last_seen,...(d.last_uploaded===null?{}:{lastUploaded:d.last_uploaded})};
    });
    return {scope:'current-models',range:query.range,usage,models:[...models.values()].sort((a,b)=>b.usage.totalTokens-a.usage.totalTokens||modelKey(a.provider,a.model).localeCompare(modelKey(b.provider,b.model))),
      recordCount,warnings:[...warnings],remote:{serverId,generatedAt:now,devices,diagnostics:[...diagnostics].sort()}};
  }finally {db.close();}
}
if(!isMainThread) {
  try {parentPort!.postMessage({report:readAccountingSnapshot(workerData.path,workerData.query,workerData.now)});}
  catch(error){parentPort!.postMessage({error:error instanceof RemoteUsageError?error.code:'query-failed'});}
}
