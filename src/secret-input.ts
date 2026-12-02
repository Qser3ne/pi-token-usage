import { decodeKittyPrintable, isKeyRelease, parseKey, truncateToWidth } from '@earendil-works/pi-tui';

const MAX_LENGTH = 4096;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const ESCAPE_DELAY_MS = 25;
const MAX_ESCAPE_LENGTH = 64;
const MAX_PASTE_SENTINEL = 512;

/** Keys never leave this component except through the in-memory submit callback. */
export interface SecretInputOptions {
  onSubmit: (value: string) => void;
  onCancel: () => void;
  requestRender: () => void;
}

function isControl(char: string): boolean {
  const code = char.codePointAt(0)!;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

export class SecretInput {
  focused = false;
  private readonly options: SecretInputOptions;
  private chars: string[] = [];
  private buffer = '';
  private pasteChars: string[] | undefined;
  private pasteBad = false;
  private blocked = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private finished = false;

  constructor(options: SecretInputOptions) {
    this.options = options;
  }

  handleInput(data: string): void {
    if (this.disposed || this.finished || typeof data !== 'string' || data.length === 0) return;
    this.clearTimer();
    this.buffer += data;
    this.process();
    if (this.buffer.length > 0 && !this.disposed && !this.finished) this.armEscapeTimeout();
  }

  render(width: number): string[] {
    if (!Number.isFinite(width) || width <= 0) return [''];
    const shown = Math.min(this.chars.length, Math.max(0, width));
    const line = `密钥：${'●'.repeat(shown)}`;
    const hint = 'Enter 提交 · Ctrl-U 清空 · Esc 取消';
    return [truncateToWidth(line, width), truncateToWidth(hint, width)];
  }

  invalidate(): void {}

  clear(): void {
    this.chars = [];
    this.buffer = '';
    this.pasteChars = undefined;
    this.pasteBad = false;
    this.blocked = false;
    this.clearTimer();
    this.changed();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.chars = [];
    this.buffer = '';
    this.pasteChars = undefined;
    this.pasteBad = false;
    this.blocked = false;
    this.clearTimer();
  }

  private process(): void {
    while (this.buffer.length > 0 && !this.disposed && !this.finished) {
      if (this.pasteChars !== undefined) {
        if (!this.processPaste()) return;
        continue;
      }
      if (this.buffer.startsWith(PASTE_START)) {
        this.buffer = this.buffer.slice(PASTE_START.length);
        this.pasteChars = [];
        this.pasteBad = false;
        continue;
      }
      if (PASTE_START.startsWith(this.buffer)) return;
      if (this.buffer.charCodeAt(0) === 0x1b) {
        if (!this.processEscape()) return;
        continue;
      }
      const char = String.fromCodePoint(this.buffer.codePointAt(0)!);
      this.buffer = this.buffer.slice(char.length);
      this.plain(char);
    }
  }

  /** Returns true when input was consumed, false when more bytes are needed. */
  private processPaste(): boolean {
    if (this.buffer.startsWith(PASTE_END)) {
      this.buffer = this.buffer.slice(PASTE_END.length);
      this.finishPaste();
      return true;
    }
    if (PASTE_END.startsWith(this.buffer)) return false;
    const char = String.fromCodePoint(this.buffer.codePointAt(0)!);
    this.buffer = this.buffer.slice(char.length);
    if (this.pasteBad) return true;
    if (isControl(char) || this.pasteChars!.length + char.length > MAX_LENGTH) {
      this.pasteBad = true;
      this.pasteChars = [];
      return true;
    }
    this.pasteChars!.push(char);
    return true;
  }

  private finishPaste(): void {
    if (!this.pasteBad && this.pasteChars && this.pasteChars.length > 0) {
      this.chars = this.pasteChars.slice();
      this.blocked = false;
    } else {
      this.chars = [];
      this.blocked = true;
    }
    this.pasteChars = undefined;
    this.pasteBad = false;
    this.changed();
  }

  /** Returns true when input was consumed, false when more bytes are needed. */
  private processEscape(): boolean {
    const buffer = this.buffer;
    if (buffer.length === 1) return false;
    const second = buffer[1];
    if (second === '[') {
      let end = -1;
      for (let index = 2; index < buffer.length; index++) {
        const code = buffer.charCodeAt(index);
        if (code >= 0x40 && code <= 0x7e) {
          end = index;
          break;
        }
      }
      if (end < 0) {
        if (buffer.length > MAX_ESCAPE_LENGTH) {
          this.buffer = buffer.slice(2);
          return true;
        }
        return false;
      }
      const sequence = buffer.slice(0, end + 1);
      this.buffer = buffer.slice(end + 1);
      if (sequence.endsWith('u')) this.kittyPrintable(sequence);
      return true;
    }
    if (second === ']') {
      for (let index = 2; index < buffer.length; index++) {
        if (buffer.charCodeAt(index) === 0x07) {
          this.buffer = buffer.slice(index + 1);
          return true;
        }
        if (buffer.charCodeAt(index) === 0x1b && buffer[index + 1] === '\\') {
          this.buffer = buffer.slice(index + 2);
          return true;
        }
      }
      if (buffer.length > MAX_PASTE_SENTINEL) {
        this.buffer = '';
        return true;
      }
      return false;
    }
    if (second === 'O') {
      if (buffer.length < 3) return false;
      this.buffer = buffer.slice(3);
      return true;
    }
    const char = String.fromCodePoint(buffer.codePointAt(1)!);
    this.buffer = buffer.slice(1 + char.length);
    return true;
  }

  private kittyPrintable(sequence: string): void {
    if (isKeyRelease(sequence)) return;
    const key = parseKey(sequence);
    if (key !== undefined) {
      const parts = key.split('+'), base = parts[parts.length - 1];
      const modified = (name: string) => parts.includes(name);
      if (base === 'escape' || (base === 'c' && modified('ctrl'))) {
        this.cancel();
        return;
      }
      if (base === 'enter') {
        this.submit();
        return;
      }
      if (base === 'backspace') {
        this.backspace();
        return;
      }
      if (base === 'u' && modified('ctrl')) {
        this.clear();
        return;
      }
      if (key === 'space') {
        this.append(' ');
        return;
      }
      if (modified('ctrl') || modified('alt') || modified('super')) return;
      const printable = decodeKittyPrintable(sequence);
      if (printable !== undefined && printable.length > 0 && !this.hasControl(printable)) {
        for (const char of printable) this.append(char);
        return;
      }
      if ([...key].length === 1 && !isControl(key)) this.append(key);
      return;
    }
    const printable = decodeKittyPrintable(sequence);
    if (printable !== undefined && printable.length > 0 && !this.hasControl(printable)) {
      for (const char of printable) this.append(char);
    }
  }

  private hasControl(value: string): boolean {
    for (const char of value) if (isControl(char)) return true;
    return false;
  }

  private plain(char: string): void {
    if (char === '\r' || char === '\n') {
      this.submit();
      return;
    }
    if (char === '\x7f' || char === '\x08') {
      this.backspace();
      return;
    }
    if (char === '\x15') {
      this.clear();
      return;
    }
    if (char === '\x03') {
      this.cancel();
      return;
    }
    if (isControl(char)) return;
    this.append(char);
  }

  private append(char: string): void {
    if (this.blocked) return;
    if (this.chars.length >= MAX_LENGTH) {
      this.chars = [];
      this.blocked = true;
      this.changed();
      return;
    }
    this.chars.push(char);
    this.changed();
  }

  private backspace(): void {
    if (this.blocked || this.chars.length === 0) return;
    this.chars.pop();
    this.changed();
  }

  private submit(): void {
    if (this.blocked || this.chars.length === 0) return;
    const value = this.chars.join('');
    this.finished = true;
    this.chars = [];
    this.buffer = '';
    this.pasteChars = undefined;
    this.pasteBad = false;
    this.clearTimer();
    this.options.onSubmit(value);
  }

  private cancel(): void {
    if (this.finished || this.disposed) return;
    this.finished = true;
    this.chars = [];
    this.buffer = '';
    this.pasteChars = undefined;
    this.pasteBad = false;
    this.clearTimer();
    this.options.onCancel();
  }

  private armEscapeTimeout(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.finished) return;
      this.buffer = '';
      this.pasteChars = undefined;
      this.pasteBad = false;
      this.cancel();
    }, ESCAPE_DELAY_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private changed(): void {
    this.options.requestRender();
  }
}
