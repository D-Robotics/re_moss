import { DeviceRegistry } from '../registry.js';
import { classifyFileRead, classifyFileWrite } from '../safety.js';
import { shellQuote } from '../shell-protocol.js';

const DEFAULT_READ_CAP_BYTES = 262_144; // 256 KiB

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) suspicious++;
  }
  return sampleLen > 0 && suspicious / sampleLen > 0.2;
}

export interface DeviceFileReadInput {
  path: string;
  device_id?: string;
  /** Read a specific 1-based line range (works even on files larger than 256KB!). */
  start_line?: number;
  end_line?: number;
  /** Read only the last N lines (ideal for large board logs). */
  tail_lines?: number;
  max_bytes?: number;
}

export async function handleDeviceFileRead(
  registry: DeviceRegistry,
  input: DeviceFileReadInput,
): Promise<string> {
  const remotePath = input.path.trim();
  if (!remotePath) return 'Error: device_file_read: path cannot be empty.';

  const conn = await registry.getConnection(input.device_id);
  const risk = classifyFileRead(remotePath, conn.target.user);
  if (risk.tier === 'sensitive') {
    return `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.`;
  }

  let stat;
  try {
    stat = await conn.stat(remotePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: device_file_read ${remotePath}: ${msg} on ${conn.endpoint}.`;
  }

  // Unified directory listing when path is a directory
  if (stat.isDirectory) {
    const entries = await conn.listDir(remotePath);
    if (entries.length === 0) {
      return `${conn.endpoint}:${remotePath} — (empty directory)`;
    }
    const maxEntries = 200;
    const shown = entries.slice(0, maxEntries);
    const lines = shown.map((e) => {
      const tag = e.type === 'dir' ? '/' : e.type === 'symlink' ? '@' : ` (${e.sizeBytes}B)`;
      return `${e.name}${tag}`;
    });
    const more = entries.length > maxEntries ? `\n... (${entries.length - maxEntries} more entries omitted)` : '';
    return `${conn.endpoint}:${remotePath} — ${entries.length} entries\n${lines.join('\n')}${more}`;
  }

  // Paginated read via sed/tail for arbitrarily large files (Fix #5!)
  if (input.tail_lines !== undefined) {
    const n = Math.min(Math.max(Math.floor(input.tail_lines), 1), 2000);
    const cmd = `tail -n ${n} ${shellQuote(remotePath)} 2>&1`;
    const res = await conn.execOneShot(cmd, { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      return `Error: device_file_read tail ${remotePath}: ${res.stderr || res.stdout}`;
    }
    return `[${remotePath} — last ${n} lines, total ${stat.size}B]\n${res.stdout}`;
  }

  if (input.start_line !== undefined || input.end_line !== undefined) {
    const start = Math.max(Math.floor(input.start_line ?? 1), 1);
    const end = Math.max(Math.floor(input.end_line ?? start + 299), start);
    const cappedEnd = Math.min(end, start + 1999);
    const cmd = `wc -l < ${shellQuote(remotePath)} && echo "___LINES___" && sed -n '${start},${cappedEnd}p' ${shellQuote(remotePath)}`;
    const res = await conn.execOneShot(cmd, { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      return `Error: device_file_read range ${remotePath}: ${res.stderr || res.stdout}`;
    }
    const sep = res.stdout.indexOf('___LINES___\n');
    const totalLines = sep >= 0 ? res.stdout.slice(0, sep).trim() : '?';
    const slice = sep >= 0 ? res.stdout.slice(sep + '___LINES___\n'.length) : res.stdout;
    return `[${remotePath} — lines ${start}-${cappedEnd} of ${totalLines}, total ${stat.size}B]\n${slice}`;
  }

  // Full SFTP read with cap + binary detection
  const maxBytes = Math.min(Math.max(input.max_bytes ?? DEFAULT_READ_CAP_BYTES, 1024), 4 * 1024 * 1024);
  if (stat.size > maxBytes) {
    return (
      `Error: device_file_read ${remotePath}: file is ${stat.size} bytes, exceeding ${maxBytes}-byte direct read cap.\n` +
      `Use start_line/end_line or tail_lines to paginate without transferring the whole file.`
    );
  }
  const { buffer } = await conn.readFileBuffer(remotePath, maxBytes);
  if (buffer.length === 0) return '(empty file)';
  if (looksBinary(buffer)) {
    return `(binary file, ${buffer.length} bytes — suppressed; use device_sync download_file or hexdump via device_exec)`;
  }
  return buffer.toString('utf8');
}

export interface DeviceFileWriteInput {
  path: string;
  device_id?: string;
  mode?: 'write' | 'patch';
  content?: string;
  /** Used when mode="patch": exact target text to find & replace (must match uniquely unless replace_all=true). */
  old_text?: string;
  new_text?: string;
  replace_all?: boolean;
  create_parents?: boolean;
}

export async function handleDeviceFileWrite(
  registry: DeviceRegistry,
  input: DeviceFileWriteInput,
): Promise<string> {
  const remotePath = input.path.trim();
  if (!remotePath) return 'Error: device_file_write: path cannot be empty.';

  const conn = await registry.getConnection(input.device_id);
  const risk = classifyFileWrite(remotePath, conn.target.user);
  if (risk.tier === 'destructive' || risk.tier === 'sensitive') {
    return `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.`;
  }

  const mode = input.mode ?? 'write';
  if (mode === 'patch') {
    if (!input.old_text) {
      return 'Error: device_file_write(mode="patch"): old_text is required.';
    }
    if (input.new_text === undefined) {
      return 'Error: device_file_write(mode="patch"): new_text is required.';
    }
    const { buffer } = await conn.readFileBuffer(remotePath, 2 * 1024 * 1024);
    if (looksBinary(buffer)) {
      return `Error: device_file_write(mode="patch"): ${remotePath} is a binary file.`;
    }
    const original = buffer.toString('utf8');
    const parts = original.split(input.old_text);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      return `Error: device_file_write(mode="patch"): old_text not found in ${remotePath}.`;
    }
    if (occurrences > 1 && !input.replace_all) {
      return (
        `Error: device_file_write(mode="patch"): old_text matched ${occurrences} times in ${remotePath}. ` +
        `Provide more surrounding context or pass replace_all=true.`
      );
    }
    const updated = input.replace_all
      ? parts.join(input.new_text)
      : original.replace(input.old_text, input.new_text);
    await conn.writeFileBuffer(remotePath, Buffer.from(updated, 'utf8'), false);
    return `Patched ${remotePath} on ${conn.endpoint} (${occurrences} replacement(s), ${Buffer.byteLength(updated, 'utf8')} bytes).`;
  }

  // mode === 'write' (Fix #4: auto-create parent directories by default)
  const text = input.content ?? '';
  const buf = Buffer.from(text, 'utf8');
  await conn.writeFileBuffer(remotePath, buf, input.create_parents ?? true);
  return `Wrote ${remotePath} on ${conn.endpoint} (${buf.length} bytes).`;
}
