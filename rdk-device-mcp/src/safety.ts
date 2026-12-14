import path from 'node:path';

export type RiskTier = 'readonly' | 'reversible' | 'sensitive' | 'destructive';

export interface RiskResult {
  tier: RiskTier;
  signal: string;
  reason: string;
}

const PROTECTED_SYSTEM_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var',
  '/home',
  '/userdata',
]);

const SENSITIVE_FILE_PATTERNS: RegExp[] = [
  /^\/etc\/shadow$/i,
  /^\/etc\/gshadow$/i,
  /^\/etc\/sudoers(\.d\/.*)?$/i,
  /^\/etc\/ssh\/ssh_host_.*_key$/i,
  /\/\.ssh\/(id_[a-z0-9_]+|authorized_keys|known_hosts|config)$/i,
  /\/\.aws\/credentials$/i,
  /\/\.netrc$/i,
  /\/\.env(\.local|\.production)?$/i,
];

const PROTECTED_WRITE_PREFIXES = [
  '/etc/',
  '/boot/',
  '/bin/',
  '/sbin/',
  '/usr/bin/',
  '/usr/sbin/',
  '/lib/',
  '/lib64/',
  '/sys/',
  '/proc/',
  '/dev/',
];

export function normalizePosixPath(rawPath: string, remoteUser = 'root'): string {
  let expanded = rawPath.trim();
  if (expanded === '~' || expanded.startsWith('~/')) {
    const home = remoteUser === 'root' ? '/root' : `/home/${remoteUser}`;
    expanded = home + expanded.slice(1);
  }
  if (expanded.startsWith('$HOME/') || expanded === '$HOME') {
    const home = remoteUser === 'root' ? '/root' : `/home/${remoteUser}`;
    expanded = home + expanded.slice(5);
  }
  if (!expanded.startsWith('/')) {
    return path.posix.normalize(expanded);
  }
  return path.posix.normalize(expanded);
}

export function isSensitivePath(rawPath: string, remoteUser = 'root'): boolean {
  const norm = normalizePosixPath(rawPath, remoteUser);
  return SENSITIVE_FILE_PATTERNS.some((re) => re.test(norm));
}

export function isProtectedWritePath(rawPath: string, remoteUser = 'root'): boolean {
  const norm = normalizePosixPath(rawPath, remoteUser);
  if (PROTECTED_SYSTEM_ROOTS.has(norm)) return true;
  return PROTECTED_WRITE_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

/**
 * Check if `rm` targets a critical system root or a top-level RDK product
 * directory under `/userdata/<app>` (e.g. `/userdata/magicbox`).
 */
function isProtectedRmTarget(rawTarget: string, remoteUser = 'root'): boolean {
  const cleaned = rawTarget.replace(/\/+$/, '') || '/';
  const norm = normalizePosixPath(cleaned, remoteUser);
  if (PROTECTED_SYSTEM_ROOTS.has(norm)) return true;
  if (norm === '/*' || norm === '.*' || norm === '*' || norm === '..') return true;
  // Protect /etc/*, /boot/*, /usr/*, /lib/*, /bin/*, /sbin/*
  if (PROTECTED_WRITE_PREFIXES.some((p) => norm.startsWith(p))) return true;
  // Protect top-level /userdata/<product> (e.g. /userdata/magicbox) against accidental wipe
  if (/^\/userdata\/[^/]+$/.test(norm)) return true;
  return false;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  const flush = () => {
    const t = cur.trim();
    if (t) segments.push(t);
    cur = '';
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === quote && command[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      flush();
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      flush();
      i++;
      continue;
    }
    if (ch === '|') {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  return segments;
}

function tokenize(segment: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote && (quote === "'" || segment[i - 1] !== '\\')) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function cmdBase(tok: string): string {
  const idx = tok.lastIndexOf('/');
  return (idx >= 0 ? tok.slice(idx + 1) : tok).toLowerCase();
}

const RANK: Record<RiskTier, number> = {
  readonly: 0,
  reversible: 1,
  sensitive: 2,
  destructive: 3,
};

function higher(a: RiskResult, b: RiskResult): RiskResult {
  return RANK[a.tier] >= RANK[b.tier] ? a : b;
}

export function classifyShellCommand(command: string, remoteUser = 'root', depth = 0): RiskResult {
  let worst: RiskResult = { tier: 'reversible', signal: 'exec', reason: 'standard command' };
  const segments = splitShellSegments(command);

  for (const seg of segments) {
    const tokens = tokenize(seg);
    if (tokens.length === 0) continue;

    // Skip leading env assignments & sudo/env/nohup wrappers
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        i++;
        continue;
      }
      const b = cmdBase(t);
      if (b === 'sudo' || b === 'env' || b === 'nohup' || b === 'time') {
        i++;
        while (i < tokens.length && tokens[i].startsWith('-')) i++;
        continue;
      }
      break;
    }
    if (i >= tokens.length) continue;

    const base = cmdBase(tokens[i]);
    const args = tokens.slice(i + 1);

    // Unwrap nested sh/bash -c / -lc
    if ((base === 'bash' || base === 'sh' || base === 'zsh') && depth < 3) {
      const cIdx = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
      if (cIdx >= 0 && args[cIdx + 1]) {
        worst = higher(worst, classifyShellCommand(args[cIdx + 1], remoteUser, depth + 1));
        continue;
      }
    }

    // Destructive power / reboot / flash / format / disk write
    if (['reboot', 'shutdown', 'poweroff', 'halt', 'init'].includes(base)) {
      if (base !== 'init' || args[0] === '0' || args[0] === '6') {
        worst = higher(worst, { tier: 'destructive', signal: 'reboot', reason: `${base} reboots or powers off the board` });
        continue;
      }
    }
    if (base.startsWith('mkfs') || ['fdisk', 'parted', 'wipefs', 'blkdiscard', 'flash_erase'].includes(base)) {
      worst = higher(worst, { tier: 'destructive', signal: 'format-disk', reason: `${base} formats or modifies block storage` });
      continue;
    }
    if (base === 'dd') {
      const ofArg = args.find((a) => a.startsWith('of='));
      if (ofArg && /^of=\/dev\/(mmcblk|sd|nvme|vd|hd|mtd|loop)/i.test(ofArg)) {
        worst = higher(worst, { tier: 'destructive', signal: 'dd-block-device', reason: `dd writes directly to ${ofArg.slice(3)}` });
        continue;
      }
    }
    if (base === 'rm') {
      const targets = args.filter((a) => !a.startsWith('-'));
      for (const target of targets) {
        if (isProtectedRmTarget(target, remoteUser)) {
          worst = higher(worst, { tier: 'destructive', signal: 'rm-protected', reason: `rm targets protected path: ${target}` });
        }
      }
      continue;
    }
    if ((base === 'apt' || base === 'apt-get') && args.some((a) => ['remove', 'purge', 'autoremove'].includes(a))) {
      worst = higher(worst, { tier: 'destructive', signal: 'package-remove', reason: `${base} removes system packages` });
      continue;
    }
    if (base === 'dpkg' && args.some((a) => a === '-r' || a === '-P' || a === '--remove' || a === '--purge')) {
      worst = higher(worst, { tier: 'destructive', signal: 'package-remove', reason: 'dpkg removes system packages' });
      continue;
    }
    if (['passwd', 'userdel', 'usermod', 'iptables', 'nft', 'ufw'].includes(base)) {
      worst = higher(worst, { tier: 'destructive', signal: 'system-lockout-risk', reason: `${base} may alter auth or firewall lockout state` });
      continue;
    }
    if ((base === 'chmod' || base === 'chown') && args.some((a) => !a.startsWith('-') && isProtectedWritePath(a, remoteUser))) {
      worst = higher(worst, { tier: 'destructive', signal: 'perm-system-path', reason: `${base} modifies permissions on protected system path` });
      continue;
    }

    // Sensitive file reads via shell
    if (['cat', 'head', 'tail', 'less', 'more', 'sed', 'awk', 'grep', 'cp', 'base64', 'xxd'].includes(base)) {
      for (const a of args) {
        if (!a.startsWith('-') && isSensitivePath(a, remoteUser)) {
          worst = higher(worst, { tier: 'sensitive', signal: 'credential-read', reason: `${base} reads sensitive credential file: ${a}` });
        }
      }
    }
  }

  return worst;
}

export function classifyFileRead(remotePath: string, remoteUser = 'root'): RiskResult {
  if (isSensitivePath(remotePath, remoteUser)) {
    return { tier: 'sensitive', signal: 'credential-read', reason: `read of sensitive credential file: ${remotePath}` };
  }
  return { tier: 'readonly', signal: 'file-read', reason: 'read remote file' };
}

export function classifyFileWrite(remotePath: string, remoteUser = 'root'): RiskResult {
  if (isSensitivePath(remotePath, remoteUser)) {
    return { tier: 'destructive', signal: 'credential-write', reason: `write to sensitive credential file: ${remotePath}` };
  }
  if (isProtectedWritePath(remotePath, remoteUser)) {
    return { tier: 'destructive', signal: 'write-system-path', reason: `write to protected system path: ${remotePath}` };
  }
  return { tier: 'reversible', signal: 'file-write', reason: 'write remote file' };
}
