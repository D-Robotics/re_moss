import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function makeShellSentinel(): string {
  return `__REMOSS_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}__`;
}

export function buildShellInit(): string {
  return [
    'unset PROMPT_COMMAND 2>/dev/null',
    'export PS1= PS2= PAGER=cat GIT_PAGER=cat LESS=FRX',
    'export TERM=dumb LANG=C.UTF-8 LC_ALL=C.UTF-8',
    `printf 'READY\\n'`,
  ].join('; ');
}

export function frameShellCommand(command: string, sentinel: string): string {
  return `eval ${shellQuote(command)} 2>&1; __rc=$?; printf '\\n${sentinel}%s\\n' "$__rc"`;
}

export interface ShellFrameResult {
  stdout: string;
  exitCode: number | null;
  rest: string;
}

export function parseShellFrame(buffer: string, sentinel: string): ShellFrameResult | null {
  let from = 0;
  for (;;) {
    const idx = buffer.indexOf(`\n${sentinel}`, from);
    if (idx < 0) return null;
    const lineEnd = buffer.indexOf('\n', idx + 1);
    if (lineEnd < 0) return null;
    const codeText = buffer.slice(idx + 1 + sentinel.length, lineEnd).trim();
    if (/^\d+$/.test(codeText)) {
      return {
        stdout: buffer.slice(0, idx).replace(/\r\n/g, '\n'),
        exitCode: Number(codeText),
        rest: buffer.slice(lineEnd + 1),
      };
    }
    from = idx + 1;
  }
}

export const ROS_SETUP_CANDIDATES = [
  '/opt/tros/humble/setup.bash',
  '/opt/tros/setup.bash',
  '/opt/ros/humble/setup.bash',
  '/opt/ros/*/setup.bash',
] as const;

export function buildRosSourceCommand(): string {
  const quoted = ROS_SETUP_CANDIDATES.map((c) => (c.includes('*') ? c : shellQuote(c))).join(' ');
  return (
    `for __m in ${quoted}; do ` +
    'if [ -f "$__m" ]; then . "$__m" >/dev/null 2>&1 && printf "ROS_ENV_SOURCED:%s\\n" "$__m" && break; fi; ' +
    'done; true'
  );
}

export function parseSourcedRosSetup(stdout: string): string | null {
  const match = stdout.match(/ROS_ENV_SOURCED:(.+)/);
  return match ? match[1].trim() : null;
}

// Strip ANSI CSI / OSC / single-char escape sequences so terminal color noise
// never wastes LLM tokens or breaks downstream parsing.
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

export const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

export async function truncateOutputWithOverflow(
  text: string,
  label: string,
  maxChars: number = DEFAULT_MAX_OUTPUT_CHARS,
): Promise<string> {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.45);
  const tailChars = Math.floor(maxChars * 0.45);
  const omitted = text.length - headChars - tailChars;

  let overflowNote = '';
  try {
    const dir = path.join(os.homedir(), '.re_moss', 'tmp', 'tool-output');
    await fs.mkdir(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${label}-${ts}.txt`);
    await fs.writeFile(file, text, 'utf8');
    overflowNote = `\nFull output saved to: ${file}`;
  } catch {
    // Best-effort overflow persistence; never fail the tool call over tmp write.
  }

  return (
    text.slice(0, headChars) +
    `\n\n... [output truncated: ${omitted} chars omitted; total ${text.length} chars, cap ${maxChars}]${overflowNote} ...\n\n` +
    text.slice(text.length - tailChars)
  );
}
