import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { join } from 'node:path';
import { collectUsage } from './collector.ts';
import { SnapshotCache } from './cache.ts';
import { formatReport, shortcutHelp, usageHelp } from './format.ts';
import { parseRange, recordKey } from './query.ts';
import type { UsageReport, ModelIdentity } from './types.ts';
import { createRemoteUsageRuntime } from './remote/runtime.ts';
import { loadUsageSettings, type UsageSettings } from './remote/settings.ts';
import { queryRemoteUsage } from './remote/query-client.ts';
import { RemoteUsageError } from './remote/protocol.ts';
import { registerConnectCommand } from './connect-command.ts';

const reportType = 'pi-token-usage.report';
export default function tokenUsage(pi: ExtensionAPI): void {
  const memoryCache = new SnapshotCache();
  let generation=0,sequence=0,queried=false,active:AbortController|undefined;
  let remote:ReturnType<typeof createRemoteUsageRuntime>|undefined,connect:{cancelActive():void}|undefined;
  pi.on('session_shutdown',()=>{
    connect?.cancelActive();generation++;active?.abort();const old=remote;remote=undefined;return old?.dispose();
  });
  pi.on('session_start',(_event,ctx)=>{
    generation++;active?.abort();remote??=createRemoteUsageRuntime({agentDir:getAgentDir()});remote.start(ctx);
  });
  pi.on('model_select',()=>{generation++;active?.abort();});
  pi.on('turn_end',(_event,ctx)=>{remote?.refresh(ctx);});
  pi.on('agent_end',(_event,ctx)=>{remote?.refresh(ctx);});
  pi.registerEntryRenderer<UsageReport>(reportType,(entry,_options,theme)=>
    new Text(theme.fg('text',entry.data?formatReport(entry.data):'Token 用量报告不可用'),1,1));
  function models(ctx:ExtensionCommandContext):ModelIdentity[] {
    const scoped=ctx.scopedModels;
    return (scoped.length?scoped.map(entry=>entry.model):ctx.modelRegistry.getAvailable()).map(({provider,id})=>({provider,id}));
  }
  async function query(args:string,ctx:ExtensionCommandContext,shortcut=false):Promise<void> {
    const now=Date.now();let range;
    try{
      if(shortcut&&args.trim())throw new RangeError(shortcutHelp);
      range=parseRange(shortcut?'24h':args,now);
    }catch(error){
      if(ctx.hasUI)ctx.ui.notify(error instanceof RangeError?error.message:usageHelp,'warning');return;
    }
    const current=generation,request=++sequence,agentDir=getAgentDir();
    active?.abort();const controller=new AbortController();active=controller;
    let allowedModels:ModelIdentity[]|undefined,settings:UsageSettings|undefined,attemptedConfig=false;
    async function canPublish():Promise<boolean> {
      if(current!==generation||request!==sequence||controller.signal.aborted)return false;
      try{
        if(allowedModels&&recordKey(allowedModels)!==recordKey(models(ctx)))return false;
        if(settings){if(recordKey(settings)!==recordKey(await loadUsageSettings(agentDir)))return false;}
        else if(attemptedConfig){try{await loadUsageSettings(agentDir);return false;}catch{}}
      }catch{return false;}
      return current===generation&&request===sequence&&!controller.signal.aborted;
    }
    if(!queried&&ctx.hasUI)ctx.ui.notify('正在读取 Pi 用量；首次查询可能较慢…','info');queried=true;
    let report:UsageReport;
    try{
      // Freeze the picker's default list without authentication or catalogue refresh.
      allowedModels=models(ctx);attemptedConfig=true;settings=await loadUsageSettings(agentDir);
      report=settings.remote
        ?await queryRemoteUsage(settings.remote,{version:1,range,allowedModels},{agentDir,signal:controller.signal})
        :await collectUsage({roots:[join(agentDir,'sessions'),ctx.sessionManager.getSessionDir()],
          cacheDir:join(agentDir,'pi-token-usage','cache-v1'),range,memoryCache,allowedModels});
    }catch(error){
      if(await canPublish())if(ctx.hasUI)ctx.ui.notify(error instanceof RemoteUsageError
        ?'全局用量不可用：'+error.message
        :`用量查询失败：${error instanceof Error?error.message:String(error)}`,'error');
      return;
    }
    if(!await canPublish())return;
    pi.appendEntry<UsageReport>(reportType,report);
    if(ctx.mode==='rpc')ctx.ui.notify(formatReport(report),'info');
  }
  pi.registerCommand('token',{description:'查询当前模型列表的 Pi token 用量：/token xh 或 /token xd',handler:(args,ctx)=>query(args,ctx)});
  pi.registerCommand('token-usage',{description:'查询当前模型列表最近 24 小时的 Pi token 用量',handler:(args,ctx)=>query(args,ctx,true)});
  connect=registerConnectCommand(pi);
}
