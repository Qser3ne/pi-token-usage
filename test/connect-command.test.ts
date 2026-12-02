import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import type {ExtensionAPI, ExtensionCommandContext} from '@earendil-works/pi-coding-agent';
import {registerConnectCommand} from '../src/connect-command.ts';
import {RemoteUsageError} from '../src/remote/protocol.ts';

const key = 'FIXTURE-KEY-123';
const identity = {version:1 as const, serverId:'00000000-0000-0000-0000-000000000001', serverTime:1};
const snapshot = {
  raw:'{"remote":{"url":"https://old.example/pi-token-usage","token":"old-key","deviceName":"Office"}}' as string|undefined,
  settings:{remote:{url:'https://old.example/pi-token-usage',token:'old-key',deviceName:'Office'}} as any,
};

function harness(overrides:Record<string, unknown> = {}) {
  const order:string[] = [], notices:{text:string;level:string}[] = [], commands = new Map<string, unknown>();
  const saves:{remote:any;snapshot:any;signal?:AbortSignal}[] = [];
  const confirms:{title:string;message:string}[] = [];
  let reloads = 0, signal:AbortSignal|undefined;
  const readSnapshot = overrides.readConfig ? undefined : snapshot;
  const deps:any = {
    agentDir: () => '/tmp/token-connect-agent',
    platform: 'linux',
    readConfig: async () => { order.push('read'); return snapshot; },
    promptAddress: async () => { order.push('address'); return '192.0.2.10'; },
    resolveAddress: () => { order.push('resolve'); return 'https://192.0.2.10/pi-token-usage'; },
    promptSecret: async () => { order.push('key'); return key; },
    probe: async (_ctx:unknown, work:(signal:AbortSignal)=>Promise<typeof identity>, s:AbortSignal) => {
      order.push('probe'); signal = s; return work(s);
    },
    verifyTarget: async () => { order.push('verify'); return identity; },
    saveConfig: async (_dir:string, remote:any, snap:any, options:any) => {
      order.push('save'); signal = options?.signal;
      saves.push({remote, snapshot:snap, signal:options?.signal});
    },
    ...overrides,
  };
  const confirm = (overrides.confirm as any) ?? (async () => true);
  const ctx:any = {
    mode:'tui', hasUI:true,
    reload: async () => { reloads++; order.push('reload'); },
    ui: {
      input: async () => '', custom: async () => undefined,
      confirm: async (title:string, message:string) => { confirms.push({title, message}); order.push('confirm'); return confirm(title, message); },
      notify: (text:string, level = 'info') => { notices.push({text, level}); order.push('notice'); },
    },
  };
  const handle = registerConnectCommand({registerCommand:(name:string, command:unknown) => commands.set(name, command)} as unknown as ExtensionAPI, deps);
  return {order, notices, commands, saves, confirms, ctx, deps, handle, readSnapshot,
    handler: (args = '', context: any = ctx) => (commands.get('token-connect') as any).handler(args, context),
    get reloads() { return reloads; }, get signal() { return signal; }};
}

test('verifies, saves, announces and reloads natively exactly once', async () => {
  const h = harness();
  await h.handler();
  assert.deepEqual(h.order, ['read', 'address', 'resolve', 'confirm', 'key', 'probe', 'verify', 'save', 'notice', 'reload']);
  assert.equal(h.reloads, 1);
  assert.equal(h.notices.at(-1)?.text, '认证验证通过，配置已保存，将重载启用');
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].remote.url, 'https://192.0.2.10/pi-token-usage');
  assert.equal(h.saves[0].remote.token, key);
  assert.equal(h.saves[0].remote.deviceName, 'Office');
  assert.equal(h.saves[0].snapshot, snapshot);
  assert.equal(JSON.stringify(h.notices).includes(key), false);
  assert.equal(h.confirms.length, 1);
});

test('rpc never prompts for or echoes a key', async () => {
  const h = harness();
  let prompted = 0;
  h.deps.promptAddress = async () => { prompted++; return '192.0.2.10'; };
  const notices:string[] = [];
  const ctx = {mode:'rpc', hasUI:true, ui:{notify:(text:string) => notices.push(text)}, reload:async () => {}} as unknown as ExtensionCommandContext;
  await h.handler('DO_NOT_ECHO_KEY', ctx);
  assert.doesNotMatch(notices.join('\n'), /DO_NOT_ECHO_KEY/);
  assert.equal(prompted, 0);
  assert.match(notices.join('\n'), /TUI/);
});

test('print writes fixed stderr and never invokes UI', async t => {
  const h = harness(), written:string[] = [];
  t.mock.method(process.stderr, 'write', (chunk:string) => { written.push(String(chunk)); return true; });
  let uiCalls = 0;
  h.deps.promptAddress = async () => { uiCalls++; return '192.0.2.10'; };
  const ctx = {mode:'print', hasUI:false, ui:{notify:() => { uiCalls++; }, input:async () => { uiCalls++; return ''; },
    custom:async () => { uiCalls++; return undefined; }, confirm:async () => { uiCalls++; return true; }}, reload:async () => {}} as unknown as ExtensionCommandContext;
  await h.handler('', ctx);
  assert.equal(uiCalls, 0);
  assert.match(written.join(''), /TUI/);
});

test('unsupported host capabilities fail before collecting any secret', async () => {
  for (const missing of ['reload', 'custom', 'input'] as const) {
    const h = harness();
    let prompted = 0;
    h.deps.promptAddress = async () => { prompted++; return '192.0.2.10'; };
    if (missing === 'reload') delete h.ctx.reload;
    else delete h.ctx.ui[missing];
    await h.handler('');
    assert.equal(prompted, 0, missing);
    assert.equal(h.saves.length, 0, missing);
    assert.match(h.notices.map(notice => notice.text).join('\n'), /不支持|不可用/, missing);
  }
});

test('only one wizard runs per instance and duplicates are rejected', async () => {
  let release!:(value:string) => void;
  const h = harness({promptAddress: () => new Promise<string>(resolve => { release = resolve; })});
  const first = h.handler();
  await tick();
  await h.handler();
  assert.match(h.notices.at(-1)!.text, /正在运行|正在配置/);
  release('192.0.2.10');
  await first;
  assert.equal(h.saves.length, 1);
  assert.equal(h.reloads, 1);
});

test('address, key and target-change cancellation preserve the old configuration', async () => {
  const cancelled = harness({promptAddress: async () => undefined});
  await cancelled.handler();
  assert.equal(cancelled.saves.length, 0);
  assert.equal(cancelled.reloads, 0);

  const noKey = harness({promptSecret: async () => undefined});
  await noKey.handler();
  assert.equal(noKey.saves.length, 0);
  assert.equal(noKey.reloads, 0);

  const changed = harness({confirm: async () => false, resolveAddress: () => 'https://new.example/pi-token-usage'});
  await changed.handler();
  assert.equal(changed.confirms.length, 1);
  assert.match(changed.confirms[0].message, /原服务|旧服务|保留/);
  assert.equal(changed.saves.length, 0);
  assert.equal(changed.reloads, 0);
});

test('changing the target asks first, keeps the old partition and preserves the device name', async () => {
  const h = harness({resolveAddress: () => 'https://new.example/pi-token-usage'});
  await h.handler();
  assert.equal(h.confirms.length, 1);
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].remote.url, 'https://new.example/pi-token-usage');
  assert.equal(h.saves[0].remote.deviceName, 'Office');
  assert.equal(h.saves[0].snapshot, snapshot);
  assert.equal(JSON.stringify(h.notices).includes('删除'), false);
});

test('same target reuses the snapshot without asking to change services', async () => {
  const h = harness({resolveAddress: () => 'https://old.example/pi-token-usage'});
  await h.handler();
  assert.equal(h.confirms.length, 0);
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].snapshot, snapshot);
  assert.equal(h.saves[0].remote.deviceName, 'Office');
});

test('first connection uses a platform name and never uploads a hostname', async () => {
  for (const [platform, name] of [['win32', 'Windows'], ['darwin', 'macOS'], ['linux', 'Linux']] as const) {
    const h = harness({platform, readConfig: async () => ({raw:undefined, settings:{}})});
    await h.handler();
    assert.equal(h.saves[0].remote.deviceName, name);
    assert.equal(JSON.stringify(h.saves[0].remote).includes('hostname'), false);
  }
});

test('verification failures keep the old configuration and never reload', async () => {
  const h = harness({verifyTarget: async () => { throw new RemoteUsageError('auth'); }});
  await h.handler();
  assert.equal(h.saves.length, 0);
  assert.equal(h.reloads, 0);
  assert.match(h.notices.at(-1)!.text, /认证/);
  assert.match(h.notices.at(-1)!.text, /未修改/);
});

test('raw provider errors never leak the key or response text', async () => {
  const h = harness({verifyTarget: async () => { throw new Error(`boom ${key} raw-response`); }});
  await h.handler();
  assert.equal(JSON.stringify(h.notices).includes(key), false);
  assert.equal(JSON.stringify(h.notices).includes('raw-response'), false);
  assert.equal(h.saves.length, 0);
});

test('save failures report that nothing was changed and do not reload', async () => {
  const h = harness({saveConfig: async () => { throw new RemoteUsageError('configuration-permissions'); }});
  await h.handler();
  assert.equal(h.reloads, 0);
  assert.match(h.notices.at(-1)!.text, /未写入|未修改/);
});

test('a saved configuration whose reload fails asks for manual reload without resetting state', async () => {
  const h = harness();
  h.ctx.reload = async () => { throw new Error('reload failed'); };
  await h.handler();
  assert.equal(h.saves.length, 1);
  assert.match(h.notices.at(-1)!.text, /配置已保存/);
  assert.match(h.notices.at(-1)!.text, /\/reload/);
  assert.equal(h.notices.some(notice => /已登记|已同步|已上传/.test(notice.text)), false);
});

test('shutdown cancels address, probe and pre-commit save without late success', async () => {
  let releaseAddress!:(value:string) => void;
  const address = harness({promptAddress: () => new Promise<string>(resolve => { releaseAddress = resolve; })});
  const addressRun = address.handler();
  await tick();
  address.handle.cancelActive();
  releaseAddress('192.0.2.10');
  await addressRun;
  assert.equal(address.saves.length, 0);
  assert.equal(address.reloads, 0);

  const probe = harness({probe: async (_ctx:unknown, _work:unknown, s:AbortSignal) => {
    await new Promise<void>(resolve => s.addEventListener('abort', () => resolve(), {once:true}));
    return identity;
  }});
  const probeRun = probe.handler();
  await tick();
  probe.handle.cancelActive();
  await probeRun;
  assert.equal(probe.saves.length, 0);
  assert.equal(probe.reloads, 0);

  const save = harness({saveConfig: async (_dir:string, _remote:any, _snapshot:any, options:any) => {
    await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), {once:true}));
    throw new RemoteUsageError('cancelled');
  }});
  const saveRun = save.handler();
  await tick();
  save.handle.cancelActive();
  await saveRun;
  assert.equal(save.reloads, 0);
  assert.equal(save.notices.some(notice => /认证验证通过，配置已保存/.test(notice.text)), false);
});

test('a commit that lands after shutdown is reported as saved without a stale reload', async () => {
  const h = harness({saveConfig: (_dir:string, remote:any, snapshot:any, options:any) => new Promise<void>(resolve => {
    h.saves.push({remote, snapshot, signal:options.signal});
    options.signal.addEventListener('abort', () => resolve(), {once:true});
  })});
  const run = h.handler();
  await tick();
  h.handle.cancelActive();
  await run;
  assert.equal(h.saves.length, 1);
  assert.equal(h.reloads, 0);
  assert.equal(h.notices.some(notice => notice.text === '认证验证通过，配置已保存，将重载启用'), false);
  assert.match(h.notices.at(-1)!.text, /已保存/);
  assert.match(h.notices.at(-1)!.text, /未.*重载|手动.*reload|重启/);
});

test('the command rejects arguments without echoing them', async () => {
  const h = harness();
  await h.handler('DO_NOT_ECHO_KEY');
  assert.deepEqual(h.order, ['notice']);
  assert.equal(JSON.stringify(h.notices).includes('DO_NOT_ECHO_KEY'), false);
  assert.match(h.notices.at(-1)!.text, /参数/);
});
