import crypto from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DeviceRegistry } from '../registry.js';
import { classifyFileRead, classifyFileWrite } from '../safety.js';
import { shellQuote } from '../shell-protocol.js';

const execFile = promisify(execFileCb);

export const DEFAULT_SYNC_EXCLUDES: readonly string[] = [
  '.git',
  '.moss',
  '.re_moss',
  '.rdk',
  '.idea',
  '.vscode',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'build',
  'install',
  'log',
  'logs',
  'dist',
  'target',
  '.DS_Store',
  '*.pyc',
  '*.pyo',
  '*.o',
  '*.obj',
  '*.swp',
  '*~',
];

const HASH_LIMIT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;

function isExcluded(rel: string, excludes: readonly string[]): boolean {
  const segs = rel.split('/');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const isLast = i === segs.length - 1;
    for (const rule of excludes) {
      if (!rule) continue;
      if (rule.startsWith('*')) {
        if (isLast && seg.endsWith(rule.slice(1))) return true;
      } else if (seg === rule) {
        return true;
      }
    }
  }
  return false;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

async function sha256File(absPath: string): Promise<string> {
  const buf = await fs.readFile(absPath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface LocalEntry {
  rel: string;
  abs: string;
  sizeBytes: number;
  sha256?: string;
}

interface RemoteEntry {
  rel: string;
  sizeBytes: number;
  sha256?: string;
}

async function listLocalFiles(
  root: string,
  excludes: readonly string[],
  dereference: boolean,
): Promise<{ files: LocalEntry[]; excluded: number; skippedSymlinks: string[] }> {
  const files: LocalEntry[] = [];
  const skippedSymlinks: string[] = [];
  let excluded = 0;

  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isExcluded(childRel, excludes)) {
        excluded++;
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (!dereference) {
          skippedSymlinks.push(childRel);
          continue;
        }
        try {
          const st = await fs.stat(abs);
          if (!st.isFile()) {
            skippedSymlinks.push(childRel);
            continue;
          }
          const sha256 = st.size <= HASH_LIMIT_BYTES ? await sha256File(abs) : undefined;
          files.push({ rel: childRel, abs, sizeBytes: st.size, sha256 });
        } catch {
          skippedSymlinks.push(childRel);
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walk(abs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      const st = await fs.stat(abs);
      const sha256 = st.size <= HASH_LIMIT_BYTES ? await sha256File(abs) : undefined;
      files.push({ rel: childRel, abs, sizeBytes: st.size, sha256 });
    }
  };

  await walk(root, '');
  return { files, excluded, skippedSymlinks };
}

function buildRemoteInventoryCmd(remoteDir: string): string {
  const q = shellQuote(remoteDir);
  // Output: size<TAB>sha256_or_dash<TAB>relpath
  return [
    `if [ -d ${q} ]; then cd ${q} && find . -type f -print0 | while IFS= read -r -d '' f; do`,
    '  rel="${f#./}";',
    '  sz=$(stat -c "%s" "$f" 2>/dev/null || echo -1);',
    `  if [ "$sz" -ge 0 ] && [ "$sz" -le ${HASH_LIMIT_BYTES} ]; then h=$(sha256sum "$f" 2>/dev/null | awk '{print $1}'); else h="-"; fi;`,
    '  printf "%s\\t%s\\t%s\\n" "$sz" "${h:--}" "$rel";',
    'done; fi',
  ].join(' ');
}

function parseRemoteInventory(stdout: string): Map<string, RemoteEntry> {
  const map = new Map<string, RemoteEntry>();
  for (const raw of stdout.split('\n')) {
    const line = raw.trimEnd();
    if (!line) continue;
    const firstTab = line.indexOf('\t');
    if (firstTab < 0) continue;
    const secondTab = line.indexOf('\t', firstTab + 1);
    if (secondTab < 0) continue;
    const sizeBytes = Number(line.slice(0, firstTab));
    const hash = line.slice(firstTab + 1, secondTab);
    const rel = line.slice(secondTab + 1).replace(/^\.?\//, '');
    if (!Number.isFinite(sizeBytes) || !rel) continue;
    map.set(rel, { rel, sizeBytes, sha256: hash && hash !== '-' ? hash : undefined });
  }
  return map;
}

export interface DeviceSyncInput {
  direction?: 'upload_dir' | 'upload_file' | 'download_file';
  local_path: string;
  remote_path: string;
  device_id?: string;
  excludes?: string[];
  delete_removed?: boolean;
  dereference_symlinks?: boolean;
  dry_run?: boolean;
}

export async function handleDeviceSync(
  registry: DeviceRegistry,
  input: DeviceSyncInput,
): Promise<string> {
  const direction = input.direction ?? 'upload_dir';
  const localPath = path.resolve(input.local_path);
  const remotePath = input.remote_path.trim();
  if (!remotePath) return 'Error: device_sync: remote_path cannot be empty.';

  const conn = await registry.getConnection(input.device_id);

  // Single-file upload
  if (direction === 'upload_file') {
    const risk = classifyFileWrite(remotePath, conn.target.user);
    if (risk.tier === 'destructive' || risk.tier === 'sensitive') {
      return `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.`;
    }
    const bytes = await conn.uploadFile(localPath, remotePath, true);
    return `Uploaded ${localPath} → ${conn.endpoint}:${remotePath} (${formatBytes(bytes)}).`;
  }

  // Single-file download (Fix #6!)
  if (direction === 'download_file') {
    const risk = classifyFileRead(remotePath, conn.target.user);
    if (risk.tier === 'sensitive') {
      return `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.`;
    }
    const bytes = await conn.downloadFile(remotePath, localPath, DEFAULT_MAX_FILE_BYTES);
    return `Downloaded ${conn.endpoint}:${remotePath} → ${localPath} (${formatBytes(bytes)}).`;
  }

  // Incremental directory upload (with Fix #6: symlink safety, --no-same-owner, SHA256 diff)
  const risk = classifyFileWrite(remotePath, conn.target.user);
  if (risk.tier === 'destructive' || risk.tier === 'sensitive') {
    return `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.`;
  }

  const excludes = input.excludes ?? DEFAULT_SYNC_EXCLUDES;
  const dereference = input.dereference_symlinks ?? false;
  const { files: localFiles, excluded, skippedSymlinks } = await listLocalFiles(localPath, excludes, dereference);

  const invRes = await conn.execOneShot(buildRemoteInventoryCmd(remotePath), { timeoutMs: 30_000 });
  const remoteMap = parseRemoteInventory(invRes.stdout);

  const uploads: LocalEntry[] = [];
  const skippedLarge: LocalEntry[] = [];
  let unchanged = 0;
  const localRelSet = new Set<string>();

  for (const f of localFiles) {
    localRelSet.add(f.rel);
    if (f.sizeBytes > DEFAULT_MAX_FILE_BYTES) {
      skippedLarge.push(f);
      continue;
    }
    const remote = remoteMap.get(f.rel);
    const same =
      remote &&
      remote.sizeBytes === f.sizeBytes &&
      (f.sha256 && remote.sha256 ? f.sha256 === remote.sha256 : true);
    if (same) {
      unchanged++;
    } else {
      uploads.push(f);
    }
  }

  const staleRemote: string[] = [];
  for (const rel of remoteMap.keys()) {
    if (!localRelSet.has(rel) && !isExcluded(rel, excludes)) {
      staleRemote.push(rel);
    }
  }

  const uploadBytes = uploads.reduce((acc, f) => acc + f.sizeBytes, 0);
  const summaryLines = [
    `sync ${localPath} → ${conn.endpoint}:${remotePath}`,
    `upload ${uploads.length} file(s) (${formatBytes(uploadBytes)}); unchanged ${unchanged}; excluded ${excluded}` +
      (skippedSymlinks.length ? `; skipped_symlinks ${skippedSymlinks.length}` : ''),
  ];
  if (skippedSymlinks.length) {
    summaryLines.push(
      `skipped symlinks (pass dereference_symlinks=true to copy targets): ${skippedSymlinks.slice(0, 8).join(', ')}`,
    );
  }
  if (skippedLarge.length) {
    summaryLines.push(
      `skipped >${formatBytes(DEFAULT_MAX_FILE_BYTES)}: ${skippedLarge.map((f) => f.rel).join(', ')}`,
    );
  }

  if (input.dry_run) {
    if (uploads.length) {
      summaryLines.push(`would upload: ${uploads.slice(0, 15).map((f) => `${f.rel} (${formatBytes(f.sizeBytes)})`).join(', ')}`);
    }
    if (staleRemote.length && input.delete_removed) {
      summaryLines.push(`would delete ${staleRemote.length} stale remote file(s)`);
    }
    return `dry-run — nothing transferred.\n${summaryLines.join('\n')}`;
  }

  // Create tarball locally and stream over SSH stdin -> tar --no-same-owner on board
  if (uploads.length > 0) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 're-moss-sync-'));
    const listFile = path.join(tmpDir, 'files.txt');
    const tarFile = path.join(tmpDir, 'payload.tar.gz');
    try {
      await fs.writeFile(listFile, uploads.map((f) => f.rel).join('\n') + '\n', 'utf8');
      const tarArgs = [
        ...(dereference ? ['-h'] : []),
        '-czf',
        tarFile,
        '-C',
        localPath,
        '-T',
        listFile,
      ];
      await execFile('tar', tarArgs, {
        env: { ...process.env, COPYFILE_DISABLE: '1' }, // prevent macOS ._ resource forks!
        maxBuffer: 10 * 1024 * 1024,
      });
      const tarBuf = await fs.readFile(tarFile);
      const extractCmd = `mkdir -p ${shellQuote(remotePath)} && tar --no-same-owner --no-same-permissions -xzf - -C ${shellQuote(remotePath)}`;
      const extractRes = await conn.execOneShot(extractCmd, { timeoutMs: 60_000, stdin: tarBuf });
      if (extractRes.exitCode !== 0) {
        return `Error: device_sync extract failed: ${extractRes.stderr || extractRes.stdout}`;
      }
      summaryLines.push(
        `uploaded (${uploads.length}): ${uploads.slice(0, 15).map((f) => f.rel).join(', ')}` +
          (uploads.length > 15 ? ` ... (+${uploads.length - 15} more)` : ''),
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  if (staleRemote.length > 0) {
    if (input.delete_removed) {
      const rmTargets = staleRemote.map((rel) => shellQuote(path.posix.join(remotePath, rel))).join(' ');
      await conn.execOneShot(`rm -f -- ${rmTargets}`, { timeoutMs: 20_000 });
      summaryLines.push(`deleted ${staleRemote.length} stale remote file(s).`);
    } else {
      summaryLines.push(
        `${staleRemote.length} remote-only file(s) kept (pass delete_removed=true to mirror).`,
      );
    }
  }

  return summaryLines.join('\n');
}
