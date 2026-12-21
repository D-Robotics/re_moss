const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  boldOff: '\x1b[22m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  cyan: '\x1b[36m',
  brightCyan: '\x1b[96m',
  white: '\x1b[97m',
  yellow: '\x1b[33m',
  gray: '\x1b[90m',
};

/**
 * Lightweight, zero-dependency streaming Markdown renderer for Moss TUI.
 *
 * Visual style (Scheme 2 — Claude Code / Codex minimalist layout):
 *  - First line of a response block starts with a single cyan dot `● ` (2 cols).
 *  - Every subsequent line is cleanly aligned with 2-space indent (`  `), zero jagged edges.
 *  - Headings (`#`..`####`) render in bold cyan without raw `#` symbols.
 *  - Bold (`**text**`) renders in crisp bold without raw `**`.
 *  - Inline code (`` `code` ``) renders in cyan without raw backticks.
 *  - Fenced code blocks (```lang ... ```) render with subtle dim box borders (`┌─` / `│` / `└─`).
 *  - Unordered bullets (`- ` / `* `) render as clean `• `.
 */
export class StreamMarkdownRenderer {
  private write: (chunk: string) => void;
  private emittedAny = false;
  private atLineStart = true;
  private lineStartBuf = '';
  private inCodeBlock = false;
  private inHeading = false;
  private inBold = false;
  private inInlineCode = false;
  private pendingStar = false;
  private linePrefixPrinted = false;

  constructor(write: (chunk: string) => void) {
    this.write = write;
  }

  get hasEmitted(): boolean {
    return this.emittedAny;
  }

  reset(): void {
    this.emittedAny = false;
    this.atLineStart = true;
    this.lineStartBuf = '';
    this.inCodeBlock = false;
    this.inHeading = false;
    this.inBold = false;
    this.inInlineCode = false;
    this.pendingStar = false;
    this.linePrefixPrinted = false;
  }

  private emitLineIndent(): void {
    if (this.linePrefixPrinted) return;
    if (!this.emittedAny) {
      this.write(`\n${C.cyan}●${C.reset} `);
      this.emittedAny = true;
    } else {
      this.write('  ');
    }
    this.linePrefixPrinted = true;
  }

  private activeStyleSeq(): string {
    let seq = '';
    if (this.inHeading) seq += `${C.bold}${C.cyan}`;
    if (this.inBold) seq += C.bold;
    if (this.inInlineCode) seq += C.cyan;
    return seq;
  }

  private writeInlineChar(ch: string): void {
    // Inside inline code: emit everything verbatim until closing backtick
    if (this.inInlineCode) {
      if (ch === '`') {
        this.inInlineCode = false;
        this.write(`${C.reset}${this.activeStyleSeq()}`);
      } else {
        this.write(ch);
      }
      return;
    }

    // Handle pending single '*' (could become '**' for bold)
    if (this.pendingStar) {
      this.pendingStar = false;
      if (ch === '*') {
        this.inBold = !this.inBold;
        if (this.inBold) {
          this.write(`${C.bold}${C.white}`);
        } else {
          this.write(`${C.reset}${this.activeStyleSeq()}`);
        }
        return;
      }
      this.write('*');
      // Fall through to handle `ch` normally
    }

    if (ch === '*') {
      this.pendingStar = true;
      return;
    }

    if (ch === '`') {
      this.inInlineCode = true;
      this.write(C.cyan);
      return;
    }

    this.write(ch);
  }

  private writeInlineText(text: string): void {
    for (const ch of text) {
      this.writeInlineChar(ch);
    }
  }

  private flushLineStartAsNormal(): void {
    const buf = this.lineStartBuf;
    this.lineStartBuf = '';
    this.atLineStart = false;
    this.emitLineIndent();
    if (this.inCodeBlock) {
      this.write(`${C.dim}│${C.reset} ${C.cyan}${buf}`);
    } else {
      this.writeInlineText(buf);
    }
  }

  private handleCompleteLineStart(rawLineStart: string, isEol: boolean): void {
    const trimmed = rawLineStart.trim();

    // Fenced code block toggle: ``` or ```lang
    if (/^`{3,}/.test(trimmed)) {
      this.emitLineIndent();
      if (!this.inCodeBlock) {
        this.inCodeBlock = true;
        const lang = trimmed.replace(/^`+/, '').trim();
        this.write(`${C.dim}┌─${lang ? ` ${lang}` : ''}${C.reset}`);
      } else {
        this.inCodeBlock = false;
        this.write(`${C.dim}└─${C.reset}`);
      }
      this.atLineStart = false;
      this.lineStartBuf = '';
      if (isEol) this.endLine();
      return;
    }

    if (this.inCodeBlock) {
      this.emitLineIndent();
      this.write(`${C.dim}│${C.reset} ${C.cyan}${rawLineStart}`);
      this.atLineStart = false;
      this.lineStartBuf = '';
      if (isEol) this.endLine();
      return;
    }

    // Horizontal rule (--- or ***)
    if (isEol && /^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      this.emitLineIndent();
      this.write(`${C.dim}${'─'.repeat(36)}${C.reset}`);
      this.atLineStart = false;
      this.lineStartBuf = '';
      this.endLine();
      return;
    }

    // Heading: # .. #### followed by space
    const headingMatch = rawLineStart.match(/^#{1,6}\s+(.*)$/);
    if (headingMatch) {
      this.emitLineIndent();
      this.inHeading = true;
      this.write(`${C.bold}${C.cyan}`);
      this.atLineStart = false;
      this.lineStartBuf = '';
      if (headingMatch[1]) {
        this.writeInlineText(headingMatch[1]);
      }
      if (isEol) this.endLine();
      return;
    }

    // Bullet list item: optional indent + (- or *) + space
    const bulletMatch = rawLineStart.match(/^(\s*)[-*]\s+(.*)$/);
    if (bulletMatch) {
      this.emitLineIndent();
      this.write(`${bulletMatch[1]}${C.dim}-${C.reset} `);
      this.atLineStart = false;
      this.lineStartBuf = '';
      if (bulletMatch[2]) {
        this.writeInlineText(bulletMatch[2]);
      }
      if (isEol) this.endLine();
      return;
    }

    // Blockquote: > text
    const quoteMatch = rawLineStart.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      this.emitLineIndent();
      this.write(`${C.dim}│ ${C.reset}`);
      this.atLineStart = false;
      this.lineStartBuf = '';
      if (quoteMatch[1]) {
        this.writeInlineText(quoteMatch[1]);
      }
      if (isEol) this.endLine();
      return;
    }

    // Plain line
    if (isEol && rawLineStart === '') {
      // Blank line between paragraphs (skip leading blank lines before first content)
      if (this.emittedAny) {
        this.write('\n');
      }
      this.atLineStart = true;
      this.lineStartBuf = '';
      this.linePrefixPrinted = false;
      return;
    }

    this.flushLineStartAsNormal();
    if (isEol) this.endLine();
  }

  private endLine(): void {
    if (this.pendingStar) {
      this.pendingStar = false;
      this.write('*');
    }
    if (this.inHeading || this.inBold || this.inInlineCode || this.inCodeBlock) {
      this.write(C.reset);
    }
    this.inHeading = false;
    this.inBold = false;
    this.inInlineCode = false;
    this.write('\n');
    this.atLineStart = true;
    this.lineStartBuf = '';
    this.linePrefixPrinted = false;
  }

  private couldStillBeLinePrefix(buf: string): boolean {
    if (buf.length > 16) return false;
    // Possible fenced code block (``` or ```lang — wait until newline only once 3 backticks seen)
    if (/^\s*`{1,2}$/.test(buf) || /^\s*`{3,}[^\n]*$/.test(buf)) return true;
    // Possible heading (# .. ###### + space)
    if (/^#{1,6}$/.test(buf)) return true;
    // Possible bullet (- / * + space)
    if (/^\s*[-*]$/.test(buf)) return true;
    // Possible horizontal rule (--- / ***)
    if (/^\s*(?:-{1,3}|\*{1,3}|_{1,3})$/.test(buf)) return true;
    // Possible blockquote (> )
    if (/^>$/.test(buf)) return true;
    // Leading whitespace before bullet/fence
    if (/^\s+$/.test(buf) && buf.length <= 4) return true;
    return false;
  }

  push(delta: string): void {
    const normalized = delta.replace(/\r\n/g, '\n');
    for (const ch of normalized) {
      if (ch === '\n') {
        if (this.atLineStart) {
          this.handleCompleteLineStart(this.lineStartBuf, true);
        } else {
          this.endLine();
        }
        continue;
      }

      if (this.atLineStart) {
        this.lineStartBuf += ch;
        // Resolve immediately once we definitely see a heading, bullet, or quote prefix
        if (
          /^#{1,6}\s$/.test(this.lineStartBuf) ||
          /^\s*[-*]\s$/.test(this.lineStartBuf) ||
          /^>\s$/.test(this.lineStartBuf)
        ) {
          this.handleCompleteLineStart(this.lineStartBuf, false);
          continue;
        }
        if (this.couldStillBeLinePrefix(this.lineStartBuf)) {
          continue;
        }
        this.handleCompleteLineStart(this.lineStartBuf, false);
        continue;
      }

      if (this.inCodeBlock) {
        this.write(ch);
      } else {
        this.writeInlineChar(ch);
      }
    }
  }

  finish(): void {
    if (this.atLineStart && this.lineStartBuf.length > 0) {
      this.handleCompleteLineStart(this.lineStartBuf, false);
    }
    if (this.pendingStar) {
      this.pendingStar = false;
      this.write('*');
    }
    if (this.inHeading || this.inBold || this.inInlineCode || this.inCodeBlock) {
      this.write(C.reset);
    }
    if (this.emittedAny && !this.atLineStart) {
      this.write('\n');
    }
    this.reset();
  }
}
