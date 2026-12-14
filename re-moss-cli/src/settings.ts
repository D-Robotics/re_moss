import fs from 'node:fs';
import path from 'node:path';
import { ensureReMossHome, getReMossHome } from './secrets.js';

export type PermissionMode = 'turbo' | 'auto' | 'review';

export interface MossSettings {
  permissionMode: PermissionMode;
}

export function getSettingsPath(): string {
  return path.join(getReMossHome(), 'settings.json');
}

export function loadMossSettings(): MossSettings {
  const filePath = getSettingsPath();
  if (!fs.existsSync(filePath)) {
    return { permissionMode: 'turbo' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<MossSettings>;
    const mode = parsed.permissionMode;
    if (mode === 'turbo' || mode === 'auto' || mode === 'review') {
      return { permissionMode: mode };
    }
  } catch {
    // Ignore malformed file and fall back to default
  }
  return { permissionMode: 'turbo' };
}

export function saveMossSettings(settings: MossSettings): void {
  ensureReMossHome();
  fs.writeFileSync(getSettingsPath(), JSON.stringify(settings, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function formatPermissionMode(mode: PermissionMode): string {
  if (mode === 'turbo') return 'Turbo (全自动无打断)';
  if (mode === 'auto') return 'Auto (变更首问后自动)';
  return 'Review (每步确认)';
}
