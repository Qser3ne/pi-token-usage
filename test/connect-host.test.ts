import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir, readFile, stat} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {message, session, temporary} from './fixtures.ts';
import {digestBatch} from '../src/remote/protocol.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const key = 'FIXTURE-CONNECT-KEY-123';
const expectedDeviceName = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';

test('Pi1.7 token-connect reloads natively without model calls or key in transcript', {timeout:30000}, async t => {
  const root = await temporary(t), agent = join(root, 'agent'), cwd = join(root, 'cwd'), sessions = join(agent, 'sessions');
  await mkdir(sessions, {recursive:true}); await mkdir(cwd, {recursive:true});
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const serverNow = Date.now() - 60000;
  await session(join(sessions, 'today.jsonl'), [message('host-usage', 7, {timestamp:new Date().toISOString()})]);

  const bundle = process.env.PI_HOST_BUNDLE ??
    join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), 'bundle', 'index.js');
  const host = await import(pathToFileURL(bundle).href);
  const serverId = crypto.randomUUID();
  const modelRequests:unknown[] = [], notices:string[] = [], lifecycle:string[] = [], calls:string[] = [];
  let identities = 0, registers = 0, syncs = 0;
  t.mock.method(globalThis, 'fetch', async (url:unknown, init:any = {}) => {
    const target = String(url), body = init.body ? JSON.parse(init.body) : undefined;
    calls.push(target);
    if (target.endsWith('/v1/identity')) {
      identities++;
      return new Response(JSON.stringify({version:1, serverId, serverTime:serverNow}));
    }
    if (target.endsWith('/v1/register')) {
      registers++; assert.equal(body.name, expectedDeviceName);
      return new Response(JSON.stringify({version:1, serverId, serverTime:serverNow,
        deviceId:body.deviceId, activationAt:serverNow, credential:'device-upload-credential'}));
    }
    if (target.endsWith('/v1/sync')) {
      syncs++; assert.equal(JSON.stringify(body).includes(key), false);
      return new Response(JSON.stringify({version:1, serverId, batchId:body.batchId, digest:digestBatch(body)}));
    }
    throw new Error('unexpected request ' + target);
  });

  const settingsManager = host.SettingsManager.inMemory({});
  const loader = new host.DefaultResourceLoader({
    cwd, agentDir:agent, settingsManager,
    additionalExtensionPaths:[join(repo, 'src/index.ts')],
    noSkills:true, noPromptTemplates:true, noThemes:true, noContextFiles:true,
    extensionFactories:[(pi:any) => {
      pi.on('session_start', (event:any) => { lifecycle.push('start:' + event.reason); });
      pi.on('session_shutdown', (event:any) => { lifecycle.push('shutdown:' + event.reason); });
    }],
  });
  await loader.reload();

  const modelRuntime = await host.ModelRuntime.create({
    authPath:join(agent, 'auth.json'), modelsPath:join(agent, 'models.json'),
  });
  for (const name of ['stream', 'streamSimple', 'complete', 'completeSimple']) {
    modelRuntime[name] = (...args:unknown[]) => {
      modelRequests.push({name, args});
      throw new Error('model calls are forbidden');
    };
  }
  const model = {provider:'fixture', id:'fixture-model', name:'fixture-model', api:'openai-completions',
    baseUrl:'https://127.0.0.1:1', reasoning:false, input:['text'], contextWindow:4096, maxTokens:512,
    cost:{input:0, output:0, cacheRead:0, cacheWrite:0}};
  const {session: sdkSession} = await host.createAgentSession({
    cwd, agentDir:agent, model, thinkingLevel:'off', modelRuntime,
    settingsManager, sessionManager:host.SessionManager.inMemory(cwd),
    resourceLoader:loader, noTools:'all',
  });
  t.after(() => sdkSession.dispose());

  const ui:any = {
    select:async () => undefined,
    confirm:async () => true,
    input:async () => '192.0.2.10',
    notify:(text:string) => { notices.push(String(text)); },
    onTerminalInput:() => () => {},
    setStatus() {}, setWorkingMessage() {}, setWorkingVisible() {}, setWorkingIndicator() {},
    setHiddenThinkingLabel() {}, setWidget() {}, setFooter() {}, setHeader() {}, setTitle() {},
    custom:(factory:any, options:any) => new Promise(resolve => {
      let finished = false;
      const done = (value:any) => { if (!finished) { finished = true; resolve(value); } };
      const component = factory({requestRender() {}}, {fg:(_color:string, value:string) => value}, {}, done);
      if (String(options?.blocked?.message ?? '').includes('密钥')) {
        queueMicrotask(() => {
          component.focused = true;
          component.handleInput(key);
          component.handleInput('\r');
        });
      }
    }),
    pasteToEditor() {}, setEditorText() {}, getEditorText:() => '',
    editor:async () => undefined, addAutocompleteProvider() {},
    setEditorComponent() {}, getEditorComponent:() => undefined,
  };
  await sdkSession.bindExtensions({
    uiContext:ui,
    mode:'tui',
    commandContextActions:{
      waitForIdle:() => sdkSession.waitForIdle(),
      newSession:async () => ({cancelled:false}),
      fork:async () => ({cancelled:false}),
      navigateTree:async () => ({cancelled:false}),
      switchSession:async () => ({cancelled:false}),
      reload:() => sdkSession.reload(),
    },
  });

  await sdkSession.prompt('/token-connect');
  const deadline = Date.now() + 10000;
  while ((registers === 0 || syncs === 0) && Date.now() < deadline) await delay(10);
  await delay(250);

  assert.equal(modelRequests.length, 0);
  assert.equal(JSON.stringify(sdkSession.messages).includes(key), false);
  assert.equal(JSON.stringify(notices).includes(key), false);
  assert.ok(notices.includes('认证验证通过，配置已保存，将重载启用'), notices.join('\n'));
  assert.equal(registers, 1);
  assert.equal(syncs, 1);
  assert.equal(identities, 2);
  assert.equal(lifecycle.filter(item => item === 'shutdown:reload').length, 1);
  assert.equal(lifecycle.filter(item => item === 'start:reload').length, 1);
  assert.ok(lifecycle.indexOf('start:startup') < lifecycle.indexOf('shutdown:reload'));

  const config = JSON.parse(await readFile(join(agent, 'pi-token-usage.json'), 'utf8'));
  assert.equal(config.remote.url, 'https://192.0.2.10/pi-token-usage');
  assert.equal(config.remote.token, key);
  assert.equal(config.remote.deviceName, expectedDeviceName);
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(agent, 'pi-token-usage.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(agent, 'pi-token-usage', 'remote-v1'))).mode & 0o777, 0o700);
  }
});
