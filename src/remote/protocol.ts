import { recordKey, modelKey, normalizeUsage } from '../query.ts';
import type { ModelIdentity, TimeRange, TokenUsage, UsageReport } from '../types.ts';

export const MAX_BYTES = 2 * 1024 * 1024;
export const DIAGNOSTICS = ['source-incomplete', 'boundary-uncertain', 'clock-skew', 'upload-pending'] as const;
export type DiagnosticCode = typeof DIAGNOSTICS[number];
export interface WireSource {
  ref:string; sessionKey:string; pathRef?:string; parentRef?:string; startedAt?:number;
  /** Current capture evidence, not a mutable replacement for an established parent. */
  parentGeneration?:{ref:string;startedAt:number};
}
export interface WireObservation {
  eventKey:string; sourceRef:string; timestamp:number; usage:TokenUsage; kind:string;
  provider?:string; model?:string; toolName?:string; childRefs?:string[]; runKey?:string;
  inherited?:boolean; boundary:'direct'|'proven-summary';
}
export interface SyncBatch { version:1; serverId:string; batchId:string; sources:WireSource[]; observations:WireObservation[]; diagnostics:DiagnosticCode[] }
export interface RemoteQuery { version:1; range:TimeRange; allowedModels:ModelIdentity[] }
export interface ServerIdentity { version:1; serverId:string; serverTime:number }
export interface Registration extends ServerIdentity { deviceId:string; activationAt:number; credential:string }
export interface SyncAck { version:1; serverId:string; batchId:string; digest:string }
export class RemoteUsageError extends Error {
  code:string;
  constructor(code='invalid-data') { super('Global usage unavailable (' + code + ')'); this.name='RemoteUsageError'; this.code=code; }
}
export const fail = (code='invalid-data'):never => { throw new RemoteUsageError(code); };
export function object(value:unknown, keys:readonly string[]):Record<string,any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const v=value as Record<string,any>;
  if(Object.keys(v).some(k=>!keys.includes(k))) return fail();
  return v;
}
export function text(value:unknown, max=256):string {
  if(typeof value!=='string'||!value.length||value.length>max||/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) return fail();
  return value;
}
export function integer(value:unknown):number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0) return fail();
  return value;
}
export function timestamp(value:unknown):number {
  const n=integer(value);if(!Number.isFinite(new Date(n).getTime()))return fail();return n;
}
export function uuid(value:unknown):string {
  const s=text(value,36); if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return fail(); return s;
}
export function hash(value:unknown):string {
  const s=text(value,128); if(!/^[a-f0-9]{64}$/.test(s)) return fail(); return s;
}
export function list(value:unknown,max:number):unknown[] { if(!Array.isArray(value)||value.length>max) return fail();return value; }
export function diagnostics(value:unknown):DiagnosticCode[] {
  return list(value,DIAGNOSTICS.length).map(v=>{if(!DIAGNOSTICS.includes(v as DiagnosticCode))return fail();return v as DiagnosticCode;});
}
export function parseUsage(value:unknown):TokenUsage {
  object(value,['input','output','cacheRead','cacheWrite','totalTokens']);
  const usage=normalizeUsage(value); if(!usage) return fail();
  for(const field of ['input','output','cacheRead','cacheWrite','totalTokens'] as const) integer((value as any)[field]);
  if(!Number.isSafeInteger(usage.input+usage.cacheRead+usage.cacheWrite)) return fail();
  return usage;
}
function optionalText(v:unknown):string|undefined { return v===undefined?undefined:text(v); }
export function parseSource(value:unknown):WireSource {
  const v=object(value,['ref','sessionKey','pathRef','parentRef','startedAt','parentGeneration']);
  const out:WireSource={ref:hash(v.ref),sessionKey:hash(v.sessionKey),...(v.pathRef===undefined?{}:{pathRef:hash(v.pathRef)}),...(v.parentRef===undefined?{}:{parentRef:hash(v.parentRef)}),
    ...(v.startedAt===undefined?{}:{startedAt:timestamp(v.startedAt)})};
  if(v.parentGeneration!==undefined){
    const p=object(v.parentGeneration,['ref','startedAt']),startedAt=timestamp(p.startedAt);
    if(!out.parentRef||out.startedAt===undefined||startedAt>out.startedAt)return fail();
    out.parentGeneration={ref:hash(p.ref),startedAt};
  }
  return out;
}
export function parseObservation(value:unknown):WireObservation {
  const v=object(value,['eventKey','sourceRef','timestamp','usage','kind','provider','model','toolName','childRefs','runKey','inherited','boundary']);
  if(!['direct','proven-summary'].includes(v.boundary)||!['assistant','toolResult','usage','compaction','branch_summary'].includes(v.kind))return fail();
  if(v.inherited!==undefined&&typeof v.inherited!=='boolean')return fail();
  const out:WireObservation={eventKey:hash(v.eventKey),sourceRef:hash(v.sourceRef),timestamp:timestamp(v.timestamp),
    usage:parseUsage(v.usage),kind:v.kind,boundary:v.boundary};
  for(const key of ['provider','model','toolName'] as const) if(v[key]!==undefined) out[key]=optionalText(v[key]);
  if(v.childRefs!==undefined)out.childRefs=list(v.childRefs,2000).map(hash);
  if(v.runKey!==undefined)out.runKey=hash(v.runKey);
  if(v.inherited!==undefined)out.inherited=v.inherited;
  if(v.boundary==='proven-summary' && !['subagent','bg_wait'].includes(v.toolName))return fail();
  return out;
}
export function parseSyncBatch(value:unknown):SyncBatch {
  const v=object(value,['version','serverId','batchId','sources','observations','diagnostics']);
  if(v.version!==1)return fail();
  return {version:1,serverId:uuid(v.serverId),batchId:uuid(v.batchId),sources:list(v.sources,2000).map(parseSource),
    observations:list(v.observations,1000).map(parseObservation),diagnostics:diagnostics(v.diagnostics)};
}
export function parseRemoteQuery(value:unknown):RemoteQuery {
  const v=object(value,['version','range','allowedModels']);if(v.version!==1)return fail();
  const r=object(v.range,['start','end','amount','unit']);
  timestamp(r.end);
  if(typeof r.start!=='number'||!Number.isSafeInteger(r.start)||!Number.isFinite(new Date(r.start).getTime())||r.start>r.end||
    typeof r.amount!=='number'||!Number.isFinite(r.amount)||r.amount<0||r.amount>Number.MAX_SAFE_INTEGER||!['h','d'].includes(r.unit))return fail();
  const allowedModels=list(v.allowedModels,2048).map(m=>{const p=object(m,['provider','id']);return {provider:text(p.provider),id:text(p.id)};});
  return {version:1,range:{start:r.start,end:r.end,amount:r.amount,unit:r.unit},allowedModels};
}
export function parseRemoteReport(value:unknown, query:RemoteQuery):UsageReport {
  const v=object(value,['scope','range','usage','models','warnings','recordCount','remote']);
  const q=parseRemoteQuery({version:1,range:v.range,allowedModels:query.allowedModels});
  if(v.scope!=='current-models'||recordKey(q.range)!==recordKey(query.range))return fail();
  const usage=parseUsage(v.usage), recordCount=integer(v.recordCount), allowed=new Set(query.allowedModels.map(m=>modelKey(m.provider,m.id)));
  const models=list(v.models,2048).map(m=>{
    const g=object(m,['provider','model','usage','recordCount']);
    const provider=text(g.provider),model=text(g.model);if(!allowed.has(modelKey(provider,model)))return fail();
    return {provider,model,usage:parseUsage(g.usage),recordCount:integer(g.recordCount)};
  });
  if(new Set(models.map(m=>modelKey(m.provider,m.model))).size!==models.length)return fail();
  for(const key of Object.keys(usage) as (keyof TokenUsage)[])if(models.reduce((n,m)=>n+m.usage[key],0)!==usage[key])return fail();
  if(models.reduce((n,m)=>n+m.recordCount,0)>recordCount)return fail();
  const remote=object(v.remote,['serverId','generatedAt','devices','diagnostics']);
  const devices=list(remote.devices,2048).map(d=>{
    const x=object(d,['deviceId','name','activationAt','lastSeen','lastUploaded']);
    return {deviceId:uuid(x.deviceId),activationAt:timestamp(x.activationAt),...(x.name===undefined?{}:{name:text(x.name)}),
      ...(x.lastSeen===undefined?{}:{lastSeen:timestamp(x.lastSeen)}),...(x.lastUploaded===undefined?{}:{lastUploaded:timestamp(x.lastUploaded)})};
  });
  return {scope:'current-models',range:q.range,usage,models,warnings:list(v.warnings,128).map(w=>text(w)),recordCount,
    remote:{serverId:uuid(remote.serverId),generatedAt:timestamp(remote.generatedAt),devices,diagnostics:diagnostics(remote.diagnostics)}};
}
export function digestBatch(batch:SyncBatch):string { return recordKey(batch); }
export function parseIdentity(value:unknown):ServerIdentity {
  const v=object(value,['version','serverId','serverTime']);if(v.version!==1)return fail();
  return {version:1,serverId:uuid(v.serverId),serverTime:timestamp(v.serverTime)};
}
export function parseRegistration(value:unknown):Registration {
  const v=object(value,['version','serverId','serverTime','deviceId','activationAt','credential']);
  const identity=parseIdentity({version:v.version,serverId:v.serverId,serverTime:v.serverTime});
  return {...identity,deviceId:uuid(v.deviceId),activationAt:timestamp(v.activationAt),credential:text(v.credential,256)};
}
export function parseAck(value:unknown):SyncAck {
  const v=object(value,['version','serverId','batchId','digest']);if(v.version!==1)return fail();
  return {version:1,serverId:uuid(v.serverId),batchId:uuid(v.batchId),digest:hash(v.digest)};
}
