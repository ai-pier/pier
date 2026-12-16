export type AnsiColor = { kind: 'ansi'; index: number } | { kind: 'rgb'; css: string };

export interface AnsiStyle {
  fg?: AnsiColor;
  bg?: AnsiColor;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strike?: boolean;
}

export interface AnsiSpan {
  text: string;
  style: AnsiStyle;
}

export interface AnsiLine {
  id: number;
  spans: AnsiSpan[];
}

interface Cell {
  char: string;
  style: AnsiStyle;
}

function sameColor(a?: AnsiColor, b?: AnsiColor): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === 'ansi'
    ? a.index === (b as { kind: 'ansi'; index: number }).index
    : a.css === (b as { kind: 'rgb'; css: string }).css;
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
  return (
    sameColor(a.fg, b.fg) &&
    sameColor(a.bg, b.bg) &&
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.dim) === Boolean(b.dim) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.inverse) === Boolean(b.inverse) &&
    Boolean(a.strike) === Boolean(b.strike)
  );
}

function cloneStyle(style: AnsiStyle): AnsiStyle {
  return {
    ...(style.fg && { fg: style.fg }),
    ...(style.bg && { bg: style.bg }),
    ...(style.bold && { bold: true }),
    ...(style.dim && { dim: true }),
    ...(style.italic && { italic: true }),
    ...(style.underline && { underline: true }),
    ...(style.inverse && { inverse: true }),
    ...(style.strike && { strike: true }),
  };
}

export function xterm256ToColor(code: number): AnsiColor | undefined {
  if (!Number.isInteger(code) || code < 0 || code > 255) return undefined;
  if (code < 16) return { kind: 'ansi', index: code };
  if (code >= 232) {
    const gray = 8 + (code - 232) * 10;
    return { kind: 'rgb', css: `rgb(${gray}, ${gray}, ${gray})` };
  }
  const offset = code - 16;
  const rIdx = Math.floor(offset / 36);
  const gIdx = Math.floor((offset % 36) / 6);
  const bIdx = offset % 6;
  const levels = [0, 95, 135, 175, 215, 255];
  return { kind: 'rgb', css: `rgb(${levels[rIdx]}, ${levels[gIdx]}, ${levels[bIdx]})` };
}

export function ansiColorToCss(color: AnsiColor): string {
  if (color.kind === 'rgb') return color.css;
  return `var(--term-ansi-${color.index})`;
}

function compressLine(id: number, cells: readonly Cell[]): AnsiLine {
  if (!cells.length) return { id, spans: [] };
  const spans: AnsiSpan[] = [];
  let curText = cells[0].char;
  let curStyle = cells[0].style;
  for (let i = 1; i < cells.length; i++) {
    const cell = cells[i];
    if (sameStyle(curStyle, cell.style)) {
      curText += cell.char;
    } else {
      spans.push({ text: curText, style: curStyle });
      curText = cell.char;
      curStyle = cell.style;
    }
  }
  spans.push({ text: curText, style: curStyle });
  return { id, spans };
}

export class AnsiScreenBuffer {
  private readonly maxLines: number;
  private nextLineId = 1;
  private rows: Array<{ id: number; cells: Cell[] }> = [{ id: 1, cells: [] }];
  private cursorCol = 0;
  private style: AnsiStyle = {};
  private pending = '';
  private title = '';

  constructor(maxLines = 2000) {
    this.maxLines = maxLines;
  }

  get windowTitle(): string {
    return this.title;
  }

  clear(): void {
    this.rows = [{ id: ++this.nextLineId, cells: [] }];
    this.cursorCol = 0;
    this.pending = '';
  }

  snapshot(): AnsiLine[] {
    return this.rows.map((row) => compressLine(row.id, row.cells));
  }

  plainText(): string {
    return this.rows.map((row) => row.cells.map((c) => c.char).join('')).join('\n');
  }

  write(chunk: string): void {
    if (!chunk) return;
    const input = this.pending + chunk;
    this.pending = '';
    let i = 0;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if (code === 0x1b) {
        const consumed = this.consumeEscape(input, i);
        if (consumed < 0) {
          this.pending = input.slice(i);
          return;
        }
        i += consumed;
        continue;
      }
      if (code === 0x0d) {
        // CR moves cursor to start of line; paired CRLF is handled naturally when LF follows.
        this.cursorCol = 0;
        i += 1;
        continue;
      }
      if (code === 0x0a) {
        this.newline();
        i += 1;
        continue;
      }
      if (code === 0x08) {
        this.cursorCol = Math.max(0, this.cursorCol - 1);
        i += 1;
        continue;
      }
      if (code === 0x09) {
        const spaces = 8 - (this.cursorCol % 8);
        for (let s = 0; s < spaces; s++) this.putChar(' ');
        i += 1;
        continue;
      }
      if (code === 0x07 || code === 0x00 || (code < 0x20 && code !== 0x0a && code !== 0x0d)) {
        i += 1;
        continue;
      }
      // Handle surrogate pairs cleanly (emoji / CJK supplementary chars)
      const cp = input.codePointAt(i)!;
      const char = String.fromCodePoint(cp);
      this.putChar(char);
      i += char.length;
    }
  }

  private currentRow() {
    return this.rows[this.rows.length - 1];
  }

  private newline() {
    this.rows.push({ id: ++this.nextLineId, cells: [] });
    if (this.rows.length > this.maxLines) {
      this.rows.splice(0, this.rows.length - this.maxLines);
    }
    this.cursorCol = 0;
  }

  private putChar(char: string) {
    const row = this.currentRow();
    const cell: Cell = { char, style: cloneStyle(this.style) };
    if (this.cursorCol < row.cells.length) {
      row.cells[this.cursorCol] = cell;
    } else {
      while (row.cells.length < this.cursorCol) {
        row.cells.push({ char: ' ', style: {} });
      }
      row.cells.push(cell);
    }
    this.cursorCol += 1;
  }

  private consumeEscape(input: string, start: number): number {
    if (start + 1 >= input.length) return -1;
    const next = input[start + 1];

    // CSI: ESC [ ... <final 0x40..0x7E>
    if (next === '[') {
      let j = start + 2;
      while (j < input.length) {
        const c = input.charCodeAt(j);
        if (c >= 0x40 && c <= 0x7e) {
          this.handleCsi(input.slice(start + 2, j), input[j]);
          return j - start + 1;
        }
        if (j - start > 128) return j - start + 1;
        j += 1;
      }
      return -1;
    }

    // OSC: ESC ] ... (BEL or ST)
    if (next === ']') {
      let j = start + 2;
      while (j < input.length) {
        const c = input.charCodeAt(j);
        if (c === 0x07) {
          this.handleOsc(input.slice(start + 2, j));
          return j - start + 1;
        }
        if (c === 0x1b && j + 1 < input.length && input[j + 1] === '\\') {
          this.handleOsc(input.slice(start + 2, j));
          return j - start + 2;
        }
        if (j - start > 512) return j - start + 1;
        j += 1;
      }
      return -1;
    }

    // Character set selection like ESC ( B
    if (next === '(' || next === ')' || next === '*' || next === '+') {
      if (start + 2 >= input.length) return -1;
      return 3;
    }

    // Single-character escape (e.g. ESC =, ESC >, ESC c)
    if (next === 'c') {
      this.clear();
      this.style = {};
    }
    return 2;
  }

  private handleOsc(payload: string) {
    const semi = payload.indexOf(';');
    if (semi < 0) return;
    const cmd = payload.slice(0, semi);
    if (cmd === '0' || cmd === '2') {
      this.title = payload.slice(semi + 1).trim();
    }
  }

  private handleCsi(rawParams: string, finalChar: string) {
    // Ignore private mode sequences like ?2004h, ?25h, ?1049h
    if (rawParams.startsWith('?') || rawParams.startsWith('>') || rawParams.startsWith('=')) {
      return;
    }
    if (finalChar === 'm') {
      this.applySgr(rawParams);
      return;
    }
    const first = Number.parseInt(rawParams.split(';')[0] || '', 10);
    const n = Number.isFinite(first) ? first : 0;
    const row = this.currentRow();

    if (finalChar === 'K') {
      if (n === 0) {
        row.cells.length = Math.min(row.cells.length, this.cursorCol);
      } else if (n === 1) {
        for (let i = 0; i <= Math.min(this.cursorCol, row.cells.length - 1); i++) {
          row.cells[i] = { char: ' ', style: {} };
        }
      } else if (n === 2) {
        row.cells = [];
      }
      return;
    }
    if (finalChar === 'J') {
      if (n === 2 || n === 3) {
        this.rows = [{ id: ++this.nextLineId, cells: [] }];
        this.cursorCol = 0;
      } else if (n === 0) {
        row.cells.length = Math.min(row.cells.length, this.cursorCol);
      }
      return;
    }
    if (finalChar === 'G') {
      this.cursorCol = Math.max(0, (Number.isFinite(first) && first > 0 ? first : 1) - 1);
      return;
    }
    if (finalChar === 'C') {
      this.cursorCol += Number.isFinite(first) && first > 0 ? first : 1;
      return;
    }
    if (finalChar === 'D') {
      this.cursorCol = Math.max(
        0,
        this.cursorCol - (Number.isFinite(first) && first > 0 ? first : 1),
      );
      return;
    }
    if (finalChar === 'P') {
      const count = Number.isFinite(first) && first > 0 ? first : 1;
      if (this.cursorCol < row.cells.length) {
        row.cells.splice(this.cursorCol, count);
      }
      return;
    }
    if (finalChar === 'H' || finalChar === 'f') {
      const parts = rawParams.split(';');
      const col = Number.parseInt(parts[1] || '1', 10);
      this.cursorCol = Number.isFinite(col) && col > 0 ? col - 1 : 0;
    }
  }

  private applySgr(rawParams: string) {
    const parts = rawParams
      ? rawParams.split(';').map((p) => (p === '' ? 0 : Number.parseInt(p, 10)))
      : [0];
    let i = 0;
    while (i < parts.length) {
      const code = parts[i];
      if (!Number.isFinite(code) || code === 0) {
        this.style = {};
      } else if (code === 1) {
        this.style.bold = true;
      } else if (code === 2) {
        this.style.dim = true;
      } else if (code === 3) {
        this.style.italic = true;
      } else if (code === 4) {
        this.style.underline = true;
      } else if (code === 7) {
        this.style.inverse = true;
      } else if (code === 9) {
        this.style.strike = true;
      } else if (code === 22) {
        this.style.bold = false;
        this.style.dim = false;
      } else if (code === 23) {
        this.style.italic = false;
      } else if (code === 24) {
        this.style.underline = false;
      } else if (code === 27) {
        this.style.inverse = false;
      } else if (code === 29) {
        this.style.strike = false;
      } else if (code >= 30 && code <= 37) {
        this.style.fg = { kind: 'ansi', index: code - 30 };
      } else if (code === 39) {
        delete this.style.fg;
      } else if (code >= 40 && code <= 47) {
        this.style.bg = { kind: 'ansi', index: code - 40 };
      } else if (code === 49) {
        delete this.style.bg;
      } else if (code >= 90 && code <= 97) {
        this.style.fg = { kind: 'ansi', index: code - 90 + 8 };
      } else if (code >= 100 && code <= 107) {
        this.style.bg = { kind: 'ansi', index: code - 100 + 8 };
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = parts[i + 1];
        if (mode === 5 && i + 2 < parts.length) {
          const resolved = xterm256ToColor(parts[i + 2]);
          if (resolved) {
            if (isFg) this.style.fg = resolved;
            else this.style.bg = resolved;
          }
          i += 2;
        } else if (mode === 2 && i + 4 < parts.length) {
          const r = Math.max(0, Math.min(255, parts[i + 2] || 0));
          const g = Math.max(0, Math.min(255, parts[i + 3] || 0));
          const b = Math.max(0, Math.min(255, parts[i + 4] || 0));
          const color: AnsiColor = { kind: 'rgb', css: `rgb(${r}, ${g}, ${b})` };
          if (isFg) this.style.fg = color;
          else this.style.bg = color;
          i += 4;
        }
      }
      i += 1;
    }
  }
}
