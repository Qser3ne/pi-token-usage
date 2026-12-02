import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import type { Component, Focusable } from '@earendil-works/pi-tui';
import { Key, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import type { ServerIdentity } from './remote/protocol.ts';
import { RemoteUsageError } from './remote/protocol.ts';
import { SecretInput } from './secret-input.ts';

class SecretModal implements Component, Focusable {
  focused = false;
  private disposed = false;
  private readonly input: SecretInput;
  private readonly header: string[];
  private readonly onExternalDispose: () => void;

  constructor(input: SecretInput, header: string[], onExternalDispose: () => void) {
    this.input = input;
    this.header = header;
    this.onExternalDispose = onExternalDispose;
  }

  handleInput(data: string): void {
    this.input.handleInput(data);
  }

  render(width: number): string[] {
    const lines = this.header.map(line => truncateToWidth(line, Math.max(0, width)));
    return [...lines, ...this.input.render(width)];
  }

  invalidate(): void {
    this.input.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.input.dispose();
    this.onExternalDispose();
  }
}

class ProbeModal implements Component {
  focused = false;
  private disposed = false;
  private readonly message: string;
  private readonly cancel: () => void;
  private readonly onDispose: () => void;

  constructor(message: string, cancel: () => void, onDispose: () => void) {
    this.message = message;
    this.cancel = cancel;
    this.onDispose = onDispose;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) this.cancel();
  }

  render(width: number): string[] {
    return [truncateToWidth(this.message, Math.max(0, width))];
  }

  invalidate(): void {}

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDispose();
  }
}

export async function promptConnectAddress(
  ctx: ExtensionCommandContext,
  previousUrl?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) return undefined;
  const placeholder = previousUrl
    ? `当前：${previousUrl}`
    : '192.0.2.10、stats.example:8443 或完整 https://…';
  return ctx.ui.input('统计服务器地址', placeholder, { signal });
}

export async function promptConnectSecret(
  ctx: ExtensionCommandContext,
  resolvedUrl: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) return undefined;
  return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    let settled = false;
    let modal: SecretModal | undefined;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      input.dispose();
      done(value);
    };
    const abort = (): void => finish(undefined);
    const input = new SecretInput({
      onSubmit: value => finish(value),
      onCancel: () => finish(undefined),
      requestRender: () => tui.requestRender(),
    });
    modal = new SecretModal(
      input,
      [
        theme.fg('accent', '连接统计服务'),
        theme.fg('text', `目标：${resolvedUrl}`),
        theme.fg('dim', '先验证认证和服务器身份，再保存配置；密钥不会显示或写入会话。'),
      ],
      () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        done(undefined);
      },
    );
    if (signal?.aborted) queueMicrotask(abort);
    else signal?.addEventListener('abort', abort, { once: true });
    return modal;
  }, { blocked: { kind: 'auth', message: '等待输入统计服务密钥' } });
}

export async function runConnectProbe(
  ctx: ExtensionCommandContext,
  work: (signal: AbortSignal) => Promise<ServerIdentity>,
  signal?: AbortSignal,
): Promise<ServerIdentity | undefined> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) throw new RemoteUsageError('configuration');
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', forwardAbort, { once: true });

  let failure: RemoteUsageError | undefined;
  let started = false;
  let result: ServerIdentity | undefined;
  try {
    result = await ctx.ui.custom<ServerIdentity | undefined>((tui, theme, _keybindings, done) => {
      let settled = false;
      const finish = (value: ServerIdentity | undefined): void => {
        if (settled) return;
        settled = true;
        done(value);
      };
      const onAbort = (): void => finish(undefined);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      const modal = new ProbeModal(
        theme.fg('text', '正在验证统计服务认证和服务器身份…（Esc 取消）'),
        () => controller.abort(),
        () => controller.abort(),
      );
      if (!started) {
        started = true;
        if (!controller.signal.aborted) {
          work(controller.signal).then(
            identity => {
              if (!controller.signal.aborted) finish(identity);
            },
            error => {
              if (controller.signal.aborted) return;
              failure = error instanceof RemoteUsageError ? error : new RemoteUsageError('network');
              finish(undefined);
            },
          );
        }
      }
      if (controller.signal.aborted) queueMicrotask(onAbort);
      tui.requestRender();
      return modal;
    }, { blocked: { kind: 'auth', message: '验证统计服务连接' } });
  } finally {
    signal?.removeEventListener('abort', forwardAbort);
  }
  if (failure) throw failure;
  return result;
}
