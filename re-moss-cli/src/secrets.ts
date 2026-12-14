import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthReference } from './types.js';

export function getReMossHome(): string {
  return process.env.RE_MOSS_HOME?.trim() || path.join(os.homedir(), '.re_moss');
}

export function ensureReMossHome(): string {
  const dir = getReMossHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
  return dir;
}

export function getSecretsPath(): string {
  return path.join(getReMossHome(), 'secrets.env');
}

export function normalizeSecretKey(profileName: string): string {
  const slug = profileName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `RE_MOSS_KEY_${slug || 'DEFAULT'}`;
}

export function maskSecret(secret: string | undefined | null): string {
  if (!secret) return '(unset)';
  if (secret.length <= 6) return '***';
  return `${secret.slice(0, 3)}***${secret.slice(-4)}`;
}

export function loadSecretsFile(): Record<string, string> {
  const filePath = getSecretsPath();
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function saveSecret(key: string, value: string): void {
  if (!/^[A-Z0-9_]+$/.test(key)) {
    throw new Error(`Invalid secret key name: ${key}`);
  }
  ensureReMossHome();
  const current = loadSecretsFile();
  current[key] = value;
  writeSecretsFile(current);
}

export function deleteSecret(key: string): void {
  const filePath = getSecretsPath();
  if (!fs.existsSync(filePath)) return;
  const current = loadSecretsFile();
  if (!(key in current)) return;
  delete current[key];
  writeSecretsFile(current);
}

function writeSecretsFile(map: Record<string, string>): void {
  const filePath = getSecretsPath();
  const lines = [
    '# re_moss local secrets (mode 0600 — never commit to git)',
    ...Object.entries(map)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    '',
  ];
  fs.writeFileSync(filePath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
}

export function resolveApiKey(
  auth: AuthReference,
  envOverride: NodeJS.ProcessEnv = process.env,
): { apiKey?: string; source: string } {
  if (envOverride.RE_MOSS_API_KEY?.trim()) {
    return { apiKey: envOverride.RE_MOSS_API_KEY.trim(), source: 'env:RE_MOSS_API_KEY' };
  }
  if (auth.mode === 'none') {
    return { apiKey: undefined, source: 'none' };
  }
  if (auth.mode === 'env') {
    const val = envOverride[auth.envVar]?.trim();
    return { apiKey: val || undefined, source: `env:${auth.envVar}` };
  }
  const secrets = loadSecretsFile();
  const val = envOverride[auth.secretKey]?.trim() || secrets[auth.secretKey]?.trim();
  return { apiKey: val || undefined, source: `secret_store:${auth.secretKey}` };
}
