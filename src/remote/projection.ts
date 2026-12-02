import { recordKey } from '../query.ts';
import type { TokenUsage, UsageScan, UsageRecord } from '../types.ts';
import { parseObservation, parseSource, type DiagnosticCode, type WireObservation, type WireSource, integer } from './protocol.ts';
const fields=['input','output','cacheRead','cacheWrite','totalTokens'] as const;
const empty=():TokenUsage=>({input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0});
/** Old history is evidence only; never transmit its usage, text, or filesystem paths. */
export function projectForSync(scan:UsageScan,device:{deviceId:string;activationAt:number}):{sources:WireSource[];observations:WireObservation[];diagnostics:DiagnosticCode[]} {
  const diagnostics=new Set<DiagnosticCode>(scan.warnings.length?['source-incomplete']:[]);
  const pathRef=(path:string)=>recordKey(['path',device.deviceId,path]);
  const byPath=new Map(scan.sources.map(s=>[s.path,s]));
  const ref=(path:string)=>byPath.has(path)?recordKey(['source',device.deviceId,path,byPath.get(path)!.sessionKey]):pathRef(path);
  const observations:WireObservation[]=[], needed=new Set<string>();
  for(const r of scan.records) {
    if(r.timestamp<device.activationAt)continue;
    const summary=['subagent','bg_wait'].includes(r.toolName??'');
    let usage=r.usage;
    if(summary) {
      const refs=r.childRefs??[];
      if(!refs.length||!refs.every(p=>byPath.has(p)&&(byPath.get(p)!.startedAt??-1)<=r.timestamp)) {diagnostics.add('boundary-uncertain');continue;}
      if(!refs.every(p=>(byPath.get(p)!.startedAt??-1)>=device.activationAt)) {
        const covered=empty(),old=empty(),seen=new Set<string>();
        for(const child of scan.records) {
          if(!refs.includes(child.source)||child.kind!=='assistant'||child.inherited||child.timestamp>r.timestamp||seen.has(child.key))continue;
          seen.add(child.key);
          for(const field of fields) {covered[field]=integer(covered[field]+child.usage[field]);if(child.timestamp<device.activationAt)old[field]=integer(old[field]+child.usage[field]);}
        }
        if(!fields.every(f=>covered[f]===r.usage[f])) {diagnostics.add('boundary-uncertain');continue;}
        usage=Object.fromEntries(fields.map(f=>[f,r.usage[f]-old[f]])) as unknown as TokenUsage;
      }
    }
    const raw:WireObservation={
      eventKey:summary?recordKey([r.key,device.activationAt,'post-activation-summary']):r.key,
      sourceRef:ref(r.source),timestamp:r.timestamp,usage,kind:r.kind,
      boundary:summary?'proven-summary':'direct',
      ...(summary?{toolName:r.toolName,childRefs:r.childRefs!.map(ref),runKey:recordKey(['run',r.summaryKey??r.key])}:{
        ...(r.provider===undefined?{}:{provider:r.provider}),...(r.model===undefined?{}:{model:r.model}),
        ...(r.toolName===undefined?{}:{toolName:r.toolName})}),
      ...(r.inherited===undefined?{}:{inherited:r.inherited}),
    };
    try { observations.push(parseObservation(raw));needed.add(r.source);for(const p of r.childRefs??[])needed.add(p); }
    catch {diagnostics.add('source-incomplete');}
  }
  // Include ancestors for identity/coverage, but no historical token values.
  for(const path of needed){
    const parent=byPath.get(path)?.parentSource;
    if(parent&&!byPath.has(parent))diagnostics.add('source-incomplete');
    if(parent&&!needed.has(parent))needed.add(parent);
  }
  const sources:WireSource[]=[],seenSources=new Set<string>();
  function addSource(source:WireSource):void{
    if(!seenSources.has(source.ref)){sources.push(parseSource(source));seenSources.add(source.ref);}
  }
  for(const path of [...needed].sort()){
    const s=byPath.get(path);if(!s)continue;
    const parent=s.parentReference??s.parentSource,known=s.parentSource?byPath.get(s.parentSource):undefined;
    const proven=known?.startedAt!==undefined&&s.startedAt!==undefined&&known.startedAt<=s.startedAt;
    if(parent&&!proven)diagnostics.add('source-incomplete');
    // Stable raw alias is an immutable fact; current generation evidence is separate.
    addSource({ref:ref(path),sessionKey:s.sessionKey,pathRef:pathRef(path),...(parent?{parentRef:pathRef(parent)}:{}),
      ...(proven?{parentGeneration:{ref:ref(known!.path),startedAt:known!.startedAt!}}:{}),
      ...(s.startedAt===undefined?{}:{startedAt:s.startedAt})});
    // Existing wire sources can represent temporal aliases without schema changes.
    // Keep alias rows generation-scoped; a reused link must not reassign old evidence.
    for(const alias of new Set(s.aliases??[]))if(alias!==path)addSource({
      ref:recordKey(['source',device.deviceId,alias,s.sessionKey]),sessionKey:s.sessionKey,pathRef:pathRef(alias),
      ...(s.startedAt===undefined?{}:{startedAt:s.startedAt}),
    });
  }
  return {sources,observations,diagnostics:[...diagnostics].sort()};
}
