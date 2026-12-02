import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openUsageStore } from './store.ts';
import { createUsageServer } from './http.ts';
import { closeGlobalQueries } from './accounting.ts';
import { RemoteUsageError, text } from '../remote/protocol.ts';
export async function startUsageServer(args:string[],env:NodeJS.ProcessEnv):Promise<{close():Promise<void>}> {
  let host='127.0.0.1',port=43187,db:string|undefined;
  const seen=new Set<string>();
  for(let i=0;i<args.length;i+=2){
    const flag=args[i],value=args[i+1];
    if(!value||!['--host','--port','--db'].includes(flag)||seen.has(flag))throw new RemoteUsageError('configuration');
    seen.add(flag);
    if(flag==='--host')host=text(value);
    if(flag==='--db')db=value;
    if(flag==='--port'){if(!/^\d+$/.test(value))throw new RemoteUsageError('configuration');port=Number(value);}
  }
  if(!db||!Number.isInteger(port)||port<0||port>65535||!env.PI_TOKEN_USAGE_SERVER_TOKEN)throw new RemoteUsageError('configuration');
  const registrationToken=text(env.PI_TOKEN_USAGE_SERVER_TOKEN,4096);
  const store=openUsageStore(db),server=createUsageServer({store,registrationToken});
  try {await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(port,host,()=>{server.removeListener('error',no);yes();});});}
  catch {store.close();throw new RemoteUsageError('listen');}
  let closing:Promise<void>|undefined;
  const close=():Promise<void>=>closing??= (async()=>{
    process.removeListener('SIGTERM',signal);process.removeListener('SIGINT',signal);
    const stopped=new Promise<void>(yes=>server.close(()=>yes()));
    await closeGlobalQueries(store.path);server.closeAllConnections();await stopped;store.close();
  })();
  const signal=()=>{void close();};process.once('SIGTERM',signal);process.once('SIGINT',signal);
  return {close};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  startUsageServer(process.argv.slice(2),process.env).then(()=>console.log('Pi usage statistics server started'))
    .catch(()=>{console.error('Pi usage statistics server could not start; check explicit database, listener, and protected token configuration.');process.exitCode=1;});
}
