import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { promptConnectAddress, promptConnectSecret, runConnectProbe } from './connect-ui.ts';
import { resolveConnectAddress, verifyConnectTarget } from './remote/connect.ts';
import { readConnectConfig, saveConnectConfig, type ConfigSnapshot } from './remote/config-file.ts';
import { RemoteUsageError } from './remote/protocol.ts';
import type { RemoteSettings } from './remote/settings.ts';

export interface ConnectDependencies {
  agentDir?: () => string;
  platform?: NodeJS.Platform;
  readConfig?: typeof readConnectConfig;
  saveConfig?: typeof saveConnectConfig;
  resolveAddress?: typeof resolveConnectAddress;
  verifyTarget?: typeof verifyConnectTarget;
  promptAddress?: typeof promptConnectAddress;
  promptSecret?: typeof promptConnectSecret;
  probe?: typeof runConnectProbe;
}

const APPROVED_NOTICE = '认证验证通过，配置已保存，将重载启用';
const TUI_ONLY = '连接向导仅在交互式 TUI 中可用；未做任何修改。';

function notify(ctx: ExtensionCommandContext, text: string, level: 'info' | 'warning' | 'error' = 'info'): void {
  try { ctx.ui.notify(text, level); } catch {}
}

function platformName(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

function verificationNotice(error: unknown): string {
  if (!(error instanceof RemoteUsageError)) return '连接验证失败；原配置未修改。';
  switch (error.code) {
    case 'cancelled': return '';
    case 'auth': return '认证失败：密钥无效；原配置未修改。';
    case 'timeout': return '验证超时（5 秒）；原配置未修改。';
    case 'server-identity': return '服务器身份与既有设备记录不匹配；原配置未修改。';
    case 'client-identity': return '既有设备身份记录不可用；原配置未修改。';
    case 'configuration': return '统计服务地址或既有配置无效；原配置未修改。';
    default: return '无法验证统计服务：网络或服务响应异常；原配置未修改。';
  }
}

function saveNotice(error: unknown): string {
  if (error instanceof RemoteUsageError) {
    if (error.code === 'configuration-changed') return '配置在连接过程中已被其他进程修改；未覆盖，原配置保持不变。';
    if (error.code === 'configuration-busy') return '另一个进程正在写入统计配置；未修改，请稍后重试。';
    if (error.code === 'configuration-permissions') return '无法安全设置配置文件权限；配置未写入，原配置未修改。';
    if (error.code === 'cancelled') return '';
  }
  return '无法安全写入统计配置；原配置未修改。';
}

export function registerConnectCommand(
  pi: ExtensionAPI,
  deps: ConnectDependencies = {},
): { cancelActive: () => void } {
  const readConfig = deps.readConfig ?? readConnectConfig;
  const saveConfig = deps.saveConfig ?? saveConnectConfig;
  const resolveAddress = deps.resolveAddress ?? resolveConnectAddress;
  const verifyTarget = deps.verifyTarget ?? verifyConnectTarget;
  const promptAddress = deps.promptAddress ?? promptConnectAddress;
  const promptSecret = deps.promptSecret ?? promptConnectSecret;
  const probe = deps.probe ?? runConnectProbe;
  const agentDir = deps.agentDir ?? (() => getAgentDir());
  const platform = deps.platform ?? process.platform;
  let active: AbortController | undefined;

  async function run(_args: string, ctx: ExtensionCommandContext): Promise<void> {
    if (ctx.mode !== 'tui' || !ctx.hasUI) {
      if (ctx.mode === 'rpc' && ctx.hasUI) notify(ctx, TUI_ONLY, 'warning');
      else process.stderr.write('pi-token-usage: /token-connect 仅在交互式 TUI 中可用。\n');
      return;
    }
    if (_args.trim().length > 0) {
      notify(ctx, 'token-connect 不接受命令行参数；请在向导中输入地址和密钥，未做任何修改。', 'warning');
      return;
    }
    if (active) {
      notify(ctx, '已有连接向导正在运行，请先完成或取消当前向导。', 'warning');
      return;
    }
    if (typeof ctx.ui.custom !== 'function' || typeof ctx.ui.input !== 'function' ||
      typeof ctx.ui.confirm !== 'function' || typeof ctx.reload !== 'function') {
      notify(ctx, '当前 Pi 不支持连接向导所需的交互组件或原生重载；未做任何修改。', 'warning');
      return;
    }

    const controller = new AbortController();
    active = controller;
    try {
      let snapshot: ConfigSnapshot;
      try {
        snapshot = await readConfig(agentDir());
      } catch {
        if (!controller.signal.aborted) notify(ctx, '无法读取现有统计配置；未做任何修改。', 'error');
        return;
      }
      if (controller.signal.aborted) return;
      const previous = snapshot.settings.remote;
      const address = await promptAddress(ctx, previous?.url, controller.signal);
      if (controller.signal.aborted || address === undefined) return;

      let url: string;
      try {
        url = resolveAddress(address);
      } catch {
        notify(ctx, '服务器地址无效：请输入纯 IP/主机名（可含端口）或完整 HTTPS URL；未做任何修改。', 'warning');
        return;
      }
      if (controller.signal.aborted) return;

      if (previous && previous.url !== url) {
        let confirmed = false;
        try {
          confirmed = await ctx.ui.confirm(
            '更换统计服务',
            '更换目标后，原服务已确认的历史和未上传队列会留在原服务；新目标独立登记且不回填历史。继续？',
            { signal: controller.signal },
          );
        } catch {}
        if (controller.signal.aborted || !confirmed) return;
      }

      const remote: RemoteSettings = {
        url,
        token: '',
        deviceName: previous?.deviceName ?? platformName(platform),
      };
      const secret = await promptSecret(ctx, url, controller.signal);
      if (controller.signal.aborted) return;
      if (secret === undefined) return;
      if (secret.length === 0) {
        notify(ctx, '未输入密钥；未做任何修改。', 'warning');
        return;
      }
      remote.token = secret;

      let verified;
      try {
        verified = await probe(ctx, signal => verifyTarget(agentDir(), remote, { signal }), controller.signal);
      } catch (error) {
        const text = verificationNotice(error);
        if (text && !controller.signal.aborted) notify(ctx, text, 'error');
        return;
      }
      if (controller.signal.aborted || !verified) return;

      try {
        await saveConfig(agentDir(), remote, snapshot, { signal: controller.signal });
      } catch (error) {
        const text = saveNotice(error);
        if (text && !controller.signal.aborted) notify(ctx, text, 'error');
        return;
      }

      if (controller.signal.aborted) {
        notify(ctx, '配置已保存，但向导已取消或会话已关闭，未自动重载；请重启 Pi 或手动执行 /reload。', 'warning');
        return;
      }

      notify(ctx, APPROVED_NOTICE, 'info');
      try {
        await ctx.reload();
      } catch {
        notify(ctx, '配置已保存，但自动重载失败；请执行 /reload 后继续。', 'warning');
      }
    } finally {
      if (active === controller) active = undefined;
    }
  }

  pi.registerCommand('token-connect', {
    description: '输入统计服务器地址和密钥，验证后自动保存配置并重载启用',
    handler: run,
  });

  return {
    cancelActive(): void {
      const controller = active;
      active = undefined;
      controller?.abort();
    },
  };
}
