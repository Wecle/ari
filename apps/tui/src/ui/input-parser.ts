export type KeyEvent =
  | { type: 'char'; value: string }
  | { type: 'paste'; value: string }
  | { type: 'enter'; shift?: boolean }
  | { type: 'backspace' }
  | { type: 'delete' }
  | { type: 'tab'; shift?: boolean }
  | { type: 'escape' }
  | { type: 'up'; alt?: boolean; shift?: boolean }
  | { type: 'down'; alt?: boolean; shift?: boolean }
  | { type: 'left'; alt?: boolean }
  | { type: 'right'; alt?: boolean }
  | { type: 'home' }
  | { type: 'end' }
  | { type: 'pageup' }
  | { type: 'pagedown' }
  | { type: 'ctrl'; key: string }
  | {
      type: 'mouse';
      action: 'wheel_up' | 'wheel_down' | 'left_down' | 'left_up';
      col: number;
      row: number;
      shift?: boolean;
      alt?: boolean;
      ctrl?: boolean;
    };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * Stateful raw-mode terminal input parser supporting multi-byte UTF-8/CJK input,
 * bracketed paste (`\x1b[200~ ... \x1b[201~`), Shift+Tab, Alt+Arrows, PgUp/PgDn, and Ctrl shortcuts.
 */
export class KeyParser {
  private buffer = '';
  private inPaste = false;
  private pasteBuf = '';

  feed(chunk: string): KeyEvent[] {
    this.buffer += chunk;
    const events: KeyEvent[] = [];

    while (this.buffer.length > 0) {
      if (this.inPaste) {
        const endIdx = this.buffer.indexOf(PASTE_END);
        if (endIdx < 0) {
          // Keep tail that might be partial PASTE_END
          const safeLen = Math.max(0, this.buffer.length - PASTE_END.length);
          this.pasteBuf += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
          break;
        }
        this.pasteBuf += this.buffer.slice(0, endIdx);
        this.buffer = this.buffer.slice(endIdx + PASTE_END.length);
        this.inPaste = false;
        events.push({ type: 'paste', value: this.pasteBuf });
        this.pasteBuf = '';
        continue;
      }

      if (this.buffer.startsWith(PASTE_START)) {
        this.buffer = this.buffer.slice(PASTE_START.length);
        this.inPaste = true;
        this.pasteBuf = '';
        continue;
      }

      // If buffer is an incomplete prefix of PASTE_START, wait for next chunk.
      if (PASTE_START.startsWith(this.buffer) && this.buffer.length < PASTE_START.length) {
        break;
      }

      const ch = this.buffer[0] as string;

      // Escape sequences
      if (ch === '\x1b') {
        if (this.buffer.length === 1) {
          this.buffer = '';
          events.push({ type: 'escape' });
          break;
        }
        const next = this.buffer[1] as string;
        if (next === '\r' || next === '\n') {
          this.buffer = this.buffer.slice(2);
          events.push({ type: 'enter', shift: true });
          continue;
        }
        if (next === '[' || next === 'O') {
          const parsed = this.consumeCsiOrSs3();
          if (parsed === 'incomplete') break;
          if (parsed) events.push(parsed);
          continue;
        }
        // Alt+<key>
        if (next === 'b' || next === 'B') {
          this.buffer = this.buffer.slice(2);
          events.push({ type: 'left', alt: true });
          continue;
        }
        if (next === 'f' || next === 'F') {
          this.buffer = this.buffer.slice(2);
          events.push({ type: 'right', alt: true });
          continue;
        }
        // Unknown Alt-combo: consume ESC + next char cleanly.
        this.buffer = this.buffer.slice(2);
        continue;
      }

      this.buffer = this.buffer.slice(1);

      if (ch === '\r') {
        if (this.buffer.startsWith('\n')) this.buffer = this.buffer.slice(1);
        events.push({ type: 'enter' });
        continue;
      }
      if (ch === '\n') {
        // Ctrl+J / LF acts as newline in input or enter
        events.push({ type: 'enter', shift: true });
        continue;
      }
      if (ch === '\t') {
        events.push({ type: 'tab' });
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        events.push({ type: 'backspace' });
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code >= 1 && code <= 26) {
        events.push({ type: 'ctrl', key: String.fromCharCode(code + 96) });
        continue;
      }

      // Printable character (handle surrogate pair for astral code points / emoji)
      if (code >= 0xd800 && code <= 0xdbff && this.buffer.length > 0) {
        const low = this.buffer[0] as string;
        this.buffer = this.buffer.slice(1);
        events.push({ type: 'char', value: ch + low });
      } else if (code >= 32) {
        events.push({ type: 'char', value: ch });
      }
    }

    return events;
  }

  private consumeCsiOrSs3(): KeyEvent | null | 'incomplete' {
    if (this.buffer.startsWith('\x1bO')) {
      if (this.buffer.length < 3) return 'incomplete';
      const fin = this.buffer[2] as string;
      this.buffer = this.buffer.slice(3);
      if (fin === 'A') return { type: 'up' };
      if (fin === 'B') return { type: 'down' };
      if (fin === 'C') return { type: 'right' };
      if (fin === 'D') return { type: 'left' };
      if (fin === 'H') return { type: 'home' };
      if (fin === 'F') return { type: 'end' };
      return null;
    }

    // CSI: ESC [ <params> <final byte 0x40..0x7E>
    let end = 2;
    while (end < this.buffer.length) {
      const c = this.buffer.charCodeAt(end);
      if (c >= 0x40 && c <= 0x7e) break;
      end += 1;
    }
    if (end >= this.buffer.length) {
      return this.buffer.length > 48 ? null : 'incomplete';
    }

    const seq = this.buffer.slice(2, end + 1);
    this.buffer = this.buffer.slice(end + 1);

    // SGR mouse protocol: ESC [ < Cb ; Cx ; Cy M/m
    const sgrMouse = /^<(\d+);(\d+);(\d+)([Mm])$/.exec(seq);
    if (sgrMouse) {
      const cb = Number(sgrMouse[1]);
      const col = Number(sgrMouse[2]);
      const row = Number(sgrMouse[3]);
      const isRelease = sgrMouse[4] === 'm';
      const shift = Boolean(cb & 4);
      const alt = Boolean(cb & 8);
      const ctrl = Boolean(cb & 16);
      // Ignore pointer motion events cleanly
      if (cb & 32) return null;
      if (cb & 64) {
        const wheel = cb & 3;
        if (wheel === 0) return { type: 'mouse', action: 'wheel_up', col, row, shift, alt, ctrl };
        if (wheel === 1) return { type: 'mouse', action: 'wheel_down', col, row, shift, alt, ctrl };
        return null;
      }
      // Left mouse button press/release (low 2 bits === 0)
      if ((cb & 3) === 0) {
        return {
          type: 'mouse',
          action: isRelease ? 'left_up' : 'left_down',
          col,
          row,
          shift,
          alt,
          ctrl,
        };
      }
      return null;
    }

    switch (seq) {
      case 'A':
        return { type: 'up' };
      case 'B':
        return { type: 'down' };
      case 'C':
        return { type: 'right' };
      case 'D':
        return { type: 'left' };
      case 'Z':
        return { type: 'tab', shift: true };
      case 'H':
      case '1~':
      case '7~':
        return { type: 'home' };
      case 'F':
      case '4~':
      case '8~':
        return { type: 'end' };
      case '3~':
        return { type: 'delete' };
      case '5~':
        return { type: 'pageup' };
      case '6~':
        return { type: 'pagedown' };
      case '1;2A':
        return { type: 'up', shift: true };
      case '1;2B':
        return { type: 'down', shift: true };
      case '1;3A':
        return { type: 'up', alt: true };
      case '1;3B':
        return { type: 'down', alt: true };
      case '1;3C':
        return { type: 'right', alt: true };
      case '1;3D':
        return { type: 'left', alt: true };
      case '13;2u': // Kitty/CSI-u Shift+Enter
        return { type: 'enter', shift: true };
      default:
        return null;
    }
  }
}
